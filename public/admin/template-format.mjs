export function splitTemplateText(text) {
  return String(text ?? "").split(/\{\{\s*([A-Za-z_][\w]*|[1-9]\d*)\s*\}\}/)
    .map((value, index) => index % 2 ? { key: value } : { text: value });
}

export function templateVariables(template) {
  const text = [
    template.headerText, template.bodyText, template.footerText,
    ...(template.buttons ?? []).flatMap((button) => [button.text, button.url]),
  ];
  return [...new Set(text.flatMap((part) => splitTemplateText(part).filter((token) => token.key).map((token) => token.key)))];
}
