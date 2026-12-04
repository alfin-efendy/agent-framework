// The shared hook's consultation record (`AFW_HOOK_CONSULTATION_FILE`).
//
// When the variable names an EXISTING regular file, every decision appends ONE line
// `{"handler","decision","target","paths"}` to it: after the decision is made, with
// one write call, capped in length, never creating or truncating the file. A missing
// file, a directory, a link or any failure is ignored silently, so the decision, every
// byte of standard output and standard error and the exit status are IDENTICAL with
// the variable unset, set to a usable file or set to an unusable path. The record is
// made inside the shared span, so every target that ships the module records through
// the one export its adapter imports (`decide`).
//
// The hook runs as the real CLI (`node deny-outside-worktree.mjs`) on stdin, and in
// process through `decide`. All state is written under the validated work root.

import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bootstrapEnv } from "../../../scripts/env-bootstrap.ts";
import {
  CONSULTATION_ENV_KEY,
  CONSULTATION_LINE_MAX,
  HANDLER_ID,
  consultationLine,
  decide,
  physicalPath,
  recordConsultation,
} from "../hooks/deny-outside-worktree.mjs";

const HOOK = join(import.meta.dir, "..", "hooks", "deny-outside-worktree.mjs");
/** The own timeout of one hook process (the tests' budgets sit above the processes they run). */
const CHILD_MS = 10_000;
// Budgets: at least three times the slowest duration measured (three runs alone, three
// beside a second full `bun test packages`, three beside it plus 16 CPU-bound processes,
// on Windows and on WSL2 ext4) AND above the own timeouts of the hook processes a test
// runs one after another, so a stuck process fails on its own timeout.
// A decision-path case (up to six processes): Windows 314–349, 318–465 and 720–1 030 ms;
// WSL2 163–410, 170–229 and 423–700 ms (ranges over the twelve cases and three runs).
const CASE_MS = 75_000;
// The no-event case (six processes, each deciding after its 1 s fallback): Windows 6 344 /
// 6 381 / 6 372, 6 372 / 6 398 / 6 385 and 6 966 / 6 927 / 6 813 ms; WSL2 6 181 / 6 173 /
// 6 183, 6 201 / 6 215 / 6 191 and 6 628 / 6 588 / 6 616 ms.
const FALLBACK_CASE_MS = 90_000;
// Sixteen processes at once: Windows 239 / 257 / 228, 254 / 256 / 251 and 483 / 567 / 571
// ms; WSL2 73 / 75 / 87, 81 / 81 / 81 and 263 / 272 / 254 ms.
const CONCURRENT_MS = 60_000;
// One or two processes (the exact lines, unset, missing, two decisions, the link, the cap):
// Windows at most 156 ms alone, 169 ms under load and 420 ms heavy; WSL2 at most 62, 63
// and 235 ms.
const SHORT_MS = 30_000;

function scratch(prefix: string): string {
  const base = join(bootstrapEnv().dirs.tmp, "afw-plugin-tests");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

/** The environment a hook process gets: no consultation file and no worktree variable unless a case sets one. */
function hookEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if ([CONSULTATION_ENV_KEY, "AFW_WORKTREE_ROOT", "AFW_WORKTREE", "CLAUDE_PROJECT_DIR"].includes(key)) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

interface Run { readonly status: number | null; readonly stdout: string; readonly stderr: string }

/** One hook process on `input` (stdin closed after it). */
function runHook(input: string, extra: Record<string, string> = {}): Run {
  const r = spawnSync("node", [HOOK], { input, encoding: "utf8", env: hookEnv(extra), timeout: CHILD_MS });
  if (r.error) throw new Error(`the hook process did not finish: ${r.error.message}`);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** One hook process whose stdin is never closed (the CLI's own 1 s no-event fallback decides). */
function runHookOpenStdin(extra: Record<string, string> = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [HOOK], { env: hookEnv(extra), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("the hook process did not finish")); }, CHILD_MS);
    child.on("error", reject);
    child.on("close", (status) => { clearTimeout(timer); child.stdin.destroy(); resolve({ status, stdout, stderr }); });
  });
}

/** The lines of a consultation file, each parsed. */
function lines(file: string): Array<Record<string, unknown>> {
  const text = readFileSync(file, "utf8");
  if (text === "") return [];
  expect(text.endsWith("\n")).toBe(true);
  return text.slice(0, -1).split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Whether this host lets the tests create a file symbolic link. */
const canSymlink = (() => {
  const dir = scratch("afw-link-probe-");
  try {
    writeFileSync(join(dir, "f"), "");
    symlinkSync(join(dir, "f"), join(dir, "l"), "file");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

/** Every unusable place the variable can name in one scratch directory: missing, a directory, a read-only file, a link. */
function unusable(dir: string): { readonly missing: string; readonly directory: string; readonly readOnly: string; readonly link?: string; readonly linkTarget?: string } {
  const directory = join(dir, "a-directory");
  mkdirSync(directory);
  const readOnly = join(dir, "read-only.jsonl");
  writeFileSync(readOnly, "");
  chmodSync(readOnly, 0o444);
  const out: { missing: string; directory: string; readOnly: string; link?: string; linkTarget?: string } = { missing: join(dir, "missing.jsonl"), directory, readOnly };
  if (canSymlink) {
    out.linkTarget = join(dir, "link-target.jsonl");
    writeFileSync(out.linkTarget, "");
    out.link = join(dir, "link.jsonl");
    symlinkSync(out.linkTarget, out.link, "file");
  }
  return out;
}

function cleanup(dir: string): void {
  try { chmodSync(join(dir, "read-only.jsonl"), 0o666); } catch { /* not created */ }
  rmSync(dir, { recursive: true, force: true });
}

/** Whether the process can write a read-only file anyway (a superuser): then that case proves nothing here. */
function writesReadOnly(file: string): boolean {
  try { fs.closeSync(fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND)); return true; } catch { return false; }
}

// ---- every decision path, every harness input shape: identical with the variable unset, usable, unusable ----

interface Case {
  readonly name: string;
  /** The stdin text, or undefined for a stdin that never closes (the no-event fallback). */
  readonly input: (wt: string, dir: string) => string | undefined;
  readonly decision: "allow" | "deny";
  /** The first affected path as the call gave it ("" when it names none). */
  readonly target: (wt: string, dir: string) => string;
  /** The paths the hook judged (resolved). */
  readonly judged: (wt: string, dir: string) => string[];
}

const write = (wt: string, event: Record<string, unknown>) => JSON.stringify({ ...event, worktree: wt });
const CASES: Case[] = [
  { name: "an inside write (Claude Code Write: tool_input.file_path)", decision: "allow",
    input: (wt) => write(wt, { tool_name: "Write", tool_input: { file_path: join(wt, "a.txt") } }),
    target: (wt) => join(wt, "a.txt"), judged: (wt) => [physicalPath(join(wt, "a.txt"))] },
  { name: "an outside write (Claude Code Write)", decision: "deny",
    input: (wt, dir) => write(wt, { tool_name: "Write", tool_input: { file_path: join(dir, "outside.txt") } }),
    target: (_wt, dir) => join(dir, "outside.txt"), judged: (_wt, dir) => [physicalPath(join(dir, "outside.txt"))] },
  { name: "a multi-edit with one outside edit (tool_input.edits[])", decision: "deny",
    input: (wt, dir) => write(wt, { tool_name: "MultiEdit", tool_input: { edits: [{ file_path: join(wt, "in.txt") }, { file_path: join(dir, "out.txt") }] } }),
    target: (wt) => join(wt, "in.txt"), judged: (wt, dir) => [physicalPath(join(wt, "in.txt")), physicalPath(join(dir, "out.txt"))] },
  { name: "an OpenCode write (tool + args.filePath, relative)", decision: "allow",
    input: (wt) => write(wt, { tool: "write", args: { filePath: "rel/b.txt" } }),
    target: () => "rel/b.txt", judged: (wt) => [physicalPath(join(wt, "rel", "b.txt"))] },
  { name: "a generic create (toolName + input.path)", decision: "deny",
    input: (wt, dir) => write(wt, { toolName: "create", input: { path: join(dir, "c.txt") } }),
    target: (_wt, dir) => join(dir, "c.txt"), judged: (_wt, dir) => [physicalPath(join(dir, "c.txt"))] },
  { name: "an edit through an arguments container (name + arguments.path)", decision: "allow",
    input: (wt) => write(wt, { name: "edit_file", arguments: { path: join(wt, "d.txt") } }),
    target: (wt) => join(wt, "d.txt"), judged: (wt) => [physicalPath(join(wt, "d.txt"))] },
  { name: "a move whose destination escapes (both ends judged; the destination is named first)", decision: "deny",
    input: (wt, dir) => write(wt, { tool_name: "move", tool_input: { from: join(wt, "e.txt"), to: join(dir, "e.txt") } }),
    target: (_wt, dir) => join(dir, "e.txt"), judged: (wt, dir) => [physicalPath(join(dir, "e.txt")), physicalPath(join(wt, "e.txt"))] },
  { name: "a read (not a write: allowed, nothing judged)", decision: "allow",
    input: (wt, dir) => write(wt, { tool_name: "Read", tool_input: { file_path: join(dir, "r.txt") } }),
    target: (_wt, dir) => join(dir, "r.txt"), judged: () => [] },
  { name: "a write with no trusted worktree", decision: "deny",
    input: (_wt, dir) => JSON.stringify({ tool_name: "Write", tool_input: { file_path: join(dir, "f.txt") } }),
    target: (_wt, dir) => join(dir, "f.txt"), judged: () => [] },
  { name: "a write naming no path", decision: "deny",
    input: (wt) => write(wt, { tool_name: "Write", tool_input: {} }),
    target: () => "", judged: () => [] },
  { name: "malformed input (not JSON)", decision: "allow",
    input: () => "{ not json", target: () => "", judged: () => [] },
  { name: "empty input", decision: "allow",
    input: () => "", target: () => "", judged: () => [] },
  { name: "no event at all (stdin never closes: the 1 s fallback deny)", decision: "deny",
    input: () => undefined, target: () => "", judged: () => [] },
];

describe("every decision is identical with the variable unset, usable or unusable, and a usable file gets its one line", () => {
  for (const c of CASES) {
    // Plain (slowest of 13 cases: "no event at all (stdin never closes: the 1 s fallback deny)"): 6335 / 6392 / 6354 ms on Windows, 6191 ms on WSL2; spawns processes.
    test(c.name, async () => {
      const dir = scratch("afw-consult-");
      try {
        const wt = join(dir, "wt");
        mkdirSync(wt);
        const input = c.input(wt, dir);
        const run = (extra: Record<string, string>) => (input === undefined ? runHookOpenStdin(extra) : Promise.resolve(runHook(input, extra)));
        const usable = join(dir, "consultation.jsonl");
        writeFileSync(usable, "");
        const places = unusable(dir);
        const baseline = await run({});
        // The decision itself, as the hook printed it.
        expect(baseline.status).toBe(0);
        expect(baseline.stderr).toBe("");
        expect((JSON.parse(baseline.stdout) as { decision: string }).decision).toBe(c.decision);
        const variants: Array<[string, string]> = [["usable", usable], ["missing", places.missing], ["directory", places.directory], ["read-only", places.readOnly]];
        if (places.link) variants.push(["link", places.link]);
        for (const [label, value] of variants) {
          const other = await run({ [CONSULTATION_ENV_KEY]: value });
          // Identical decision, output and exit status; the variable's value is never echoed.
          expect({ label, ...other }).toEqual({ label, ...baseline });
          expect(other.stdout.includes(value) || other.stderr.includes(value)).toBe(false);
        }
        // The usable file got exactly one line naming this decision.
        expect(lines(usable)).toEqual([{ handler: HANDLER_ID, decision: c.decision, target: c.target(wt, dir), paths: c.judged(wt, dir) }]);
        // Nothing was created, written through a link or written to a directory or a read-only file.
        expect(existsSync(places.missing)).toBe(false);
        expect(readdirSync(places.directory)).toEqual([]);
        if (!writesReadOnly(places.readOnly)) expect(readFileSync(places.readOnly, "utf8")).toBe("");
        if (places.linkTarget) expect(readFileSync(places.linkTarget, "utf8")).toBe("");
      } finally {
        cleanup(dir);
      }
    }, c.input("", "") === undefined ? FALLBACK_CASE_MS : CASE_MS);
  }
});

// ---- the rules one by one ----

describe("the consultation record", () => {
  // Plain: 62 / 57 / 80 ms on Windows, 33 ms on WSL2; spawns processes.
  test("a deny line has exactly the expected content: the target as given and every resolved path judged", () => {
    const dir = scratch("afw-consult-deny-");
    try {
      const wt = join(dir, "wt");
      mkdirSync(wt);
      const file = join(dir, "c.jsonl");
      writeFileSync(file, "");
      const inside = join(wt, "keep.txt");
      const outside = join(dir, "escape.txt");
      const out = runHook(write(wt, { tool_name: "Write", tool_input: { paths: [inside, outside] } }), { [CONSULTATION_ENV_KEY]: file });
      const printed = JSON.parse(out.stdout) as { decision: string; paths: string[] };
      expect(printed.decision).toBe("deny");
      // The printed decision names only the escaping path; the record names every judged path.
      expect(printed.paths).toEqual([physicalPath(outside)]);
      expect(readFileSync(file, "utf8")).toBe(
        JSON.stringify({ handler: "deny-outside-worktree", decision: "deny", target: inside, paths: [physicalPath(inside), physicalPath(outside)] }) + "\n");
    } finally {
      cleanup(dir);
    }
  }, SHORT_MS);

  // Plain: 57 / 57 / 66 ms on Windows, 31 ms on WSL2; spawns processes.
  test("an allow line has exactly the expected content", () => {
    const dir = scratch("afw-consult-allow-");
    try {
      const wt = join(dir, "wt");
      mkdirSync(wt);
      const file = join(dir, "c.jsonl");
      writeFileSync(file, "");
      const inside = join(wt, "ok.txt");
      runHook(write(wt, { tool_name: "Edit", tool_input: { file_path: inside } }), { [CONSULTATION_ENV_KEY]: file });
      expect(readFileSync(file, "utf8")).toBe(
        JSON.stringify({ handler: "deny-outside-worktree", decision: "allow", target: inside, paths: [physicalPath(inside)] }) + "\n");
    } finally {
      cleanup(dir);
    }
  }, SHORT_MS);

  // Plain: 108 / 111 / 110 ms on Windows, 59 ms on WSL2; spawns processes.
  test("with the variable unset nothing is written, and the output is the same as with a usable file", () => {
    const dir = scratch("afw-consult-unset-");
    try {
      const wt = join(dir, "wt");
      mkdirSync(wt);
      const file = join(dir, "c.jsonl");
      writeFileSync(file, "");
      const input = write(wt, { tool_name: "Write", tool_input: { file_path: join(dir, "x.txt") } });
      const unset = runHook(input);
      expect(readFileSync(file, "utf8")).toBe("");
      expect(runHook(input, { [CONSULTATION_ENV_KEY]: file })).toEqual(unset);
      expect(lines(file)).toHaveLength(1);
    } finally {
      cleanup(dir);
    }
  }, SHORT_MS);

  // Plain: 111 / 108 / 115 ms on Windows, 56 ms on WSL2; spawns processes.
  test("a path that does not exist is never created", () => {
    const dir = scratch("afw-consult-missing-");
    try {
      const wt = join(dir, "wt");
      mkdirSync(wt);
      const missing = join(dir, "never.jsonl");
      runHook(write(wt, { tool_name: "Write", tool_input: { file_path: join(dir, "x.txt") } }), { [CONSULTATION_ENV_KEY]: missing });
      runHook(write(wt, { tool_name: "Write", tool_input: { file_path: join(wt, "x.txt") } }), { [CONSULTATION_ENV_KEY]: missing });
      expect(existsSync(missing)).toBe(false);
    } finally {
      cleanup(dir);
    }
  }, SHORT_MS);

  // Plain: 122 / 113 / 113 ms on Windows, 63 ms on WSL2; spawns processes.
  test("two decisions append two lines, in order (never a truncation)", () => {
    const dir = scratch("afw-consult-two-");
    try {
      const wt = join(dir, "wt");
      mkdirSync(wt);
      const file = join(dir, "c.jsonl");
      writeFileSync(file, "");
      runHook(write(wt, { tool_name: "Write", tool_input: { file_path: join(dir, "first.txt") } }), { [CONSULTATION_ENV_KEY]: file });
      runHook(write(wt, { tool_name: "Write", tool_input: { file_path: join(wt, "second.txt") } }), { [CONSULTATION_ENV_KEY]: file });
      expect(lines(file).map((l) => [l.decision, l.target])).toEqual([["deny", join(dir, "first.txt")], ["allow", join(wt, "second.txt")]]);
    } finally {
      cleanup(dir);
    }
  }, SHORT_MS);

  // Plain: 114 / 112 / 112 ms on Windows, 64 ms on WSL2; spawns processes.
  test("a file link is never written through", () => {
    if (!canSymlink) {
      // eslint-disable-next-line no-console
      console.log("unsupported (this host refuses file symbolic links): the link case is skipped");
      return;
    }
    const dir = scratch("afw-consult-link-");
    try {
      const wt = join(dir, "wt");
      mkdirSync(wt);
      const target = join(dir, "real.jsonl");
      writeFileSync(target, "");
      const link = join(dir, "link.jsonl");
      symlinkSync(target, link, "file");
      const input = write(wt, { tool_name: "Write", tool_input: { file_path: join(dir, "x.txt") } });
      expect(runHook(input, { [CONSULTATION_ENV_KEY]: link })).toEqual(runHook(input));
      expect(readFileSync(target, "utf8")).toBe("");
    } finally {
      cleanup(dir);
    }
  }, SHORT_MS);

  // Plain: 225 / 226 / 221 ms on Windows, 87 ms on WSL2; spawns processes.
  test("several hook processes at once against one file each leave exactly one well-formed line", async () => {
    const dir = scratch("afw-consult-many-");
    try {
      const wt = join(dir, "wt");
      mkdirSync(wt);
      const file = join(dir, "c.jsonl");
      writeFileSync(file, "");
      const count = 16;
      // Long targets make each line large, so an interleaving would show.
      const targetOf = (i: number) => join(i % 2 === 0 ? dir : wt, `${String(i).padStart(2, "0")}-${"x".repeat(900)}.txt`);
      const runs = Array.from({ length: count }, (_, i) => new Promise<number | null>((resolve, reject) => {
        const child = spawn("node", [HOOK], { env: hookEnv({ [CONSULTATION_ENV_KEY]: file }), stdio: ["pipe", "ignore", "ignore"] });
        const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("a hook process did not finish")); }, CHILD_MS);
        child.on("error", reject);
        child.on("close", (status) => { clearTimeout(timer); resolve(status); });
        child.stdin.end(write(wt, { tool_name: "Write", tool_input: { file_path: targetOf(i) } }));
      }));
      expect(await Promise.all(runs)).toEqual(Array.from({ length: count }, () => 0));
      const recorded = lines(file);
      expect(recorded).toHaveLength(count);
      expect(recorded.map((l) => String(l.target)).sort()).toEqual(Array.from({ length: count }, (_, i) => targetOf(i)).sort());
      for (const l of recorded) {
        expect(Object.keys(l)).toEqual(["handler", "decision", "target", "paths"]);
        expect(l.decision).toBe(String(l.target).startsWith(wt) ? "allow" : "deny");
      }
    } finally {
      cleanup(dir);
    }
  }, CONCURRENT_MS);

  // Plain: 144 / 154 / 154 ms on Windows, 51 ms on WSL2; spawns processes.
  test("the line is capped: a long list keeps the target and the leading paths that fit, and says so", () => {
    const dir = scratch("afw-consult-cap-");
    try {
      const wt = join(dir, "wt");
      mkdirSync(wt);
      const file = join(dir, "c.jsonl");
      writeFileSync(file, "");
      const many = Array.from({ length: 120 }, (_, i) => join(wt, `${String(i).padStart(3, "0")}-${"p".repeat(60)}.txt`));
      runHook(write(wt, { tool_name: "Write", tool_input: { paths: many } }), { [CONSULTATION_ENV_KEY]: file });
      const text = readFileSync(file, "utf8");
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(CONSULTATION_LINE_MAX);
      expect(text.indexOf("\n")).toBe(text.length - 1);
      const [line] = lines(file);
      expect(Object.keys(line!)).toEqual(["handler", "decision", "target", "paths", "truncated"]);
      expect(line!.truncated).toBe(true);
      expect(line!.target).toBe(many[0]);
      const judged = many.map((p) => physicalPath(p));
      const kept = line!.paths as string[];
      expect(kept.length).toBeGreaterThan(0);
      expect(kept).toEqual(judged.slice(0, kept.length));
      // As many as fit: one more would cross the cap.
      const oneMore = JSON.stringify({ handler: HANDLER_ID, decision: "allow", target: many[0], paths: judged.slice(0, kept.length + 1), truncated: true }) + "\n";
      expect(Buffer.byteLength(oneMore, "utf8")).toBeGreaterThan(CONSULTATION_LINE_MAX);
      // A line that fits is never marked.
      expect(consultationLine("deny", "t", ["a", "b"])).toBe(JSON.stringify({ handler: HANDLER_ID, decision: "deny", target: "t", paths: ["a", "b"] }) + "\n");
      // A target too long by itself is cut under the same marker; the line stays one whole object within the cap.
      const huge = "é".repeat(5000);
      const cut = consultationLine("deny", huge, ["a"]);
      expect(Buffer.byteLength(cut, "utf8")).toBeLessThanOrEqual(CONSULTATION_LINE_MAX);
      const parsed = JSON.parse(cut) as { target: string; paths: string[]; truncated: boolean };
      expect(parsed.truncated).toBe(true);
      expect(parsed.paths).toEqual([]);
      expect(huge.startsWith(parsed.target) && parsed.target.length > 1000).toBe(true);
    } finally {
      cleanup(dir);
    }
  }, SHORT_MS);

  test("the line is ONE write call, appended without create or truncate", () => {
    const dir = scratch("afw-consult-calls-");
    try {
      const file = join(dir, "c.jsonl");
      writeFileSync(file, "previous\n");
      const opens: number[] = [];
      const writes: string[] = [];
      const recording = {
        ...fs,
        constants: fs.constants,
        lstatSync: fs.lstatSync,
        fstatSync: fs.fstatSync,
        closeSync: fs.closeSync,
        openSync: (path: string, flags: number) => { opens.push(flags); return fs.openSync(path, flags); },
        writeSync: (fd: number, data: string) => { writes.push(data); return fs.writeSync(fd, data); },
      };
      recordConsultation({ [CONSULTATION_ENV_KEY]: file }, { tool_name: "Write", file_path: "/w/x" }, "deny", ["/w/x"], recording);
      const line = JSON.stringify({ handler: HANDLER_ID, decision: "deny", target: "/w/x", paths: ["/w/x"] }) + "\n";
      expect(writes).toEqual([line]);
      expect(opens).toHaveLength(1);
      const c = fs.constants;
      expect(opens[0]! & c.O_APPEND).toBe(c.O_APPEND);
      expect(opens[0]! & (c.O_CREAT | c.O_TRUNC)).toBe(0);
      expect(readFileSync(file, "utf8")).toBe("previous\n" + line);
    } finally {
      cleanup(dir);
    }
  }, SHORT_MS);

  test("in process (the export every adapter imports): the variable is read at decision time and the decision is unchanged", () => {
    const dir = scratch("afw-consult-inproc-");
    const saved = process.env[CONSULTATION_ENV_KEY];
    try {
      const wt = join(dir, "wt");
      mkdirSync(wt);
      const file = join(dir, "c.jsonl");
      writeFileSync(file, "");
      const event = { tool_name: "Write", tool_input: { file_path: join(dir, "x.txt") }, worktree: wt };
      delete process.env[CONSULTATION_ENV_KEY];
      const without = decide(event);
      expect(readFileSync(file, "utf8")).toBe("");
      // Set only now, after the module was loaded: read when the decision is made.
      process.env[CONSULTATION_ENV_KEY] = file;
      expect(decide(event)).toEqual(without);
      // An explicit environment is honoured the same way.
      expect(decide(event, { [CONSULTATION_ENV_KEY]: file })).toEqual(decide(event, {}));
      expect(lines(file).map((l) => l.decision)).toEqual(["deny", "deny"]);
    } finally {
      if (saved === undefined) delete process.env[CONSULTATION_ENV_KEY]; else process.env[CONSULTATION_ENV_KEY] = saved;
      cleanup(dir);
    }
  });

  test("the module stays loadable by every target: built-in imports only, the record inside the shared span", () => {
    const text = readFileSync(HOOK, "utf8");
    const specifiers = [...text.matchAll(/^\s*import\s+[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]!);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((s) => !s.startsWith("node:"))).toEqual([]);
    const span = text.slice(text.indexOf("// afw-shared-hook:start"), text.indexOf("// afw-shared-hook:end"));
    expect(span).toContain("function recordConsultation(");
    expect(span).toContain("recordConsultation(env, event, result.decision, judged)");
    expect(span).not.toMatch(/^\s*export\b/m);
  });
});
