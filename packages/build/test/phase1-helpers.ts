// Helpers for the Phase-1 emitter, install and host tests: fake harness
// executables (recording doubles on a PATH that holds ONLY their directory), the
// validated scratch environment they run in, a node runner for the generated hook
// adapters, and the Python 3 prerequisite. Everything writes under the work root;
// nothing touches the committed tree or the operator's harness homes, and no real
// harness binary is ever reachable from a double's PATH.

import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "bun:test";
import { inventoryTag, type InventoryItemName } from "@afw/schemas";
import { scratchHarnessEnv, type HarnessKind } from "../src/index.ts";

/** The `[inventory:<item>]` tag a test name carries. */
export function tag(...items: InventoryItemName[]): string {
  return items.map((item) => inventoryTag(item)).join(" ");
}

/**
 * Write a fake harness executable `name` into `dir` that runs `script` (a JS
 * program receiving the argv) with the test runtime itself, named by its absolute
 * path at test time — a `.cmd` shim on Windows, a shell script elsewhere. The
 * script may append its argv to `$FAKE_LOG` as JSON lines.
 */
export function fakeHarness(dir: string, name: string, script: string): void {
  mkdirSync(dir, { recursive: true });
  const program = join(dir, `${name}-impl.mjs`);
  writeFileSync(program, script, "utf8");
  if (process.platform === "win32") {
    writeFileSync(join(dir, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "%~dp0${name}-impl.mjs" %*\r\n`, "utf8");
  } else {
    const shim = join(dir, name);
    // Parameter expansion, not `dirname`: the double's PATH holds only its own directory.
    writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "\${0%/*}/${name}-impl.mjs" "$@"\n`, "utf8");
    chmodSync(shim, 0o755);
  }
}

/**
 * An environment whose PATH resolves ONLY `fakeDir`: no real harness on the
 * operator's PATH (several are installed next to node) can ever be reached.
 */
export function fakeEnv(fakeDir: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = { PATH: fakeDir, ...extra };
  for (const key of ["SystemRoot", "SYSTEMROOT", "ComSpec", "COMSPEC", "PATHEXT", "TEMP", "TMP", "AFW_WORK_ROOT"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** A recording script body: logs argv to FAKE_LOG, then runs `tail` (node code). */
export function recordingScript(tail: string): string {
  return `import { appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify(argv) + "\\n");
${tail}
`;
}

/** The environment variables a recording host double records on EVERY invocation. */
export const RECORDED_ENV_KEYS = [
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  "TEMP", "TMP", "TMPDIR", "CODEX_HOME", "HERMES_HOME", "COPILOT_HOME", "CLAUDE_CONFIG_DIR", "PATH",
] as const;

/** One invocation a recording host double saw. */
export interface RecordedCall {
  readonly argv: string[];
  readonly env: Record<string, string | null>;
  readonly cwd: string;
}

/**
 * Write a recording host double `name` into `dir`: on every invocation — `--version`
 * included — it appends its argv, its working directory and the home / config /
 * PATH variables it was started with to `<dir>/<name>.calls.jsonl` (next to itself,
 * so no test variable has to cross the scratch environment), then runs `tail`.
 * Returns the log path.
 */
export function recordingHost(dir: string, name: string, tail: string): string {
  const log = join(dir, `${name}.calls.jsonl`);
  fakeHarness(dir, name, `import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
const argv = process.argv.slice(2);
const pick = (key) => { for (const [n, v] of Object.entries(process.env)) if (n.toUpperCase() === key) return v; return undefined; };
const env = Object.fromEntries(${JSON.stringify(RECORDED_ENV_KEYS)}.map((key) => [key, pick(key) ?? null]));
appendFileSync(join(dirname(process.argv[1]), ${JSON.stringify(`${name}.calls.jsonl`)}), JSON.stringify({ argv, env, cwd: process.cwd() }) + "\\n");
${tail}
`);
  return log;
}

/** The invocations a recording host double logged (empty when it never started). */
export function callsOf(log: string): RecordedCall[] {
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as RecordedCall) : [];
}

const folded = (p: string) => {
  const r = resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
};

/** True when `child` is `parent` or lies beneath it. */
export function isWithinDir(child: string, parent: string): boolean {
  const c = folded(child);
  const p = folded(parent);
  return c === p || c.startsWith(p.endsWith("\\") || p.endsWith("/") ? p : p + (process.platform === "win32" ? "\\" : "/"));
}

/** True when `value` is the operator's profile, contains it, or sits inside its configuration (`.x`, AppData, Library). */
function atOperatorProfile(value: string): boolean {
  const profile = homedir();
  if (isWithinDir(profile, value)) return true;
  if (!isWithinDir(value, profile)) return false;
  const first = folded(value).slice(folded(profile).length).split(/[\\/]+/).filter(Boolean)[0]?.toLowerCase() ?? "";
  return first.startsWith(".") || first === "appdata" || first === "library";
}

/**
 * Why a recorded invocation was NOT isolated under `scratch` (empty when it was):
 * every home variable and each `configKeys` variable must be set, inside `scratch`
 * and never at, above or inside the configuration of the operator's profile, and
 * PATH must be exactly `fakeDir`.
 */
export function isolationFaults(call: RecordedCall, scratch: string, fakeDir: string, configKeys: readonly string[] = []): string[] {
  const faults: string[] = [];
  for (const key of [...RECORDED_ENV_KEYS.filter((k) => !["PATH", "CODEX_HOME", "HERMES_HOME", "COPILOT_HOME", "CLAUDE_CONFIG_DIR"].includes(k)), ...configKeys]) {
    const value = call.env[key];
    if (value === null || value === undefined) faults.push(`${key} unset`);
    else if (!isWithinDir(value, scratch)) faults.push(`${key} outside the scratch directory`);
    else if (atOperatorProfile(value)) faults.push(`${key} at or inside the operator profile configuration`);
  }
  if (call.env["PATH"] !== fakeDir) faults.push("PATH is not exactly the double's directory");
  return faults;
}

/** A validated scratch environment for `harness` whose PATH holds ONLY `fakeDir`. */
export function scratchEnvFor(harness: HarnessKind, home: string, fakeDir: string, extra: Record<string, string> = {}): Record<string, string> {
  mkdirSync(home, { recursive: true });
  return scratchHarnessEnv({ harness, home, sourceEnv: fakeEnv(fakeDir), extra });
}

/** The named prerequisite a Python-executing test reports when no Python 3 interpreter exists. */
export const PYTHON3_PREREQUISITE = "tool.python3";

/** The own timeout of each `--version` probe `python3Prerequisite` runs (two candidates at most). */
export const PYTHON_PROBE_MS = 20_000;

/** The Python 3 interpreter on this machine, or the named prerequisite it lacks. */
export function python3Prerequisite(env: NodeJS.ProcessEnv | Record<string, string> = process.env): { readonly status: "ready"; readonly command: string } | { readonly status: "unsupported"; readonly prerequisite: typeof PYTHON3_PREREQUISITE } {
  for (const candidate of process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]) {
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: PYTHON_PROBE_MS, env });
    if (probe.status === 0 && /Python 3\./.test(`${probe.stdout ?? ""}${probe.stderr ?? ""}`)) return { status: "ready", command: candidate };
  }
  return { status: "unsupported", prerequisite: PYTHON3_PREREQUISITE };
}

/**
 * Register a test that executes Python 3. Without an interpreter the test is
 * reported `unsupported (tool.python3)` — a skipped test, never a failure and never
 * a pass (a skipped test counts toward no inventory item). `timeout` is the test's
 * budget; it must exceed the own timeout of every interpreter the body spawns.
 */
export function pythonTest(name: string, body: (python: string) => void | Promise<void>, timeout?: number): void {
  const python = python3Prerequisite();
  if (python.status === "unsupported") {
    // eslint-disable-next-line no-console
    console.log(`unsupported (${python.prerequisite}): ${name}`);
    test.skip(`unsupported (${python.prerequisite}): ${name}`, () => undefined);
    return;
  }
  test(name, () => body(python.command), timeout);
}

/**
 * Why a synchronously spawned child did not finish cleanly, or undefined when it exited
 * 0. A child stopped by its OWN timeout is named as such, so a slow child reads as a
 * timeout and never as its truncated output failing to parse. (A test's budget must
 * exceed the own timeout of the children it spawns: the runner stops a synchronous
 * child when the budget runs out first, and its output is then cut short.)
 */
export function childFailure(label: string, result: SpawnSyncReturns<string>, timeoutMs: number): string | undefined {
  if (result.error === undefined && result.status === 0) return undefined;
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
    return `${label} did not finish within its own ${timeoutMs} ms timeout`;
  }
  if (result.signal) return `${label} was stopped by ${result.signal} before it finished`;
  if (result.error) return `${label} could not run: ${result.error.message}`;
  return `${label} exited ${String(result.status)}: ${result.stderr}`;
}

/**
 * The own timeout of one generated hook adapter run. A test that runs N adapters gets a
 * budget above N times this (`ADAPTER_TEST_MS` in the emitter tests).
 */
export const ADAPTER_CHILD_MS = 10_000;

/** Run a generated subprocess hook adapter on one event; returns its stdout. */
export function runAdapter(adapter: string, event: unknown, env: Record<string, string> = {}): string {
  const result = spawnSync("node", [adapter], {
    input: JSON.stringify(event),
    encoding: "utf8",
    env: { ...process.env, AFW_WORKTREE_ROOT: "", AFW_WORKTREE: "", CLAUDE_PROJECT_DIR: "", ...env },
    timeout: ADAPTER_CHILD_MS,
  });
  const failure = childFailure("the hook adapter", result, ADAPTER_CHILD_MS);
  if (failure) throw new Error(failure);
  return result.stdout;
}
