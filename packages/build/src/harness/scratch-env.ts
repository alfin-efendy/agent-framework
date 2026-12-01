// The validated scratch environment every harness spawn runs in (spec 12 and 14).
//
// A harness child must never see the operator's own configuration. Before ANY
// harness process starts — `--version` discovery included — its environment is
// checked here, and a violation refuses the spawn before anything is started:
//   - every home / config / data / cache / temp variable is present and resolves
//     strictly INSIDE the validated external work root, never at, above or inside
//     the configuration of the operator's own profile;
//   - the harness's own configuration home (`CODEX_HOME`, `HERMES_HOME`,
//     `COPILOT_HOME`, `CLAUDE_CONFIG_DIR`) is named explicitly and is checked the
//     same way, so a harness can never fall back to its default home;
//   - exactly one PATH is named and every entry is absolute: the command resolves
//     on that PATH only, never on the parent process's PATH; under WSL no entry may
//     be a Windows drive mount (a Windows binary started through interop would not
//     receive the scratch variables and would run against the operator's profile);
//   - the working directory lies inside the work root.
// Reasons name variables, never their values (no machine path is reported).

import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import { harnessBaseEnv, isolatedHarnessHome } from "./env.ts";

/** Every harness a Phase-1 leg, install, validator or loader fixture may start. */
export const HARNESS_KINDS = ["claude", "codex", "agy", "opencode", "pi", "hermes", "copilot", "cursor"] as const;
export type HarnessKind = typeof HARNESS_KINDS[number];

/**
 * The configuration-home variables each harness reads in place of its default home,
 * with the scratch subdirectory each one is redirected to. A harness listed with no
 * variable keeps its state under the redirected user home (or an explicit argument).
 */
export const HARNESS_CONFIG_HOMES: Readonly<Record<HarnessKind, Readonly<Record<string, string>>>> = Object.freeze({
  claude: Object.freeze({ CLAUDE_CONFIG_DIR: "config" }),
  codex: Object.freeze({ CODEX_HOME: "codex" }),
  agy: Object.freeze({}),
  opencode: Object.freeze({}),
  pi: Object.freeze({}),
  hermes: Object.freeze({ HERMES_HOME: "hermes" }),
  copilot: Object.freeze({ COPILOT_HOME: "copilot" }),
  cursor: Object.freeze({}),
});

/** The command name each harness is started by. */
export const HARNESS_COMMANDS: Readonly<Record<string, HarnessKind>> = Object.freeze({
  claude: "claude", codex: "codex", agy: "agy", opencode: "opencode", pi: "pi", hermes: "hermes", copilot: "copilot", "cursor-agent": "cursor",
});

/** The home / config / data / cache / temp variables every harness spawn must redirect. */
export const ISOLATED_HOME_KEYS = [
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  "TEMP", "TMP", "TMPDIR",
] as const;

/** Further state-location variables that, when present, must also stay inside the work root. */
const OPTIONAL_STATE_KEYS = [
  "XDG_RUNTIME_DIR", "BUN_INSTALL_CACHE_DIR", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR",
  ...new Set(Object.values(HARNESS_CONFIG_HOMES).flatMap((homes) => Object.keys(homes))),
];

/** Variables a Windows program may compose a home from; a scratch environment never carries them. */
const FORBIDDEN_KEYS = ["HOMEDRIVE", "HOMEPATH"];

/** A refused harness spawn: the scratch environment did not prove isolation. */
export class HarnessIsolationError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`harness spawn refused before start: the scratch environment is not isolated (${problems.join("; ")})`);
    this.name = "HarnessIsolationError";
  }
}

/** What a spawn is about to do: the harness, the command and the working directory. */
export interface HarnessSpawnCheck {
  readonly harness?: HarnessKind | undefined;
  readonly command?: string | undefined;
  readonly cwd?: string | undefined;
  /** The validated work root (defaults to the environment contract's `resolveWorkRoot`). */
  readonly workRoot?: string | undefined;
  /** Whether WSL interop is active (defaults to `wslInteropActive()`; injectable for tests). */
  readonly wsl?: boolean | undefined;
}

const fold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);

/** The physical path of `p`: the real path of its nearest existing ancestor, re-joined. */
function physicalPath(p: string): string {
  let current = resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return rest.length > 0 ? join(real, ...[...rest].reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(p);
      rest.push(basename(current));
      current = parent;
    }
  }
}

function components(p: string): string[] {
  return resolve(p).split(/[\\/]+/).filter((s) => s.length > 0).map(fold);
}

/** True when `child` is `parent` or lies beneath it (whole components, case-folded on Windows). */
function within(child: string, parent: string): boolean {
  const c = components(child);
  const p = components(parent);
  return c.length >= p.length && p.every((segment, index) => c[index] === segment);
}

/** The first path component of `child` below `parent` (`child` must lie within `parent`). */
function firstSegmentBelow(child: string, parent: string): string | undefined {
  return components(child)[components(parent).length];
}

/**
 * The operator's own profile directories (the user home this process runs under).
 * A scratch value may never name one, contain one, or sit inside its configuration.
 */
function operatorProfiles(): string[] {
  const candidates = new Set<string>();
  try {
    candidates.add(homedir());
  } catch {
    // no resolvable home
  }
  for (const key of ["USERPROFILE", "HOME"]) {
    const value = process.env[key];
    if (value) candidates.add(value);
  }
  if (process.env["HOMEDRIVE"] && process.env["HOMEPATH"]) candidates.add(`${process.env["HOMEDRIVE"]}${process.env["HOMEPATH"]}`);
  return [...candidates].filter((p) => isAbsolute(p)).map(physicalPath);
}

/** Profile subtrees that hold configuration (`.codex`, `.config`, `AppData`, `Library`, …). */
function isProfileConfigSegment(segment: string | undefined): boolean {
  if (segment === undefined) return true;
  const name = segment.toLowerCase();
  return name.startsWith(".") || name === "appdata" || name === "library";
}

const NO_WORK_ROOT = "AFW_WORK_ROOT does not resolve to a validated work root";

/** The value of one variable, looked up case-insensitively on Windows. */
function valueOf(env: Readonly<Record<string, string>>, key: string): string | undefined {
  if (process.platform !== "win32") return env[key];
  for (const [name, value] of Object.entries(env)) if (name.toUpperCase() === key.toUpperCase()) return value;
  return undefined;
}

/** The harness kind a command name starts (its basename without a launcher extension). */
export function harnessOfCommand(command: string | undefined): HarnessKind | undefined {
  if (!command) return undefined;
  const name = basename(command).replace(/\.(cmd|bat|exe|ps1)$/i, "");
  return Object.hasOwn(HARNESS_COMMANDS, name) ? HARNESS_COMMANDS[name] : undefined;
}

/** Why one state location is not isolated: outside the work root, or at / in the operator's profile. */
function pathIsolationProblems(label: string, raw: string, workRoot: string, profiles: readonly string[]): string[] {
  if (!isAbsolute(raw)) return [`${label} is not an absolute path`];
  const value = physicalPath(raw);
  if (!within(value, workRoot) || components(value).length === components(workRoot).length) {
    return [`${label} is not strictly inside the work root`];
  }
  const problems: string[] = [];
  for (const profile of profiles) {
    if (within(profile, value)) problems.push(`${label} names or contains the operator's profile`);
    else if (within(value, profile) && isProfileConfigSegment(firstSegmentBelow(value, profile))) {
      problems.push(`${label} lies inside the operator's profile configuration`);
    }
  }
  return problems;
}

/**
 * Why a directory an in-process install writes (a harness home, a local plugin
 * directory, an agent directory) is not isolated: it must lie strictly inside the
 * validated work root and never at, above or inside the operator's profile.
 */
export function isolatedPathProblems(label: string, path: string, workRoot?: string): string[] {
  let root: string;
  try {
    root = physicalPath(workRoot ?? resolveWorkRoot().workRoot);
  } catch {
    return [NO_WORK_ROOT];
  }
  return [...new Set(pathIsolationProblems(label, path, root, operatorProfiles()))];
}

/**
 * True on Linux under WSL: a Windows binary on a Windows drive mount (`/mnt/<x>`)
 * starts through interop WITHOUT the scratch environment's variables (they cross
 * only when listed in WSLENV), so it would run against the operator's own Windows
 * profile. Such entries never belong to a harness PATH there.
 */
export function wslInteropActive(): boolean {
  if (process.platform !== "linux") return false;
  if (process.env["WSL_DISTRO_NAME"] || process.env["WSL_INTEROP"]) return true;
  try {
    return existsSync("/proc/sys/fs/binfmt_misc/WSLInterop") || /microsoft/i.test(readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

/** True for a PATH entry (or resolved executable) on a Windows drive mount under WSL (`/mnt/<x>/…`). */
export function isWindowsDriveMount(path: string): boolean {
  return /^\/mnt\/[a-z](\/|$)/i.test(path.replace(/\\/g, "/"));
}

/** The single PATH an environment names, or why it names none (or several). */
function pathProblems(env: Readonly<Record<string, string>>, wsl: boolean): string[] {
  const keys = Object.keys(env).filter((key) => key.toUpperCase() === "PATH");
  if (keys.length !== 1) return [`exactly one PATH must be named (found ${keys.length}); a harness never resolves on the parent's PATH`];
  if (process.platform !== "win32" && keys[0] !== "PATH") return ["the PATH variable must be spelled PATH"];
  const entries = (env[keys[0]!] ?? "").split(delimiter).filter((entry) => entry.length > 0);
  if (entries.length === 0) return ["PATH names no directory"];
  if (entries.some((entry) => !isAbsolute(entry))) return ["PATH carries a relative entry"];
  if (wsl && entries.some(isWindowsDriveMount)) return ["PATH carries a Windows drive mount (a Windows binary would start outside the scratch environment)"];
  return [];
}

/**
 * Why `env` does not prove isolation for this spawn (empty when it does). Pure apart
 * from resolving the work root and the physical paths of existing ancestors.
 */
export function harnessIsolationProblems(env: Readonly<Record<string, string>>, check: HarnessSpawnCheck = {}): string[] {
  const problems: string[] = [];
  let workRoot: string;
  try {
    workRoot = physicalPath(check.workRoot ?? resolveWorkRoot().workRoot);
  } catch {
    return [NO_WORK_ROOT];
  }
  if (process.platform === "win32") {
    const seen = new Set<string>();
    for (const key of Object.keys(env)) {
      if (seen.has(key.toUpperCase())) problems.push(`the variable ${key.toUpperCase()} is named more than once`);
      seen.add(key.toUpperCase());
    }
  }
  problems.push(...pathProblems(env, check.wsl ?? wslInteropActive()));
  for (const key of FORBIDDEN_KEYS) if (valueOf(env, key) !== undefined) problems.push(`${key} must not be set`);

  const profiles = operatorProfiles();
  const checkPath = (key: string, raw: string): void => {
    problems.push(...pathIsolationProblems(key, raw, workRoot, profiles));
  };
  for (const key of ISOLATED_HOME_KEYS) {
    const value = valueOf(env, key);
    if (value === undefined || value.length === 0) problems.push(`${key} must be redirected under the scratch home`);
    else checkPath(key, value);
  }
  const required = new Set<string>();
  for (const harness of [check.harness, harnessOfCommand(check.command)]) {
    if (harness) for (const key of Object.keys(HARNESS_CONFIG_HOMES[harness])) required.add(key);
  }
  for (const key of required) {
    const value = valueOf(env, key);
    if (value === undefined || value.length === 0) problems.push(`${key} must name the harness's isolated configuration home`);
  }
  for (const key of OPTIONAL_STATE_KEYS) {
    const value = valueOf(env, key);
    if (value !== undefined && value.length > 0) checkPath(key, value);
  }
  if (check.cwd !== undefined) {
    if (!isAbsolute(check.cwd)) problems.push("the working directory is not an absolute path");
    else if (!within(physicalPath(check.cwd), workRoot)) problems.push("the working directory is not inside the work root");
  }
  return [...new Set(problems)];
}

/** Refuse the spawn (throw `HarnessIsolationError`) unless `env` proves isolation. */
export function assertHarnessIsolation(env: Readonly<Record<string, string>>, check: HarnessSpawnCheck = {}): void {
  const problems = harnessIsolationProblems(env, check);
  if (problems.length > 0) throw new HarnessIsolationError(problems);
}

/**
 * The PATH of a source environment, reduced to its absolute entries (never the
 * parent's when absent); under WSL, Windows drive mounts are dropped as well.
 */
export function harnessPathOf(source: NodeJS.ProcessEnv | Readonly<Record<string, string>>, opts: { readonly wsl?: boolean } = {}): string {
  const wsl = opts.wsl ?? wslInteropActive();
  let raw: string | undefined;
  for (const [key, value] of Object.entries(source)) {
    if (key.toUpperCase() === "PATH" && typeof value === "string") {
      raw = value;
      break;
    }
  }
  return (raw ?? "").split(delimiter).filter((entry) => entry.length > 0 && isAbsolute(entry) && !(wsl && isWindowsDriveMount(entry))).join(delimiter);
}

/** Options for one scratch environment. */
export interface ScratchEnvOptions {
  readonly harness: HarnessKind;
  /** A fresh directory strictly inside the work root (every redirected variable lands under it). */
  readonly home: string;
  /** The environment the allowlist and the explicit PATH are drawn from (defaults to `process.env`). */
  readonly sourceEnv?: NodeJS.ProcessEnv | undefined;
  /** Explicit per-run additions (validated with the rest; they cannot undo the isolation). */
  readonly extra?: Readonly<Record<string, string>> | undefined;
}

/**
 * Construct and VALIDATE the scratch environment for one harness: the allowlisted
 * launch essentials, ONE explicit PATH (absolute entries of the source PATH), every
 * home variable redirected under `home`, and the harness's configuration home named
 * explicitly. Throws `HarnessIsolationError` when the result does not prove isolation.
 */
export function scratchHarnessEnv(opts: ScratchEnvOptions): Record<string, string> {
  const source = opts.sourceEnv ?? process.env;
  const home = resolve(opts.home);
  let workRoot: string;
  try {
    workRoot = physicalPath(resolveWorkRoot().workRoot);
  } catch {
    throw new HarnessIsolationError([NO_WORK_ROOT]);
  }
  const physicalHome = physicalPath(home);
  if (!within(physicalHome, workRoot) || components(physicalHome).length === components(workRoot).length) {
    throw new HarnessIsolationError(["the scratch home is not strictly inside the work root"]);
  }
  const base = harnessBaseEnv({}, source);
  for (const key of Object.keys(base)) if (key.toUpperCase() === "PATH") delete base[key];
  if (process.platform === "win32") {
    // Windows names are case-insensitive: keep ONE spelling of each inherited variable.
    const seen = new Set<string>();
    for (const key of Object.keys(base)) {
      if (seen.has(key.toUpperCase())) delete base[key];
      seen.add(key.toUpperCase());
    }
  }
  const configHomes: Record<string, string> = {};
  for (const [key, sub] of Object.entries(HARNESS_CONFIG_HOMES[opts.harness])) {
    configHomes[key] = join(home, sub);
    mkdirSync(configHomes[key]!, { recursive: true });
  }
  const env: Record<string, string> = { ...base, PATH: harnessPathOf(source), ...isolatedHarnessHome(home), ...configHomes, ...(opts.extra ?? {}) };
  assertHarnessIsolation(env, { harness: opts.harness, workRoot });
  return env;
}
