const state = {
  adminKey: localStorage.getItem("adminKey") || "",
};

const el = (id) => document.getElementById(id);

function showAuthDialog() {
  el("authDialog").showModal();
}

el("authForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const key = el("authInput").value.trim();
  if (!key) return;
  state.adminKey = key;
  localStorage.setItem("adminKey", key);
  el("authDialog").close();
  load();
});

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", "x-admin-key": state.adminKey, ...(options.headers || {}) },
  });
  if (res.status === 401) {
    localStorage.removeItem("adminKey");
    state.adminKey = "";
    showAuthDialog();
    throw new Error("Admin key rejected");
  }
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

function templateOptions(templates, selected) {
  const approved = templates.filter((t) => t.status === "APPROVED");
  let html = `<option value="">— none —</option>`;
  for (const t of approved) {
    html += `<option value="${t.name}" ${t.name === selected ? "selected" : ""}>${t.name}</option>`;
  }
  return html;
}

function showError(msg) {
  const box = el("errorBox");
  box.hidden = !msg;
  box.textContent = msg || "";
}

/** `tone` highlights a number worth acting on (unread messages) vs. a plain count. */
function statTile(label, value, tone) {
  return `<div class="stat-tile${tone ? ` tone-${tone}` : ""}"><div class="stat-value">${value}</div><div class="stat-label">${label}</div></div>`;
}

function renderTotals(totals) {
  el("totalsGrid").innerHTML = [
    statTile("Total chats", totals.totalChats),
    statTile("Open window", totals.openWindow, "ok"),
    statTile("Closed window", totals.closedWindow),
    statTile("Unread", totals.unread, totals.unread > 0 ? "warn" : null),
    statTile("Campaigns sent", totals.campaigns),
  ].join("");
}

function formatDate(value) {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
}

function renderCampaignTable(items) {
  if (!items.length) return `<p class="hint">No campaigns sent yet for this company.</p>`;
  const rows = items
    .map(
      (c) => `
        <tr>
          <td>${c.name}</td>
          <td>${c.status ? `<span class="tpl-badge ${c.status}">${c.status}</span>` : "—"}</td>
          <td>${c.recipients ?? "—"}</td>
          <td>${formatDate(c.createdAt)}</td>
        </tr>`
    )
    .join("");
  return `
    <table>
      <thead><tr><th>Campaign</th><th>Status</th><th>Recipients</th><th>Sent</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function initials(name) {
  return (name || "?").trim().charAt(0).toUpperCase();
}

function formatChatTime(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString([], { day: "numeric", month: "short" });
}

function chatRow(code, chat) {
  const inner = `
    <div class="avatar">${initials(chat.name)}</div>
    <div class="chat-row-main">
      <div class="chat-row-top">
        <span class="chat-row-name">${chat.name}</span>
        <span class="chat-row-time">${formatChatTime(chat.lastMessageAt)}</span>
      </div>
      <div class="chat-row-bottom">
        <span class="chat-row-preview">${chat.preview || "No messages yet"}</span>
        ${chat.unread > 0 ? `<span class="unread-badge">${chat.unread}</span>` : ""}
      </div>
    </div>`;
  return chat.leadId
    ? `<a class="chat-row" href="/admin/chat?company=${code}&leadId=${chat.leadId}" target="_blank">${inner}</a>`
    : `<div class="chat-row chat-row-nolead">${inner}</div>`;
}

function renderCompanyPanel(code, data) {
  if (!data.configured) {
    return `
      <div class="panel muted">
        <div class="panel-head">
          <h2>${code}</h2>
          <a class="bitrix-link" href="/admin/onboarding?company=${code}">↗ Add company</a>
        </div>
        <p class="hint">${code} hasn't been set up yet.</p>
      </div>`;
  }
  return `
    <div class="panel">
      <div class="panel-head">
        <h2>${code}</h2>
        <a class="bitrix-link" href="/admin?company=${code}">↗ Stage mapping</a>
      </div>
      <div class="stat-grid">
        ${statTile("Total chats", data.totalChats)}
        ${statTile("Open window", data.openWindow, "ok")}
        ${statTile("Closed window", data.closedWindow)}
        ${statTile("Unread", data.unread, data.unread > 0 ? "warn" : null)}
        ${statTile("Campaigns sent", data.campaigns.count)}
      </div>
      <h2 class="campaigns-heading">Campaigns</h2>
      ${renderCampaignTable(data.campaigns.items)}
      <h2 class="campaigns-heading">Recent chats</h2>
      <div class="chat-list" id="recentChats-${code}"><p class="hint">Loading…</p></div>
    </div>`;
}

async function loadRecentChats(code) {
  const container = el(`recentChats-${code}`);
  if (!container) return;
  try {
    const { chats } = await api(`/admin/api/${code}/recent-chats?limit=8`);
    container.innerHTML = chats.length
      ? chats.map((c) => chatRow(code, c)).join("")
      : `<p class="hint">No chats yet for this company.</p>`;
  } catch (e) {
    container.innerHTML = `<p class="hint">Couldn't load recent chats${e.message ? `: ${e.message}` : ""}.</p>`;
  }
}

function populateNewChatCompanies(companies) {
  const configured = Object.keys(companies).filter((code) => companies[code].configured);
  el("newChatCompany").innerHTML = configured.map((code) => `<option value="${code}">${code}</option>`).join("");
  if (configured.length) loadNewChatTemplates(configured[0]);
}

async function loadNewChatTemplates(code) {
  const select = el("newChatTemplate");
  select.innerHTML = `<option value="">Loading…</option>`;
  try {
    const data = await api(`/admin/api/${code}/state`);
    select.innerHTML = templateOptions(data.templates, "");
  } catch (e) {
    select.innerHTML = `<option value="">— couldn't load —</option>`;
  }
}

el("newChatCompany").addEventListener("change", (e) => loadNewChatTemplates(e.target.value));

el("newChatForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const code = el("newChatCompany").value;
  const phone = el("newChatPhone").value.trim();
  const template = el("newChatTemplate").value;
  if (!code || !phone || !template) return;
  const status = el("newChatStatus");
  status.textContent = "Sending…";
  status.className = "save-status";
  try {
    await api(`/admin/api/${code}/send-new`, {
      method: "POST",
      body: JSON.stringify({ phone, template, variables: { 1: el("newChatVariable").value || "there" } }),
    });
    status.textContent = "Sent.";
    status.className = "save-status ok";
  } catch (e) {
    status.textContent = e.message;
    status.className = "save-status error";
  }
});

async function load() {
  showError("");
  el("loading").hidden = false;
  el("content").hidden = true;
  try {
    const data = await api("/admin/api/dashboard");
    renderTotals(data.totals);
    el("companyPanels").innerHTML = Object.entries(data.companies)
      .map(([code, d]) => renderCompanyPanel(code, d))
      .join("");
    populateNewChatCompanies(data.companies);
    el("content").hidden = false;
    Object.entries(data.companies)
      .filter(([, d]) => d.configured)
      .forEach(([code]) => loadRecentChats(code));
  } catch (e) {
    if (e.message !== "Admin key rejected") showError(e.message);
  } finally {
    el("loading").hidden = true;
  }
}

if (!state.adminKey) showAuthDialog();
else load();
