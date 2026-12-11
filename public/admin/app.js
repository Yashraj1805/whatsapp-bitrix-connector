const state = {
  company: getCompany(),
  adminKey: localStorage.getItem("adminKey") || "",
  data: null, // { stages, templates, config }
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
  loadState();
});

document.querySelectorAll("#companySwitch button").forEach((btn) => {
  if (btn.dataset.company === state.company) btn.classList.add("active");
  else btn.classList.remove("active");
  btn.addEventListener("click", () => {
    if (btn.classList.contains("active")) return;
    document.querySelectorAll("#companySwitch button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.company = btn.dataset.company;
    setCompany(state.company);
    history.replaceState(null, "", `/admin?company=${state.company}`);
    loadState();
  });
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
  const box = el("errorBox");
  box.hidden = !msg;
  box.textContent = msg || "";
}

function templateOptions(templates, selected) {
  const approved = templates.filter((t) => t.status === "APPROVED");
  let html = `<option value="">— none —</option>`;
  for (const t of approved) {
    html += `<option value="${t.name}" ${t.name === selected ? "selected" : ""}>${t.name}</option>`;
  }
  return html;
}

function renderStageRows(data) {
  const { stages, templates, config } = data;
  el("stageRows").innerHTML = stages
    .map((s) => {
      const entry = config.stageTemplates[s.statusId] || "";
      const nurture = config.stageNurture[s.statusId] || {};
      return `
        <tr data-status="${s.statusId}">
          <td data-label="Stage"><span class="stage-name">${s.name}</span><span class="stage-id">${s.statusId}</span></td>
          <td data-label="Entry template"><select class="entry-select">${templateOptions(templates, entry)}</select></td>
          <td data-label="Nudge template"><select class="nudge-select">${templateOptions(templates, nurture.nudgeTemplate || "")}</select></td>
          <td data-label="Nudge after"><div class="hrs-cell"><input type="number" class="nudge-hours" min="1" value="${nurture.nudgeHours ?? 6}" aria-label="Nudge after, hours" /></div></td>
          <td data-label="Final template"><select class="final-select">${templateOptions(templates, nurture.finalTemplate || "")}</select></td>
          <td data-label="Final after"><div class="hrs-cell"><input type="number" class="final-hours" min="1" value="${nurture.finalHours ?? 24}" aria-label="Final after, hours" /></div></td>
        </tr>`;
    })
    .join("");
}

function renderTemplateList(templates) {
  el("templateList").innerHTML = templates
    .map((t) => `<span class="tpl-badge ${t.status}">${t.name} · ${t.status}</span>`)
    .join("");
}

function renderWelcomeTemplate(data) {
  el("welcomeTemplate").innerHTML = templateOptions(data.templates, data.config.welcomeTemplate || "");
}

async function loadState() {
  showError("");
  el("loading").hidden = false;
  el("content").hidden = true;
  try {
    const data = await api(`/admin/api/${state.company}/state`);
    state.data = data;
    renderWelcomeTemplate(data);
    renderStageRows(data);
    renderTemplateList(data.templates);
    el("newChatTemplate").innerHTML = templateOptions(data.templates, "");
    el("content").hidden = false;
  } catch (e) {
    if (e.message !== "Admin key rejected") showError(e.message);
  } finally {
    el("loading").hidden = true;
  }
}

function collectPayload() {
  const welcomeTemplate = el("welcomeTemplate").value || null;
  const stageTemplates = {};
  const stageNurture = {};

  document.querySelectorAll("#stageRows tr").forEach((row) => {
    const statusId = row.dataset.status;
    const entry = row.querySelector(".entry-select").value;
    if (entry) stageTemplates[statusId] = entry;

    const nudgeTemplate = row.querySelector(".nudge-select").value || null;
    const finalTemplate = row.querySelector(".final-select").value || null;
    if (nudgeTemplate || finalTemplate) {
      stageNurture[statusId] = {
        nudgeTemplate,
        nudgeHours: Number(row.querySelector(".nudge-hours").value),
        finalTemplate,
        finalHours: Number(row.querySelector(".final-hours").value),
      };
    }
  });

  return { welcomeTemplate, stageTemplates, stageNurture };
}

el("saveBtn").addEventListener("click", async () => {
  const btn = el("saveBtn");
  const status = el("saveStatus");
  btn.disabled = true;
  status.textContent = "Saving…";
  status.className = "save-status";
  try {
    await api(`/admin/api/${state.company}/config`, { method: "POST", body: JSON.stringify(collectPayload()) });
    status.textContent = "Saved — takes effect immediately, no restart needed.";
    status.className = "save-status ok";
  } catch (e) {
    status.textContent = e.message;
    status.className = "save-status error";
  } finally {
    btn.disabled = false;
  }
});

el("openChatForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const leadId = el("openChatLeadId").value.trim();
  if (!leadId) return;
  window.open(`/admin/chat?company=${state.company}&leadId=${encodeURIComponent(leadId)}`, "_blank");
});

el("newChatForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const phone = el("newChatPhone").value.trim();
  const template = el("newChatTemplate").value;
  if (!phone || !template) return;
  const status = el("newChatStatus");
  status.textContent = "Sending…";
  status.className = "save-status";
  try {
    await api(`/admin/api/${state.company}/send-new`, {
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

if (!state.adminKey) showAuthDialog();
else loadState();
