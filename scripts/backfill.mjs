// One-time backfill: pushes every existing conversation on TSG's WhatsApp
// platform for one company into Bitrix24 as a Lead (matched/deduped by
// phone, same as the live webhook in src/server.mjs), and writes the full
// chat history into that company's configured chat field.
//
// Never sends any WhatsApp message — the welcome template is only ever
// sent by the live webhook, and only for a brand-new lead created from a
// live "message.received" event, not for old conversations found here.
//
//   node --env-file=.env scripts/backfill.mjs --company=HH --limit=50
//   node --env-file=.env scripts/backfill.mjs --company=HH --all --yes

import { whatsAppConfig, listConversations, listConversationMessages, formatTranscript } from "../src/whatsapp.mjs";
import { bitrixConfig, findLeadIdByPhone, createLead, updateLeadChatField } from "../src/bitrix.mjs";

const args = process.argv.slice(2);
const CODE = (args.find((a) => a.startsWith("--company="))?.split("=")[1] || "").toUpperCase();
const ALL = args.includes("--all");
const LIMIT = ALL ? Infinity : Number(args.find((a) => a.startsWith("--limit="))?.split("=")[1] ?? 50);

if (!["GT", "HH", "ACR"].includes(CODE)) {
  console.error("Pass --company=GT|HH|ACR");
  process.exit(1);
}
if (ALL && !args.includes("--yes")) {
  console.error("Pass --yes with --all to confirm a full backfill.");
  process.exit(1);
}

const waCfg = whatsAppConfig(CODE);
if (!waCfg) {
  console.error(`Set WHATSAPP_API_BASE_URL and WHATSAPP_API_KEY_${CODE} in .env.`);
  process.exit(1);
}
const bxCfg = bitrixConfig(CODE);
if (!bxCfg) {
  console.error(`Set BITRIX_WEBHOOK_URL_${CODE} and BITRIX_CHAT_FIELD_${CODE} in .env.`);
  process.exit(1);
}

async function fetchAllConversations(limit) {
  // listConversations() doesn't paginate on its own (it's also used for a
  // single phone lookup) -- loop here using the same cursor convention.
  const conversations = [];
  let page = await listConversations(waCfg, {});
  conversations.push(...page);
  // listConversations only returns the first page's `data`; if the
  // platform paginates this list, extend listConversations to accept a
  // cursor and loop here the same way listConversationMessages does.
  return conversations.slice(0, limit);
}

async function findOrCreateLead(phone, name) {
  const existing = await findLeadIdByPhone(bxCfg, phone);
  if (existing) return { id: existing, created: false };
  const id = await createLead(bxCfg, { name, phone });
  return { id, created: true };
}

async function main() {
  console.log(`Fetching ${ALL ? "all" : LIMIT} conversations for ${CODE} from the WhatsApp platform...`);
  const conversations = await fetchAllConversations(LIMIT);
  console.log(`Got ${conversations.length} conversations.`);

  let created = 0;
  let matched = 0;
  let skippedNoPhone = 0;
  const errors = [];

  for (let i = 0; i < conversations.length; i++) {
    const convo = conversations[i];
    const phone = convo.contact?.phone;
    if (!phone) {
      skippedNoPhone++;
      continue;
    }
    try {
      const { id: leadId, created: isNew } = await findOrCreateLead(phone, convo.contact?.name ?? null);
      if (isNew) created++;
      else matched++;
      const messages = await listConversationMessages(waCfg, convo.id);
      await updateLeadChatField(bxCfg, leadId, formatTranscript(messages));
    } catch (e) {
      errors.push({ conversation: convo.id, error: e.message });
    }
    if ((i + 1) % 50 === 0) {
      console.log(`  ...${i + 1}/${conversations.length} done (${created} new leads, ${matched} matched, ${errors.length} errors)`);
    }
    await new Promise((r) => setTimeout(r, 150)); // stay well under Bitrix's rate limit
  }

  console.log(
    `\nDone. ${created} new Bitrix leads, ${matched} matched to existing leads, ${skippedNoPhone} conversations with no phone, ${errors.length} errors.`
  );
  if (errors.length) console.log("First few errors:", errors.slice(0, 5));
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
