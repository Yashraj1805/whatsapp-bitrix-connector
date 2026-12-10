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
  const webhookUrl = process.env[`BITRIX_WEBHOOK_URL_${code}`];
  if (!webhookUrl) return null;
  const overrides = readConfigOverrides(code);
  return {
    code,
    webhookUrl: webhookUrl.replace(/\/?$/, "/"),
    welcomeTemplate: overrides.welcomeTemplate ?? (process.env[`BITRIX_WELCOME_TEMPLATE_${code}`] || null),
    leadSourceId: process.env[`BITRIX_LEAD_SOURCE_${code}`] || null,
    stageTemplates: overrides.stageTemplates ?? parseStageTemplates(process.env[`BITRIX_STAGE_TEMPLATES_${code}`]),
    stageNurture: overrides.stageNurture ?? parseStageNurture(process.env[`BITRIX_STAGE_NURTURE_${code}`]),
    outboundToken: process.env[`BITRIX_OUTBOUND_TOKEN_${code}`] || null,
    // Separate token: Bitrix issues a distinct application_token per outbound
    // webhook binding, even for a second event on the same portal, so the
    // ONCRMLEADADD binding needs its own token here, not outboundToken.
    leadAddToken: process.env[`BITRIX_LEADADD_TOKEN_${code}`] || null,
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

async function findChatCommentId(cfg, leadId) {
  const comments = await call(cfg, "crm.timeline.comment.list", {
    filter: { ENTITY_ID: leadId, ENTITY_TYPE: "lead" },
    select: ["ID", "COMMENT"],
  });
  return comments.find((c) => c.COMMENT?.startsWith(CHAT_COMMENT_MARKER))?.ID ?? null;
}

export async function upsertChatComment(cfg, leadId, transcript, chatUrl) {
  // No real button is possible through a plain inbound webhook — Bitrix only
  // renders an actual clickable button via crm.activity.configurable.add,
  // which requires a registered local/Marketplace app (OAuth, placement,
  // event handlers), not a webhook call (fails with ERROR_WRONG_CONTEXT).
  // Confirmed live against a real lead's timeline: crm.timeline.comment does
  // render [URL=][/URL] BBCode, so the raw link can hide behind a short
  // label instead of showing the full URL as text — the closest a plain
  // comment gets to looking like a button.
  const header = chatUrl ? `[URL=${chatUrl}]▶ OPEN LIVE CHAT ▶[/URL]\n\n` : "";
  const comment = stripNonBmp(`${CHAT_COMMENT_MARKER}\n${header}${transcript}`);
  const existingId = await findChatCommentId(cfg, leadId);
  if (existingId) {
    await call(cfg, "crm.timeline.comment.update", { id: existingId, fields: { COMMENT: comment } });
  } else {
    await call(cfg, "crm.timeline.comment.add", { fields: { ENTITY_ID: leadId, ENTITY_TYPE: "lead", COMMENT: comment } });
  }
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
