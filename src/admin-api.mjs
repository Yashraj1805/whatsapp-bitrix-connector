/**
 * Backs the admin UI (public/admin): lets a non-technical user build the
 * Bitrix-stage -> WhatsApp-template mapping visually instead of editing
 * BITRIX_STAGE_TEMPLATES_<CODE> / BITRIX_STAGE_NURTURE_<CODE> by hand.
 *
 * Every write is validated against what's actually live right now — the
 * company's real Bitrix pipeline stages and the WhatsApp platform's real,
 * APPROVED templates — so the UI can't save a typo'd template name or a
 * stage code that doesn't exist on this portal, which would otherwise only
 * surface later as a failed send in production.
 */

import { whatsAppConfig, listTemplates, listConversations, listConversationMessages, sendTemplate } from "./whatsapp.mjs";
import { bitrixConfig, listLeadStatuses, getLeadForStageCheck, bitrixOrigin } from "./bitrix.mjs";
import { writeConfigOverrides } from "./config-store.mjs";
import { withPhoneLock } from "./handlers.mjs";

function checkAuth(req) {
  const expected = process.env.ADMIN_PASSWORD;
  if (!expected) return false; // unset -> admin API refuses everything, not "open by default"
  return req.headers["x-admin-key"] === expected;
}

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

async function handleGetState(req, res, code) {
  const waCfg = whatsAppConfig(code);
  const bxCfg = bitrixConfig(code);
  if (!waCfg || !bxCfg) return json(res, 404, { error: "Company not configured" });

  const [stages, templates] = await Promise.all([listLeadStatuses(bxCfg), listTemplates(waCfg)]);
  json(res, 200, {
    stages,
    templates: templates.map((t) => ({ name: t.name, status: t.status, bodyText: t.body_text })),
    config: {
      welcomeTemplate: bxCfg.welcomeTemplate,
      stageTemplates: bxCfg.stageTemplates,
      stageNurture: bxCfg.stageNurture,
    },
  });
}

function validateTemplateName(name, approvedNames, field) {
  if (name == null || name === "") return null;
  if (!approvedNames.has(name)) throw new Error(`${field}: "${name}" isn't an APPROVED template on this workspace`);
  return name;
}

async function handlePostConfig(req, res, code) {
  const waCfg = whatsAppConfig(code);
  const bxCfg = bitrixConfig(code);
  if (!waCfg || !bxCfg) return json(res, 404, { error: "Company not configured" });

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return json(res, 400, { error: "Body must be JSON" });
  }

  const [stages, templates] = await Promise.all([listLeadStatuses(bxCfg), listTemplates(waCfg)]);
  const validStageIds = new Set(stages.map((s) => s.statusId));
  const approvedNames = new Set(templates.filter((t) => t.status === "APPROVED").map((t) => t.name));

  try {
    const welcomeTemplate = validateTemplateName(body.welcomeTemplate, approvedNames, "welcomeTemplate");

    const stageTemplates = {};
    for (const [statusId, template] of Object.entries(body.stageTemplates ?? {})) {
      if (!validStageIds.has(statusId)) throw new Error(`stageTemplates: "${statusId}" isn't a real stage on this portal`);
      const name = validateTemplateName(template, approvedNames, `stageTemplates.${statusId}`);
      if (name) stageTemplates[statusId] = name;
    }

    const stageNurture = {};
    for (const [statusId, seq] of Object.entries(body.stageNurture ?? {})) {
      if (!validStageIds.has(statusId)) throw new Error(`stageNurture: "${statusId}" isn't a real stage on this portal`);
      const nudgeTemplate = validateTemplateName(seq.nudgeTemplate, approvedNames, `stageNurture.${statusId}.nudgeTemplate`);
      const finalTemplate = validateTemplateName(seq.finalTemplate, approvedNames, `stageNurture.${statusId}.finalTemplate`);
      if (!nudgeTemplate && !finalTemplate) continue;
      const nudgeHours = Number(seq.nudgeHours ?? 6);
      const finalHours = Number(seq.finalHours ?? 24);
      if (!Number.isFinite(nudgeHours) || nudgeHours <= 0) throw new Error(`stageNurture.${statusId}.nudgeHours must be a positive number`);
      if (!Number.isFinite(finalHours) || finalHours <= 0) throw new Error(`stageNurture.${statusId}.finalHours must be a positive number`);
      stageNurture[statusId] = { nudgeTemplate, nudgeHours, finalTemplate, finalHours };
    }

    writeConfigOverrides(code, { welcomeTemplate, stageTemplates, stageNurture });
    json(res, 200, { saved: true, config: { welcomeTemplate, stageTemplates, stageNurture } });
  } catch (e) {
    json(res, 422, { error: e.message });
  }
}

/**
 * Backs public/admin/chat.html — the chat view opened from a lead's "Open
 * live chat" link in Bitrix (see chatUrlFor() in handlers.mjs). Reply here
 * is template-only for now (no confirmed endpoint yet for a free-text
 * session message on the WhatsApp platform) — same sendTemplate() the rest
 * of the connector uses, so a reply from here looks identical to one sent
 * by the nurture/stage flows.
 */
async function handleGetChat(req, res, code, leadId) {
  const waCfg = whatsAppConfig(code);
  const bxCfg = bitrixConfig(code);
  if (!waCfg || !bxCfg) return json(res, 404, { error: "Company not configured" });

  const [lead, stages, templates] = await Promise.all([getLeadForStageCheck(bxCfg, leadId), listLeadStatuses(bxCfg), listTemplates(waCfg)]);
  if (!lead) return json(res, 404, { error: "Lead not found (deleted or converted?)" });

  const stageName = stages.find((s) => s.statusId === lead.statusId)?.name ?? lead.statusId;
  const origin = bitrixOrigin(bxCfg);
  const bitrixUrl = origin ? `${origin}/crm/lead/details/${leadId}/` : null;

  let messages = [];
  if (lead.phone) {
    const convo = (await listConversations(waCfg, { phone: lead.phone }))[0];
    if (convo) messages = (await listConversationMessages(waCfg, convo.id)).slice().reverse(); // oldest-first for display
  }

  json(res, 200, {
    lead: { id: leadId, name: lead.name, phone: lead.phone, statusId: lead.statusId, stageName, bitrixUrl },
    messages,
    templates: templates.map((t) => ({ name: t.name, status: t.status, bodyText: t.body_text })),
  });
}

async function handlePostChatSend(req, res, code, leadId) {
  const waCfg = whatsAppConfig(code);
  const bxCfg = bitrixConfig(code);
  if (!waCfg || !bxCfg) return json(res, 404, { error: "Company not configured" });

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return json(res, 400, { error: "Body must be JSON" });
  }
  if (!body.template) return json(res, 422, { error: "template is required" });

  const templates = await listTemplates(waCfg);
  const approved = new Set(templates.filter((t) => t.status === "APPROVED").map((t) => t.name));
  if (!approved.has(body.template)) return json(res, 422, { error: `"${body.template}" isn't an APPROVED template on this workspace` });

  const lead = await getLeadForStageCheck(bxCfg, leadId);
  if (!lead?.phone) return json(res, 404, { error: "Lead has no phone number on file" });

  await withPhoneLock(lead.phone.replace(/^\+/, ""), () =>
    sendTemplate(waCfg, { to: lead.phone, template: body.template, variables: body.variables ?? {} })
  );
  json(res, 200, { sent: true });
}

/** Returns true if it handled the request (caller should stop routing further). */
export async function handleAdminApi(req, res, url) {
  const m = url.match(/^\/admin\/api\/([a-zA-Z]+)\/state$/);
  const m2 = url.match(/^\/admin\/api\/([a-zA-Z]+)\/config$/);
  const mChat = url.match(/^\/admin\/api\/([a-zA-Z]+)\/chat\/([^/]+)$/);
  const mChatSend = url.match(/^\/admin\/api\/([a-zA-Z]+)\/chat\/([^/]+)\/send$/);
  if (!m && !m2 && !mChat && !mChatSend) return false;

  // The chat view/send routes are reached from a link posted into Bitrix
  // (see chatUrlFor() in handlers.mjs) and are meant to be opened by any
  // CRE with access to that lead, same as the pre-existing WhatsApp console
  // link already on these leads — no admin key here. The stage-mapping
  // config routes (state/config) stay behind the admin key: those control
  // what every customer gets sent, not just one conversation.
  if ((m || m2) && !checkAuth(req)) {
    json(res, 401, { error: "Bad or missing admin key" });
    return true;
  }

  try {
    if (m && req.method === "GET") await handleGetState(req, res, m[1].toUpperCase());
    else if (m2 && req.method === "POST") await handlePostConfig(req, res, m2[1].toUpperCase());
    else if (mChatSend && req.method === "POST") await handlePostChatSend(req, res, mChatSend[1].toUpperCase(), mChatSend[2]);
    else if (mChat && req.method === "GET") await handleGetChat(req, res, mChat[1].toUpperCase(), mChat[2]);
    else json(res, 404, { error: "Not found" });
  } catch (err) {
    console.error("admin-api error", err);
    json(res, 500, { error: "Internal error" });
  }
  return true;
}
