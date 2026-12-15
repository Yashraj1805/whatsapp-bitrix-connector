/**
 * Client for TSG's own WhatsApp platform (whatsapp.thesachdevgroup.com).
 * Base URL: https://whatsapp.thesachdevgroup.com/v1, auth: `Authorization: Bearer <key>`.
 */

import { readConfigOverrides } from "./config-store.mjs";
import { normalizePhone } from "./phone.mjs";
import { templateVariables } from "../public/admin/template-format.mjs";

export function whatsAppConfig(companyCode) {
  const code = companyCode.toUpperCase();
  const overrides = readConfigOverrides(code);
  // Lets a company be onboarded entirely through the admin UI (see
  // handlePostConnection in admin-api.mjs) with no env vars at all, not just
  // override individual fields of an already env-configured company.
  const baseUrl = process.env.WHATSAPP_API_BASE_URL;
  const apiKey = overrides.whatsappApiKey || process.env[`WHATSAPP_API_KEY_${code}`];
  if (!baseUrl || !apiKey) return null;
  return { baseUrl, apiKey, webhookSecret: overrides.whatsappWebhookSecret || process.env[`WHATSAPP_WEBHOOK_SECRET_${code}`] || null };
}

class WhatsAppApiError extends Error {}

async function call(cfg, method, path, body) {
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) throw new WhatsAppApiError(json?.error ?? json?.message ?? `${method} ${path} failed (${res.status})`);
  return json;
}

/** Sends an approved template — the only way to open a new chat. */
export async function sendTemplate(cfg, input) {
  return call(cfg, "POST", "/messages/template", {
    to: input.to.replace(/^\+/, ""),
    template: input.template,
    language: input.language ?? "en",
    variables: input.variables ?? {},
  });
}

/** Every approved (or pending/rejected) template on this company's workspace — the admin UI's template picker, and nurture.mjs's own source of truth for body text, both read from here. */
export async function listTemplates(cfg) {
  const r = await call(cfg, "GET", "/templates");
  return r.data ?? [];
}

function describeTemplate(template) {
  const components = Array.isArray(template.components) ? template.components : [];
  const textFor = (type) => components.find((entry) => entry?.type?.toUpperCase() === type)?.text;
  const buttons = components.find((entry) => entry?.type?.toUpperCase() === "BUTTONS")?.buttons ?? [];
  const language = template.language?.code ?? template.language_code ?? template.language;
  return {
    name: template.name,
    language: typeof language === "string" ? language : "en",
    status: template.status,
    bodyText: template.body_text ?? textFor("BODY") ?? "",
    headerText: template.header_text ?? textFor("HEADER") ?? "",
    footerText: template.footer_text ?? textFor("FOOTER") ?? "",
    buttons: Array.isArray(buttons) ? buttons.map((button) => ({ text: button.text, url: button.url })) : [],
  };
}

export async function getTemplates(waCfg) {
  return (await listTemplates(waCfg)).map(describeTemplate);
}

const customerNameKeys = new Set(["1", "name", "customer_name", "first_name"]);

export function isAutomationTemplate(template) {
  return template.status === "APPROVED" && templateVariables(template).every((key) => customerNameKeys.has(key));
}

export function sendAutomatedTemplate(cfg, { phone, template, name }) {
  if (!template || !isAutomationTemplate(template)) {
    throw new Error("The template must be approved and use only supported customer-name variables.");
  }
  const variables = Object.fromEntries(templateVariables(template).map((key) => [key, name || "there"]));
  return sendTemplate(cfg, { to: phone, template: template.name, language: template.language, variables });
}

export function findAutomationTemplate(templates, name) {
  const matches = templates.filter((template) => template.name === name && isAutomationTemplate(template));
  return matches.find((template) => template.language === "en") ?? (matches.length === 1 ? matches[0] : undefined);
}

export async function getContactByPhone(cfg, phone) {
  const r = await call(cfg, "GET", `/contacts?phone=${encodeURIComponent(phone.replace(/^\+/, ""))}`);
  return r.data?.[0] ?? null;
}

/**
 * Confirmed against real responses:
 * - Pagination here is offset/limit with a `total` count (not the
 *   `next`-cursor convention listConversationMessages uses).
 * - Each item has `phone` and `contact_name` directly on it, not nested
 *   under a `contact` object.
 * - The `?phone=` query param is silently ignored by this endpoint — it
 *   always returns the same unfiltered page regardless of the value
 *   passed. Filtering by phone is therefore done client-side here, which
 *   means a `phone` lookup has to walk every page to be correct, not
 *   just the first one (this bit real data once during testing: the
 *   first page's top conversation got matched for an unrelated contact).
 */
export async function listConversations(cfg, { phone, all = false } = {}) {
  const needsAllPages = all || Boolean(phone);
  const conversations = [];
  let offset = 0;
  for (;;) {
    const qs = offset ? `?offset=${offset}` : "";
    const r = await call(cfg, "GET", `/conversations${qs}`);
    conversations.push(...(r.data ?? []));
    if (!needsAllPages || conversations.length >= (r.total ?? conversations.length)) break;
    offset += r.limit ?? r.data?.length ?? 0;
    if (!r.data?.length) break;
  }
  if (!phone) return conversations;
  const target = normalizePhone(phone);
  if (!target) return [];
  return conversations.filter((c) => normalizePhone(c.phone) === target);
}

/**
 * Bulk broadcast campaigns run from the WhatsApp platform's own console
 * (this connector never creates one) — surfaced read-only on the admin
 * dashboard. Paginated the same offset/limit way as listConversations.
 * Field names on a campaign item haven't been confirmed against a real one
 * yet (ACR's workspace had zero at the time this was written), so the
 * dashboard reads across likely variants defensively rather than assuming
 * exact keys.
 */
export async function listCampaigns(cfg) {
  const campaigns = [];
  let offset = 0;
  for (;;) {
    const qs = offset ? `?offset=${offset}` : "";
    const r = await call(cfg, "GET", `/campaigns${qs}`);
    campaigns.push(...(r.data ?? []));
    if (!r.data?.length || campaigns.length >= (r.total ?? campaigns.length)) break;
    offset += r.limit ?? r.data.length;
  }
  return campaigns;
}

/**
 * The single most recent message in a conversation — for the dashboard's
 * WhatsApp-style recent-chats preview list, where fetching every message in
 * every conversation (listConversationMessages below) would be wasteful.
 * Confirmed live: `?limit=1` with no `order` param already returns the
 * newest message first, matching listConversations' own default ordering.
 */
export async function getLastMessage(cfg, conversationId) {
  const r = await call(cfg, "GET", `/conversations/${conversationId}/messages?limit=1`);
  return r.data?.[0] ?? null;
}

/**
 * Every message in a conversation, following a `next` cursor if present.
 * The exact field names on each message (sender/direction, body/text,
 * created_at/timestamp) haven't been confirmed against a live response —
 * formatTranscript() below reads across the likely variants defensively;
 * check a real conversation once this is wired up and adjust if Bitrix
 * shows blanks.
 */
export async function listConversationMessages(cfg, conversationId) {
  const messages = [];
  let cursor = null;
  for (;;) {
    const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    const r = await call(cfg, "GET", `/conversations/${conversationId}/messages${qs}`);
    messages.push(...(r.data ?? []));
    cursor = r.next ?? null;
    if (!cursor) break;
  }
  return messages;
}

/**
 * Plain-text log for the Bitrix chat field. Confirmed against a real
 * conversation: messages use `direction: "out"/"in"` (not "outbound"),
 * `body` (not `text`), and `created_at` — oldest-first is NOT guaranteed,
 * so this doesn't assume an order and leaves re-sorting to the caller if
 * ever needed (today's inbox shows newest-first, which still reads fine
 * as a log).
 */
export function formatTranscript(messages) {
  return messages
    .map((m) => {
      const who = m.direction === "out" || m.sender === "business" || m.from === "business" ? "Us" : "Customer";
      const body = m.body ?? m.text ?? (m.template ? `[Template: ${m.template}]` : `[${m.type ?? "message"}]`);
      const when = m.created_at ?? m.timestamp ?? "";
      return `[${when}] ${who}: ${body}`;
    })
    .join("\n");
}
