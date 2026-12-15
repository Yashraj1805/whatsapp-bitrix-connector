import { api, avatar, byId, company, mountWorkspace, node, renderChats, timeLabel } from "./nav.js";
import { createComposer } from "./composer.js";

const code = company();
const leadId = new URLSearchParams(location.search).get("leadId") || "";
const route = code + "/chat/" + leadId;
const form = byId("replyForm");
const composer = createComposer(form);
const sendStatus = form.querySelector("[data-send-status]");
const status = byId("pageStatus");
let chats = [];
let loaded = false;
let loading = false;
let templateSignature = "";
let messageSignature = "";

function renderSidebar() {
  const query = byId("chatSideSearch").value.trim().toLowerCase();
  renderChats(byId("chatSideList"), chats.filter((chat) =>
    [chat.name, chat.phone].some((part) => String(part ?? "").toLowerCase().includes(query))
  ), code, { activeLead: leadId, compact: true });
}

function renderLead(lead) {
  const name = lead.name || lead.phone || "Unnamed lead";
  byId("chatAvatar").replaceChildren(avatar(name));
  byId("chatName").textContent = name;
  byId("chatPhone").textContent = lead.phone || "No phone on file";
  const link = byId("bitrixLink");
  link.hidden = !lead.bitrixUrl;
  if (lead.bitrixUrl) link.href = lead.bitrixUrl;
  const details = byId("leadFields");
  details.replaceChildren();
  const fields = [
    ["Lead", "#" + lead.id], ["Stage", lead.stageName || "—"],
    ["Assigned to", lead.assignedToName || lead.assignedToId || "—"],
    ...(lead.extraFields ?? []).map((field) => [field.label, field.value]),
  ];
  for (const [label, value] of fields) {
    const entry = node("div", "lead-field");
    entry.append(node("dt", "", label), node("dd", "", value));
    details.append(entry);
  }
  const windowStatus = byId("windowStatus");
  windowStatus.textContent = lead.windowOpen ? "Reply window open" : "Template required";
  windowStatus.classList.toggle("positive", lead.windowOpen);
}

function messageText(message) {
  if (message.body || message.text) return message.body || message.text;
  if (typeof message.template === "string") return message.template;
  const labels = { image: "Photo", video: "Video", document: "Document", audio: "Audio message", sticker: "Sticker" };
  return labels[message.type] ?? "Message";
}

function renderThread(messages) {
  const thread = byId("chatThread");
  const signature = JSON.stringify(messages);
  if (signature === messageSignature) return;
  const shouldScroll = !loaded || thread.scrollHeight - thread.scrollTop - thread.clientHeight < 64;
  messageSignature = signature;

  const content = node("div", "thread-content");
  if (!messages.length) content.append(node("p", "thread-empty", "No messages yet. Choose an approved template to start the conversation."));
  let lastDate = "";
  for (const message of messages) {
    const date = message.created_at ?? message.timestamp;
    const label = timeLabel(date, "date");
    if (label && label !== lastDate) {
      content.append(node("div", "day-divider", label));
      lastDate = label;
    }
    const outbound = message.direction === "out" || message.sender === "business" || message.from === "business";
    const row = node("div", outbound ? "message-row outgoing" : "message-row incoming");
    const bubble = node("div", "message-bubble");
    if (message.type === "template") bubble.append(node("span", "message-type", "Template"));
    bubble.append(node("div", "message-text", messageText(message)));
    const meta = node("div", "message-meta");
    meta.append(node("time", "", timeLabel(date, "time")));
    if (outbound && message.status) {
      const labels = { failed: "Failed", read: "Read", delivered: "Delivered", sent: "Sent" };
      if (labels[message.status]) meta.append(node("span", message.status === "failed" ? "error" : "", labels[message.status]));
    }
    bubble.append(meta);
    row.append(bubble);
    content.append(row);
  }
  thread.replaceChildren(content);
  if (shouldScroll) thread.scrollTop = thread.scrollHeight;
}

async function load({ refreshSidebar = false } = {}) {
  if (!/^\d+$/.test(leadId)) {
    status.textContent = "Open a linked conversation from the inbox or Bitrix.";
    return;
  }
  if (loading) return;
  loading = true;
  if (!loaded) status.textContent = "Loading conversation…";
  if (refreshSidebar) {
    api(code + "/recent-chats?limit=25").then((data) => {
      chats = data.chats;
      renderSidebar();
    }).catch(() => byId("chatSideList").replaceChildren(node("p", "empty-state", "Recent chats are unavailable.")));
  }
  try {
    const { lead, messages, templates } = await api(route);
    renderLead(lead);
    renderThread(messages);
    const nextSignature = JSON.stringify(templates);
    if (templateSignature !== nextSignature) {
      composer.setTemplates(templates);
      templateSignature = nextSignature;
    }
    form.hidden = !lead.phone;
    loaded = true;
    status.textContent = lead.phone ? "" : "Add a phone number in Bitrix to send a template.";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    loading = false;
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  composer.setBusy(true);
  sendStatus.textContent = "Sending…";
  try {
    await api(route + "/send", { method: "POST", body: JSON.stringify(composer.payload()) });
    composer.clear();
    sendStatus.textContent = "Template sent.";
    setTimeout(() => load({ refreshSidebar: true }), 900);
  } catch (error) {
    sendStatus.textContent = error.message;
  } finally {
    composer.setBusy(false);
  }
});

const detailsToggle = byId("detailsToggle");
const detailPanel = byId("leadDetails");
const setDetails = (open) => {
  detailPanel.hidden = !open;
  detailsToggle.setAttribute("aria-expanded", String(open));
  byId("workspaceContent").classList.toggle("show-details", open);
};
detailsToggle.addEventListener("click", () => setDetails(detailPanel.hidden));
setDetails(matchMedia("(min-width: 1180px)").matches);
byId("chatWorkspaceName").textContent = code + " workspace";
byId("backToInbox").href = "/admin/dashboard?company=" + code;
byId("chatSideSearch").addEventListener("input", renderSidebar);
mountWorkspace("inbox", () => load({ refreshSidebar: true }));
setInterval(() => {
  if (loaded && !byId("workspaceContent").hidden && document.visibilityState === "visible") load();
}, 15000);
