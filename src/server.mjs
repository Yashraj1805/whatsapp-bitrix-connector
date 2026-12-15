import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { whatsAppConfig } from "./whatsapp.mjs";
import { bitrixConfig } from "./bitrix.mjs";
import { verifyWebhookSignature } from "./verify.mjs";
import { syncMessageHistory, handleLeadStageChange, handleLeadCreated } from "./handlers.mjs";
import { handleAdminApi } from "./admin-api.mjs";
import { runNurture } from "./nurture.mjs";

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const STATIC_FILES = {
  "/admin": { file: "admin/dashboard.html", type: "text/html; charset=utf-8" },
  "/admin/": { file: "admin/dashboard.html", type: "text/html; charset=utf-8" },
  "/admin/index.html": { file: "admin/index.html", type: "text/html; charset=utf-8" },
  "/admin/templates": { file: "admin/index.html", type: "text/html; charset=utf-8" },
  "/admin/composer.js": { file: "admin/composer.js", type: "text/javascript; charset=utf-8" },
  "/admin/template-format.mjs": { file: "admin/template-format.mjs", type: "text/javascript; charset=utf-8" },
  "/admin/app.js": { file: "admin/app.js", type: "text/javascript; charset=utf-8" },
  "/admin/nav.js": { file: "admin/nav.js", type: "text/javascript; charset=utf-8" },
  "/admin/style.css": { file: "admin/style.css", type: "text/css; charset=utf-8" },
  "/admin/chat": { file: "admin/chat.html", type: "text/html; charset=utf-8" },
  "/admin/chat.html": { file: "admin/chat.html", type: "text/html; charset=utf-8" },
  "/admin/chat.js": { file: "admin/chat.js", type: "text/javascript; charset=utf-8" },
  "/admin/dashboard": { file: "admin/dashboard.html", type: "text/html; charset=utf-8" },
  "/admin/dashboard.html": { file: "admin/dashboard.html", type: "text/html; charset=utf-8" },
  "/admin/dashboard.js": { file: "admin/dashboard.js", type: "text/javascript; charset=utf-8" },
  "/admin/onboarding": { file: "admin/onboarding.html", type: "text/html; charset=utf-8" },
  "/admin/onboarding.html": { file: "admin/onboarding.html", type: "text/html; charset=utf-8" },
  "/admin/onboarding.js": { file: "admin/onboarding.js", type: "text/javascript; charset=utf-8" },
};

async function serveStatic(req, res, url) {
  const entry = STATIC_FILES[url];
  if (!entry || req.method !== "GET") return false;
  try {
    const body = await readFile(path.join(PUBLIC_DIR, entry.file));
    res.writeHead(200, { "Content-Type": entry.type, "Cache-Control": "no-cache" });
    res.end(body);
  } catch {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  }
  return true;
}

const PORT = Number(process.env.PORT || 3100);

/**
 * POST /webhooks/whatsapp-bitrix/:company — deliveries from TSG's own
 * WhatsApp platform, one URL per company (gt / hh / acr). Subscribe to
 * "Message Received", "Session Message Sent" and "Template Message Sent"
 * in that platform's Settings → Webhooks (not "New Contact Message" —
 * its docs warn that fires in addition to Message Received for the same
 * first message, which would double-process it here).
 *
 * This connector only talks to the WhatsApp platform and Bitrix24; it has
 * no database of its own and keeps no state beyond what's in Bitrix.
 */
async function handleWebhook(req, res, company) {
  const code = company.toUpperCase();
  const waCfg = whatsAppConfig(code);
  const bxCfg = bitrixConfig(code);
  if (!waCfg || !waCfg.webhookSecret || !bxCfg) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "This company's connector isn't configured" }));
    return;
  }

  const raw = await readBody(req);
  const signed = verifyWebhookSignature(waCfg.webhookSecret, raw, req.headers["x-tsg-timestamp"], req.headers["x-tsg-signature"]);
  if (!signed) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Bad signature" }));
    return;
  }

  let evt;
  try {
    evt = JSON.parse(raw);
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Body must be JSON" }));
    return;
  }

  try {
    if (["message.received", "session_message.sent", "template_message.sent"].includes(evt.event)) {
      await syncMessageHistory(waCfg, bxCfg, evt);
    }
    // Every other subscribed event is accepted but not acted on.
  } catch (err) {
    console.error("whatsapp-bitrix webhook", evt.event, err);
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Processing failed" })); // non-2xx -> they retry
    return;
  }

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ received: true }));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

/** Handles Bitrix lead-add and stage-update events for the configured automation. */
async function handleBitrixStageWebhook(req, res, company) {
  const code = company.toUpperCase();
  const waCfg = whatsAppConfig(code);
  const bxCfg = bitrixConfig(code);
  if (!waCfg || !bxCfg || (!bxCfg.outboundToken && !bxCfg.leadAddToken)) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "This company's stage webhook isn't configured" }));
    return;
  }

  const raw = await readBody(req);
  const body = new URLSearchParams(raw);
  const token = body.get("auth[application_token]");
  const event = body.get("event");
  const validTokens = [bxCfg.outboundToken, bxCfg.leadAddToken].filter(Boolean);
  if (!validTokens.includes(token)) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Bad application token" }));
    return;
  }

  const leadId = body.get("data[FIELDS][ID]");
  try {
    if (event === "ONCRMLEADUPDATE" && /^\d+$/.test(leadId ?? "") && token === bxCfg.outboundToken) {
      await handleLeadStageChange(waCfg, bxCfg, leadId);
    } else if (event === "ONCRMLEADADD" && /^\d+$/.test(leadId ?? "") && token === bxCfg.leadAddToken) {
      await handleLeadCreated(waCfg, bxCfg, leadId);
    }
  } catch (err) {
    console.error("bitrix-stage webhook", event, err);
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Processing failed" }));
    return;
  }

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ received: true }));
}

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  const urlPath = req.url.split("?")[0];

  serveStatic(req, res, urlPath).then((handled) => {
    if (handled) return;

    if (urlPath.startsWith("/admin/api/")) {
      handleAdminApi(req, res, urlPath).then((handled) => {
        if (handled) return;
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      }).catch((err) => {
        console.error("unhandled admin-api error", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Internal error" }));
      });
      return;
    }

    routeWebhooks(req, res);
  });
});

function routeWebhooks(req, res) {
  const match = req.method === "POST" && req.url.match(/^\/webhooks\/whatsapp-bitrix\/([a-zA-Z]+)\/?$/);
  if (match) {
    handleWebhook(req, res, match[1]).catch((err) => {
      console.error("unhandled webhook error", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Internal error" }));
    });
    return;
  }

  const stageMatch = req.method === "POST" && req.url.match(/^\/webhooks\/bitrix-stage\/([a-zA-Z]+)\/?$/);
  if (stageMatch) {
    handleBitrixStageWebhook(req, res, stageMatch[1]).catch((err) => {
      console.error("unhandled bitrix-stage webhook error", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Internal error" }));
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
}

server.listen(PORT, () => {
  console.log(`whatsapp-bitrix-connector listening on :${server.address().port}`);
});
/**
 * Automatic nudge/final sending — same pass scripts/nurture.mjs runs by
 * hand, now run on a timer per company so it needs no manual trigger.
 * Set NURTURE_AUTOMATION_ENABLED=false to pause without a code change
 * (takes effect on next restart). One run per company at a time — if a
 * pass is still going when the next tick fires, that tick is skipped
 * rather than overlapping it.
 */
const NURTURE_AUTOMATION_ENABLED = process.env.NURTURE_AUTOMATION_ENABLED !== "false";
const configuredInterval = Number(process.env.NURTURE_INTERVAL_MINUTES || 20);
const NURTURE_INTERVAL_MINUTES = Number.isFinite(configuredInterval) && configuredInterval > 0 ? configuredInterval : 20;

if (NURTURE_AUTOMATION_ENABLED) {
  const running = new Set();
  for (const code of ["ACR", "GT", "HH"]) {
    if (!bitrixConfig(code)) continue; // company not configured on this deployment
    setInterval(async () => {
      if (running.has(code)) return; // previous pass still running — skip this tick
      if (Object.keys(bitrixConfig(code)?.stageNurture ?? {}).length === 0) return; // nothing configured for this company (yet)
      running.add(code);
      try {
        await runNurture(code, { send: true });
      } catch (err) {
        console.error(`automatic nurture run failed for ${code}`, err);
      } finally {
        running.delete(code);
      }
    }, NURTURE_INTERVAL_MINUTES * 60_000);
  }
  console.log(`Automatic nurture sending enabled, every ${NURTURE_INTERVAL_MINUTES} minutes.`);
} else {
  console.log("Automatic nurture sending disabled (NURTURE_AUTOMATION_ENABLED=false).");
}
