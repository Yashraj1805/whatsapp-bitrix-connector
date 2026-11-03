import { createHmac, timingSafeEqual } from "node:crypto";

const MAX_SKEW_SEC = 300; // reject anything older than five minutes (replay protection)

/**
 * Verifies a TSG WhatsApp platform webhook delivery: HMAC-SHA256 of
 * `timestamp + "." + rawBody`, keyed with the per-company webhook secret
 * shown when the webhook was added in that platform's dashboard.
 */
export function verifyWebhookSignature(secret, rawBody, timestamp, signature) {
  if (!timestamp || !signature) return false;
  const skew = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(skew) || skew > MAX_SKEW_SEC) return false;

  const expected = `sha256=${createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex")}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}
