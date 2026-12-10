const params = new URLSearchParams(location.search);
const state = {
  company: (params.get("company") || "ACR").toUpperCase(),
  leadId: params.get("leadId") || "",
  pollTimer: null,
};

const el = (id) => document.getElementById(id);

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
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

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function renderHeader(lead) {
  el("chatAvatar").textContent = initials(lead.name);
  el("chatName").textContent = lead.name || "(no name)";
  el("chatLeadPill").textContent = `Lead #${lead.id}`;
  el("chatPhone").textContent = lead.phone || "no phone on file";
  const link = el("bitrixLink");
  if (lead.bitrixUrl) {
    link.href = lead.bitrixUrl;
    link.hidden = false;
  } else {
    link.hidden = true;
  }
}

/** A long CRM link reads better as a short label than as raw text filling the sidebar. */
function renderFieldValue(value) {
  if (/^https?:\/\//i.test(value)) return `<a href="${escapeHtml(value)}" target="_blank" rel="noopener">Open &#8599;</a>`;
  return escapeHtml(value);
}

function renderDetails(lead) {
  el("detailLeadId").textContent = `#${lead.id}`;
  el("detailStage").innerHTML = `<span class="stage-badge">${escapeHtml(lead.stageName)}</span>`;
  el("detailAssigned").textContent = lead.assignedToName || lead.assignedToId || "—";

  const extra = lead.extraFields || [];
  const moreToggle = el("moreToggle");
  const moreList = el("chatExtraDetails");
  if (extra.length === 0) {
    moreToggle.hidden = true;
    moreList.hidden = true;
    return;
  }
  moreToggle.hidden = false;
  moreList.innerHTML = extra.map((f) => `<dt>${escapeHtml(f.label)}</dt><dd>${renderFieldValue(f.value)}</dd>`).join("");
}

function messageBody(m) {
  return m.body ?? m.text ?? (m.template ? `[Template: ${m.template}]` : `[${m.type ?? "message"}]`);
}

function isOutbound(m) {
  return m.direction === "out" || m.sender === "business" || m.from === "business";
}

/** The platform's /messages endpoint doesn't expose a per-template name, only `type` — so an outbound template message gets a generic tag, not the specific template's name. */
function bubbleTag(m, out) {
  if (!out || m.type !== "template") return "";
  return `<div class="bubble-tag">TEMPLATE</div>`;
}

function statusTicks(m, out) {
  if (!out) return "";
  if (m.status === "failed") return `<span class="ticks failed">&#9888; Failed</span>`;
  if (m.status === "read") return `<span class="ticks read">&#10003;&#10003;</span>`;
  if (m.status === "delivered") return `<span class="ticks">&#10003;&#10003;</span>`;
  if (m.status === "sent") return `<span class="ticks">&#10003;</span>`;
  return "";
}

function dateKey(iso) {
  const d = new Date(iso);
  return isNaN(d) ? "" : d.toDateString();
}

function formatDateDivider(iso) {
  const d = new Date(iso);
  return isNaN(d) ? "" : d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function formatTime(iso) {
  const d = new Date(iso);
  return isNaN(d) ? "" : d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function renderThread(messages) {
  const thread = el("chatThread");
  const wasAtBottom = thread.scrollTop + thread.clientHeight >= thread.scrollHeight - 40;
  let lastDate = "";
  const rows = messages
    .map((m) => {
      const out = isOutbound(m);
      const when = m.created_at ?? m.timestamp ?? "";
      const key = dateKey(when);
      let divider = "";
      if (key && key !== lastDate) {
        divider = `<div class="date-divider"><span>${formatDateDivider(when)}</span></div>`;
        lastDate = key;
      }
      return `${divider}<div class="bubble-row ${out ? "out" : "in"}">
        <div class="bubble">${bubbleTag(m, out)}${escapeHtml(messageBody(m))}<div class="bubble-time">${formatTime(when)} ${statusTicks(m, out)}</div></div>
      </div>`;
    })
    .join("");
  thread.innerHTML = `<div class="thread-inner">${rows}</div>`;
  if (wasAtBottom || messages.length) thread.scrollTop = thread.scrollHeight;
}

function renderWindowState(windowOpen) {
  el("windowBanner").hidden = windowOpen;
}

function renderTemplates(selectEl, templates, defaultName) {
  const approved = templates.filter((t) => t.status === "APPROVED");
  selectEl.innerHTML = approved.map((t) => `<option value="${t.name}" ${t.name === defaultName ? "selected" : ""}>${t.name}</option>`).join("");
}

async function load() {
  showError("");
  el("chatLoading").hidden = false;
  el("chatMain").hidden = true;
  try {
    const data = await api(`/admin/api/${state.company}/chat/${state.leadId}`);
    state.lastData = data;
    renderHeader(data.lead);
    renderDetails(data.lead);
    renderThread(data.messages);
    renderTemplates(el("templateSelect"), data.templates);
    renderTemplates(el("newChatTemplate"), data.templates);
    renderWindowState(data.lead.windowOpen);
    el("variableInput").value = data.lead.name || "";
    el("chatMain").hidden = false;
  } catch (e) {
    showError(e.message);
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

// ---- Sidebar collapse (narrow screens) and "more CRM details" toggle ----
el("sidebarToggle").addEventListener("click", () => {
  const body = el("sidebarBody");
  const collapsed = body.classList.toggle("collapsed");
  el("sidebarChevron").innerHTML = collapsed ? "&#9656;" : "&#9662;";
});

el("moreToggle").addEventListener("click", () => {
  const list = el("chatExtraDetails");
  const nowHidden = !list.hidden;
  list.hidden = nowHidden;
  el("moreChevron").innerHTML = nowHidden ? "&#9656;" : "&#9662;";
});

// ---- "Chat with new number" dialog ----
el("newChatTrigger").addEventListener("click", () => {
  const savedKey = localStorage.getItem("adminKey") || "";
  el("newChatAdminKey").value = savedKey;
  el("newChatAdminKey").hidden = Boolean(savedKey);
  el("newChatStatus").textContent = "";
  el("newChatDialog").showModal();
});

el("newChatCancel").addEventListener("click", () => el("newChatDialog").close());

el("newChatForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const phone = el("newChatPhone").value.trim();
  const template = el("newChatTemplate").value;
  const adminKey = el("newChatAdminKey").value.trim();
  if (!phone || !template) return;
  const status = el("newChatStatus");
  status.textContent = "Sending…";
  status.className = "save-status";
  try {
    await api(`/admin/api/${state.company}/send-new`, {
      method: "POST",
      headers: { "x-admin-key": adminKey },
      body: JSON.stringify({ phone, template, variables: { 1: el("newChatVariable").value || "there" } }),
    });
    if (adminKey) localStorage.setItem("adminKey", adminKey);
    status.textContent = "Sent.";
    status.className = "save-status ok";
  } catch (err) {
    status.textContent = err.message;
    status.className = "save-status error";
  }
});

if (!state.leadId) {
  showError("No leadId in the URL — open this page from a lead's \"Open live chat\" link in Bitrix.");
} else {
  load();
}

// Lightweight live feel — refetch periodically while the tab is open.
state.pollTimer = setInterval(() => {
  if (state.leadId && document.visibilityState === "visible") load();
}, 15000);
