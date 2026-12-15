import { api, byId, company, companyPicker, formatTemplateName, mountWorkspace, node } from "./nav.js";
import { renderTemplate, templateLabel } from "./composer.js";
import { templateVariables } from "./template-format.mjs";

let templates = [];
let selected;
let rows = [];
let loadVersion = 0;
const status = byId("pageStatus");
const saveStatus = byId("saveStatus");
const configForm = byId("automationForm");

function showPreview(template) {
  const target = byId("libraryPreview");
  byId("templateMeta").textContent = template ? templateLabel(template) : "";
  if (template) renderTemplate(target, template);
  else target.replaceChildren(node("p", "muted", "Choose a template to see its message."));
}

function showLibrary() {
  const query = byId("templateSearch").value.trim().toLowerCase();
  const entries = templates.filter((entry) =>
    [entry.name, formatTemplateName(entry.name), entry.language, entry.bodyText].some((value) => value?.toLowerCase().includes(query))
  );
  const list = byId("templateList");
  list.replaceChildren();
  if (!entries.length) list.append(node("p", "empty-state", "No templates match your search."));
  if (!entries.includes(selected)) selected = entries[0];
  for (const entry of entries) {
    const button = node("button", "template-list-row");
    button.type = "button";
    button.setAttribute("aria-pressed", String(selected === entry));
    button.append(node("span", "truncate", templateLabel(entry)), node("span", entry.status === "APPROVED" ? "chip positive" : "chip", entry.status?.toLowerCase() || "unknown"));
    button.addEventListener("click", () => {
      selected = entry;
      for (const sibling of list.querySelectorAll("button")) sibling.setAttribute("aria-pressed", String(sibling === button));
      showPreview(entry);
    });
    list.append(button);
  }
  showPreview(selected);
}

function populate(select, current) {
  const names = new Set();
  for (const template of templates) {
    if (template.status === "APPROVED" && templateVariables(template).every((key) =>
      ["1", "name", "customer_name", "first_name"].includes(key)
    )) names.add(template.name);
  }
  select.replaceChildren(new Option("Off", ""));
  for (const name of names) select.add(new Option(formatTemplateName(name), name));
  if (current && !names.has(current)) select.add(new Option(current + " (unavailable)", current));
  select.value = current || "";
}

function labeled(label, input) {
  const wrapper = node("label");
  wrapper.append(node("span", "", label), input);
  return wrapper;
}

function setupAutomation(data) {
  populate(byId("welcomeTemplate"), data.config.welcomeTemplate);
  rows = [];
  const container = byId("stageRows");
  container.replaceChildren();
  for (const stage of data.stages) {
    const config = data.config.stageNurture[stage.statusId] ?? {};
    const group = node("fieldset", "sequence");
    group.append(node("legend", "", stage.name));
    const entry = node("select");
    const nudge = node("select");
    const final = node("select");
    populate(entry, data.config.stageTemplates[stage.statusId]);
    populate(nudge, config.nudgeTemplate);
    populate(final, config.finalTemplate);
    const fields = node("div", "sequence-fields");
    const hours = (value) => {
      const input = node("input");
      Object.assign(input, { type: "number", min: 0.1, step: "any", required: true, value });
      return input;
    };
    const nudgeHours = hours(config.nudgeHours ?? 6);
    const finalHours = hours(config.finalHours ?? 24);
    fields.append(labeled("On stage entry", entry), labeled("Nudge", nudge), labeled("Nudge after (hours)", nudgeHours),
      labeled("Final message", final), labeled("Final after (hours)", finalHours));
    group.append(fields);
    container.append(group);
    rows.push({ id: stage.statusId, entry, nudge, final, nudgeHours, finalHours });
  }
  byId("automationPanel").hidden = false;
}

async function load(code = company()) {
  const version = ++loadVersion;
  byId("automationPanel").hidden = true;
  status.textContent = "Loading templates…";
  saveStatus.textContent = "";
  templates = [];
  selected = null;
  showLibrary();
  try {
    const data = await api(code + "/state");
    if (version !== loadVersion) return;
    templates = data.templates;
    showLibrary();
    setupAutomation(data);
    status.textContent = "";
  } catch {
    try {
      const data = await api(code + "/templates");
      if (version !== loadVersion) return;
      templates = data.templates;
      showLibrary();
      status.textContent = "Connect Bitrix to manage automatic messages.";
    } catch (error) {
      if (version === loadVersion) status.textContent = error.message;
    }
  }
}

configForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const code = company();
  const button = configForm.querySelector("[type=submit]");
  button.disabled = true;
  saveStatus.textContent = "Saving…";
  const stageTemplates = Object.fromEntries(rows.filter((row) => row.entry.value).map((row) => [row.id, row.entry.value]));
  const stageNurture = Object.fromEntries(rows.filter((row) => row.nudge.value || row.final.value).map((row) => [row.id, {
    nudgeTemplate: row.nudge.value || null, nudgeHours: Number(row.nudgeHours.value),
    finalTemplate: row.final.value || null, finalHours: Number(row.finalHours.value),
  }]));
  try {
    await api(code + "/config", {
      method: "POST", body: JSON.stringify({ welcomeTemplate: byId("welcomeTemplate").value || null, stageTemplates, stageNurture }),
    });
    if (code === company()) saveStatus.textContent = "Automation saved.";
  } catch (error) {
    if (code === company()) saveStatus.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

byId("templateSearch").addEventListener("input", showLibrary);
companyPicker(byId("companySelect"), load);
mountWorkspace("templates", load);
