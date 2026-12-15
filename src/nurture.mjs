import {
  whatsAppConfig, listConversations, listConversationMessages, getTemplates,
  findAutomationTemplate, sendAutomatedTemplate,
} from "./whatsapp.mjs";
import { bitrixConfig, findLeadIdByPhone, getLeadForStageCheck } from "./bitrix.mjs";
import { withPhoneLock } from "./handlers.mjs";
import { normalizePhone } from "./phone.mjs";
import { splitTemplateText } from "../public/admin/template-format.mjs";

const hour = 3_600_000;
const recentSends = new Map();

function matchesTemplate(message, template) {
  if (!template || message.status === "failed") return false;
  const name = message.template_name ?? message.template?.name ?? message.template;
  if (typeof name === "string") return name === template.name;
  if (message.type !== "template" || !template.bodyText?.trim()) return false;
  const parts = splitTemplateText(template.bodyText.trim().replace(/\s+/g, " "));
  const pattern = parts.map((part) => part.key ? ".+?" : part.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("");
  return new RegExp("^" + pattern + "$").test((message.body ?? message.text ?? "").trim().replace(/\s+/g, " "));
}

const timeOf = (message) => new Date(message.created_at ?? message.timestamp).getTime();

function followUp(messages, sequence, cutoff, enteredAt) {
  const [latest] = messages;
  if (latest?.direction !== "out" || latest.status === "failed") return null;
  const now = Date.now();
  const latestAge = (now - timeOf(latest)) / hour;
  if (!Number.isFinite(latestAge) || latestAge < 0 || latestAge > cutoff) return null;

  let nudgeAt = null;
  for (const message of messages) {
    if (message.direction !== "out" || timeOf(message) < enteredAt) break;
    if (matchesTemplate(message, sequence.final)) return null;
    if (nudgeAt === null && matchesTemplate(message, sequence.nudge)) nudgeAt = timeOf(message);
  }
  if (sequence.nudge && nudgeAt === null) {
    return latestAge >= sequence.nudgeHours ? { template: sequence.nudge, kind: "nudged" } : null;
  }
  const finalAge = (now - Math.max(nudgeAt ?? timeOf(latest), enteredAt)) / hour;
  return sequence.final && finalAge >= sequence.finalHours ? { template: sequence.final, kind: "finaled" } : null;
}

export async function runNurture(code, { send = true, phoneFilter = null, limit = Infinity, log = console.log } = {}) {
  code = code.toUpperCase();
  const waCfg = whatsAppConfig(code);
  const bxCfg = bitrixConfig(code);
  if (!waCfg || !bxCfg) throw new Error("Company " + code + " is missing WhatsApp or Bitrix credentials.");
  const configuredStages = Object.keys(bxCfg.stageNurture);
  const summary = { code, configuredStages, nudged: 0, finaled: 0, skipped: 0, errors: 0 };
  if (!configuredStages.length) return { ...summary, skippedReason: "No sequences configured" };
  const cutoff = Number(process.env["NURTURE_STALE_CUTOFF_HOURS_" + code] ?? 168);
  if (!Number.isFinite(cutoff) || cutoff <= 0) throw new Error("Set a positive stale cutoff for " + code);

  const templates = await getTemplates(waCfg);
  const stages = new Map();
  for (const [status, sequence] of Object.entries(bxCfg.stageNurture)) {
    const nudge = findAutomationTemplate(templates, sequence.nudgeTemplate);
    const final = findAutomationTemplate(templates, sequence.finalTemplate);
    if ((sequence.nudgeTemplate && !nudge) || (sequence.finalTemplate && !final)) {
      summary.errors++;
      console.error("Skipping stage " + status + ". Its templates are unavailable or need manual variables.");
      continue;
    }
    stages.set(status, { ...sequence, nudge, final });
  }
  for (const [key, recent] of recentSends) {
    if (recent.until <= Date.now()) recentSends.delete(key);
  }

  let conversations = await listConversations(waCfg, { all: true });
  if (phoneFilter) {
    const target = normalizePhone(phoneFilter);
    if (!target) throw new Error("Enter a valid phone filter.");
    conversations = conversations.filter((conversation) => normalizePhone(conversation.phone) === target);
  }
  conversations = conversations.slice(0, limit);
  log("Checking " + conversations.length + " conversations for " + code + (send ? "." : " (dry run)."));

  for (const conversation of conversations) {
    const phone = normalizePhone(conversation.phone);
    if (!phone) {
      summary.skipped++;
      continue;
    }
    try {
      const outcome = await withPhoneLock(code, phone, async () => {
        const leadId = await findLeadIdByPhone(bxCfg, phone);
        if (!leadId) return "skipped";
        const lead = await getLeadForStageCheck(bxCfg, leadId);
        const sequence = stages.get(lead?.statusId);
        if (!sequence || lead.semanticId !== "P") return "skipped";

        const messages = await listConversationMessages(waCfg, conversation.id);
        const enteredAt = Date.parse(lead.movedAt) || 0;
        const action = followUp(messages, sequence, cutoff, enteredAt);
        if (!action) return "skipped";

        const [latest] = messages;
        const key = JSON.stringify([code, conversation.id]);
        const anchor = JSON.stringify([leadId, lead.statusId, enteredAt, latest.id, timeOf(latest), latest.body, action.template.name]);
        if (recentSends.get(key)?.anchor === anchor) return "skipped";
        if (send) {
          const current = await getLeadForStageCheck(bxCfg, leadId);
          if (current?.semanticId !== "P" || current.statusId !== lead.statusId || current.movedAt !== lead.movedAt) return "skipped";
          await sendAutomatedTemplate(waCfg, { phone, template: action.template, name: current.name });
          recentSends.set(key, { anchor, until: Date.now() + cutoff * hour });
        }
        return action.kind;
      });
      summary[outcome]++;
    } catch (error) {
      summary.errors++;
      console.error("Follow-up failed for conversation " + conversation.id, error.message);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  log("Done (" + code + "). " + summary.nudged + " nudged, " + summary.finaled + " final, " +
    summary.skipped + " skipped, " + summary.errors + " errors.");
  return summary;
}
