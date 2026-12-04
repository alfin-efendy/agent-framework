// The Windows-initiated channel of the WSL2 characterization (plan task P2-CHAR-LNX).
// Starts the probe inside the existing WSL2 distribution through `wsl.exe --exec` (no
// shell text), receives its single JSON record on stdout (the probe needs no mounted
// Windows drive), verifies that the record answers this run's challenge, revision and
// distribution, adds the Windows-side observation of the distribution's disk location,
// and writes the record under the Windows work root:
//   <AFW_WORK_ROOT>/char/<revision>/linux/char-wsl2.json
//
// Configuration (environment; nothing machine-specific is committed):
//   AFW_WORK_ROOT             the Windows work root (validated by scripts/env-bootstrap.ts)
//   AFW_CHAR_WSL_DISTRO       the existing distribution's name
//   AFW_CHAR_WSL_REPO         Linux path of a clone with history inside it, at this revision
//   AFW_CHAR_WSL_WORK_ROOT    Linux work root on the distribution's own file system
//   AFW_CHAR_WSL_BUN          Linux path of the pinned Bun inside the distribution
//   AFW_CHAR_WSL_PATH         optional PATH inside (node and harness discovery)
//   AFW_CHAR_WSL_HARNESS_PATH optional extra harness directories inside
//
// Exit codes: 0 verified record written with no acceptance problem; 1 failure or an
// acceptance problem; 2 configuration missing; 3 prerequisite absent (wsl2-distribution).

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { repoRoot, resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import { acceptanceProblems, type CharLinuxRecord, validateCharRecord } from "./record.ts";

const REQUIRED = ["AFW_CHAR_WSL_DISTRO", "AFW_CHAR_WSL_REPO", "AFW_CHAR_WSL_WORK_ROOT", "AFW_CHAR_WSL_BUN"] as const;

function say(line: string): void {
  fs.writeSync(2, `[p2-char-wsl2] ${line}\n`);
}

/** The bindings a received record must answer before it is accepted. */
export function verifyChannel(record: CharLinuxRecord, expected: { challenge: string; revision: string; distribution: string }): string[] {
  const problems: string[] = [];
  if (record.mode !== "wsl2") problems.push(`the record's mode is ${record.mode}, not wsl2`);
  if (record.challenge !== expected.challenge) problems.push("the record does not answer this run's challenge");
  if (record.revision !== expected.revision) problems.push(`the record's revision ${record.revision} is not the driver's ${expected.revision}`);
  if (record.host.wslDistroName !== expected.distribution) problems.push("the record names another distribution");
  return problems;
}

/** Whether the registered distribution's disk lies on the system drive (read only). */
export function diskOnSystemDrive(regOutput: string, distribution: string, systemDrive: string | undefined): boolean | null {
  const blocks = regOutput.split(/\r?\n(?=HKEY_)/);
  for (const block of blocks) {
    const name = /^\s+DistributionName\s+REG_SZ\s+(.+?)\s*$/m.exec(block)?.[1];
    if (name !== distribution) continue;
    const base = /^\s+BasePath\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(block)?.[1];
    if (!base || !systemDrive) return null;
    const drive = /^(?:\\\\\?\\)?([A-Za-z]:)/.exec(base)?.[1];
    if (!drive) return null;
    return drive.toUpperCase() === systemDrive.trim().slice(0, 2).toUpperCase();
  }
  return null;
}

export function main(): number {
  let workRoot: string;
  try {
    workRoot = resolveWorkRoot().workRoot;
  } catch (err) {
    say((err as Error).message);
    return 1;
  }
  const missing = REQUIRED.filter((k) => !process.env[k]);
  if (missing.length > 0) {
    say(`configuration missing: ${missing.join(", ")}`);
    return 2;
  }
  if (process.platform !== "win32") {
    say("prerequisite absent: wsl2-distribution (the driver runs on the Windows side; run probe.ts directly on Linux)");
    return 3;
  }
  const env = process.env as Record<string, string>;
  const distribution = env["AFW_CHAR_WSL_DISTRO"]!;
  const repo = repoRoot();
  const rev = Bun.spawnSync({ cmd: ["git", "rev-parse", "HEAD"], cwd: repo, stdout: "pipe", stderr: "pipe" });
  if (rev.exitCode !== 0) {
    say("git rev-parse failed");
    return 1;
  }
  const revision = rev.stdout.toString().trim();
  const challenge = randomUUID();
  const inside = [
    "/usr/bin/env",
    `AFW_WORK_ROOT=${env["AFW_CHAR_WSL_WORK_ROOT"]}`,
    ...(env["AFW_CHAR_WSL_PATH"] ? [`PATH=${env["AFW_CHAR_WSL_PATH"]}`] : []),
    ...(env["AFW_CHAR_WSL_HARNESS_PATH"] ? [`AFW_CHAR_HARNESS_PATH=${env["AFW_CHAR_WSL_HARNESS_PATH"]}`] : []),
    env["AFW_CHAR_WSL_BUN"]!,
    "tests/acceptance/p2-char/linux/probe.ts",
    "--mode",
    "wsl2",
    "--emit",
    "stdout",
    "--challenge",
    challenge,
  ];
  let r: ReturnType<typeof Bun.spawnSync>;
  try {
    r = Bun.spawnSync({
      cmd: ["wsl.exe", "-d", distribution, "--cd", env["AFW_CHAR_WSL_REPO"]!, "--exec", ...inside],
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 900_000,
      windowsHide: true,
    });
  } catch (err) {
    say(`prerequisite absent: wsl2-distribution (${(err as Error).message})`);
    return 3;
  }
  const stderr = r.stderr?.toString() ?? "";
  for (const line of stderr.split("\n")) if (line.trim()) say(`probe: ${line.trim()}`);
  if (r.exitCode === 3) {
    say("the probe reported an absent prerequisite");
    return 3;
  }
  if (r.exitCode !== 0) {
    say(`the probe exited ${String(r.exitCode)}`);
    return 1;
  }
  let record: CharLinuxRecord;
  try {
    record = JSON.parse(r.stdout?.toString() ?? "") as CharLinuxRecord;
  } catch {
    say("the probe's output is not one JSON record");
    return 1;
  }
  const schemaProblems = validateCharRecord(record);
  const bindingProblems = schemaProblems.length === 0 ? verifyChannel(record, { challenge, revision, distribution }) : [];
  const reg = Bun.spawnSync({ cmd: ["reg.exe", "query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss", "/s"], stdout: "pipe", stderr: "pipe", windowsHide: true });
  const onSystem = reg.exitCode === 0 ? diskOnSystemDrive(reg.stdout.toString(), distribution, env["SystemDrive"]) : null;
  record.channel = {
    driver: "windows-initiated",
    distribution,
    challengeVerified: bindingProblems.every((p) => !p.includes("challenge")),
    revisionVerified: bindingProblems.every((p) => !p.includes("revision")),
    distributionVerified: bindingProblems.every((p) => !p.includes("distribution")),
    probeExitCode: r.exitCode,
    windowsObservations: {
      diskOnSystemDrive: onSystem,
      note: "the existing distribution's registered disk location, read only; the eval distribution's location stays the operator item wsl.disk-off-system-drive",
    },
  };
  const problems = [...schemaProblems, ...bindingProblems, ...validateCharRecord(record)];
  if (problems.length > 0) {
    for (const p of problems) say(`rejected: ${p}`);
    return 1;
  }
  const outDir = path.join(workRoot, "char", revision, "linux");
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, "char-wsl2.json");
  fs.writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`);
  say(`record ${out.replace(workRoot, "<AFW_WORK_ROOT>")}`);
  for (const f of record.facilities) {
    fs.writeSync(1, `${f.outcome.padEnd(15)} ${f.id.padEnd(42)} ${f.item ?? "-"}\n`);
  }
  fs.writeSync(1, `summary ${JSON.stringify(record.summary)}\n`);
  const acceptance = acceptanceProblems(record);
  for (const p of acceptance) say(`acceptance: ${p}`);
  return acceptance.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(main());
