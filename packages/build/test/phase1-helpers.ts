// Helpers for the Phase-1 emitter, install and host tests: fake harness
// executables (recording doubles on an isolated PATH), a node runner for the
// generated hook adapters, and a Python runner. Everything writes under the work
// root; nothing touches the committed tree or the operator's harness homes.

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inventoryTag, type InventoryItemName } from "@afw/schemas";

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
    writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/${name}-impl.mjs" "$@"\n`, "utf8");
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

/** Run a generated subprocess hook adapter on one event; returns its stdout. */
export function runAdapter(adapter: string, event: unknown, env: Record<string, string> = {}): string {
  const result = spawnSync("node", [adapter], {
    input: JSON.stringify(event),
    encoding: "utf8",
    env: { ...process.env, AFW_WORKTREE_ROOT: "", AFW_WORKTREE: "", CLAUDE_PROJECT_DIR: "", ...env },
    timeout: 20_000,
  });
  if (result.status !== 0) throw new Error(`adapter exited ${String(result.status)}: ${result.stderr}`);
  return result.stdout;
}

/** The Python interpreter on this machine (`python` on Windows, `python3` elsewhere). */
export function pythonCommand(): string {
  for (const candidate of process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]) {
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 20_000 });
    if (probe.status === 0 && /Python 3\./.test(probe.stdout + probe.stderr)) return candidate;
  }
  throw new Error("a Python 3 interpreter is required to exercise the generated Hermes module offline");
}
