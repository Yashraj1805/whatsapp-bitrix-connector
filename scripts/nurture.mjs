// Manual CLI entry point for the stage-aware nurture pass — same logic the
// server now runs automatically on a schedule (see src/nurture.mjs and
// NURTURE_INTERVAL_MINUTES). Handy for a one-off dry run or forcing a pass
// outside the schedule.
//
//   node --env-file=.env scripts/nurture.mjs --company=ACR            # dry run
//   node --env-file=.env scripts/nurture.mjs --company=ACR --send     # really sends

import { runNurture } from "../src/nurture.mjs";

const args = process.argv.slice(2);
const CODE = (args.find((a) => a.startsWith("--company="))?.split("=")[1] || "").toUpperCase();
const SEND = args.includes("--send");
const LIMIT = Number(args.find((a) => a.startsWith("--limit="))?.split("=")[1] ?? Infinity);
// Restrict to one contact while testing — e.g. --phone=+916387805151.
const PHONE_FILTER = args.find((a) => a.startsWith("--phone="))?.split("=")[1]?.replace(/^\+/, "") || null;

if (!["GT", "HH", "ACR"].includes(CODE)) {
  console.error("Pass --company=GT|HH|ACR");
  process.exit(1);
}

try {
  await runNurture(CODE, { send: SEND, phoneFilter: PHONE_FILTER, limit: LIMIT });
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
