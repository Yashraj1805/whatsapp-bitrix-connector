/** Normalizes a loosely-formatted Indian/international number to E.164 (e.g. +919810000001), or null if it doesn't look like a phone number. */
export function normalizePhone(input) {
  const raw = input ?? "";
  const d = raw.replace(/\D/g, "");
  if (!d) return null;
  if (d.length === 10 && /^[6-9]/.test(d)) return `+91${d}`;
  if (d.length === 11 && /^0[6-9]/.test(d)) return `+91${d.slice(1)}`;
  if (d.length === 12 && /^91[6-9]/.test(d)) return `+${d}`;
  if (d.length >= 8 && d.length <= 15 && /^\s*(\+|00)/.test(raw)) return `+${d.replace(/^00/, "")}`;
  return null;
}
