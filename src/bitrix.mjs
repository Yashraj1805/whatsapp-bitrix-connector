/**
 * Minimal client for a Bitrix24 inbound webhook. One-way push into
 * Bitrix, matched purely by phone number — Bitrix is the system of record
 * for this connector.
 */

export function bitrixConfig(companyCode) {
  const code = companyCode.toUpperCase();
  const webhookUrl = process.env[`BITRIX_WEBHOOK_URL_${code}`];
  const chatField = process.env[`BITRIX_CHAT_FIELD_${code}`];
  if (!webhookUrl || !chatField) return null;
  return {
    webhookUrl: webhookUrl.replace(/\/?$/, "/"),
    chatField,
    welcomeTemplate: process.env[`BITRIX_WELCOME_TEMPLATE_${code}`] || null,
    leadSourceId: process.env[`BITRIX_LEAD_SOURCE_${code}`] || null,
  };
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

export async function updateLeadChatField(cfg, leadId, transcript) {
  await call(cfg, "crm.lead.update", { id: leadId, fields: { [cfg.chatField]: transcript } });
}
