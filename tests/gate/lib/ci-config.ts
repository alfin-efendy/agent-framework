// CI-wiring assertion (spec sections 1.1, 13, 15, 16; plan tasks T12 and W7-EVID).
//
// The gate runner confirms that `.github/workflows/ci.yml` runs every mandatory
// offline suite on BOTH `windows-latest` and `ubuntu-latest` through the fail-closed
// per-suite accounting — `ci:tier0`, the Tier 1 package/conformance suites, the
// recorded-journal replay suite (`tests/replay`), the gate-runner unit tests
// (`tests/gate`), the offline acceptance self-tests over exactly
// `ACCEPTANCE_SELFTEST_FILES`, and GATE-1 recorded as revision-bound fixture evidence
// that each leg uploads per platform — and that NO authenticated real-harness gate
// runs in hosted CI: of the gate scripts only `gate:fixtures` (offline, fake driver)
// is admitted there. It also confirms that `nightly.yml` invokes the Phase-1 exit gate
// exactly once, on the designated self-hosted Windows runner, with the Linux GATE-1
// evidence fetched from the CI run of the SAME commit, keeps the Phase-0 proof
// on demand only, and that the root `ci:tier1` script covers `tests/gate` and
// `tests/replay` and never the live loader suite. A regression in any of these fails the
// gate (structural).

import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { ACCEPTANCE_SELFTEST_FILES } from "../../acceptance/lib/phase1.ts";

/** A CI-wiring regression (distinct from a gate-check failure). */
export class CiConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CiConfigError";
  }
}

/** The facts inspected from a CI workflow file. */
export interface CiConfigChecks {
  /** The matrix OS values of the first job carrying a `strategy.matrix.os`. */
  readonly matrixOs: string[];
  /** The GATE-1 evidence platform each matrix OS maps to (`strategy.matrix.include[].platform`). */
  readonly matrixPlatforms: Readonly<Record<string, string>>;
  /** Whether `ci:tier0` (afw-checks all) is wired as a per-suite accounted suite. */
  readonly tier0: boolean;
  /** Whether every offline Tier 1 suite (including `tests/gate` and `tests/replay`) is wired. */
  readonly tier1Offline: boolean;
  /** Whether the file is free of a hosted authenticated-acceptance / real-gate invocation. */
  readonly noHostedAcceptance: boolean;
  /** The suite ids the fail-closed accounting step requires (its `MANDATORY` list). */
  readonly mandatorySuites: string[];
  /** Each `run_suite <id> <probes> <command>` of the matrix job: id -> command. */
  readonly suites: Readonly<Record<string, string>>;
  /** Whether the accounting step runs even after a failure (`if: always()`). */
  readonly accountingAlways: boolean;
  /** The acceptance self-test files the matrix job names (`tests/acceptance/*.test.ts`). */
  readonly acceptanceSelftestFiles: string[];
  /** Whether the matrix job uploads the GATE-1 evidence, per platform, even on failure. */
  readonly gate1EvidenceUploaded: boolean;
}

/**
 * Match a hosted authenticated-acceptance / real-gate invocation (must NOT be in
 * ci.yml). Of the gate scripts only `gate:fixtures` is admitted: the bare `gate` (any
 * phase), `gate:probes`, `gate:cross-harness`, `gate:loader`, every Phase-0 `gate:*`
 * script, `acceptance`, the live loader suite (`ci:loader`), the capability probes, and
 * the runner entry points invoked directly all stay forbidden.
 */
const HOSTED_ACCEPTANCE = new RegExp(
  [
    String.raw`\bbun\s+run\s+acceptance(?![\w:-])`,
    String.raw`\bbun\s+run\s+gate(?![\w:-])`,
    String.raw`\bbun\s+run\s+gate:(?!fixtures(?![\w:-]))`,
    String.raw`\bbun\s+run\s+probe:`,
    String.raw`\bbun\s+run\s+ci:loader(?![\w:-])`,
    String.raw`tests/acceptance/run\.ts`,
    String.raw`tests/acceptance/probe-[\w-]+\.ts`,
    String.raw`scripts/gate\.ts`,
  ].join("|"),
);

/** Whether a text invokes a hosted-forbidden gate / acceptance entry point. */
export function invokesHostedAcceptance(text: string): boolean {
  return HOSTED_ACCEPTANCE.test(text);
}

/** The offline Tier 1 suites (id -> the command it must run). */
const TIER1_SUITES: Readonly<Record<string, RegExp>> = {
  schemas: /^bun test packages\/schemas$/,
  "mcp-kit": /^bun test packages\/mcp-kit$/,
  build: /^bun test packages\/build$/,
  server: /^bun test servers\/afw$/,
  plugin: /^bun test plugins\/afw$/,
  cli: /^bun test packages\/cli$/,
  workflow: /^bun test packages\/workflow$/,
  "conformance-runtime": /^bun test tests\/conformance\/runtime$/,
  "conformance-targets": /^bun test tests\/conformance\/targets$/,
  replay: /^bun test tests\/replay$/,
  "gate-runner": /^bun test tests\/gate$/,
};

/**
 * Every suite the matrix leg must run and account for (id -> the command it must run).
 * GATE-1 evidence is pinned to the commit CI checked out (`$GITHUB_SHA`), so the
 * runner refuses it for any other HEAD and nightly can fetch it by that commit.
 */
export const REQUIRED_CI_SUITES: Readonly<Record<string, RegExp>> = {
  "gate1-evidence": /^env AFW_GATE_REVISION="\$GITHUB_SHA" bun run gate:fixtures --evidence-out "\$GATE1_EVIDENCE"$/,
  tier0: /^bun run ci:tier0$/,
  ...TIER1_SUITES,
  "acceptance-selftest": /^bun test '--path-ignore-patterns=\*\*\/node_modules\/\*\*' "\$\{SELFTEST_ARGS\[@\]\}"$/,
};

/** The accounted results that are not `run_suite` invocations but stay mandatory. */
const REQUIRED_MANDATORY_EXTRA = ["validator-claude"] as const;

/** The GATE-1 evidence platform each hosted OS records. */
const EVIDENCE_PLATFORMS: Readonly<Record<string, string>> = { "windows-latest": "windows", "ubuntu-latest": "linux" };

/** The artifact name a leg uploads its GATE-1 evidence under, and the one nightly fetches for Linux. */
export const GATE1_ARTIFACT_PREFIX = "gate1-evidence-";

type Step = { readonly run?: unknown; readonly uses?: unknown; readonly with?: Record<string, unknown>; readonly if?: unknown; readonly id?: unknown };
type Job = {
  readonly "runs-on"?: unknown;
  readonly if?: unknown;
  readonly strategy?: { readonly matrix?: { readonly os?: unknown; readonly include?: unknown } };
  readonly steps?: unknown;
};

function parseWorkflow(yamlText: string, label: string): Record<string, Job> {
  let doc: unknown;
  try {
    doc = parseYaml(yamlText);
  } catch (err) {
    throw new CiConfigError(`${label} is not valid YAML: ${(err as Error).message}`);
  }
  const jobs = (doc as { jobs?: unknown } | null)?.jobs;
  return typeof jobs === "object" && jobs !== null ? (jobs as Record<string, Job>) : {};
}

function stepsOf(job: Job): Step[] {
  return Array.isArray(job.steps) ? (job.steps.filter((s) => typeof s === "object" && s !== null) as Step[]) : [];
}

function runText(step: Step): string {
  return typeof step.run === "string" ? step.run : "";
}

/** Join backslash-continued shell lines so one logical command is one line. */
function logicalLines(script: string): string[] {
  return script.replace(/\\\r?\n\s*/g, " ").split(/\r?\n/);
}

/** Parse `run_suite <id> <probes> <command…>` lines (probes may be one quoted word). */
function parseSuites(script: string): Record<string, string> {
  const suites: Record<string, string> = {};
  for (const line of logicalLines(script)) {
    const m = /^\s*run_suite\s+([A-Za-z0-9_-]+)\s+("[^"]*"|'[^']*'|\S+)\s+(.+?)\s*$/.exec(line);
    if (m) suites[m[1]!] = m[3]!.replace(/\s+/g, " ");
  }
  return suites;
}

function runsOnLabels(job: Job): string[] {
  const runsOn = job["runs-on"];
  if (typeof runsOn === "string") return [runsOn];
  return Array.isArray(runsOn) ? runsOn.map((label) => String(label)) : [];
}

/** Inspect a CI workflow's YAML text for the offline-only wiring facts. */
export function inspectCiConfig(yamlText: string): CiConfigChecks {
  const jobs = parseWorkflow(yamlText, "ci.yml");
  let matrixJob: Job | undefined;
  let matrixOs: string[] = [];
  for (const job of Object.values(jobs)) {
    const os = job?.strategy?.matrix?.os;
    if (Array.isArray(os) && os.length > 0) {
      matrixJob = job;
      matrixOs = os.map((o) => String(o));
      break;
    }
  }
  const matrixPlatforms: Record<string, string> = {};
  const include = matrixJob?.strategy?.matrix?.include;
  if (Array.isArray(include)) {
    for (const entry of include as Array<Record<string, unknown>>) {
      if (entry && typeof entry.os === "string" && typeof entry.platform === "string") matrixPlatforms[entry.os] = entry.platform;
    }
  }
  const steps = matrixJob ? stepsOf(matrixJob) : [];
  const script = steps.map(runText).join("\n");
  const suites = parseSuites(script);
  const mandatory = /\bMANDATORY="([^"]*)"/.exec(script)?.[1]?.split(/\s+/).filter((id) => id.length > 0) ?? [];
  const accountingAlways = steps.some((step) => /\bMANDATORY="/.test(runText(step)) && /\balways\(\)/.test(String(step.if ?? "")));
  const acceptanceSelftestFiles = [...new Set(script.match(/tests\/acceptance\/[\w./-]+\.test\.ts/g) ?? [])];
  const evidencePath = /--evidence-out\s+"\$GATE1_EVIDENCE"/.test(suites["gate1-evidence"] ?? "");
  const gate1EvidenceUploaded = evidencePath && steps.some((step) =>
    typeof step.uses === "string" && step.uses.startsWith("actions/upload-artifact@") &&
    /\balways\(\)/.test(String(step.if ?? "")) &&
    step.with?.name === GATE1_ARTIFACT_PREFIX + "${{ matrix.platform }}" &&
    step.with?.path === "${{ env.GATE1_EVIDENCE }}" &&
    step.with?.["if-no-files-found"] === "error");
  const wired = (id: string, pattern: RegExp) => suites[id] !== undefined && pattern.test(suites[id]!);
  return {
    matrixOs,
    matrixPlatforms,
    tier0: wired("tier0", REQUIRED_CI_SUITES.tier0!),
    tier1Offline: Object.entries(TIER1_SUITES).every(([id, pattern]) => wired(id, pattern)),
    noHostedAcceptance: !invokesHostedAcceptance(yamlText),
    mandatorySuites: mandatory,
    suites,
    accountingAlways,
    acceptanceSelftestFiles,
    gate1EvidenceUploaded,
  };
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((item, i) => item === right[i]);
}

/**
 * Assert `ci.yml` runs every mandatory offline suite through the fail-closed
 * accounting on BOTH `windows-latest` and `ubuntu-latest`, records and uploads the
 * GATE-1 evidence per platform, runs the acceptance self-tests over exactly
 * `ACCEPTANCE_SELFTEST_FILES`, and admits no hosted real-gate invocation. Throws
 * `CiConfigError` on any regression.
 */
export function assertCiConfig(yamlText: string): void {
  const c = inspectCiConfig(yamlText);
  const hasWindows = c.matrixOs.some((o) => /windows-latest/i.test(o));
  const hasLinux = c.matrixOs.some((o) => /ubuntu-latest/i.test(o));
  if (!hasWindows || !hasLinux) {
    throw new CiConfigError(
      `ci.yml must run the offline gate on BOTH windows-latest and ubuntu-latest, got [${c.matrixOs.join(", ")}] ` +
        "— a platform was dropped",
    );
  }
  if (!c.noHostedAcceptance) {
    throw new CiConfigError(
      "the authenticated real-harness gate (acceptance, gate, gate:probes, gate:cross-harness, the Phase-0 gate:* " +
        "scripts or a probe) must NOT run in hosted CI; only gate:fixtures is admitted there. It is gated to the " +
        "designated self-hosted Windows runner (nightly.yml) — a job was made non-offline",
    );
  }
  if (!c.tier0) {
    throw new CiConfigError("ci.yml must wire ci:tier0 (afw-checks all) as an accounted offline suite");
  }
  if (!c.tier1Offline) {
    const missing = Object.entries(TIER1_SUITES).filter(([id, pattern]) => !(c.suites[id] && pattern.test(c.suites[id]!))).map(([id]) => id);
    throw new CiConfigError(
      `ci.yml must wire every offline Tier 1 suite, including tests/gate and tests/replay; missing or changed: ${missing.join(", ")}`,
    );
  }
  for (const [id, pattern] of Object.entries(REQUIRED_CI_SUITES)) {
    const command = c.suites[id];
    if (command === undefined) throw new CiConfigError(`ci.yml must run the mandatory suite ${id} (run_suite ${id} …)`);
    if (!pattern.test(command)) throw new CiConfigError(`ci.yml suite ${id} runs "${command}", not the required command`);
  }
  const mandatory = new Set(c.mandatorySuites);
  const notMandatory = [...Object.keys(REQUIRED_CI_SUITES), ...REQUIRED_MANDATORY_EXTRA].filter((id) => !mandatory.has(id));
  if (notMandatory.length > 0) {
    throw new CiConfigError(`ci.yml must require an explicit pass for every suite (fail closed); not mandatory: ${notMandatory.join(", ")}`);
  }
  if (!c.accountingAlways) {
    throw new CiConfigError("ci.yml's fail-closed accounting step must run even after a failed step (if: always())");
  }
  if (!sameSet(c.acceptanceSelftestFiles, ACCEPTANCE_SELFTEST_FILES)) {
    throw new CiConfigError(
      `ci.yml must run the acceptance self-tests over exactly ACCEPTANCE_SELFTEST_FILES ` +
        `[${ACCEPTANCE_SELFTEST_FILES.join(", ")}], got [${c.acceptanceSelftestFiles.join(", ")}]`,
    );
  }
  for (const [os, platform] of Object.entries(EVIDENCE_PLATFORMS)) {
    if (c.matrixPlatforms[os] !== platform) {
      throw new CiConfigError(`ci.yml must record the ${os} leg's GATE-1 evidence as platform ${platform} (matrix include)`);
    }
  }
  if (!c.gate1EvidenceUploaded) {
    throw new CiConfigError(
      `both ci.yml legs must upload their GATE-1 evidence (--evidence-out "$GATE1_EVIDENCE") as ` +
        `${GATE1_ARTIFACT_PREFIX}<platform>, even on failure, failing when the file is missing`,
    );
  }
}

/** One `bun run gate` invocation in a workflow: its job, its arguments and the job. */
interface GateInvocation {
  readonly jobName: string;
  readonly job: Job;
  readonly stepIndex: number;
  readonly args: string;
}

function gateInvocations(jobs: Record<string, Job>): GateInvocation[] {
  const found: GateInvocation[] = [];
  for (const [jobName, job] of Object.entries(jobs)) {
    stepsOf(job).forEach((step, stepIndex) => {
      for (const line of logicalLines(runText(step))) {
        const re = /\bbun\s+run\s+gate(?![\w:-])([^\n|;&]*)/g;
        for (let m = re.exec(line); m; m = re.exec(line)) found.push({ jobName, job, stepIndex, args: (m[1] ?? "").trim() });
      }
    });
  }
  return found;
}

const isPhase0 = (args: string) => /(?:^|\s)--phase(?:\s+|=)0(?:\s|$)/.test(args);
const selfHostedWindows = (job: Job) => {
  const labels = runsOnLabels(job).map((l) => l.toLowerCase());
  return labels.includes("self-hosted") && labels.includes("windows");
};

/**
 * Assert the real-harness exit gate is GATED to the designated self-hosted Windows
 * runner in `nightly.yml`: the Phase-1 gate is invoked exactly once there, with
 * `--linux-evidence` naming the evidence an earlier step of the same job fetched
 * from the `ci.yml` run of the SAME commit (`gate1-evidence-linux`); the Phase-0
 * proof (`bun run gate --phase 0`, with the capability probe) runs only on demand
 * (workflow_dispatch) and on the same runner.
 */
export function assertAcceptanceGatedToNightly(nightlyText: string): void {
  const jobs = parseWorkflow(nightlyText, "nightly.yml");
  const invocations = gateInvocations(jobs);
  const phase1 = invocations.filter((inv) => !isPhase0(inv.args));
  if (phase1.length !== 1) {
    throw new CiConfigError(`nightly.yml must invoke the Phase-1 exit gate (bun run gate) exactly once, found ${phase1.length}`);
  }
  const gate = phase1[0]!;
  if (!selfHostedWindows(gate.job)) {
    throw new CiConfigError("the real-harness gate must be gated to a self-hosted Windows runner (nightly.yml runs-on labels)");
  }
  const linuxEvidence = /--linux-evidence(?:\s+|=)"?\$(\w+)"?/.exec(gate.args);
  if (!linuxEvidence) {
    throw new CiConfigError("nightly.yml must pass the Linux GATE-1 evidence to the gate (--linux-evidence \"$<VAR>\")");
  }
  const variable = linuxEvidence[1]!;
  const fetch = stepsOf(gate.job).slice(0, gate.stepIndex).map(runText).find((text) =>
    /\bgh\s+run\s+download\b/.test(text) && text.includes(`--name ${GATE1_ARTIFACT_PREFIX}linux`) &&
    /\bgh\s+run\s+list\b[^\n]*--workflow\s+ci\.yml/.test(logicalLines(text).join("\n")) &&
    /--commit\s+"?(?:\$GITHUB_SHA|\$\{\{\s*github\.sha\s*\}\})"?/.test(logicalLines(text).join("\n")) &&
    new RegExp(`\\b${variable}=`).test(text));
  if (!fetch) {
    throw new CiConfigError(
      `nightly.yml must fetch ${GATE1_ARTIFACT_PREFIX}linux from the ci.yml run of the same commit ($GITHUB_SHA) ` +
        `before the gate, and hand it over as $${variable}`,
    );
  }
  // The initial-stage exit object is 1 for a failure AND for an all-pass candidate that
  // awaits review, and 3 when withheld: every exit but the structural 2 writes the
  // unsigned candidate, so collecting and uploading it never depends on the gate step
  // succeeding, and the collector falls back from gate-report.json to the candidate.
  const after = stepsOf(gate.job).slice(gate.stepIndex + 1);
  const unconditional = (step: Step) => /\balways\(\)/.test(String(step.if ?? "")) && !/\bsuccess\(\)|outcome\s*==\s*'success'\s*&&\s*steps\.gate|steps\.gate\.outcome\s*==\s*'success'/.test(String(step.if ?? ""));
  const collects = after.some((step) => unconditional(step) && runText(step).includes("gate-report.json") && /suites\/gate\b/.test(runText(step)));
  const uploads = after.some((step) => unconditional(step) && typeof step.uses === "string" && step.uses.startsWith("actions/upload-artifact@"));
  if (!collects || !uploads) {
    throw new CiConfigError(
      "nightly.yml must collect gate-report.json, else the unsigned candidate under suites/gate, and upload it after the gate " +
        "even when the gate exits non-zero (exit 1 and exit 3 are not upload failures)",
    );
  }
  for (const inv of invocations.filter((i) => isPhase0(i.args))) {
    if (!selfHostedWindows(inv.job)) throw new CiConfigError("the Phase-0 gate must run on the self-hosted Windows runner");
    if (!/github\.event_name\s*==\s*'workflow_dispatch'/.test(String(inv.job.if ?? ""))) {
      throw new CiConfigError("the Phase-0 gate (bun run gate --phase 0) must run on demand only (workflow_dispatch)");
    }
  }
  const phase0 = invocations.find((inv) => isPhase0(inv.args));
  if (!phase0 || !stepsOf(phase0.job).some((step) => /\bbun\s+run\s+probe:capabilities\b/.test(runText(step)))) {
    throw new CiConfigError("nightly.yml must keep the capability probe and G-A..G-E runnable on demand (bun run gate --phase 0)");
  }
}

/** The directories the root `ci:tier1` script must cover (the offline Tier 1 gate). */
export const TIER1_SCRIPT_DIRS = [
  "packages", "servers", "plugins", "tests/conformance/runtime", "tests/conformance/targets", "tests/gate", "tests/replay",
] as const;

/**
 * The arguments `ci:tier1` must never carry: the live loader suite (runner-bound, `ci:loader`)
 * named directly or through the whole conformance tree.
 */
export const TIER1_FORBIDDEN_DIRS = ["tests/conformance", "tests/conformance/loader"] as const;

/**
 * Assert the root `ci:tier1` script runs `bun test` over every offline Tier 1 directory and
 * never over the live loader suite.
 */
export function assertTier1Script(packageJsonText: string): void {
  let script: unknown;
  try {
    script = (JSON.parse(packageJsonText) as { scripts?: Record<string, unknown> }).scripts?.["ci:tier1"];
  } catch (err) {
    throw new CiConfigError(`package.json is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof script !== "string" || !/^bun test(?:\s|$)/.test(script)) {
    throw new CiConfigError("package.json must define ci:tier1 as a bun test run");
  }
  const args = new Set(script.split(/\s+/).slice(2).map((arg) => arg.replace(/^\.\//, "").replace(/\/+$/, "")));
  const missing = TIER1_SCRIPT_DIRS.filter((dir) => !args.has(dir));
  if (missing.length > 0) throw new CiConfigError(`ci:tier1 must cover ${missing.join(", ")} (the offline gate covers tests/gate and tests/replay)`);
  const forbidden = TIER1_FORBIDDEN_DIRS.filter((dir) => args.has(dir));
  if (forbidden.length > 0) {
    throw new CiConfigError(`ci:tier1 must not run ${forbidden.join(", ")}: the live loader suite is runner-bound (ci:loader)`);
  }
}

/** Read and assert both workflow files and the `ci:tier1` script from the repository. Throws on a regression. */
export function assertWorkflows(repoRootPath: string): void {
  const ciPath = path.join(repoRootPath, ".github", "workflows", "ci.yml");
  if (!existsSync(ciPath)) {
    throw new CiConfigError("ci.yml is missing at .github/workflows/ci.yml");
  }
  assertCiConfig(readFileSync(ciPath, "utf8"));
  const nightlyPath = path.join(repoRootPath, ".github", "workflows", "nightly.yml");
  if (!existsSync(nightlyPath)) {
    throw new CiConfigError(
      "nightly.yml is missing at .github/workflows/nightly.yml; the authenticated acceptance/gate must be gated there",
    );
  }
  assertAcceptanceGatedToNightly(readFileSync(nightlyPath, "utf8"));
  const packagePath = path.join(repoRootPath, "package.json");
  if (!existsSync(packagePath)) throw new CiConfigError("package.json is missing at the repository root");
  assertTier1Script(readFileSync(packagePath, "utf8"));
}
