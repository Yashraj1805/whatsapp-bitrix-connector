/**
 * Where the admin UI's saved stage-mapping config lives: one JSON file per
 * company under CONFIG_DIR (default ./config, gitignored). Read fresh on
 * every call — cheap (a few KB) and means a save takes effect immediately,
 * with no process restart.
 *
 * NOTE: on Railway (or any platform without a persistent volume mounted at
 * CONFIG_DIR), this directory does not survive a redeploy — a code push
 * resets every company back to whatever's in env vars. That's a deliberate
 * fallback, not a crash, but it means the UI's saved mapping isn't durable
 * there yet without a volume (see README).
 */

import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";

const CONFIG_DIR = process.env.CONFIG_DIR || path.join(process.cwd(), "config");

function filePath(code) {
  return path.join(CONFIG_DIR, `overrides.${code}.json`);
}

export function readConfigOverrides(code) {
  try {
    return JSON.parse(readFileSync(filePath(code), "utf8"));
  } catch {
    return {};
  }
}

/**
 * Merges onto whatever's already saved rather than replacing the file
 * outright — a save from the stage-mapping page and a save from the
 * connection-credentials page touch different keys of the same file, and
 * neither should blow away the other's fields. Atomic-ish write (temp file,
 * then rename) so a crash mid-write can't leave a half-written,
 * unparseable JSON file behind.
 */
export function writeConfigOverrides(code, overrides) {
  const merged = { ...readConfigOverrides(code), ...overrides };
  mkdirSync(CONFIG_DIR, { recursive: true });
  const target = filePath(code);
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, JSON.stringify(merged, null, 2));
  renameSync(tmp, target);
}
