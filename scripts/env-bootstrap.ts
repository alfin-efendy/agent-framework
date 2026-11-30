/**
 * env-bootstrap — resolve and export the environment / work-root contract.
 *
 * Contract (spec section 3):
 *  - AFW_WORK_ROOT is REQUIRED with no committed absolute default. It must be an
 *    absolute path to an EXISTING, WRITABLE directory OUTSIDE the repository and OFF
 *    the system drive.
 *  - A caller-SUPPLIED root is validated, never created: it must already exist and be
 *    writable, its physical path is resolved (junctions / symlinks followed), repo
 *    containment is tested by whole path components, and on Windows its volume must
 *    be determinable and different from the system drive. Only then is the run-state
 *    subtree created UNDER it.
 *  - If AFW_WORK_ROOT is unset this fails CLOSED, with one exception: LINUX CI may
 *    DERIVE a runner-specific external root from the runner scratch area (RUNNER_TEMP)
 *    and create it. Windows never auto-derives (the designated runner supplies its
 *    own external root); when it is missing, this fails closed.
 *  - The Bun install cache and the temp directories (BUN_INSTALL_CACHE_DIR,
 *    TMPDIR / TEMP / TMP) are derived UNDER the work root.
 *  - This file contains NO hard-coded drive path or drive letter. The system drive is
 *    read from the environment (SystemDrive on Windows), never written literally.
 *
 * This module is a PURE library: it resolves and validates the contract and has NO
 * CLI side effect. It never reads argv, never writes to stdout and never
 * self-executes, so it can be inlined into the bundled fixture MCP server (which
 * imports its work-root resolver) without a startup side effect polluting that
 * server's JSON-RPC stdout channel. The command-line entry that prints the contract
 * lives in `scripts/env-bootstrap-cli.ts`.
 *
 * Usage:
 *   import { bootstrapEnv } from "../scripts/env-bootstrap.ts"
 *   const env = bootstrapEnv()              // validates, sets process.env, ensures dirs
 *
 *   bun run scripts/env-bootstrap-cli.ts    // prints the resolved contract (the CLI)
 */

import { fileURLToPath } from "node:url";
import * as path from "node:path";
import * as fs from "node:fs";

export interface AfwEnv {
  /** The resolved external work root (absolute, physical path). */
  workRoot: string;
  /** Whether the work root was derived from the Linux CI runner scratch area. */
  derived: boolean;
  /** Bun install cache directory, under the work root. */
  cacheDir: string;
  /** Temp directory, under the work root. */
  tmpDir: string;
  /** The standard run-state subdirectories, under the work root. */
  dirs: {
    runs: string;
    worktrees: string;
    homes: string;
    tmp: string;
    logs: string;
    cache: string;
    suites: string;
  };
}

/** The repository root (the parent of this scripts/ directory), as a physical path. */
export function repoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return physical(path.resolve(here, ".."));
}

function isCi(): boolean {
  return (
    process.env.CI === "true" ||
    process.env.CI === "1" ||
    Boolean(process.env.GITHUB_ACTIONS)
  );
}

/** Resolve the physical path (follow junctions / symlinks) when the path exists. */
function physical(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
}

/** The system drive (read from the environment, never hard-coded), e.g. "X:". */
function systemDriveLetter(): string | undefined {
  const sys =
    process.env.SystemDrive ??
    process.env.SYSTEMDRIVE ??
    (process.env.windir ?? process.env.SystemRoot
      ? path.parse(String(process.env.windir ?? process.env.SystemRoot)).root
      : undefined);
  if (!sys) return undefined;
  const letter = sys.trim().replace(/[\\/]+$/, "").slice(0, 2);
  return /^[A-Za-z]:$/.test(letter) ? letter.toUpperCase() : undefined;
}

/** The volume (drive letter) of an absolute Windows path, or undefined if none. */
function windowsVolume(p: string): string | undefined {
  const letter = /^([A-Za-z]):[\\/]/.exec(p)?.[1];
  return letter ? `${letter.toUpperCase()}:` : undefined;
}

/** Split an absolute path into its whole components (drive included on Windows). */
function components(p: string): string[] {
  return path.resolve(p).split(/[\\/]+/).filter((s) => s.length > 0);
}

/**
 * True when `child` IS `parent` or a descendant of it, compared by WHOLE path
 * components (case-insensitively on Windows). This never mistakes a sibling whose
 * name merely begins with ".." (for example "..state") for an outside path, which a
 * lexical `path.relative(...).startsWith("..")` check does.
 */
function isContained(parent: string, child: string): boolean {
  const pc = components(parent);
  const cc = components(child);
  if (cc.length < pc.length) return false;
  const fold = process.platform === "win32";
  for (let i = 0; i < pc.length; i++) {
    const a = fold ? pc[i]!.toLowerCase() : pc[i]!;
    const b = fold ? cc[i]!.toLowerCase() : cc[i]!;
    if (a !== b) return false;
  }
  return true;
}

function isWritableDir(p: string): boolean {
  try {
    const st = fs.statSync(p);
    if (!st.isDirectory()) return false;
    fs.accessSync(p, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Validate a work root (supplied or derived). Throws (fails closed) on any violation. */
function validateWorkRoot(workRoot: string, derived: boolean): void {
  const root = repoRoot();

  if (isContained(root, workRoot)) {
    throw new Error(
      `AFW_WORK_ROOT must be OUTSIDE the repository, but ${workRoot} resolves ` +
        `inside (or equal to) ${root}. Refusing to continue (fail closed).`,
    );
  }

  if (process.platform === "win32") {
    const sys = systemDriveLetter();
    const vol = windowsVolume(workRoot);
    if (!vol) {
      throw new Error(
        `AFW_WORK_ROOT must resolve onto a verifiable Windows volume (a drive ` +
          `letter), but the volume of ${workRoot} is indeterminate. Use an ` +
          `external drive. Refusing to continue (fail closed).`,
      );
    }
    if (sys && vol === sys) {
      throw new Error(
        `AFW_WORK_ROOT must be OFF the system drive (${sys}), but ${workRoot} ` +
          `resolves onto it. Use an external drive. Refusing to continue (fail closed).`,
      );
    }
  }

  // A SUPPLIED root must already exist and be writable; it is validated, never
  // created. (A DERIVED Linux-CI root has just been created below before this call.)
  if (!derived && !isWritableDir(workRoot)) {
    throw new Error(
      `AFW_WORK_ROOT must point at an EXISTING, WRITABLE directory, but ` +
        `${workRoot} does not exist or is not writable. Create it (on an external ` +
        `drive) before running. Refusing to continue (fail closed).`,
    );
  }
}

/** Resolve and validate the work root. Throws (fails closed) on any violation. */
export function resolveWorkRoot(): { workRoot: string; derived: boolean } {
  const raw = process.env.AFW_WORK_ROOT?.trim();

  if (!raw) {
    // Only LINUX CI may derive a fallback root; everywhere else fail closed.
    const runnerTemp = process.env.RUNNER_TEMP?.trim();
    if (isCi() && process.platform === "linux" && runnerTemp) {
      const derivedRaw = path.join(runnerTemp, "afw-work");
      fs.mkdirSync(derivedRaw, { recursive: true });
      const workRoot = physical(derivedRaw);
      validateWorkRoot(workRoot, true);
      return { workRoot, derived: true };
    }
    throw new Error(
      "AFW_WORK_ROOT is required and is not set. Point it at an EXISTING, " +
        "writable directory OUTSIDE this repository and OFF the system drive " +
        "(an external drive on Windows). There is no committed default, and only " +
        "Linux CI may auto-derive one. Refusing to continue (fail closed).",
    );
  }

  if (!path.isAbsolute(raw)) {
    throw new Error(`AFW_WORK_ROOT must be an absolute path; got: ${raw}`);
  }

  // A supplied root must exist before its physical path can be resolved; validate
  // existence first so junctions/symlinks are only followed for a real directory.
  if (!isWritableDir(raw)) {
    throw new Error(
      `AFW_WORK_ROOT must point at an EXISTING, WRITABLE directory, but ${raw} ` +
        `does not exist or is not writable. Create it (on an external drive) ` +
        `before running. Refusing to continue (fail closed).`,
    );
  }

  const workRoot = physical(raw);
  validateWorkRoot(workRoot, false);
  return { workRoot, derived: false };
}

/**
 * Resolve the full environment contract, set process.env, and ensure the run-state
 * subtree exists UNDER the (already validated, existing) work root. Returns the
 * resolved contract.
 */
export function bootstrapEnv(opts: { ensureDirs?: boolean } = {}): AfwEnv {
  const ensureDirs = opts.ensureDirs ?? true;
  const { workRoot, derived } = resolveWorkRoot();

  // Normalize AFW_WORK_ROOT in the environment to the resolved physical path.
  process.env.AFW_WORK_ROOT = workRoot;

  const dirs = {
    runs: path.join(workRoot, "runs"),
    worktrees: path.join(workRoot, "worktrees"),
    homes: path.join(workRoot, "homes"),
    tmp: path.join(workRoot, "tmp"),
    logs: path.join(workRoot, "logs"),
    cache: path.join(workRoot, "cache"),
    suites: path.join(workRoot, "suites"),
  };

  const cacheDir = path.join(dirs.cache, "bun");
  const tmpDir = dirs.tmp;

  if (ensureDirs) {
    // Create only the subtree UNDER the validated work root, never the root itself.
    for (const d of [...Object.values(dirs), cacheDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
  }

  // Route the Bun install cache and all temp off the system drive, under the work
  // root. (UV_CACHE_DIR / PNPM_STORE_DIR are reserved for later phases.)
  process.env.BUN_INSTALL_CACHE_DIR = cacheDir;
  process.env.TMPDIR = tmpDir;
  process.env.TEMP = tmpDir;
  process.env.TMP = tmpDir;

  return { workRoot, derived, cacheDir, tmpDir, dirs };
}
