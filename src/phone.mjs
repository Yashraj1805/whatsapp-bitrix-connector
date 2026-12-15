/** Normalizes Indian mobile numbers and international numbers to E.164. */
export function normalizePhone(input) {
  if (typeof input !== "string") return null;
  const digits = input.replace(/\D/g, "");
  if (/^\s*(\+|00)/.test(input)) {
    const international = digits.replace(/^00/, "");
    return /^[1-9]\d{7,14}$/.test(international) ? `+${international}` : null;
  }

  if (/^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (/^0[6-9]\d{9}$/.test(digits)) return `+91${digits.slice(1)}`;
  if (/^[1-9]\d{10,14}$/.test(digits)) return `+${digits}`;
  return null;
}
