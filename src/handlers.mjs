import { getTemplates, findAutomationTemplate, sendAutomatedTemplate, listConversations, listConversationMessages, formatTranscript } from "./whatsapp.mjs";
import {
  findLeadIdByPhone,
  upsertChatComment,
  upsertChatLinkComment,
  getLeadForStageCheck,
  getLeadForWelcomeCheck,
  markStageNurtured,
  markWelcomeSent,
} from "./bitrix.mjs";
import { normalizePhone } from "./phone.mjs";

const phoneLocks = new Map();

export async function withPhoneLock(code, phone, fn) {
  const key = `${code.toUpperCase()}:${normalizePhone(phone)}`;
  const next = (phoneLocks.get(key) ?? Promise.resolve()).then(fn, fn);
  phoneLocks.set(key, next);
  try {
    return await next;
  } finally {
    if (phoneLocks.get(key) === next) phoneLocks.delete(key);
  }
}

const pendingMarkers = new Map();

async function flushMarker(key) {
  const write = pendingMarkers.get(key);
  if (!write) return;
  await write();
  pendingMarkers.delete(key);
}

async function sendAndMark(key, waCfg, phone, templateName, name, write) {
  const template = findAutomationTemplate(await getTemplates(waCfg), templateName);
  await sendAutomatedTemplate(waCfg, { phone, template, name });
  pendingMarkers.set(key, write);
  await flushMarker(key);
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
  let id = conversationId;
  try {
    id ??= (await listConversations(waCfg, { phone }))[0]?.id;
    if (!id) return;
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

/** WhatsApp owns lead creation. A message can arrive before its lead exists. */
export async function syncMessageHistory(waCfg, bxCfg, evt) {
  const phone = normalizePhone(evt.data?.contact?.phone ?? evt.data?.to);
  if (!phone) return;

  await withPhoneLock(bxCfg.code, phone, async () => {
    const leadId = await findLeadIdByPhone(bxCfg, phone);
    if (leadId) await refreshChatComment(waCfg, bxCfg, leadId, phone, evt.data?.conversation_id);
  });
}

/** The Bitrix lead-add event catches up a conversation that arrived before the lead. */
export async function handleLeadCreated(waCfg, bxCfg, leadId) {
  const initial = await getLeadForWelcomeCheck(bxCfg, leadId);
  const phone = normalizePhone(initial?.phone);
  if (!phone) return;

  await withPhoneLock(bxCfg.code, phone, async () => {
    const key = `${bxCfg.code}:${leadId}:welcome`;
    await flushMarker(key);
    const lead = await getLeadForWelcomeCheck(bxCfg, leadId);
    if (!lead || normalizePhone(lead.phone) !== phone) return;
    if (bxCfg.welcomeTemplate && !lead.welcomed) {
      await sendAndMark(key, waCfg, phone, bxCfg.welcomeTemplate, lead.name, () => markWelcomeSent(bxCfg, leadId));
    }
    await refreshChatComment(waCfg, bxCfg, leadId, phone);
  });
}

export async function handleLeadStageChange(waCfg, bxCfg, leadId) {
  if (!Object.keys(bxCfg.stageTemplates).length) return;
  const initial = await getLeadForStageCheck(bxCfg, leadId);
  const phone = normalizePhone(initial?.phone);
  if (!phone) return;
  await withPhoneLock(bxCfg.code, phone, async () => {
    const key = `${bxCfg.code}:${leadId}:stage`;
    await flushMarker(key);
    const lead = await getLeadForStageCheck(bxCfg, leadId);
    if (!lead || normalizePhone(lead.phone) !== phone) return;
    const { statusId, lastNurturedStage, name } = lead;
    const template = bxCfg.stageTemplates[statusId];
    if (!template || statusId === lastNurturedStage) return;
    await sendAndMark(key, waCfg, phone, template, name, () => markStageNurtured(bxCfg, leadId, statusId));
  });
}
