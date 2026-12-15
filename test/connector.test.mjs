import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const phone = "+919810000001";
const otherPhone = "+919810000002";
const adminHeaders = { "x-admin-key": "test-admin", "content-type": "application/json" };
const leadPhone = [{ VALUE: "+91 98100 00001" }];
const hoursAgo = (hours) => new Date(Date.now() - hours * 3600_000).toISOString();

function runNode(script, env, args = []) {
  const child = spawn(process.execPath, [script, ...args], { env, windowsHide: true });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const done = once(child, "close").then(([code]) => ({ code, stdout, stderr }));
  return { child, done };
}

test("connector against mocked WhatsApp and Bitrix APIs", { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "connector-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const leads = new Map();
  const comments = new Map();
  const sent = [];
  const duplicates = new Map();
  const histories = new Map();
  const requests = [];
  const unexpected = [];
  let failMarker = false;
  let rejectSend = false;
  const conversations = [
    { id: "c1", phone: phone.slice(1) },
    { id: "c2", phone: otherPhone.slice(1) },
  ];
  const templates = [
    { name: "welcome", body_text: "Welcome {{1}}!", status: "APPROVED" },
    { name: "entry", body_text: "In process", status: "APPROVED" },
    { name: "nudge", body_text: "Hi {{1}}, still interested?", status: "APPROVED" },
    { name: "final", body_text: "Thanks, {{1}}. Closing this chat.", status: "APPROVED" },
    {
      name: "appointment",
      language: "en_US",
      status: "APPROVED",
      components: [
        { type: "HEADER", text: "Visit {{property}}" },
        { type: "BODY", text: "Hi {{1}}, your visit is on {{date}}. See you then, {{1}}." },
      ],
    },
  ];

  const mock = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : {};
    const respond = (payload, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const result = (value) => respond({ result: value });
    const method = url.pathname.split("/").at(-1).replace(/\.json$/, "");
    requests.push({ path: url.pathname, body });

    if (url.pathname === "/v1/templates") return respond({ data: templates });
    if (url.pathname === "/v1/conversations") {
      const offset = Number(url.searchParams.get("offset") || 0);
      return respond({ data: conversations.slice(offset, offset + 1), total: conversations.length, limit: 1 });
    }
    if (url.pathname === "/v1/messages/template") {
      if (rejectSend) {
        rejectSend = false;
        return respond({ error: "Temporarily unavailable" }, 503);
      }
      sent.push(body);
      return respond({ accepted: true });
    }
    const conversation = url.pathname.match(/^\/v1\/conversations\/([^/]+)\/messages$/);
    if (conversation) return respond({ data: histories.get(conversation[1]) ?? [] });

    switch (method) {
      case "crm.duplicate.findbycomm":
        return result({ LEAD: duplicates.get(body.values[0]) ?? [] });
      case "crm.lead.list":
        return result(body.filter["@ID"].map((id) => leads.get(id))
          .filter((lead) => lead?.STATUS_SEMANTIC_ID === body.filter["=STATUS_SEMANTIC_ID"])
          .sort((left, right) => Number(right.ID) - Number(left.ID)));
      case "crm.lead.get":
        return result(leads.get(body.id) ?? null);
      case "crm.lead.fields":
        return result({});
      case "crm.status.list":
        return result([{ STATUS_ID: "NEW", NAME: "New" }]);
      case "crm.lead.update":
        if (failMarker) {
          failMarker = false;
          return res.destroy();
        }
        Object.assign(leads.get(body.id), body.fields);
        return result(true);
      case "crm.timeline.comment.list":
        return result([...comments.values()].filter((comment) => comment.ENTITY_ID === body.filter.ENTITY_ID));
      case "crm.timeline.comment.add": {
        const id = String(comments.size + 1);
        comments.set(id, { ID: id, ...body.fields });
        return result(id);
      }
      case "crm.timeline.comment.update":
        Object.assign(comments.get(body.id), body.fields);
        return result(true);
      default:
        unexpected.push(url.pathname);
        return respond({ error: "Unexpected mock request" }, 500);
    }
  });

  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  t.after(() => new Promise((resolve) => mock.close(resolve)));

  const mockBase = `http://127.0.0.1:${mock.address().port}`;
  const env = {
    ...process.env,
    PORT: "0",
    ADMIN_PASSWORD: "test-admin",
    CONFIG_DIR: directory,
    PUBLIC_BASE_URL: "https://connector.invalid",
    WHATSAPP_API_BASE_URL: `${mockBase}/v1`,
    WHATSAPP_API_KEY_ACR: "test-whatsapp",
    WHATSAPP_WEBHOOK_SECRET_ACR: "test-signature",
    BITRIX_WEBHOOK_URL_ACR: `${mockBase}/bitrix/`,
    BITRIX_LEADADD_TOKEN_ACR: "test-lead-add",
    BITRIX_OUTBOUND_TOKEN_ACR: "test-lead-update",
    BITRIX_WELCOME_TEMPLATE_ACR: "welcome",
    BITRIX_STAGE_TEMPLATES_ACR: "WARM:entry",
    BITRIX_STAGE_NURTURE_ACR: "NEW::6:final:24,WARM:nudge:6:final:24",
    NURTURE_AUTOMATION_ENABLED: "false",
    NURTURE_STALE_CUTOFF_HOURS_ACR: "168",
  };

  const app = runNode("src/server.mjs", env);
  t.after(async () => {
    app.child.kill();
    await app.done;
  });

  const port = await new Promise((resolve, reject) => {
    let output = "";
    app.child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = /listening on :(\d+)/.exec(output);
      if (match) resolve(match[1]);
    });
    app.done.then((result) => reject(new Error(`Server exited during startup: ${result.stderr}`)), reject);
  });
  const base = `http://127.0.0.1:${port}`;
  const chatUrl = `${base}/admin/api/ACR/chat/1`;

  function whatsappEvent(event, customerPhone = phone, conversationId = "c1") {
    const body = JSON.stringify({ event, data: { contact: { phone: customerPhone }, conversation_id: conversationId } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", "test-signature").update(`${timestamp}.${body}`).digest("hex");
    return fetch(`${base}/webhooks/whatsapp-bitrix/acr`, {
      method: "POST",
      headers: { "x-tsg-timestamp": timestamp, "x-tsg-signature": `sha256=${signature}` },
      body,
    });
  }

  function bitrixEvent(event) {
    return fetch(`${base}/webhooks/bitrix-stage/acr`, {
      method: "POST",
      body: new URLSearchParams({
        event,
        "data[FIELDS][ID]": "1",
        "auth[application_token]": event === "ONCRMLEADADD" ? "test-lead-add" : "test-lead-update",
      }),
    });
  }

  function setHistory(history) {
    histories.set("c1", history);
  }

  await t.test("requires the admin key to read or send, before upstream calls", async () => {
    const start = requests.length;
    assert.equal((await fetch(chatUrl)).status, 401);
    assert.equal((await fetch(chatUrl, { headers: { "x-admin-key": "wrong-key" } })).status, 401);
    assert.equal((await fetch(chatUrl + "/send", { method: "POST", headers: { "x-admin-key": "wrong-key" } })).status, 401);
    assert.equal((await fetch(chatUrl + "/send", { method: "POST" })).status, 401);
    assert.equal(requests.length, start);
    const page = await fetch(`${base}/admin/chat?company=ACR&leadId=1`);
    assert.match(await page.text(), /chatAuthDialog/);
  });

  await t.test("leaves unmatched messages alone across inbound and outbound events", async () => {
    for (const event of ["message.received", "session_message.sent", "template_message.sent"]) {
      assert.equal((await whatsappEvent(event)).status, 200);
    }
    assert.equal(sent.length, 0);
    assert.equal(comments.size, 0);
    assert.equal(requests.some(({ path }) => path.includes("crm.lead.add")), false);
  });

  await t.test("backfills existing open leads without lead writes or WhatsApp sends", async () => {
    const start = requests.length;
    leads.set("1", { ID: "1", NAME: "Test", PHONE: leadPhone, STATUS_ID: "NEW", STATUS_SEMANTIC_ID: "P" });
    leads.set("2", { ID: "2", PHONE: leadPhone, STATUS_SEMANTIC_ID: "S" });
    duplicates.set(phone, ["2", "1"]);
    setHistory([{ id: "hello", direction: "in", body: "Hello" }]);
    const { code, stdout, stderr } = await runNode("scripts/backfill.mjs", env, ["--company=ACR", "--all", "--yes"]).done;
    assert.equal(code, 0, stderr);
    assert.match(stdout, /1 transcripts synced, 1 skipped with no open lead/);
    assert.match(comments.get("1").COMMENT, /Customer: Hello/);
    assert.equal(comments.get("1").ENTITY_ID, "1");
    assert.equal(sent.length, 0);
    assert.equal(requests.slice(start).some(({ path }) => /crm\.lead\.(add|update)|\/messages\/template/.test(path)), false);
  });

  await t.test("catches up on lead add and retries a failed welcome send", async () => {
    rejectSend = true;
    assert.equal((await bitrixEvent("ONCRMLEADADD")).status, 500);
    assert.equal(sent.length, 0);

    failMarker = true;
    assert.equal((await bitrixEvent("ONCRMLEADADD")).status, 500);
    assert.deepEqual(sent.map((item) => item.template), ["welcome"]);
    const statuses = await Promise.all([bitrixEvent("ONCRMLEADADD"), bitrixEvent("ONCRMLEADADD")]);
    assert.deepEqual(statuses.map((response) => response.status), [200, 200]);
    assert.deepEqual(sent.map((item) => item.template), ["welcome"]);
    assert.equal(leads.get("1").UF_CRM_WA_WELCOMED, "Y");
    assert.equal([...comments.values()].filter((item) => item.COMMENT.includes("OPEN LIVE CHAT")).length, 1);

    setHistory([{ id: "new-message", direction: "in", body: "New message" }]);
    assert.equal((await whatsappEvent("message.received")).status, 200);
    assert.match(comments.get("1").COMMENT, /Customer: New message/);
    assert.deepEqual(sent.map((item) => item.template), ["welcome"]);
  });

  await t.test("retries a stage marker without repeating a successful send", async () => {
    leads.get("1").STATUS_ID = "WARM";
    failMarker = true;
    assert.equal((await bitrixEvent("ONCRMLEADUPDATE")).status, 500);
    const statuses = await Promise.all([bitrixEvent("ONCRMLEADUPDATE"), bitrixEvent("ONCRMLEADUPDATE")]);
    assert.deepEqual(statuses.map((response) => response.status), [200, 200]);
    assert.deepEqual(sent.map((item) => item.template), ["welcome", "entry"]);
    assert.equal(leads.get("1").UF_CRM_NURTURE_LAST_STAGE, "WARM");
  });

  await t.test("returns and sends only with valid admin credentials", async () => {
    const read = await fetch(chatUrl, { headers: adminHeaders });
    assert.equal(read.status, 200);
    assert.equal(read.headers.get("cache-control"), "no-store");
    assert.equal((await read.json()).messages[0].body, "New message");

    const response = await fetch(chatUrl + "/send", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ template: "welcome", variables: { 1: "Test" } }),
    });
    assert.equal(response.status, 200);
    assert.equal(sent.at(-1).to, phone.slice(1));
  });

  await t.test("sends a final-only follow-up and recognizes a previously sent final", async () => {
    leads.get("1").STATUS_ID = "NEW";
    leads.get("1").MOVED_TIME = hoursAgo(168);
    const last = { id: "out", direction: "out", body: "Can I help?", type: "text", created_at: hoursAgo(30) };
    setHistory([last]);

    const preview = await runNode("scripts/nurture.mjs", env, ["--company=ACR"]).done;
    assert.equal(preview.code, 0, preview.stderr);
    assert.match(preview.stdout, /1 final,/);
    const before = sent.length;

    const first = await runNode("scripts/nurture.mjs", env, ["--company=ACR", "--send"]).done;
    assert.equal(first.code, 0, first.stderr);
    assert.equal(sent.length, before + 1);
    assert.equal(sent.at(-1).template, "final");

    setHistory([last, {
      id: "prior-final", direction: "out", type: "template",
      body: "Thanks, Test. Closing this chat.", created_at: hoursAgo(32),
    }]);
    const again = await runNode("scripts/nurture.mjs", env, ["--company=ACR", "--send"]).done;
    assert.equal(again.code, 0, again.stderr);
    assert.equal(sent.length, before + 1);
  });

  await t.test("waits for the nudge delay and honors a customer reply", async () => {
    leads.get("1").STATUS_ID = "WARM";
    const before = sent.length;
    const last = { id: "outbound", direction: "out", type: "text", body: "Can I help?", created_at: hoursAgo(7) };

    setHistory([{ direction: "in", body: "Yes", created_at: hoursAgo(1) }, last]);
    const replied = await runNode("scripts/nurture.mjs", env, ["--company=ACR", "--send"]).done;
    assert.equal(replied.code, 0, replied.stderr);
    assert.equal(sent.length, before);

    setHistory([last]);
    const nudged = await runNode("scripts/nurture.mjs", env, ["--company=ACR", "--send"]).done;
    assert.equal(nudged.code, 0, nudged.stderr);
    assert.equal(sent.length, before + 1);
    assert.equal(sent.at(-1).template, "nudge");

    setHistory([{ direction: "out", type: "template", body: "Hi Test, still interested?", created_at: hoursAgo(25) }]);
    const final = await runNode("scripts/nurture.mjs", env, ["--company=ACR", "--send"]).done;
    assert.equal(final.code, 0, final.stderr);
    assert.equal(sent.length, before + 2);
    assert.equal(sent.at(-1).template, "final");
  });

  await t.test("requires every manual variable and sends the exact values and language selected by the CRE", async () => {
    const { templates } = await (await fetch(base + "/admin/api/ACR/templates", { headers: adminHeaders })).json();
    const template = templates.find((item) => item.name === "appointment");
    assert.equal(template.headerText, "Visit {{property}}");
    assert.match(template.bodyText, /{{date}}/);
    const send = (url, variables, language = "en_US") => fetch(url, {
      method: "POST", headers: adminHeaders,
      body: JSON.stringify({ template: "appointment", language, variables, phone: otherPhone }),
    });
    const start = sent.length;
    assert.equal((await send(chatUrl + "/send", { 1: "Meera", property: "Tower A", date: " " })).status, 422);
    assert.equal((await send(chatUrl + "/send", { 1: "Meera", date: "Friday" })).status, 422);
    assert.equal((await send(chatUrl + "/send", { 1: "Meera", property: "Tower A", date: "Friday" }, "en")).status, 422);
    assert.equal(sent.length, start);
    const variables = { 1: "Meera", property: "Tower A", date: "Friday, 11 AM" };
    assert.equal((await send(chatUrl + "/send", { ...variables, unlisted: "discard" })).status, 200);
    assert.deepEqual(sent.at(-1), { to: phone.slice(1), template: "appointment", language: "en_US", variables });
    assert.equal((await send(base + "/admin/api/ACR/send-new", variables)).status, 200);
    assert.deepEqual(sent.at(-1), { to: otherPhone.slice(1), template: "appointment", language: "en_US", variables });
  });

  await t.test("server timer sends a nudge without a manual request", async () => {
    leads.get("1").STATUS_ID = "WARM";
    setHistory([{ id: "scheduled-anchor", direction: "out", type: "text", body: "Can I help?", created_at: hoursAgo(7) }]);
    const start = sent.length;
    const worker = runNode("src/server.mjs", {
      ...env,
      BITRIX_WEBHOOK_URL_GT: "",
      BITRIX_WEBHOOK_URL_HH: "",
      NURTURE_AUTOMATION_ENABLED: "true",
      NURTURE_INTERVAL_MINUTES: "0.005",
    });
    try {
      for (let i = 0; i < 50 && sent.length === start; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.deepEqual(sent.slice(start).map((item) => item.template), ["nudge"]);
    } finally {
      worker.child.kill();
      await worker.done;
    }
  });

  assert.deepEqual(unexpected, []);
});

