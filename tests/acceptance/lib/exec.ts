// Subprocess helpers for exercising the COMMITTED target artifacts for real (spec
// sections 7, 12, 16; plan task T11).
//
// The committed hook adapters and the committed `proof/line-count` checker are
// real command-line programs shipped inside `targets/`. The gates run the exact
// committed files (never the authored source), so the delivered artifacts are
// proven. Each child is launched under the running runtime so the programs run
// identically on Windows and Linux with no reliance on a bare `node`/`bun` being
// first on PATH.

import { spawnSync } from "node:child_process";
import { childEnv, suiteRoot } from "./env.ts";

/** The result of running a committed program. */
export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Run a committed `.mjs` program (a hook adapter or a checker) under Node, with an
 * optional stdin payload and environment overrides. A non-zero exit never throws;
 * the caller inspects `code` and the parsed stdout. Node is used because the
 * committed adapters/checkers are authored as Node programs (the loader-contract
 * and checker-reference conformance suites run them the same way).
 */
export function runCommittedNode(
  scriptPath: string,
  args: readonly string[],
  opts: { input?: string; env?: Record<string, string>; cwd?: string } = {},
): RunResult {
  // A work-root-private cwd by default (never the repo root): the committed programs
  // read absolute paths from their arguments, so nothing is ever written into the repo
  // at runtime, and no repo-root working directory is inherited (review acceptance env).
  const cwd = opts.cwd ?? suiteRoot("exec");
  const result = spawnSync("node", [scriptPath, ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: childEnv(opts.env ?? {}),
    cwd,
    ...(opts.input !== undefined ? { input: opts.input } : {}),
  });
  return {
    code: typeof result.status === "number" ? result.status : 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}
