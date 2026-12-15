import { whatsAppConfig, getTemplates, isAutomationTemplate, listConversations, listConversationMessages, listCampaigns, getLastMessage, sendTemplate } from "./whatsapp.mjs";
import {
  bitrixConfig,
  listLeadStatuses,
  getLeadDetails,
  getLeadFieldDefs,
  getUserName,
  bitrixOrigin,
  findLeadIdByPhone,
} from "./bitrix.mjs";
import { writeConfigOverrides } from "./config-store.mjs";
import { withPhoneLock } from "./handlers.mjs";
import { normalizePhone } from "./phone.mjs";
import { templateVariables } from "../public/admin/template-format.mjs";

function checkAuth(req) {
  const expected = process.env.ADMIN_PASSWORD;
  if (!expected) return false; // unset -> admin API refuses everything, not "open by default"
  return req.headers["x-admin-key"] === expected;
}

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

async function handleGetState(req, res, code) {
  const waCfg = whatsAppConfig(code);
  const bxCfg = bitrixConfig(code);
  if (!waCfg || !bxCfg) return json(res, 404, { error: "Company not configured" });

  const [stages, templates] = await Promise.all([listLeadStatuses(bxCfg), getTemplates(waCfg)]);
  json(res, 200, {
    stages,
    templates,
    config: {
      welcomeTemplate: bxCfg.welcomeTemplate,
      stageTemplates: bxCfg.stageTemplates,
      stageNurture: bxCfg.stageNurture,
    },
  });
}

function validateTemplateName(name, approvedNames, field) {
  if (name == null || name === "") return null;
  if (!approvedNames.has(name)) throw new Error(`${field}: "${name}" isn't approved for automation. Automation can fill a customer name.`);
  return name;
}

async function handlePostConfig(req, res, code) {
  const waCfg = whatsAppConfig(code);
  const bxCfg = bitrixConfig(code);
  if (!waCfg || !bxCfg) return json(res, 404, { error: "Company not configured" });

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return json(res, 400, { error: "Body must be JSON" });
  }

  const [stages, templates] = await Promise.all([listLeadStatuses(bxCfg), getTemplates(waCfg)]);
  const validStageIds = new Set(stages.map((s) => s.statusId));
  const approvedNames = new Set(templates.filter(isAutomationTemplate).map((t) => t.name));

  try {
    const welcomeTemplate = validateTemplateName(body?.welcomeTemplate, approvedNames, "welcomeTemplate");

    const stageTemplates = {};
    for (const [statusId, template] of Object.entries(body.stageTemplates ?? {})) {
      if (!validStageIds.has(statusId)) throw new Error(`stageTemplates: "${statusId}" isn't a real stage on this portal`);
      const name = validateTemplateName(template, approvedNames, `stageTemplates.${statusId}`);
      if (name) stageTemplates[statusId] = name;
    }

    const stageNurture = {};
    for (const [statusId, seq] of Object.entries(body.stageNurture ?? {})) {
      if (!validStageIds.has(statusId)) throw new Error(`stageNurture: "${statusId}" isn't a real stage on this portal`);
      const nudgeTemplate = validateTemplateName(seq.nudgeTemplate, approvedNames, `stageNurture.${statusId}.nudgeTemplate`);
      const finalTemplate = validateTemplateName(seq.finalTemplate, approvedNames, `stageNurture.${statusId}.finalTemplate`);
      if (!nudgeTemplate && !finalTemplate) continue;
      const nudgeHours = Number(seq.nudgeHours ?? 6);
      const finalHours = Number(seq.finalHours ?? 24);
      if (!Number.isFinite(nudgeHours) || nudgeHours <= 0) throw new Error(`stageNurture.${statusId}.nudgeHours must be a positive number`);
      if (!Number.isFinite(finalHours) || finalHours <= 0) throw new Error(`stageNurture.${statusId}.finalHours must be a positive number`);
      stageNurture[statusId] = { nudgeTemplate, nudgeHours, finalTemplate, finalHours };
    }

    writeConfigOverrides(code, { welcomeTemplate, stageTemplates, stageNurture });
    json(res, 200, { saved: true, config: { welcomeTemplate, stageTemplates, stageNurture } });
  } catch (e) {
    json(res, 422, { error: e.message });
  }
}

async function handleGetTemplates(req, res, code) {
  const waCfg = whatsAppConfig(code);
  if (!waCfg) return json(res, 404, { error: "Connect this WhatsApp workspace first." });
  json(res, 200, { templates: await getTemplates(waCfg) });
}

async function readTemplateSend(req, res, waCfg) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    json(res, 400, { error: "Request must contain valid JSON." });
    return null;
  }

  if (typeof body?.template !== "string" || !body.template.trim()) {
    json(res, 422, { error: "Choose an approved template." });
    return null;
  }

  const matches = (await getTemplates(waCfg)).filter((template) =>
    template.status === "APPROVED" && template.name === body.template &&
    (!body.language || template.language === body.language)
  );
  if (matches.length !== 1) {
    json(res, 422, { error: "Choose an approved template and language from this workspace." });
    return null;
  }

  const [template] = matches;
  const variables = Object.create(null);
  const supplied = body.variables ?? {};
  for (const key of templateVariables(template)) {
    if (!Object.hasOwn(supplied, key) || typeof supplied[key] !== "string" || !supplied[key].trim()) {
      json(res, 422, { error: `Fill in variable ${key} before sending.` });
      return null;
    }
    variables[key] = supplied[key].trim();
  }

  return { template: template.name, language: template.language, variables, phone: body.phone };
}

/** The two URLs a new company's WhatsApp platform / Bitrix portal need to be pointed at — see handleWebhook / handleBitrixStageWebhook in server.mjs. Null when PUBLIC_BASE_URL isn't set (same fallback as chatUrlFor in handlers.mjs). */
function onboardingWebhookUrls(code) {
  const base = process.env.PUBLIC_BASE_URL;
  if (!base) return null;
  const root = base.replace(/\/$/, "");
  const lower = code.toLowerCase();
  return {
    whatsappInbound: `${root}/webhooks/whatsapp-bitrix/${lower}`,
    bitrixOutbound: `${root}/webhooks/bitrix-stage/${lower}`,
  };
}

/**
 * Backs the "Add a company" onboarding page. Reports only whether each
 * credential is already set, never the value itself, so a page reload
 * doesn't echo a secret back over the wire — the save form below treats a
 * blank field as "leave unchanged", not "clear".
 */
async function handleGetConnection(req, res, code) {
  const waCfg = whatsAppConfig(code);
  const bxCfg = bitrixConfig(code);
  json(res, 200, {
    configured: Boolean(waCfg && bxCfg),
    webhookUrls: onboardingWebhookUrls(code),
    webhookUrlSet: Boolean(bxCfg?.webhookUrl),
    outboundTokenSet: Boolean(bxCfg?.outboundToken),
    leadAddTokenSet: Boolean(bxCfg?.leadAddToken),
    whatsappApiKeySet: Boolean(waCfg?.apiKey),
    whatsappWebhookSecretSet: Boolean(waCfg?.webhookSecret),
  });
}

/**
 * Saves GT/HH's (or any company's) connection credentials — WhatsApp API
 * key/webhook secret and Bitrix inbound webhook URL/outbound tokens —
 * through the admin UI instead of Railway env vars, per the user's explicit
 * choice to accept that this resets on redeploy (no persistent volume;
 * same caveat as the stage-mapping overrides already saved this way). A
 * blank field in the request means "don't touch this one", not "erase it",
 * so the onboarding form can be submitted a field at a time as values come
 * in from registering the two webhook URLs elsewhere.
 */
async function handlePostConnection(req, res, code) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return json(res, 400, { error: "Body must be JSON" });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json(res, 422, { error: "Enter the connection details." });
  }
  const overrides = {};
  const set = (key, value) => {
    if (typeof value === "string" && value.trim()) overrides[key] = value.trim();
  };
  set("webhookUrl", body?.webhookUrl);
  set("outboundToken", body.outboundToken);
  set("leadAddToken", body.leadAddToken);
  set("whatsappApiKey", body.whatsappApiKey);
  set("whatsappWebhookSecret", body.whatsappWebhookSecret);

  if (overrides.webhookUrl) {
    try {
      if (new URL(overrides.webhookUrl).protocol !== "https:") throw new Error("HTTPS required");
    } catch {
      return json(res, 422, { error: "Enter a valid HTTPS Bitrix webhook URL." });
    }
  }

  if (Object.keys(overrides).length === 0) return json(res, 422, { error: "Nothing to save — every field was blank" });

  writeConfigOverrides(code, overrides);
  json(res, 200, { saved: true, fieldsSaved: Object.keys(overrides) });
}

/** A standard Bitrix field's value is a plain scalar; PHONE/EMAIL-type fields are arrays of {VALUE}. An "enumeration" field's value is its option's numeric ID, not the label a CRE sees — resolved via that field's def.items. Returns null for anything empty, so the sidebar only shows fields that actually have something in them — same as the reference console, which doesn't show blanks either. */
function formatFieldValue(v, def) {
  if (v == null || v === "") return null;
  if (def?.type === "enumeration" && def.items) {
    const ids = Array.isArray(v) ? v : [v];
    const labels = ids.map((id) => def.items.find((it) => it.ID === String(id))?.VALUE ?? id);
    return labels.join(", ") || null;
  }
  if (Array.isArray(v)) {
    const joined = v.map((x) => (x && typeof x === "object" ? x.VALUE ?? JSON.stringify(x) : x)).join(", ");
    return joined || null;
  }
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

// ASSIGNED_BY_ID is deliberately not in here — it's resolved to a name
// (assignedToName, below) and shown as its own top-level sidebar field
// instead of buried in the generic "more CRM details" dump.
const STANDARD_DETAIL_FIELDS = [{ code: "OPPORTUNITY", label: "Total" }];

/**
 * Every non-empty custom field on the lead, generically, labeled with
 * whatever a CRE actually named that field in Bitrix (fieldDefs[code].formLabel
 * — "title" just echoes the field code back for custom fields, confirmed
 * live) and falling back to the raw code only if that's missing too.
 */
function buildExtraFields(lead, fieldDefs) {
  const out = [];
  for (const { code, label } of STANDARD_DETAIL_FIELDS) {
    const val = formatFieldValue(lead[code], fieldDefs[code]);
    if (val) out.push({ label, value: val });
  }
  for (const [code, value] of Object.entries(lead)) {
    if (!code.startsWith("UF_") || code === "UF_CRM_WA_WELCOMED" || code === "UF_CRM_NURTURE_LAST_STAGE") continue;
    const def = fieldDefs[code];
    const val = formatFieldValue(value, def);
    if (!val) continue;
    const label = def?.formLabel || def?.listLabel || code;
    out.push({ label, value: val });
  }
  return out;
}

/** WhatsApp's 24h customer-service window: a template is required once more than 24h have passed since the customer's last inbound message — true "open" means a free-text reply would be allowed on the platform itself. `messages` is oldest-first (see handleGetChat). */
function windowIsOpen(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].direction === "out") continue;
    const when = messages[i].created_at ?? messages[i].timestamp;
    const hours = (Date.now() - new Date(when).getTime()) / 3_600_000;
    return hours < 24;
  }
  return false; // no inbound message at all yet
}

async function handleGetChat(req, res, code, leadId) {
  const waCfg = whatsAppConfig(code);
  const bxCfg = bitrixConfig(code);
  if (!waCfg || !bxCfg) return json(res, 404, { error: "Company not configured" });

  const [details, fieldDefs, stages, templates] = await Promise.all([
    getLeadDetails(bxCfg, leadId),
    getLeadFieldDefs(bxCfg),
    listLeadStatuses(bxCfg),
    getTemplates(waCfg),
  ]);
  if (!details) return json(res, 404, { error: "This Bitrix lead is unavailable." });

  const statusId = details.STATUS_ID;
  const stageName = stages.find((s) => s.statusId === statusId)?.name ?? statusId;
  const origin = bitrixOrigin(bxCfg);
  const bitrixUrl = origin ? `${origin}/crm/lead/details/${leadId}/` : null;
  const extraFields = details ? buildExtraFields(details, fieldDefs ?? {}) : [];
  const assignedToName = details ? await getUserName(bxCfg, details.ASSIGNED_BY_ID) : null;

  let messages = [];
  const phone = normalizePhone(details.PHONE?.[0]?.VALUE);
  if (phone) {
    const convo = (await listConversations(waCfg, { phone }))[0];
    if (convo) messages = (await listConversationMessages(waCfg, convo.id)).slice().reverse(); // oldest-first for display
  }

  json(res, 200, {
    lead: {
      id: leadId,
      name: details.NAME || "",
      phone,
      statusId,
      stageName,
      bitrixUrl,
      assignedToName,
      assignedToId: details?.ASSIGNED_BY_ID ?? null,
      extraFields,
      windowOpen: windowIsOpen(messages),
    },
    messages,
    templates,
  });
}

async function handlePostChatSend(req, res, code, leadId) {
  const waCfg = whatsAppConfig(code);
  const bxCfg = bitrixConfig(code);
  if (!waCfg || !bxCfg) return json(res, 404, { error: "Connect this workspace first." });

  const input = await readTemplateSend(req, res, waCfg);
  if (!input) return;
  const lead = await getLeadDetails(bxCfg, leadId);
  const phone = normalizePhone(lead?.PHONE?.[0]?.VALUE);
  if (!phone) return json(res, 404, { error: "Add a valid phone number to this Bitrix lead." });

  await withPhoneLock(code, phone, () => sendTemplate(waCfg, { ...input, to: phone }));
  json(res, 200, { sent: true });
}

async function handlePostNewChatSend(req, res, code) {
  const waCfg = whatsAppConfig(code);
  if (!waCfg) return json(res, 404, { error: "Connect this WhatsApp workspace first." });

  const input = await readTemplateSend(req, res, waCfg);
  if (!input) return;
  const phone = normalizePhone(input.phone);
  if (!phone) return json(res, 422, { error: "Enter a valid phone number with its country code." });

  await withPhoneLock(code, phone, () => sendTemplate(waCfg, { ...input, to: phone }));
  json(res, 200, { sent: true, phone });
}

/** Reads across likely field-name variants rather than assuming exact keys — see listCampaigns() in whatsapp.mjs for why. */
function summarizeCampaign(c) {
  return {
    id: c.id ?? c.campaign_id ?? null,
    name: c.name ?? c.title ?? "Untitled campaign",
    status: c.status ?? null,
    recipients: c.recipients ?? c.total_recipients ?? c.sent_count ?? c.contact_count ?? null,
    createdAt: c.created_at ?? c.sent_at ?? c.scheduled_at ?? null,
  };
}

/** `[The customer sent...]`-style system notices from formatTranscript's bracket convention would be noisy in a one-line preview — trimmed to a plain length limit instead, same truncation a real WhatsApp inbox applies. */
function previewText(msg) {
  if (!msg) return "";
  const prefix = msg.direction === "out" ? "You: " : "";
  const body = (msg.body ?? "").replace(/\s+/g, " ").trim();
  const truncated = body.length > 90 ? `${body.slice(0, 87)}…` : body;
  return prefix + truncated;
}

/**
 * Backs the dashboard's "Recent chats" list — a WhatsApp-inbox-style strip
 * (avatar, name/phone, last message preview, time, unread) instead of just
 * aggregate counts. Resolves each conversation's Bitrix lead id too (so a
 * row can link straight to that lead's chat view), bounded to the most
 * recent N conversations since both lookups are per-conversation API calls.
 */
async function handleGetRecentChats(req, res, code) {
  const waCfg = whatsAppConfig(code);
  const bxCfg = bitrixConfig(code);
  if (!waCfg) return json(res, 404, { error: "Company not configured" });

  const url = new URL(req.url, "http://localhost");
  const limit = Math.max(1, Math.min(Math.trunc(Number(url.searchParams.get("limit"))) || 10, 25));
  const conversations = (await listConversations(waCfg, {})).slice(0, limit);

  const chats = await Promise.all(
    conversations.map(async (c) => {
      const [lastMessage, leadId] = await Promise.all([
        getLastMessage(waCfg, c.id).catch(() => null),
        bxCfg ? findLeadIdByPhone(bxCfg, c.phone).catch(() => null) : Promise.resolve(null),
      ]);
      return {
        phone: c.phone,
        name: c.contact_name || c.phone,
        preview: previewText(lastMessage),
        lastMessageAt: c.last_message_at,
        unread: c.unread ?? 0,
        windowOpen: Boolean(c.window_open),
        leadId,
      };
    })
  );
  json(res, 200, { chats });
}

/**
 * Backs public/admin/dashboard.html. Pulls directly from the WhatsApp
 * platform on every load (no local storage of chat/campaign stats) — same
 * "ask the real source every time" approach as the rest of the admin API.
 * Gated behind the admin key, same as /state and /config, since this is
 * aggregate business data across the whole workspace rather than one lead's
 * own chat.
 */
async function handleGetDashboard(req, res) {
  const codes = ["ACR", "GT", "HH"];
  const companies = {};
  for (const code of codes) companies[code] = { configured: false }; // fixed display order, overwritten below once each resolves
  const totals = { totalChats: 0, openWindow: 0, closedWindow: 0, unread: 0, campaigns: 0 };

  await Promise.all(
    codes.map(async (code) => {
      const waCfg = whatsAppConfig(code);
      if (!waCfg) {
        companies[code] = { configured: false };
        return;
      }
      const [conversations, campaigns] = await Promise.all([
        listConversations(waCfg, { all: true }),
        listCampaigns(waCfg).catch(() => []),
      ]);
      const openWindow = conversations.filter((c) => c.window_open).length;
      const closedWindow = conversations.length - openWindow;
      const unread = conversations.filter((c) => (c.unread ?? 0) > 0).length;
      companies[code] = {
        configured: true,
        totalChats: conversations.length,
        openWindow,
        closedWindow,
        unread,
        campaigns: { count: campaigns.length, items: campaigns.map(summarizeCampaign) },
      };
      totals.totalChats += conversations.length;
      totals.openWindow += openWindow;
      totals.closedWindow += closedWindow;
      totals.unread += unread;
      totals.campaigns += campaigns.length;
    })
  );

  json(res, 200, { companies, totals });
}

/** Returns true if it handled the request (caller should stop routing further). */
export async function handleAdminApi(req, res, url) {
  const m = url.match(/^\/admin\/api\/([a-zA-Z]+)\/templates$/);
  const mState = url.match(/^\/admin\/api\/([a-zA-Z]+)\/state$/);
  const mConfig = url.match(/^\/admin\/api\/([a-zA-Z]+)\/config$/);
  const mChat = url.match(/^\/admin\/api\/([a-zA-Z]+)\/chat\/(\d+)$/);
  const mChatSend = url.match(/^\/admin\/api\/([a-zA-Z]+)\/chat\/(\d+)\/send$/);
  const mNewSend = url.match(/^\/admin\/api\/([a-zA-Z]+)\/send-new$/);
  const mDash = url === "/admin/api/dashboard";
  const mConn = url.match(/^\/admin\/api\/([a-zA-Z]+)\/connection$/);
  const mRecent = url.match(/^\/admin\/api\/([a-zA-Z]+)\/recent-chats$/);
  if (!m && !mState && !mConfig && !mChat && !mChatSend && !mNewSend && !mDash && !mConn && !mRecent) return false;

  if (!checkAuth(req)) {
    json(res, 401, { error: "Bad or missing admin key" });
    return true;
  }

  try {
    if (m && req.method === "GET") await handleGetTemplates(req, res, m[1].toUpperCase());
    else if (mState && req.method === "GET") await handleGetState(req, res, mState[1].toUpperCase());
    else if (mConfig && req.method === "POST") await handlePostConfig(req, res, mConfig[1].toUpperCase());
    else if (mDash && req.method === "GET") await handleGetDashboard(req, res);
    else if (mRecent && req.method === "GET") await handleGetRecentChats(req, res, mRecent[1].toUpperCase());
    else if (mConn && req.method === "GET") await handleGetConnection(req, res, mConn[1].toUpperCase());
    else if (mConn && req.method === "POST") await handlePostConnection(req, res, mConn[1].toUpperCase());
    else if (mNewSend && req.method === "POST") await handlePostNewChatSend(req, res, mNewSend[1].toUpperCase());
    else if (mChatSend && req.method === "POST") await handlePostChatSend(req, res, mChatSend[1].toUpperCase(), mChatSend[2]);
    else if (mChat && req.method === "GET") await handleGetChat(req, res, mChat[1].toUpperCase(), mChat[2]);
    else json(res, 404, { error: "Not found" });
  } catch (err) {
    console.error("admin-api error", err);
    json(res, 500, { error: "Internal error" });
  }
  return true;
}
