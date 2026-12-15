// Copies WhatsApp transcripts to existing open Bitrix leads by phone.
// The backfill only reads leads and writes timeline comments.
//
//   node --env-file=.env scripts/backfill.mjs --company=HH --limit=50
//   node --env-file=.env scripts/backfill.mjs --company=HH --all --yes

import { whatsAppConfig, listConversations, listConversationMessages, formatTranscript } from "../src/whatsapp.mjs";
import { bitrixConfig, findLeadIdByPhone, upsertChatComment } from "../src/bitrix.mjs";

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

if (!ALL && (!Number.isSafeInteger(LIMIT) || LIMIT <= 0)) {
  console.error("Pass a positive integer for --limit.");
  process.exit(1);
}

const waCfg = whatsAppConfig(CODE);
if (!waCfg) {
  console.error(`Set WHATSAPP_API_BASE_URL and WHATSAPP_API_KEY_${CODE} in .env.`);
  process.exit(1);
}
const bxCfg = bitrixConfig(CODE);
if (!bxCfg) {
  console.error(`Set BITRIX_WEBHOOK_URL_${CODE} in .env.`);
  process.exit(1);
}

async function main() {
  console.log(`Fetching ${ALL ? "all" : LIMIT} conversations for ${CODE} from the WhatsApp platform...`);
  const conversations = (await listConversations(waCfg, { all: true })).slice(0, LIMIT);
  console.log(`Got ${conversations.length} conversations.`);

  let synced = 0;
  let skippedNoLead = 0;
  let skippedNoPhone = 0;
  const errors = [];

  for (let i = 0; i < conversations.length; i++) {
    const convo = conversations[i];
    const phone = convo.phone;
    if (!phone) {
      skippedNoPhone++;
      continue;
    }
    try {
      const leadId = await findLeadIdByPhone(bxCfg, phone);
      if (leadId) {
        const messages = await listConversationMessages(waCfg, convo.id);
        await upsertChatComment(bxCfg, leadId, formatTranscript(messages));
        synced++;
      } else {
        skippedNoLead++;
      }
    } catch (e) {
      errors.push({ conversation: convo.id, error: e.message });
    }
    if ((i + 1) % 50 === 0) {
      console.log(`  ...${i + 1}/${conversations.length} done (${synced} transcripts synced, ${skippedNoLead} with no open lead, ${errors.length} errors)`);
    }
    await new Promise((r) => setTimeout(r, 150)); // stay well under Bitrix's rate limit
  }

  console.log(
    `\nDone. ${synced} transcripts synced, ${skippedNoLead} skipped with no open lead, ${skippedNoPhone} conversations with no phone, ${errors.length} errors.`
  );
  if (errors.length) {
    console.log("First few errors:", errors.slice(0, 5));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
