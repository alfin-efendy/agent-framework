// Work-root and filesystem helpers for the acceptance suite (spec section 16; plan
// task T11).
//
// Every suite writes its isolated harness homes, filled capability records and
// observations UNDER its own private work-root subdirectory
// (`<AFW_WORK_ROOT>/suites/<suite id>/`), so parallel suites never collide and no
// machine-specific path is ever baked in. The work root is resolved through the
// validated bootstrap resolver (AGENTS.md "The work root — no machine-specific
// paths"), which fails closed when `AFW_WORK_ROOT` is unset, resolves inside the
// repository, or resolves onto the system drive.

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { repoRoot, resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";

/** The Windows/POSIX system variables a child needs to resolve and run executables. */
const SYSTEM_ENV_KEYS = [
  "PATH",
  "Path",
  "SystemDrive",
  "SystemRoot",
  "windir",
  "ComSpec",
  "PATHEXT",
] as const;

/** The resolved repository root (physical absolute path). */
export function resolvedRepoRoot(): string {
  return repoRoot();
}

/** The resolved external work root (physical absolute path, off the system drive). */
export function resolvedWorkRoot(): string {
  return resolveWorkRoot().workRoot;
}

/**
 * A suite's private work-root subdirectory, created on demand:
 * `<AFW_WORK_ROOT>/suites/<suiteId>/`. Each gate and the probe use their own
 * suite id, so their homes and records never collide.
 */
export function suiteRoot(suiteId: string): string {
  const base = path.join(resolvedWorkRoot(), "suites", suiteId);
  mkdirSync(base, { recursive: true });
  return base;
}

/** A fresh, uniquely named directory under a suite root. */
export function freshDir(suiteId: string, label: string): string {
  return mkdtempSync(path.join(suiteRoot(suiteId), `${label}-`));
}

/** Write a JSON file (pretty-printed, LF, trailing newline), creating parents. */
export function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/** Read and parse a JSON file. */
export function readJson<T = unknown>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, "utf8")) as T;
}

/**
 * The environment a committed-target child launch (the MCP server, a hook adapter,
 * a checker) inherits: the work-root contract, PATH and the Windows system
 * variables, plus caller overrides. No credential and no machine-specific literal
 * is added here (AGENTS.md: credentials are bring-your-own; no committed path).
 */
export function childEnv(overrides: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of [
    "AFW_WORK_ROOT",
    "BUN_INSTALL_CACHE_DIR",
    ...SYSTEM_ENV_KEYS,
    "TEMP",
    "TMP",
    "TMPDIR",
  ]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return { ...env, ...overrides };
}

/**
 * A MINIMAL allow-listed environment for launching a real harness host (or its
 * `--version` probe), built from scratch rather than copying the invoking user's
 * `process.env` (review T11 non-blocking: build a minimal child env, do not copy the
 * parent and delete one variable). It carries ONLY the system variables a child
 * needs to resolve executables, a work-root-private `HOME`/`USERPROFILE` and
 * `TEMP`/`TMP`/`TMPDIR` (so no real user home, login, cache or temp is read or
 * written), and the caller's explicit overrides (the loopback provider endpoint and
 * offline key, the isolated config directory, the worktree root). No other
 * credential, provider selector or home-directory setting from the parent leaks in.
 */
export function minimalHostEnv(
  privateDir: string,
  overrides: Record<string, string> = {},
): Record<string, string> {
  const home = path.join(privateDir, "home");
  const tmp = path.join(privateDir, "tmp");
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  const env: Record<string, string> = {};
  for (const key of SYSTEM_ENV_KEYS) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  // A private home and temp under the work root: no real user home, login or cache.
  env["HOME"] = home;
  env["USERPROFILE"] = home;
  env["TEMP"] = tmp;
  env["TMP"] = tmp;
  env["TMPDIR"] = tmp;
  return { ...env, ...overrides };
}
