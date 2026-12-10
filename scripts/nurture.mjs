// Time-based WhatsApp follow-up, scoped to the lead's current Bitrix stage:
// each STATUS_ID in BITRIX_STAGE_NURTURE_<CODE> has its own nudge/final
// template and timing. A conversation only gets nudged/finaled for stage S
// while the lead's STATUS_ID in Bitrix is still S right now — if it moved
// to a different stage (or back to one with no sequence configured) since
// our last outbound message, this leaves it alone. Within a stage, it never
// touches a conversation where the customer has the last word — only ever
// nudges/finals one we're waiting on.
//
// Run on a schedule (cron / Railway scheduled job) — this script makes one
// pass and exits.
//
//   node --env-file=.env scripts/nurture.mjs --company=ACR            # dry run
//   node --env-file=.env scripts/nurture.mjs --company=ACR --send     # really sends

import { whatsAppConfig, listConversations, listConversationMessages, sendTemplate } from "../src/whatsapp.mjs";
import { bitrixConfig, findLeadIdByPhone, getLeadForStageCheck } from "../src/bitrix.mjs";

const args = process.argv.slice(2);
const CODE = (args.find((a) => a.startsWith("--company="))?.split("=")[1] || "").toUpperCase();
const SEND = args.includes("--send");
const LIMIT = Number(args.find((a) => a.startsWith("--limit="))?.split("=")[1] ?? Infinity);
// Restrict to one contact while testing — e.g. --phone=+916387805151.
const PHONE_FILTER = args.find((a) => a.startsWith("--phone="))?.split("=")[1]?.replace(/^\+/, "") || null;

if (!["GT", "HH", "ACR"].includes(CODE)) {
  console.error("Pass --company=GT|HH|ACR");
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

const stageNurture = bxCfg.stageNurture;
const configuredStages = Object.keys(stageNurture);
if (configuredStages.length === 0) {
  console.error(`Set BITRIX_STAGE_NURTURE_${CODE} in .env — nothing configured, nothing to do.`);
  process.exit(1);
}

// Confirmed necessary against real data: without this, a first run nudges
// every long-dead conversation in the account's whole history (some
// untouched for 70+ days), not just recently-gone-quiet leads. Anything
// older than this is treated as a dead lead, not a nurture candidate.
const staleCutoffHours = Number(process.env[`NURTURE_STALE_CUTOFF_HOURS_${CODE}`] ?? 168);

async function fetchAllTemplateBodies() {
  const r = await fetch(`${waCfg.baseUrl}/templates`, { headers: { Authorization: `Bearer ${waCfg.apiKey}` } });
  const j = await r.json();
  return new Map((j.data ?? []).map((t) => [t.name, t.body_text]));
}

/** The longest non-variable chunk of a template body — stable regardless of what {{1}} etc. get filled with. */
function stableSubstring(bodyText) {
  const parts = (bodyText || "")
    .split(/\{\{\d+\}\}/)
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.sort((a, b) => b.length - a.length)[0] ?? (bodyText || "").trim();
}

function wasSent(messageBody, templateBodyText) {
  if (!templateBodyText) return false;
  const sub = stableSubstring(templateBodyText);
  return sub.length > 0 && (messageBody || "").includes(sub);
}

const templateBodies = await fetchAllTemplateBodies();
for (const [statusId, cfg] of Object.entries(stageNurture)) {
  for (const name of [cfg.nudgeTemplate, cfg.finalTemplate]) {
    if (name && !templateBodies.has(name)) throw new Error(`Template "${name}" (stage ${statusId}) not found on the platform`);
  }
}

console.log(
  `Nurture run for ${CODE}: stages=[${configuredStages.join(", ")}], ignoring anything stale beyond ${staleCutoffHours}h. ${
    SEND ? "SENDING real messages." : "DRY RUN — pass --send to actually send."
  }`
);

let conversations = await listConversations(waCfg, { all: true });
if (PHONE_FILTER) conversations = conversations.filter((c) => (c.phone ?? "").replace(/^\+/, "") === PHONE_FILTER);
conversations = conversations.slice(0, LIMIT);
console.log(`Scanning ${conversations.length} conversation(s)${PHONE_FILTER ? ` matching --phone=${PHONE_FILTER}` : ""}...`);

let nudged = 0;
let finaled = 0;
let skipped = 0;
let errors = 0;

for (const convo of conversations) {
  const phone = convo.phone;
  const who = convo.contact_name ?? phone ?? convo.id;
  if (!phone) {
    skipped++;
    continue;
  }
  try {
    const leadId = await findLeadIdByPhone(bxCfg, phone);
    if (!leadId) {
      skipped++; // no Bitrix lead for this contact — nothing to scope the sequence to
      continue;
    }
    const lead = await getLeadForStageCheck(bxCfg, leadId);
    if (!lead) {
      skipped++; // lead deleted/converted since
      continue;
    }
    const stageCfg = stageNurture[lead.statusId];
    if (!stageCfg) {
      skipped++; // lead's current stage has no sequence configured (or not approved yet)
      continue;
    }
    const { nudgeTemplate, nudgeHours, finalTemplate, finalHours } = stageCfg;

    const messages = await listConversationMessages(waCfg, convo.id);
    const last = messages[0]; // newest-first, confirmed against real data
    if (!last || last.direction !== "out") {
      skipped++; // customer has the last word, or no history — nothing to chase
      continue;
    }
    const ageHours = (Date.now() - new Date(last.created_at ?? last.timestamp).getTime()) / 3_600_000;

    if (ageHours > staleCutoffHours) {
      skipped++; // dead lead, not a nurture candidate — don't resurrect it
      continue;
    }

    if (finalTemplate && wasSent(last.body, templateBodies.get(finalTemplate))) {
      skipped++; // sequence already exhausted for this stage
      continue;
    }

    if (nudgeTemplate && wasSent(last.body, templateBodies.get(nudgeTemplate))) {
      if (finalTemplate && ageHours >= finalHours) {
        console.log(`${who}: [${lead.statusId}] nudged ${ageHours.toFixed(1)}h ago, still no reply -> FINAL`);
        if (SEND) await sendTemplate(waCfg, { to: phone, template: finalTemplate, variables: { 1: lead.name || "there" } });
        finaled++;
      } else {
        skipped++;
      }
      continue;
    }

    if (nudgeTemplate && ageHours >= nudgeHours) {
      console.log(`${who}: [${lead.statusId}] last outbound ${ageHours.toFixed(1)}h ago, no reply -> NUDGE`);
      if (SEND) await sendTemplate(waCfg, { to: phone, template: nudgeTemplate, variables: { 1: lead.name || "there" } });
      nudged++;
    } else {
      skipped++;
    }
  } catch (e) {
    errors++;
    console.error(`  error on ${who}:`, e.message);
  }
  await new Promise((r) => setTimeout(r, 150)); // stay well under the platform's rate limit
}

console.log(`\nDone. ${nudged} nudged, ${finaled} final, ${skipped} skipped, ${errors} errors.${SEND ? "" : " (dry run — nothing actually sent)"}`);
