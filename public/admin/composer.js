import { splitTemplateText, templateVariables } from "./template-format.mjs";
import { formatTemplateName, node } from "./nav.js";

export function templateLabel(template) {
  return formatTemplateName(template.name) + (template.language ? " · " + template.language : "");
}

function renderText(target, text, onInput, values, groups) {
  for (const part of splitTemplateText(text)) {
    if (!part.key) {
      target.append(document.createTextNode(part.text));
      continue;
    }
    if (!onInput) {
      target.append(node("span", "variable-chip", part.key));
      continue;
    }
    const input = node("input", "inline-variable");
    input.type = "text";
    input.placeholder = part.key.match(/^\d+$/) ? "Variable " + part.key : part.key.replaceAll("_", " ");
    input.setAttribute("aria-label", "Template variable " + part.key);
    const resize = (field) => {
      const length = Math.max(field.placeholder.length, Array.from(field.value).length);
      field.size = Math.max(8, Math.min(length + 3, 44));
    };
    input.required = true;
    input.value = values.get(part.key) ?? "";
    resize(input);
    const inputs = groups.get(part.key) ?? [];
    inputs.push(input);
    groups.set(part.key, inputs);
    input.addEventListener("input", () => {
      values.set(part.key, input.value);
      for (const peer of inputs) {
        if (peer !== input) peer.value = input.value;
        resize(peer);
      }
    });
    target.append(input);
  }
}

export function renderTemplate(target, template, values) {
  target.replaceChildren();
  const groups = new Map();
  for (const [type, text] of [["header", template.headerText], ["body", template.bodyText], ["footer", template.footerText]]) {
    if (!text) continue;
    const block = node("div", "template-" + type);
    renderText(block, text, Boolean(values), values, groups);
    target.append(block);
  }
  if (template.buttons?.length) {
    const buttons = node("div", "template-buttons");
    for (const button of template.buttons) {
      const row = node("div", "template-button");
      renderText(row, button.text, Boolean(values), values, groups);
      if (splitTemplateText(button.url).some((part) => part.key)) {
        const url = node("div", "template-url");
        renderText(url, button.url, Boolean(values), values, groups);
        row.append(url);
      }
      buttons.append(row);
    }
    target.append(buttons);
  }
  if (!target.childNodes.length) target.append(node("p", "muted", "Text preview unavailable."));
}

export function createComposer(form) {
  const select = form.querySelector("[data-template-picker]");
  const preview = form.querySelector("[data-template-preview]");
  const submit = form.querySelector("[type=submit]");
  const drafts = new Map();
  let templates = new Map();
  let busy = false;

  function update() {
    const template = templates.get(select.value);
    preview.hidden = !template;
    submit.disabled = busy || !template;
    preview.replaceChildren();
    if (!template) return;
    if (!drafts.has(select.value)) drafts.set(select.value, new Map());
    renderTemplate(preview, template, drafts.get(select.value));
  }

  const keyFor = (template) => JSON.stringify([template.name, template.language]);
  select.addEventListener("change", update);
  return {
    setTemplates(items, { reset = false } = {}) {
      if (reset) drafts.clear();
      const selected = reset ? "" : select.value;
      templates = new Map(items.filter((item) => item.status === "APPROVED").map((item) => [keyFor(item), item]));
      select.replaceChildren(new Option(templates.size ? "Choose a template" : "No approved templates", ""));
      for (const [key, template] of templates) select.add(new Option(templateLabel(template), key));
      if (templates.has(selected)) select.value = selected;
      update();
    },
    payload() {
      const template = templates.get(select.value);
      if (!template) throw new Error("Choose a template to send.");
      const draft = drafts.get(select.value);
      const fields = templateVariables(template).map((key) => {
        const value = draft?.get(key)?.trim();
        if (!value) throw new Error("Fill all highlighted variables before sending.");
        return [key, value];
      });
      return { template: template.name, language: template.language, variables: Object.fromEntries(fields) };
    },
    setBusy(value) {
      busy = value;
      submit.disabled = busy || !templates.has(select.value);
      select.disabled = busy;
      for (const input of preview.querySelectorAll("input")) input.disabled = busy;
    },
    clear() {
      drafts.delete(select.value);
      select.value = "";
      update();
    },
  };
}
