// The live Linux and WSL2 characterization probe (plan task P2-CHAR-LNX; spec section
// 19). Runs inside the host it measures, as the unprivileged user, under its own
// scratch directory below the Linux work root, and removes that scratch directory
// before it reports.
//
// Usage:
//   bun tests/acceptance/p2-char/linux/probe.ts --mode wsl2|linux [--emit stdout|file] [--challenge <text>]
//
// --emit stdout prints exactly one JSON record on stdout (the Windows-initiated channel
// of run-wsl2.ts reads it; nothing needs a mounted Windows drive). --emit file writes
// <AFW_WORK_ROOT>/char/<revision>/linux/char-<mode>.json (a declared Linux host).
// Progress and problems go to stderr only.
//
// Exit codes: 0 a schema-valid record was produced; 1 failure (work root refused, invalid
// record, internal error); 2 usage; 3 a named prerequisite is absent (`wsl2-distribution`).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { repoRoot, resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import { createNativePort } from "./native-port.ts";
import { isOwnScratch } from "./parse.ts";
import { collectMeasurements } from "./port.ts";
import { acceptanceProblems, buildRecord, type CreatedObject, redactDeep, validateCharRecord } from "./record.ts";

export interface ProbeArgs {
  mode: "wsl2" | "linux";
  emit: "stdout" | "file";
  challenge: string | null;
}

export function parseProbeArgs(argv: string[]): ProbeArgs | { error: string } {
  let mode: string | null = null;
  let emit = "file";
  let challenge: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--mode") mode = next() ?? null;
    else if (a === "--emit") emit = next() ?? "";
    else if (a === "--challenge") challenge = next() ?? null;
    else return { error: `unknown argument ${String(a)}` };
  }
  if (mode !== "wsl2" && mode !== "linux") return { error: "--mode must be wsl2 or linux" };
  if (emit !== "stdout" && emit !== "file") return { error: "--emit must be stdout or file" };
  if (challenge !== null && !/^[A-Za-z0-9-]{8,128}$/.test(challenge)) return { error: "--challenge must be 8 to 128 letters, digits or dashes" };
  return { mode, emit, challenge };
}

const T0 = Date.now();

function say(line: string): void {
  fs.writeSync(2, `[p2-char-linux +${((Date.now() - T0) / 1000).toFixed(1)}s] ${line}\n`);
}

function git(repo: string, args: string[]): string {
  const r = Bun.spawnSync({ cmd: ["git", ...args], cwd: repo, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return r.stdout.toString();
}

function listRecursive(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      const p = path.join(dir, name);
      out.push(p);
      try {
        if (fs.lstatSync(p).isDirectory()) walk(p);
      } catch {
        /* vanished */
      }
    }
  };
  walk(root);
  return out;
}

export function wslDetected(env: Record<string, string | undefined>): boolean {
  if (env["WSL_DISTRO_NAME"]) return true;
  if (fs.existsSync("/proc/sys/fs/binfmt_misc/WSLInterop")) return true;
  try {
    return /microsoft-standard-WSL2/i.test(fs.readFileSync("/proc/sys/kernel/osrelease", "utf8"));
  } catch {
    return false;
  }
}

export function main(argv: string[]): number {
  const args = parseProbeArgs(argv);
  if ("error" in args) {
    say(`usage error: ${args.error}`);
    return 2;
  }
  let workRoot: string;
  try {
    workRoot = resolveWorkRoot().workRoot;
  } catch (err) {
    say((err as Error).message);
    return 1;
  }
  if (process.platform !== "linux") {
    say("prerequisite absent: wsl2-distribution (this probe runs inside a Linux or WSL2 host)");
    return 3;
  }
  if (process.arch !== "x64") {
    say(`the native probe set is implemented for x86-64 only; ${process.arch} is not characterized`);
    return 1;
  }
  const detected = wslDetected(process.env);
  if (args.mode === "wsl2" && !detected) {
    say("prerequisite absent: wsl2-distribution");
    return 3;
  }

  const repo = repoRoot();
  const revision = git(repo, ["rev-parse", "HEAD"]).trim();
  const dirty = git(repo, ["status", "--porcelain"]).trim().length > 0;
  const base = path.join(workRoot, "char", revision, "linux");
  const createdParents: string[] = [];
  for (const rel of ["char", path.join("char", revision), path.join("char", revision, "linux")]) {
    const p = path.join(workRoot, rel);
    if (!fs.existsSync(p)) {
      fs.mkdirSync(p);
      createdParents.push(p);
    }
  }
  const scratch = fs.mkdtempSync(path.join(base, "scratch-"));
  const created = new Set([scratch]);
  say(`scratch ${scratch.replace(workRoot, "<AFW_WORK_ROOT>")}`);

  const pinsDoc = JSON.parse(fs.readFileSync(path.join(repo, "scripts", "pins.json"), "utf8")) as {
    harnesses: Record<string, { version?: string | null } | string>;
  };
  const pins: Record<string, string | null> = {};
  for (const [id, v] of Object.entries(pinsDoc.harnesses)) {
    if (id.startsWith("$") || typeof v !== "object") continue;
    pins[id] = v.version ?? null;
  }

  const objects: CreatedObject[] = [];
  const home = process.env["HOME"] ?? os.homedir() ?? null;
  const here = import.meta.dir;
  let measurements;
  let failure: string | null = null;
  try {
    const port = createNativePort({
      mode: args.mode,
      repo,
      scratch,
      home,
      bun: process.execPath,
      childScript: path.join(here, "child.ts"),
      helperSource: path.join(here, "launch-helper.c"),
      pins,
      env: process.env,
      objects,
      log: say,
    });
    measurements = collectMeasurements(port, (step) => say(`measuring ${step}`));
    say("measured");
  } catch (err) {
    failure = (err as Error).stack ?? String(err);
  }

  // Cleanup of exactly this run's scratch tree (and the parents this run created when
  // the record leaves on stdout).
  const inventory = listRecursive(scratch);
  if (isOwnScratch(scratch, base, created)) fs.rmSync(scratch, { recursive: true, force: true });
  const leftover = fs.existsSync(scratch) ? [scratch, ...listRecursive(scratch)] : [];
  const removed = [scratch, ...inventory].filter((p) => !fs.existsSync(p));
  if (args.emit === "stdout") {
    for (const dir of [...createdParents].reverse()) {
      try {
        fs.rmdirSync(dir);
        removed.push(dir);
      } catch {
        leftover.push(dir);
      }
    }
  }
  if (failure !== null || !measurements) {
    say(`probe failed: ${failure ?? "no measurements"}`);
    return 1;
  }

  const record = buildRecord(measurements, {
    revision,
    dirty,
    challenge: args.challenge,
    producedAt: new Date().toISOString(),
    scratch: { root: scratch, created: [...createdParents, scratch, ...inventory], removed, leftover },
    objects,
    testPrerequisites: [
      { name: "wsl2-distribution", present: detected },
      { name: "unprivileged-userns", present: measurements.userns.run.status === "ran" },
    ],
  });
  const redacted = redactDeep(record, { workRoot, repo, home });
  const problems = validateCharRecord(redacted);
  const text = JSON.stringify(redacted, null, 2);
  for (const raw of [workRoot, repo, ...(home ? [home] : [])]) {
    if (raw.length > 1 && text.includes(raw)) problems.push("a machine path survived redaction");
  }
  if (problems.length > 0) {
    for (const p of problems) say(`record invalid: ${p}`);
    if (args.emit === "file") {
      // Kept for diagnosis beside where the record would go; never on the stdout channel.
      const bad = path.join(base, `char-${args.mode}.invalid.json`);
      fs.writeFileSync(bad, `${text}\n`);
      say(`invalid record kept for diagnosis: ${bad.replace(workRoot, "<AFW_WORK_ROOT>")}`);
    }
    return 1;
  }
  if (args.emit === "stdout") {
    fs.writeSync(1, `${text}\n`);
  } else {
    const out = path.join(base, `char-${args.mode}.json`);
    fs.writeFileSync(out, `${text}\n`);
    say(`record ${out.replace(workRoot, "<AFW_WORK_ROOT>")}`);
  }
  say(`summary ${JSON.stringify(redacted.summary)}`);
  for (const p of acceptanceProblems(redacted)) say(`acceptance: ${p}`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
