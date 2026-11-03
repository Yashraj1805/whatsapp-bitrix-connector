import { sendTemplate, listConversations, listConversationMessages, formatTranscript } from "./whatsapp.mjs";
import { findLeadIdByPhone, createLead, updateLeadChatField } from "./bitrix.mjs";
import { normalizePhone } from "./phone.mjs";

async function findOrCreateLead(bxCfg, phone, name) {
  const existing = await findLeadIdByPhone(bxCfg, phone);
  if (existing) return { leadId: existing, created: false };
  const leadId = await createLead(bxCfg, { name, phone });
  return { leadId, created: true };
}

async function refreshChatField(waCfg, bxCfg, leadId, phone, conversationId) {
  const id = conversationId ?? (await listConversations(waCfg, { phone }))[0]?.id;
  if (!id) return; // nothing to fetch without a conversation
  const messages = await listConversationMessages(waCfg, id);
  await updateLeadChatField(bxCfg, leadId, formatTranscript(messages));
}

/**
 * A brand-new WhatsApp message came in: find or create the Bitrix lead for
 * this phone, send the welcome template only when the lead is brand new,
 * then overwrite the lead's chat field with the full conversation so far.
 */
export async function handleMessageReceived(waCfg, bxCfg, evt) {
  const contact = evt.data.contact;
  const phone = normalizePhone(contact?.phone);
  if (!phone) return;

  const { leadId, created } = await findOrCreateLead(bxCfg, phone, contact?.name ?? null);
  if (created) {
    if (bxCfg.welcomeTemplate) await sendTemplate(waCfg, { to: phone, template: bxCfg.welcomeTemplate });
    else console.warn(`lead ${leadId} created with no welcome template configured for this company`);
  }

  await refreshChatField(waCfg, bxCfg, leadId, phone, evt.data.conversation_id);
}

/**
 * An outbound message was sent (platform's own chatbot/operator, or a
 * template send) — refresh the chat field only, for every outbound send
 * regardless of who/what sent it.
 */
export async function handleMessageSent(waCfg, bxCfg, evt) {
  const phone = normalizePhone(evt.data.contact?.phone ?? evt.data.to);
  if (!phone) return;

  const { leadId } = await findOrCreateLead(bxCfg, phone, evt.data.contact?.name ?? null);
  await refreshChatField(waCfg, bxCfg, leadId, phone, evt.data.conversation_id);
}
