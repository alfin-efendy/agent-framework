// Isolated harness environments for the install, validator and loader steps.
//
// A harness child inherits ONLY an allowlist of non-secret platform launch
// essentials from the operator's environment plus the validated work-root
// contract, and every home/config/data/cache/temp variable is redirected under an
// isolated home. Credentials are bring-your-own and live in the harness's own
// configuration; nothing here reads, copies or forwards one.

import { mkdirSync } from "node:fs";
import { join } from "node:path";

/** Platform launch essentials a child may inherit (compared case-folded). */
const ALLOWED_KEYS: ReadonlySet<string> = new Set(
  ["PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "OS", "LANG", "LC_ALL", "LC_CTYPE", "TZ"],
);

/** The work-root contract variables (non-secret configuration pointers). */
const WORK_ROOT_KEYS = ["AFW_WORK_ROOT", "AFW_FORBIDDEN_NAMES_FILE"] as const;

/** The allowlisted base environment, plus explicit overrides. */
export function harnessBaseEnv(overrides: Readonly<Record<string, string>> = {}, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && ALLOWED_KEYS.has(key.toUpperCase())) env[key] = value;
  }
  for (const key of WORK_ROOT_KEYS) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...overrides };
}

/**
 * Redirect every home / config / data / cache / temp variable under `home`, so a
 * harness run inherits none of the operator's configuration or state.
 */
export function isolatedHarnessHome(home: string): Record<string, string> {
  const sub = (name: string): string => {
    const dir = join(home, "env", name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const homeDir = sub("home");
  return {
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: sub("appdata"),
    LOCALAPPDATA: sub("localappdata"),
    XDG_CONFIG_HOME: sub("xdg-config"),
    XDG_DATA_HOME: sub("xdg-data"),
    XDG_CACHE_HOME: sub("xdg-cache"),
    XDG_STATE_HOME: sub("xdg-state"),
    TEMP: sub("temp"),
    TMP: sub("temp"),
    TMPDIR: sub("temp"),
    BUN_INSTALL_CACHE_DIR: sub("bun-cache"),
  };
}

/** The isolated user-home directory `isolatedHarnessHome` created for `home`. */
export function isolatedUserHome(home: string): string {
  return join(home, "env", "home");
}
