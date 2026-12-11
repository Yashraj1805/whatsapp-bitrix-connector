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

async function api(path) {
  const res = await fetch(path, { headers: { "x-admin-key": state.adminKey } });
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

function showError(msg) {
  const box = el("errorBox");
  box.hidden = !msg;
  box.textContent = msg || "";
}

function statTile(label, value) {
  return `<div class="stat-tile"><div class="stat-value">${value}</div><div class="stat-label">${label}</div></div>`;
}

function renderTotals(totals) {
  el("totalsGrid").innerHTML = [
    statTile("Total chats", totals.totalChats),
    statTile("Open window", totals.openWindow),
    statTile("Closed window", totals.closedWindow),
    statTile("Unread", totals.unread),
    statTile("Campaigns shot", totals.campaigns),
  ].join("");
}

function formatDate(value) {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
}

function renderCampaignTable(items) {
  if (!items.length) return `<p class="hint">No campaigns run yet on this workspace.</p>`;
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

function renderCompanyPanel(code, data) {
  if (!data.configured) {
    return `
      <div class="panel muted">
        <div class="panel-head">
          <h2>${code}</h2>
          <a class="bitrix-link" href="/admin/onboarding?company=${code}">↗ Add company</a>
        </div>
        <p class="hint">Not configured on this connector.</p>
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
        ${statTile("Open window", data.openWindow)}
        ${statTile("Closed window", data.closedWindow)}
        ${statTile("Unread", data.unread)}
        ${statTile("Campaigns shot", data.campaigns.count)}
      </div>
      <h2 class="campaigns-heading">Campaigns</h2>
      ${renderCampaignTable(data.campaigns.items)}
    </div>`;
}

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
    el("content").hidden = false;
  } catch (e) {
    if (e.message !== "Admin key rejected") showError(e.message);
  } finally {
    el("loading").hidden = true;
  }
}

if (!state.adminKey) showAuthDialog();
else load();
