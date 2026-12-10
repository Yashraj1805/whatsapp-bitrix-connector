const params = new URLSearchParams(location.search);
const state = {
  company: (params.get("company") || "ACR").toUpperCase(),
  leadId: params.get("leadId") || "",
  adminKey: localStorage.getItem("adminKey") || "",
  pollTimer: null,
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

function showError(msg) {
  const box = el("chatError");
  box.hidden = !msg;
  box.textContent = msg || "";
}

function initials(name) {
  return (name || "?").trim().slice(0, 1).toUpperCase();
}

function renderHeader(lead) {
  el("chatAvatar").textContent = initials(lead.name);
  el("chatName").textContent = lead.name || "(no name)";
  el("chatPhone").textContent = lead.phone || "no phone on file";
  const link = el("bitrixLink");
  if (lead.bitrixUrl) {
    link.href = lead.bitrixUrl;
    link.hidden = false;
  } else {
    link.hidden = true;
  }
}

function renderDetails(lead) {
  el("chatDetails").innerHTML = `
    <dt>Lead ID</dt><dd>${lead.id}</dd>
    <dt>Stage</dt><dd>${lead.stageName}</dd>
    <dt>Phone</dt><dd>${lead.phone || "—"}</dd>
  `;
}

function messageBody(m) {
  return m.body ?? m.text ?? (m.template ? `[Template: ${m.template}]` : `[${m.type ?? "message"}]`);
}

function isOutbound(m) {
  return m.direction === "out" || m.sender === "business" || m.from === "business";
}

function renderThread(messages) {
  const thread = el("chatThread");
  const wasAtBottom = thread.scrollTop + thread.clientHeight >= thread.scrollHeight - 40;
  thread.innerHTML = messages
    .map((m) => {
      const out = isOutbound(m);
      const when = m.created_at ?? m.timestamp ?? "";
      return `<div class="bubble-row ${out ? "out" : "in"}">
        <div class="bubble">${escapeHtml(messageBody(m))}<div class="bubble-time">${formatTime(when)}</div></div>
      </div>`;
    })
    .join("");
  if (wasAtBottom || messages.length) thread.scrollTop = thread.scrollHeight;
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function formatTime(iso) {
  const d = new Date(iso);
  return isNaN(d) ? "" : d.toLocaleString();
}

function renderTemplates(templates, defaultName) {
  const approved = templates.filter((t) => t.status === "APPROVED");
  el("templateSelect").innerHTML = approved.map((t) => `<option value="${t.name}" ${t.name === defaultName ? "selected" : ""}>${t.name}</option>`).join("");
}

async function load() {
  showError("");
  el("chatLoading").hidden = false;
  el("chatMain").hidden = true;
  try {
    const data = await api(`/admin/api/${state.company}/chat/${state.leadId}`);
    renderHeader(data.lead);
    renderDetails(data.lead);
    renderThread(data.messages);
    renderTemplates(data.templates);
    el("variableInput").value = data.lead.name || "";
    el("chatMain").hidden = false;
  } catch (e) {
    if (e.message !== "Admin key rejected") showError(e.message);
  } finally {
    el("chatLoading").hidden = true;
  }
}

el("replyForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const template = el("templateSelect").value;
  if (!template) return;
  const status = el("sendStatus");
  const btn = el("sendBtn");
  btn.disabled = true;
  status.textContent = "Sending…";
  status.className = "save-status";
  try {
    await api(`/admin/api/${state.company}/chat/${state.leadId}/send`, {
      method: "POST",
      body: JSON.stringify({ template, variables: { 1: el("variableInput").value || "there" } }),
    });
    status.textContent = "Sent.";
    status.className = "save-status ok";
    setTimeout(load, 1500); // let the platform register the send before refetching
  } catch (err) {
    status.textContent = err.message;
    status.className = "save-status error";
  } finally {
    btn.disabled = false;
  }
});

if (!state.leadId) {
  showError("No leadId in the URL — open this page from a lead's \"Open live chat\" link in Bitrix.");
} else if (!state.adminKey) {
  showAuthDialog();
} else {
  load();
}

// Lightweight live feel — refetch periodically while the tab is open.
state.pollTimer = setInterval(() => {
  if (state.leadId && state.adminKey && document.visibilityState === "visible") load();
}, 15000);
