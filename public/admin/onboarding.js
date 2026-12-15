import { api, byId, company, companyPicker, mountWorkspace } from "./nav.js";

const form = byId("connectionForm");
const status = byId("pageStatus");
let loadVersion = 0;

async function load(code = company()) {
  const version = ++loadVersion;
  status.textContent = "Loading connection…";
  form.reset();
  try {
    const data = await api(code + "/connection");
    if (version !== loadVersion) return;
    byId("urlWhatsapp").textContent = data.webhookUrls?.whatsappInbound || "Set PUBLIC_BASE_URL to show this URL.";
    byId("urlBitrix").textContent = data.webhookUrls?.bitrixOutbound || "Set PUBLIC_BASE_URL to show this URL.";
    const badge = byId("connectionStatus");
    const ready = data.configured && data.whatsappWebhookSecretSet;
    badge.textContent = ready ? "Sync configured" : "Setup incomplete";
    badge.classList.toggle("positive", ready);
    for (const field of form.querySelectorAll("[data-credential]")) {
      field.textContent = data[field.dataset.credential + "Set"] ? "Saved" : "Missing";
    }
    status.textContent = "";
  } catch (error) {
    if (version === loadVersion) status.textContent = error.message;
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const code = company();
  const status = byId("saveStatus");
  const button = form.querySelector("[type=submit]");
  button.disabled = true;
  status.textContent = "Saving…";
  try {
    await api(code + "/connection", { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(form))) });
    if (code === company()) {
      status.textContent = "Connection saved.";
      await load(code);
    }
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

companyPicker(byId("companySelect"), (code) => {
  byId("saveStatus").textContent = "";
  load(code);
});
mountWorkspace("connections", load);
