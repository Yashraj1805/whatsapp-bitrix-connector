const state = {
  company: getCompany(),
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

document.querySelectorAll("#companySwitch button").forEach((btn) => {
  if (btn.dataset.company === state.company) btn.classList.add("active");
  else btn.classList.remove("active");
  btn.addEventListener("click", () => {
    if (btn.classList.contains("active")) return;
    document.querySelectorAll("#companySwitch button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.company = btn.dataset.company;
    setCompany(state.company);
    history.replaceState(null, "", `/admin/onboarding?company=${state.company}`);
    load();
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

const FIELD_LABELS = {
  webhookUrl: "Bitrix webhook URL",
  outboundToken: "Bitrix outbound token",
  leadAddToken: "Bitrix lead-add token",
  whatsappApiKey: "WhatsApp API key",
  whatsappWebhookSecret: "WhatsApp webhook secret",
};

function statusBadge(ok) {
  return `<span class="tpl-badge ${ok ? "APPROVED" : "pending"}">${ok ? "set" : "not set"}</span>`;
}

function renderStatus(data) {
  el("statusPanel").innerHTML = `
    <h2>${state.company} — ${data.configured ? "configured" : "not fully configured yet"}</h2>
    <div class="status-grid">
      <div>Bitrix webhook URL ${statusBadge(data.webhookUrlSet)}</div>
      <div>Bitrix outbound token ${statusBadge(data.outboundTokenSet)}</div>
      <div>Bitrix lead-add token ${statusBadge(data.leadAddTokenSet)}</div>
      <div>WhatsApp API key ${statusBadge(data.whatsappApiKeySet)}</div>
      <div>WhatsApp webhook secret ${statusBadge(data.whatsappWebhookSecretSet)}</div>
    </div>`;
}

function renderWebhookUrls(data) {
  if (!data.webhookUrls) {
    el("urlWhatsapp").textContent = "PUBLIC_BASE_URL isn't set on this deployment — ask whoever deployed it to add one.";
    el("urlBitrix").textContent = "PUBLIC_BASE_URL isn't set on this deployment — ask whoever deployed it to add one.";
    return;
  }
  el("urlWhatsapp").textContent = data.webhookUrls.whatsappInbound;
  el("urlBitrix").textContent = data.webhookUrls.bitrixOutbound;
}

async function load() {
  showError("");
  el("loading").hidden = false;
  el("content").hidden = true;
  try {
    const data = await api(`/admin/api/${state.company}/connection`);
    renderStatus(data);
    renderWebhookUrls(data);
    el("connForm").reset();
    el("content").hidden = false;
  } catch (e) {
    if (e.message !== "Admin key rejected") showError(e.message);
  } finally {
    el("loading").hidden = true;
  }
}

el("connForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = el("connSaveBtn");
  const status = el("connStatus");
  const payload = {
    webhookUrl: el("webhookUrl").value.trim(),
    outboundToken: el("outboundToken").value.trim(),
    leadAddToken: el("leadAddToken").value.trim(),
    whatsappApiKey: el("whatsappApiKey").value.trim(),
    whatsappWebhookSecret: el("whatsappWebhookSecret").value.trim(),
  };
  btn.disabled = true;
  status.textContent = "Saving…";
  status.className = "save-status";
  try {
    const result = await api(`/admin/api/${state.company}/connection`, { method: "POST", body: JSON.stringify(payload) });
    status.textContent = `Saved: ${result.fieldsSaved.map((f) => FIELD_LABELS[f] || f).join(", ")}.`;
    status.className = "save-status ok";
    await load();
  } catch (e) {
    status.textContent = e.message;
    status.className = "save-status error";
  } finally {
    btn.disabled = false;
  }
});

if (!state.adminKey) showAuthDialog();
else load();
