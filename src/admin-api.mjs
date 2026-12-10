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

import { whatsAppConfig, listTemplates } from "./whatsapp.mjs";
import { bitrixConfig, listLeadStatuses } from "./bitrix.mjs";
import { writeConfigOverrides } from "./config-store.mjs";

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

/** Returns true if it handled the request (caller should stop routing further). */
export async function handleAdminApi(req, res, url) {
  const m = url.match(/^\/admin\/api\/([a-zA-Z]+)\/state$/);
  const m2 = url.match(/^\/admin\/api\/([a-zA-Z]+)\/config$/);
  if (!m && !m2) return false;

  if (!checkAuth(req)) {
    json(res, 401, { error: "Bad or missing admin key" });
    return true;
  }

  try {
    if (m && req.method === "GET") await handleGetState(req, res, m[1].toUpperCase());
    else if (m2 && req.method === "POST") await handlePostConfig(req, res, m2[1].toUpperCase());
    else json(res, 404, { error: "Not found" });
  } catch (err) {
    console.error("admin-api error", err);
    json(res, 500, { error: "Internal error" });
  }
  return true;
}
