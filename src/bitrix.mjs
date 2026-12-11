/**
 * Minimal client for a Bitrix24 inbound webhook. One-way push into
 * Bitrix, matched purely by phone number — Bitrix is the system of record
 * for this connector.
 */

import { readConfigOverrides } from "./config-store.mjs";

/** "NEW:acr_lead_followup,IN_PROCESS:acr_lead_warm,..." -> { NEW: "acr_lead_followup", ... } */
function parseStageTemplates(raw) {
  if (!raw) return {};
  return Object.fromEntries(
    raw
      .split(",")
      .map((pair) => pair.trim())
      .filter(Boolean)
      .map((pair) => pair.split(":").map((s) => s.trim()))
  );
}

/** "NEW:acr_new_nudge:6:acr_new_final:24,WARM:..." -> { NEW: { nudgeTemplate, nudgeHours, finalTemplate, finalHours } } */
function parseStageNurture(raw) {
  if (!raw) return {};
  return Object.fromEntries(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((entry) => {
        const [statusId, nudgeTemplate, nudgeHours, finalTemplate, finalHours] = entry.split(":").map((s) => s.trim());
        return [
          statusId,
          {
            nudgeTemplate: nudgeTemplate || null,
            nudgeHours: Number(nudgeHours ?? 6),
            finalTemplate: finalTemplate || null,
            finalHours: Number(finalHours ?? 24),
          },
        ];
      })
  );
}

/**
 * Config is env vars by default, with the admin UI's saved overrides (see
 * config-store.mjs) layered on top — read fresh on every call (not cached)
 * so a save from the UI takes effect on the very next webhook delivery,
 * with no restart. A field the override file doesn't mention falls back to
 * its env var, so the UI only needs to store what's actually been changed.
 */
export function bitrixConfig(companyCode) {
  const code = companyCode.toUpperCase();
  const overrides = readConfigOverrides(code);
  // Lets a company be onboarded entirely through the admin UI (see
  // handlePostConnection in admin-api.mjs) with no env vars at all, not just
  // override individual fields of an already env-configured company.
  const webhookUrl = overrides.webhookUrl || process.env[`BITRIX_WEBHOOK_URL_${code}`];
  if (!webhookUrl) return null;
  return {
    code,
    webhookUrl: webhookUrl.replace(/\/?$/, "/"),
    welcomeTemplate: overrides.welcomeTemplate ?? (process.env[`BITRIX_WELCOME_TEMPLATE_${code}`] || null),
    leadSourceId: process.env[`BITRIX_LEAD_SOURCE_${code}`] || null,
    stageTemplates: overrides.stageTemplates ?? parseStageTemplates(process.env[`BITRIX_STAGE_TEMPLATES_${code}`]),
    stageNurture: overrides.stageNurture ?? parseStageNurture(process.env[`BITRIX_STAGE_NURTURE_${code}`]),
    outboundToken: overrides.outboundToken || process.env[`BITRIX_OUTBOUND_TOKEN_${code}`] || null,
    // Separate token: Bitrix issues a distinct application_token per outbound
    // webhook binding, even for a second event on the same portal, so the
    // ONCRMLEADADD binding needs its own token here, not outboundToken.
    leadAddToken: overrides.leadAddToken || process.env[`BITRIX_LEADADD_TOKEN_${code}`] || null,
  };
}

/** This portal's own domain (e.g. "https://acr.bitrix24.in"), for building a `/crm/lead/details/:id/` link — never hardcode per company, webhookUrl already carries it. */
export function bitrixOrigin(cfg) {
  try {
    return new URL(cfg.webhookUrl).origin;
  } catch {
    return null;
  }
}

class BitrixApiError extends Error {}

async function call(cfg, method, params, retries = 4) {
  for (let i = 0; i < retries; i++) {
    const res = await fetch(`${cfg.webhookUrl}${method}.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    const json = await res.json();
    if (!json.error) return json.result;
    if (i === retries - 1) throw new BitrixApiError(`${method}: ${json.error_description || json.error}`);
    // A live webhook request shouldn't hang on Bitrix's rate limit for too
    // long — short backoff only; the backfill script uses its own, longer one.
    await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** i, 8000)));
  }
  throw new BitrixApiError(`${method}: exhausted retries`);
}

/**
 * Finds an existing Lead for this phone via Bitrix's own duplicate index —
 * more reliable than filtering the multi-value PHONE field directly.
 */
export async function findLeadIdByPhone(cfg, phone) {
  const result = await call(cfg, "crm.duplicate.findbycomm", { type: "PHONE", values: [phone], entity_type: "LEAD" });
  return result?.LEAD?.[0] ?? null;
}

export async function createLead(cfg, { name, phone }) {
  const fields = {
    TITLE: name ? `WhatsApp: ${name}` : `WhatsApp: ${phone}`,
    NAME: name || undefined,
    PHONE: [{ VALUE: phone, VALUE_TYPE: "MOBILE" }],
  };
  if (cfg.leadSourceId) fields.SOURCE_ID = cfg.leadSourceId;
  const id = await call(cfg, "crm.lead.add", { fields });
  return String(id);
}

/**
 * This Bitrix24 instance's text fields use a legacy 3-byte charset: writing
 * any character outside the Basic Multilingual Plane (emoji, etc.) silently
 * truncates the whole field at that character — confirmed by testing
 * directly against a real lead. Devanagari and other BMP scripts are fine.
 */
function stripNonBmp(text) {
  return text.replace(/[\u{10000}-\u{10FFFF}]/gu, "");
}

/**
 * The chat transcript lives as a single timeline comment on the lead (not
 * one new comment per message) so a CRE sees the whole conversation right
 * on the lead's activity feed without hunting for a custom field. The
 * marker line identifies "our" comment so it can be found and *updated* in
 * place on every sync, distinguishing it from any other comment already on
 * the lead (ACR's portal already has an unrelated "OPEN WHATSAPP CHAT" link
 * comment on some leads from a different, pre-existing integration).
 */
const CHAT_COMMENT_MARKER = "[WhatsApp Chat History — auto-synced, do not edit]";
// Separate from CHAT_COMMENT_MARKER on purpose — the link never changes, so
// it doesn't need to scroll off with every new message the way the growing
// transcript comment does; kept as its own standalone comment instead,
// matching how the portal's pre-existing "OPEN WHATSAPP CHAT" link is its
// own comment rather than mixed into any transcript.
//
// No marker line here (unlike CHAT_COMMENT_MARKER below) — the CRE sees only
// the button-like link, nothing else. "Already posted" is instead detected
// by checking whether any existing comment already contains this lead's
// chat URL.

async function findCommentIdByMarker(cfg, leadId, marker) {
  const comments = await call(cfg, "crm.timeline.comment.list", {
    filter: { ENTITY_ID: leadId, ENTITY_TYPE: "lead" },
    select: ["ID", "COMMENT"],
  });
  return comments.find((c) => c.COMMENT?.startsWith(marker))?.ID ?? null;
}

export async function upsertChatComment(cfg, leadId, transcript) {
  const comment = stripNonBmp(`${CHAT_COMMENT_MARKER}\n${transcript}`);
  const existingId = await findCommentIdByMarker(cfg, leadId, CHAT_COMMENT_MARKER);
  if (existingId) {
    await call(cfg, "crm.timeline.comment.update", { id: existingId, fields: { COMMENT: comment } });
  } else {
    await call(cfg, "crm.timeline.comment.add", { fields: { ENTITY_ID: leadId, ENTITY_TYPE: "lead", COMMENT: comment } });
  }
}

/**
 * Posted once, left alone after that — the URL never changes, so there's
 * nothing to update on later syncs (unlike upsertChatComment above, which
 * really does change every time). No real button is possible through a
 * plain inbound webhook: Bitrix only renders an actual clickable button via
 * crm.activity.configurable.add, which requires a registered
 * local/Marketplace app (OAuth, placement, event handlers) — a webhook call
 * gets ERROR_WRONG_CONTEXT. Confirmed live against a real lead's timeline
 * that crm.timeline.comment does render [URL=][/URL] BBCode, though, so the
 * raw link can at least hide behind a short label instead of showing the
 * full URL as text.
 */
export async function upsertChatLinkComment(cfg, leadId, chatUrl) {
  if (!chatUrl) return;
  const comments = await call(cfg, "crm.timeline.comment.list", {
    filter: { ENTITY_ID: leadId, ENTITY_TYPE: "lead" },
    select: ["ID", "COMMENT"],
  });
  const alreadyPosted = comments.some((c) => c.COMMENT?.includes(chatUrl));
  if (alreadyPosted) return;
  const comment = `[URL=${chatUrl}]▶ OPEN LIVE CHAT ▶[/URL]`;
  await call(cfg, "crm.timeline.comment.add", { fields: { ENTITY_ID: leadId, ENTITY_TYPE: "lead", COMMENT: comment } });
}

/** Internal bookkeeping field (not shown to CREs as anything meaningful) — which stage we last sent a stage template for, so a stage-webhook delivery that isn't an actual stage change is a no-op. */
const NURTURE_STAGE_FIELD = "UF_CRM_NURTURE_LAST_STAGE";

/**
 * Confirmed live: crm.lead.get can come back with no result (no `error`
 * either) for a lead that's been deleted or converted to a deal — null
 * here rather than throwing, so the caller treats it as nothing to do
 * instead of a 500.
 */
export async function getLeadForStageCheck(cfg, leadId) {
  const lead = await call(cfg, "crm.lead.get", { id: leadId });
  if (!lead) return null;
  const phone = lead.PHONE?.[0]?.VALUE ?? null;
  return { statusId: lead.STATUS_ID, lastNurturedStage: lead[NURTURE_STAGE_FIELD] || null, phone, name: lead.NAME || null };
}

export async function markStageNurtured(cfg, leadId, statusId) {
  await call(cfg, "crm.lead.update", { id: leadId, fields: { [NURTURE_STAGE_FIELD]: statusId } });
}

/** Full raw lead record — for the chat viewer's "customer details" sidebar, which shows whatever this portal's custom fields happen to hold, not a fixed curated set. Null for a deleted/converted lead, same as getLeadForStageCheck. */
export async function getLeadDetails(cfg, leadId) {
  return call(cfg, "crm.lead.get", { id: leadId });
}

/** "First Last" for a Bitrix user ID (e.g. ASSIGNED_BY_ID) — null if the user's gone or the ID is blank, so the caller can fall back to showing the raw ID. */
export async function getUserName(cfg, userId) {
  if (!userId) return null;
  const users = await call(cfg, "user.get", { ID: userId });
  const u = users?.[0];
  if (!u) return null;
  return [u.NAME, u.LAST_NAME].filter(Boolean).join(" ") || null;
}

/**
 * Full field metadata (code -> { type, formLabel, items, ... }) straight
 * from this portal's own field definitions — never hardcode custom field
 * labels or enum option names, they differ per Bitrix portal. Confirmed
 * live: "title" just echoes the field code back for custom (UF_CRM_*)
 * fields, but "formLabel"/"listLabel" hold the actual label a CRE set when
 * creating the field (e.g. "CATEGORY LEAD SCORE"), and an "enumeration"
 * field's "items" is the only way to turn its stored numeric ID (what
 * crm.lead.get returns) back into the label the Bitrix UI shows (e.g.
 * "2997" -> "COLD").
 */
export async function getLeadFieldDefs(cfg) {
  return call(cfg, "crm.lead.fields", {});
}

/**
 * Internal bookkeeping field — whether the welcome/entry template has
 * already gone out for this lead. Every lead this connector creates from a
 * WhatsApp message also fires Bitrix's own ONCRMLEADADD outbound webhook
 * back at us, so without this flag a WhatsApp-sourced lead would get the
 * entry template twice: once from the message-received flow, once from the
 * lead-created flow reacting to the lead it just created.
 */
const WELCOME_SENT_FIELD = "UF_CRM_WA_WELCOMED";

export async function getLeadForWelcomeCheck(cfg, leadId) {
  const lead = await call(cfg, "crm.lead.get", { id: leadId });
  if (!lead) return null;
  const phone = lead.PHONE?.[0]?.VALUE ?? null;
  return { welcomed: lead[WELCOME_SENT_FIELD] === "Y", phone, name: lead.NAME || null };
}

export async function markWelcomeSent(cfg, leadId) {
  await call(cfg, "crm.lead.update", { id: leadId, fields: { [WELCOME_SENT_FIELD]: "Y" } });
}

/** This company's actual Lead pipeline stages (STATUS_ID + display name), for the admin UI's stage picker — never hardcode these, they differ per Bitrix portal. */
export async function listLeadStatuses(cfg) {
  const statuses = await call(cfg, "crm.status.list", { filter: { ENTITY_ID: "STATUS" }, order: { SORT: "ASC" } });
  return statuses.map((s) => ({ statusId: s.STATUS_ID, name: s.NAME }));
}
