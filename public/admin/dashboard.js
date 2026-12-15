import { api, byId, chatLink, company, companyPicker, mountWorkspace, node, renderChats, timeLabel } from "./nav.js";
import { createComposer } from "./composer.js";

let chats = [];
let filter = "all";
let loadVersion = 0;
const status = byId("pageStatus");
const modal = byId("newChatDialog");
const form = byId("newChatForm");
const composer = createComposer(form);
const sendStatus = form.querySelector("[data-send-status]");
let recipientCompany;

function showConversations() {
  const query = byId("chatSearch").value.trim().toLowerCase();
  const results = chats.filter((chat) => {
    if (filter === "unread" && !chat.unread) return false;
    if (filter === "linked" && !chat.leadId) return false;
    return [chat.name, chat.phone, chat.preview].some((part) => String(part ?? "").toLowerCase().includes(query));
  });
  renderChats(byId("recentChats"), results, company());
}

function showActivity(data) {
  const stats = byId("activityStats");
  const campaigns = byId("campaignList");
  stats.replaceChildren();
  campaigns.replaceChildren();
  if (!data?.configured) {
    stats.append(node("div", "empty-state", "Connect this company to view activity."));
    campaigns.append(node("p", "empty-state", "Campaigns will appear here."));
    return;
  }
  for (const [label, value] of [
    ["Total chats", data.totalChats],
    ["Unread chats", data.unread],
    ["Open reply windows", data.openWindow],
    ["Campaigns", data.campaigns.count],
  ]) {
    const metric = node("div", "metric");
    metric.append(node("dt", "", label), node("dd", "", new Intl.NumberFormat().format(value)));
    stats.append(metric);
  }

  if (!data.campaigns.items.length) campaigns.append(node("p", "empty-state", "No campaigns to show."));
  for (const item of data.campaigns.items.slice(0, 6)) {
    const row = node("div", "campaign-row");
    row.append(node("strong", "", item.name), node("span", "muted",
      [item.status, timeLabel(item.createdAt, "date")].filter(Boolean).join(" · ")));
    campaigns.append(row);
  }
}

async function load(code = company()) {
  const version = ++loadVersion;
  byId("newChatButton").disabled = false;
  status.textContent = "Loading conversations…";
  byId("recentChats").replaceChildren();
  const inbox = api(code + "/recent-chats?limit=25").then(({ chats: items }) => {
    if (version !== loadVersion) return;
    chats = items;
    showConversations();
    status.textContent = "";
  }).catch((error) => {
    if (version !== loadVersion) return;
    chats = [];
    showConversations();
    status.textContent = error.message;
  });
  const activity = api("dashboard").then(({ companies }) => {
    if (version === loadVersion) showActivity(companies[code]);
  }).catch(() => {
    if (version === loadVersion) showActivity(null);
  });
  await Promise.all([inbox, activity]);
}

byId("chatSearch").addEventListener("input", showConversations);
for (const control of document.querySelectorAll("[data-filter]")) {
  control.addEventListener("click", () => {
    filter = control.dataset.filter;
    for (const button of document.querySelectorAll("[data-filter]")) {
      button.setAttribute("aria-pressed", String(button === control));
    }
    showConversations();
  });
}
byId("refreshInbox").addEventListener("click", () => load());
byId("findLeadForm").addEventListener("submit", (event) => {
  event.preventDefault();
  location.href = chatLink(company(), byId("findLead").value.trim());
});
byId("newChatButton").addEventListener("click", async () => {
  recipientCompany = company();
  const requestCompany = recipientCompany;
  byId("newChatCompany").textContent = requestCompany + " workspace";
  composer.setTemplates([], { reset: true });
  sendStatus.textContent = "Loading templates…";
  modal.showModal();
  try {
    const { templates } = await api(requestCompany + "/templates");
    if (!modal.open || requestCompany !== recipientCompany) return;
    composer.setTemplates(templates);
    sendStatus.textContent = "";
  } catch (error) {
    sendStatus.textContent = error.message;
  }
});
byId("closeNewChat").addEventListener("click", () => modal.close());
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  composer.setBusy(true);
  sendStatus.textContent = "Sending…";
  try {
    const body = { ...composer.payload(), phone: byId("newChatPhone").value };
    await api(recipientCompany + "/send-new", { method: "POST", body: JSON.stringify(body) });
    composer.clear();
    byId("newChatPhone").value = "";
    modal.close();
    status.textContent = "Template sent to " + body.phone.trim() + ".";
  } catch (error) {
    sendStatus.textContent = error.message;
  } finally {
    composer.setBusy(false);
  }
});

companyPicker(byId("companySelect"), load);
mountWorkspace("inbox", load);
