// Time-based WhatsApp follow-up, scoped to the lead's current Bitrix stage:
// each STATUS_ID in BITRIX_STAGE_NURTURE_<CODE> has its own nudge/final
// template and timing. A conversation only gets nudged/finaled for stage S
// while the lead's STATUS_ID in Bitrix is still S right now — if it moved
// to a different stage (or back to one with no sequence configured) since
// our last outbound message, this leaves it alone. Within a stage, it never
// touches a conversation where the customer has the last word — only ever
// nudges/finals one we're waiting on.
//
// Shared by scripts/nurture.mjs (manual CLI run) and server.mjs (automatic
// scheduled run) so both go through the exact same logic.

import { whatsAppConfig, listConversations, listConversationMessages, sendTemplate, listTemplates } from "./whatsapp.mjs";
import { bitrixConfig, findLeadIdByPhone, getLeadForStageCheck } from "./bitrix.mjs";
import { withPhoneLock } from "./handlers.mjs";

async function fetchAllTemplateBodies(waCfg) {
  const templates = await listTemplates(waCfg);
  return new Map(templates.map((t) => [t.name, t.body_text]));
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

/**
 * Runs one nurture pass for a company. `send: false` makes it a dry run
 * (logs what it would do, sends nothing). Returns a summary; never throws
 * for per-conversation problems — those are counted in `errors` instead, so
 * one bad lead can't abort the whole pass.
 */
export async function runNurture(code, { send = true, phoneFilter = null, limit = Infinity, log = console.log } = {}) {
  const waCfg = whatsAppConfig(code);
  const bxCfg = bitrixConfig(code);
  if (!waCfg || !bxCfg) throw new Error(`Company ${code} isn't configured (WhatsApp/Bitrix env vars missing)`);

  const stageNurture = bxCfg.stageNurture;
  const configuredStages = Object.keys(stageNurture);
  if (configuredStages.length === 0) {
    return { code, configuredStages, nudged: 0, finaled: 0, skipped: 0, errors: 0, skippedReason: "nothing configured" };
  }

  // Confirmed necessary against real data: without this, a first run nudges
  // every long-dead conversation in the account's whole history (some
  // untouched for 70+ days), not just recently-gone-quiet leads. Anything
  // older than this is treated as a dead lead, not a nurture candidate.
  const staleCutoffHours = Number(process.env[`NURTURE_STALE_CUTOFF_HOURS_${code}`] ?? 168);

  const templateBodies = await fetchAllTemplateBodies(waCfg);
  for (const [statusId, cfg] of Object.entries(stageNurture)) {
    for (const name of [cfg.nudgeTemplate, cfg.finalTemplate]) {
      if (name && !templateBodies.has(name)) throw new Error(`Template "${name}" (stage ${statusId}) not found on the platform`);
    }
  }

  log(
    `Nurture run for ${code}: stages=[${configuredStages.join(", ")}], ignoring anything stale beyond ${staleCutoffHours}h. ${
      send ? "SENDING real messages." : "DRY RUN — nothing actually sent."
    }`
  );

  let conversations = await listConversations(waCfg, { all: true });
  if (phoneFilter) conversations = conversations.filter((c) => (c.phone ?? "").replace(/^\+/, "") === phoneFilter);
  conversations = conversations.slice(0, limit);
  log(`Scanning ${conversations.length} conversation(s)${phoneFilter ? ` matching --phone=${phoneFilter}` : ""}...`);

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

      const normalizedPhone = normalizeDigits(phone);

      if (nudgeTemplate && wasSent(last.body, templateBodies.get(nudgeTemplate))) {
        if (finalTemplate && ageHours >= finalHours) {
          log(`${who}: [${lead.statusId}] nudged ${ageHours.toFixed(1)}h ago, still no reply -> FINAL`);
          if (send) {
            await withPhoneLock(normalizedPhone, () =>
              sendTemplate(waCfg, { to: phone, template: finalTemplate, variables: { 1: lead.name || "there" } })
            );
          }
          finaled++;
        } else {
          skipped++;
        }
        continue;
      }

      if (nudgeTemplate && ageHours >= nudgeHours) {
        log(`${who}: [${lead.statusId}] last outbound ${ageHours.toFixed(1)}h ago, no reply -> NUDGE`);
        if (send) {
          await withPhoneLock(normalizedPhone, () =>
            sendTemplate(waCfg, { to: phone, template: nudgeTemplate, variables: { 1: lead.name || "there" } })
          );
        }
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

  log(`Done (${code}). ${nudged} nudged, ${finaled} final, ${skipped} skipped, ${errors} errors.${send ? "" : " (dry run)"}`);
  return { code, configuredStages, nudged, finaled, skipped, errors };
}

function normalizeDigits(phone) {
  return (phone ?? "").replace(/^\+/, "");
}
