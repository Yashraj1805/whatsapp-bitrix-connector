const codes = ["ACR", "GT", "HH"];
const auth = new EventTarget();
let adminKey = localStorage.getItem("adminKey") || "";

export const byId = (id) => document.getElementById(id);
export const node = (tag, className, text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text != null) element.textContent = text;
  return element;
};

export function company() {
  const code = (new URLSearchParams(location.search).get("company") || localStorage.getItem("company") || "ACR").toUpperCase();
  return codes.includes(code) ? code : "ACR";
}

export function companyPicker(select, change) {
  for (const code of codes) select.add(new Option(code, code));
  select.value = company();
  select.addEventListener("change", () => {
    const code = select.value;
    localStorage.setItem("company", code);
    const url = new URL(location.href);
    url.searchParams.set("company", code);
    history.replaceState(null, "", url);
    for (const link of byId("workspaceNav").querySelectorAll(".nav-link")) {
      const destination = new URL(link.href);
      destination.searchParams.set("company", code);
      link.href = destination;
    }
    change(code);
  });
}

export function chatLink(code, id) {
  return "/admin/chat?" + new URLSearchParams({ company: code, leadId: id });
}

export function mountWorkspace(active, load) {
  const menu = byId("workspaceNav");
  const brand = node("a", "brand");
  brand.href = "/admin/dashboard";
  const mark = node("span", "brand-mark", "W");
  mark.setAttribute("aria-hidden", "true");
  brand.append(mark, node("span", "brand-name", "Message Desk"));
  menu.append(brand);
  const links = node("nav", "nav-links");
  links.setAttribute("aria-label", "Workspace");
  for (const [id, text, glyph, href] of [
    ["inbox", "Inbox", "▤", "/admin/dashboard"],
    ["templates", "Templates", "▧", "/admin/templates"],
    ["connections", "Connections", "⚙", "/admin/onboarding"],
  ]) {
    const link = node("a", "nav-link");
    link.href = href + "?company=" + company();
    if (active === id) link.setAttribute("aria-current", "page");
    const icon = node("span", "nav-icon", glyph);
    icon.setAttribute("aria-hidden", "true");
    link.append(icon, node("span", "", text));
    links.append(link);
  }
  const lock = node("button", "button ghost lock-button", "Lock workspace");
  lock.type = "button";
  lock.addEventListener("click", () => {
    localStorage.removeItem("adminKey");
    location.reload();
  });
  menu.append(links, lock);

  const dialog = byId("chatAuthDialog");
  const form = byId("authForm");
  const input = byId("authInput");
  function showAuth(reason = "") {
    byId("authStatus").textContent = reason;
    for (const open of document.querySelectorAll("#workspaceContent dialog[open]")) open.close();
    byId("workspaceContent").hidden = true;
    if (!dialog.open) dialog.showModal();
  }

  auth.addEventListener("locked", () => showAuth("The access key was rejected. Enter the current key."));
  dialog.addEventListener("cancel", (event) => event.preventDefault());
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const key = input.value.trim();
    if (!key) return;
    adminKey = key;
    localStorage.setItem("adminKey", key);
    input.value = "";
    dialog.close();
    byId("workspaceContent").hidden = false;
    load();
  });

  if (adminKey) {
    byId("workspaceContent").hidden = false;
    load();
  } else {
    showAuth();
  }
}

export async function api(path, options = {}) {
  const res = await fetch("/admin/api/" + path, {
    ...options,
    headers: { "Content-Type": "application/json", "x-admin-key": adminKey, ...options.headers },
  });
  if (res.status === 401) {
    adminKey = "";
    localStorage.removeItem("adminKey");
    auth.dispatchEvent(new Event("locked"));
    throw new Error("Unlock the workspace to continue.");
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "The request failed. Try again.");
  return data;
}

export function avatar(name, className = "") {
  const text = String(name || "?").trim();
  const initials = text.split(/\s+/).slice(0, 2).map((piece) => Array.from(piece)[0]).join("");
  return node("span", "avatar " + className, initials.toUpperCase());
}

export function timeLabel(value, style = "recent") {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.getTime())) return "";
  if (style === "date") return date.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
  if (style === "time" || date.toDateString() === new Date().toDateString()) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  return date.toLocaleDateString([], { day: "numeric", month: "short" });
}

export function renderChats(target, chats, code, { activeLead, compact = false } = {}) {
  target.replaceChildren();
  if (!chats.length) {
    target.append(node("p", "empty-state", "No conversations to show."));
    return;
  }

  for (const chat of chats) {
    const row = node(chat.leadId ? "a" : "div", "conversation-row");
    if (chat.leadId) row.href = chatLink(code, chat.leadId);
    if (String(chat.leadId) === activeLead) row.setAttribute("aria-current", "page");
    const content = node("span", "conversation-content");
    const top = node("span", "conversation-line");
    top.append(node("strong", "truncate", chat.name || chat.phone || "Unknown contact"), node("time", "conversation-time", timeLabel(chat.lastMessageAt)));
    const bottom = node("span", "conversation-line");
    bottom.append(node("span", "conversation-preview truncate", chat.preview || chat.phone || "No messages yet"));
    if (chat.unread > 0) bottom.append(node("span", "unread-count", String(chat.unread)));
    content.append(top, bottom);
    if (!chat.leadId && !compact) content.append(node("span", "unlinked-label", "Waiting for a Bitrix lead"));
    row.append(avatar(chat.name || chat.phone), content);
    target.append(row);
  }
}

export function formatTemplateName(name) {
  return String(name).replace(/_/g, " ").replace(/^\p{Ll}/u, (letter) => letter.toUpperCase());
}
