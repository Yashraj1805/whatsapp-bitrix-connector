import { sendTemplate, listConversations, listConversationMessages, formatTranscript } from "./whatsapp.mjs";
import {
  findLeadIdByPhone,
  createLead,
  upsertChatComment,
  upsertChatLinkComment,
  getLeadForStageCheck,
  markStageNurtured,
  getLeadForWelcomeCheck,
  markWelcomeSent,
} from "./bitrix.mjs";
import { normalizePhone } from "./phone.mjs";

async function findOrCreateLead(bxCfg, phone, name) {
  const existing = await findLeadIdByPhone(bxCfg, phone);
  if (existing) return { leadId: existing, created: false };
  const leadId = await createLead(bxCfg, { name, phone });
  return { leadId, created: true };
}

/**
 * Confirmed live: a contact's first few messages can arrive as several
 * concurrent webhook deliveries (real rapid-fire messages, or the
 * platform's own retries). Without this, each one's findOrCreateLead can
 * independently see "no lead yet" before any of the others have finished
 * creating one, so a real customer got the welcome template 3 times and
 * the lead got 2 competing chat comments. Serializing everything for a
 * given phone — not just the lead lookup — fixes both: later deliveries
 * for the same phone simply wait their turn.
 */
const phoneLocks = new Map();
export function withPhoneLock(phone, fn) {
  const next = (phoneLocks.get(phone) ?? Promise.resolve()).then(fn, fn);
  phoneLocks.set(phone, next);
  next.finally(() => {
    if (phoneLocks.get(phone) === next) phoneLocks.delete(phone);
  });
  return next;
}

/**
 * Confirmed live against a real contact: the `conversation_id` on a
 * message.received webhook can persistently 404 on GET .../messages —
 * not a brief propagation lag, but a platform-side ID that never
 * resolves for that contact's new messages. A short retry covers a true
 * propagation delay; if it still 404s, fall back to the conversation
 * GET /conversations?phone= actually returns for this contact instead of
 * giving up on the sync.
 */
async function fetchMessagesWithRetry(waCfg, id, { attempts = 3, delayMs = 1500 } = {}) {
  for (let i = 0; i < attempts; i++) {
    try {
      return await listConversationMessages(waCfg, id);
    } catch (err) {
      if (i === attempts - 1 || !/not found/i.test(err.message)) throw err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

/** Absolute link to this lead's chat in our own admin UI (see public/admin/chat.html) — blank when PUBLIC_BASE_URL isn't set, so the comment just has no link line yet. */
function chatUrlFor(bxCfg, leadId) {
  const base = process.env.PUBLIC_BASE_URL;
  if (!base) return null;
  return `${base.replace(/\/$/, "")}/admin/chat?company=${bxCfg.code}&leadId=${leadId}`;
}

async function refreshChatComment(waCfg, bxCfg, leadId, phone, conversationId) {
  let id = conversationId ?? (await listConversations(waCfg, { phone }))[0]?.id;
  if (!id) return; // nothing to fetch without a conversation
  try {
    let messages;
    try {
      messages = await fetchMessagesWithRetry(waCfg, id);
    } catch (err) {
      if (!/not found/i.test(err.message) || !conversationId) throw err;
      const fallbackId = (await listConversations(waCfg, { phone }))[0]?.id;
      if (!fallbackId || fallbackId === id) throw err;
      id = fallbackId;
      messages = await listConversationMessages(waCfg, id);
    }
    await upsertChatComment(bxCfg, leadId, formatTranscript(messages));
    await upsertChatLinkComment(bxCfg, leadId, chatUrlFor(bxCfg, leadId));
  } catch (err) {
    // The lead itself is already created/matched by this point, which is
    // the critical part — a missed chat-field refresh will catch up on the
    // next message (or a backfill run), so don't fail the whole webhook.
    console.warn(`chat comment refresh failed for lead ${leadId}, conversation ${id}:`, err.message);
  }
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

  await withPhoneLock(phone, async () => {
    const { leadId, created } = await findOrCreateLead(bxCfg, phone, contact?.name ?? null);
    if (created) {
      if (bxCfg.welcomeTemplate) {
        // acr_new_entry's body has a {{1}} for the customer's name — without
        // this, the platform was sending the literal placeholder unfilled.
        await sendTemplate(waCfg, { to: phone, template: bxCfg.welcomeTemplate, variables: { 1: contact?.name || "there" } });
        // Marked here, inside the same phone lock that created the lead, so
        // the ONCRMLEADADD webhook Bitrix fires for this same lead (handled
        // by handleLeadCreated, under its own lock) sees it already sent.
        await markWelcomeSent(bxCfg, leadId);
      } else {
        console.warn(`lead ${leadId} created with no welcome template configured for this company`);
      }
    }

    await refreshChatComment(waCfg, bxCfg, leadId, phone, evt.data.conversation_id);
  });
}

/**
 * An outbound message was sent (platform's own chatbot/operator, or a
 * template send) — refresh the chat field only, for every outbound send
 * regardless of who/what sent it.
 */
export async function handleMessageSent(waCfg, bxCfg, evt) {
  const phone = normalizePhone(evt.data.contact?.phone ?? evt.data.to);
  if (!phone) return;

  await withPhoneLock(phone, async () => {
    const { leadId } = await findOrCreateLead(bxCfg, phone, evt.data.contact?.name ?? null);
    await refreshChatComment(waCfg, bxCfg, leadId, phone, evt.data.conversation_id);
  });
}

/**
 * A Bitrix lead was created — by ANY means, not just a WhatsApp message
 * (a CRE typing one in manually, a web form, an import). Sends the same
 * entry/welcome template the WhatsApp-message flow sends, so every new lead
 * gets the WhatsApp conversation started regardless of where it came from.
 *
 * Every lead this connector itself creates (from handleMessageReceived)
 * also fires this same ONCRMLEADADD event right back at us — the
 * UF_CRM_WA_WELCOMED check (re-read inside the phone lock, after the
 * initial lookup used only to learn the phone) is what stops that from
 * being a second, duplicate send.
 */
export async function handleLeadCreated(waCfg, bxCfg, leadId) {
  if (!bxCfg.welcomeTemplate) return;
  const initial = await getLeadForWelcomeCheck(bxCfg, leadId);
  if (!initial) return; // gone already

  const phone = normalizePhone(initial.phone);
  if (!phone) {
    console.warn(`lead ${leadId} created with no usable phone — skipping entry template`);
    return;
  }

  await withPhoneLock(phone, async () => {
    const lead = await getLeadForWelcomeCheck(bxCfg, leadId);
    if (!lead || lead.welcomed) return;

    await sendTemplate(waCfg, { to: phone, template: bxCfg.welcomeTemplate, variables: { 1: lead.name || "there" } });
    await markWelcomeSent(bxCfg, leadId);
  });
}

/**
 * A Bitrix lead was updated — act only if its pipeline STATUS_ID is both
 * one we have a template mapped for and different from the stage we last
 * sent a template for (tracked on the lead itself, since this connector
 * keeps no database of its own). Every other update (a remark edited, a
 * field filled in) is a no-op. Note this also fires from our own
 * markStageNurtured() write below — that's expected and self-limiting: the
 * next delivery sees lastNurturedStage already equal to statusId and stops.
 */
export async function handleLeadStageChange(waCfg, bxCfg, leadId) {
  const lead = await getLeadForStageCheck(bxCfg, leadId);
  if (!lead) return; // deleted or converted since the event fired — nothing to do
  const { statusId, lastNurturedStage, phone: rawPhone, name } = lead;
  const template = bxCfg.stageTemplates[statusId];
  if (!template || statusId === lastNurturedStage) return;

  const phone = normalizePhone(rawPhone);
  if (!phone) {
    console.warn(`lead ${leadId} moved to stage ${statusId} but has no usable phone — skipping template`);
    return;
  }

  await sendTemplate(waCfg, { to: phone, template, variables: { 1: name || "there" } });
  await markStageNurtured(bxCfg, leadId, statusId);
}
