/**
 * Client for TSG's own WhatsApp platform (whatsapp.thesachdevgroup.com).
 * Base URL: https://whatsapp.thesachdevgroup.com/v1, auth: `Authorization: Bearer <key>`.
 */

export function whatsAppConfig(companyCode) {
  const code = companyCode.toUpperCase();
  const baseUrl = process.env.WHATSAPP_API_BASE_URL;
  const apiKey = process.env[`WHATSAPP_API_KEY_${code}`];
  if (!baseUrl || !apiKey) return null;
  return { baseUrl, apiKey, webhookSecret: process.env[`WHATSAPP_WEBHOOK_SECRET_${code}`] || null };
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

export async function getContactByPhone(cfg, phone) {
  const r = await call(cfg, "GET", `/contacts?phone=${encodeURIComponent(phone.replace(/^\+/, ""))}`);
  return r.data?.[0] ?? null;
}

export async function listConversations(cfg, { phone } = {}) {
  const qs = phone ? `?phone=${encodeURIComponent(phone.replace(/^\+/, ""))}` : "";
  const r = await call(cfg, "GET", `/conversations${qs}`);
  return r.data ?? [];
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

/** Plain-text log for the Bitrix chat field — see the caveat on listConversationMessages above. */
export function formatTranscript(messages) {
  return messages
    .map((m) => {
      const who = m.direction === "outbound" || m.sender === "business" || m.from === "business" ? "Us" : "Customer";
      const body = m.body ?? m.text ?? (m.template ? `[Template: ${m.template}]` : `[${m.type ?? "message"}]`);
      const when = m.created_at ?? m.timestamp ?? "";
      return `[${when}] ${who}: ${body}`;
    })
    .join("\n");
}
