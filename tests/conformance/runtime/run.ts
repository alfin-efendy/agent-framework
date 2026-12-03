// The GATE-1 runner (spec section 15; `bun run gate:fixtures`).
//
// Runs the full normative fixture table F1–F49 with the `fake` driver and recording
// in-process transports, deterministically and offline, on Windows and Linux. It
// imports the fixture registry EXPLICITLY (no discovery) and requires EXACTLY ONE
// PASSING result per id over the required set {F1..F49}: a MISSING, DUPLICATE,
// EXTRA, SKIPPED or FAILING result fails the gate. Each fixture runs its
// `--self-test` FIRST (the guarantee must accept the good reference and reject the
// bad one) and then its full value/side-effect check; a row passes only when both
// self-test controls are reported as held.
//
//   bun run gate:fixtures                            # self-test first, then full check, per id
//   bun run gate:fixtures --self-test                # only the self-tests (accept good / reject bad)
//   bun run gate:fixtures --evidence-out <file>      # full check + this platform's fixture evidence
//
// `--evidence-out` writes the platform's `fixtureEvidence` object (the Phase-1 gate
// report's `gate1Evidence.windows` / `.linux` entry) to a file OUTSIDE the
// repository. The evidence is bound to a VERIFIED, immutable source identity: the
// full commit id of a clean checkout's `HEAD`, read before AND after the run. A dirty
// tree, an unknown or placeholder revision, an `AFW_GATE_REVISION` that differs from
// `HEAD`, or a `HEAD` that moved during the run refuses the evidence (exit 2, no file).
//
// Exit 0 only when the required set passes exactly once each; 1 when the table fails
// (the evidence, when requested, is still written and records the failure); 2 when
// the invocation or the evidence binding is refused.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { evidenceDigest, isObjectId, type Phase1FixtureEvidence } from "@afw/schemas";
import { FIXTURES, REQUIRED_IDS, SUBJECTS, type SubjectId } from "./fixtures/index.ts";
import { observeSelfTestControls, type Fixture, type SelfTestControls } from "./fixtures/_fixture.ts";

/** One row's result: its outcome and its two self-test controls. */
export interface RowResult {
  readonly id: string;
  readonly subject: string;
  readonly title: string;
  readonly ok: boolean;
  readonly selfTestOnly: boolean;
  /** The row's two self-test controls, reported separately. */
  readonly selfTest: SelfTestControls;
  readonly error?: string;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** The own bound of the revision read (a single `git rev-parse HEAD`). */
const REVISION_GIT_MS = 5_000;
/** The default own bound of each git command reading the source state. */
const SOURCE_GIT_MS = 30_000;

/** Whether a synchronous spawn was stopped by its own `timeout`. */
function stoppedByBound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
}

/**
 * The immutable source revision this gate run was produced from. GATE-1 runs once per
 * platform (Windows and Linux); binding every full-run report to the exact source
 * revision is what lets those per-platform reports be proven to come from the SAME
 * revision when their evidence is combined. Precedence: an explicit `AFW_GATE_REVISION`
 * (e.g. a CI-pinned revision) wins; otherwise the committed `HEAD` is read from git,
 * rooted at this runner's own directory so the right repository is resolved regardless
 * of the invoking cwd. If git is unavailable the revision is reported as `"unknown"`
 * rather than failing the gate — the runner's one-result-per-id contract is unchanged.
 * Evidence (`--evidence-out`) is never written for such a revision: it additionally
 * verifies the revision against a clean checkout (`verifyEvidenceSource`).
 */
function resolveRevision(): string {
  const override = process.env.AFW_GATE_REVISION?.trim();
  if (override) return override;
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: import.meta.dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: REVISION_GIT_MS,
    }).trim();
    return head.length > 0 ? head : "unknown";
  } catch (err) {
    // A git stopped by its own bound is named; the revision is still reported "unknown".
    if (stoppedByBound(err)) process.stderr.write(`gate:fixtures: git rev-parse HEAD did not finish within its own ${REVISION_GIT_MS} ms timeout; the revision is reported as unknown\n`);
    return "unknown";
  }
}

/**
 * The per-fixture wall-clock bound: a stuck row (e.g. an unmet barrier) becomes a FAILURE,
 * never an indefinite wait. The slowest row, F41, took 53.3 to 87.2 s on the designated
 * Windows runner (alone, in the fixture suite and inside the full tier-1 run, with other
 * suites sharing the machine) and 3.7 to 4.4 s on Linux; the bound is more than three
 * times the slowest observed run (the `bun:test` driver, `fixtures.test.ts`, uses the
 * same per-row budget).
 */
const ROW_TIMEOUT_MS = 300_000;

function withTimeout<T>(work: Promise<T>, id: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const handle = setTimeout(() => reject(new Error(`${id} exceeded the ${ROW_TIMEOUT_MS} ms row budget (stuck barrier or unmet condition)`)), ROW_TIMEOUT_MS);
    if (typeof (handle as { unref?: () => void }).unref === "function") (handle as { unref: () => void }).unref();
    work.then(
      (value) => { clearTimeout(handle); resolve(value); },
      (error) => { clearTimeout(handle); reject(error); },
    );
  });
}

/**
 * Run one row (its self-test only, or its full check) under the row budget. It
 * passes only when the work settles AND its self-test reported both controls held.
 */
export async function runFixtureRow(fixture: Fixture, selfTestOnly: boolean): Promise<RowResult> {
  const base = { id: fixture.id, subject: fixture.subject, title: fixture.title, selfTestOnly };
  const run = await observeSelfTestControls(fixture.id, () =>
    withTimeout(selfTestOnly ? fixture.selfTest().then(() => undefined) : fixture.check(), fixture.id),
  );
  if (!run.ok) return { ...base, ok: false, selfTest: run.controls, error: errorMessage(run.error) };
  if (!run.controls.acceptedGood || !run.controls.rejectedBad) {
    // A row that "passes" without its self-test reporting both controls proves nothing.
    return {
      ...base,
      ok: false,
      selfTest: run.controls,
      error: `${fixture.id} settled without reporting both self-test controls ` +
        `(acceptedGood=${run.controls.acceptedGood}, rejectedBad=${run.controls.rejectedBad})`,
    };
  }
  return { ...base, ok: true, selfTest: run.controls };
}

/** Static inventory faults (missing / duplicate / extra) over the required id set. */
function inventoryFaults(): string[] {
  const faults: string[] = [];
  const seen = new Map<string, number>();
  for (const fixture of FIXTURES) seen.set(fixture.id, (seen.get(fixture.id) ?? 0) + 1);
  for (const [id, count] of seen) {
    if (count > 1) faults.push(`duplicate fixture id ${id} (${count} occurrences)`);
  }
  const required = new Set(REQUIRED_IDS);
  for (const id of REQUIRED_IDS) if (!seen.has(id)) faults.push(`missing required fixture ${id}`);
  for (const id of seen.keys()) if (!required.has(id)) faults.push(`extra fixture ${id} not in the required set`);
  return faults;
}

/** The registry entries that are never run: every extra id, and each duplicate occurrence beyond the one run. */
function unrunEntries(): string[] {
  const required = new Set<string>(REQUIRED_IDS);
  const counts = new Map<string, number>();
  const unrun: string[] = [];
  for (const fixture of FIXTURES) {
    const count = (counts.get(fixture.id) ?? 0) + 1;
    counts.set(fixture.id, count);
    if (count > 1 || !required.has(fixture.id)) unrun.push(fixture.id);
  }
  return unrun;
}

export interface GateReport {
  readonly ok: boolean;
  readonly selfTestOnly: boolean;
  readonly platform: string;
  /** The immutable source revision this report was produced from (binds per-platform evidence). */
  readonly revision: string;
  readonly rows: readonly RowResult[];
  readonly inventoryFaults: readonly string[];
  /** Registry entries that were not run (extra ids, surplus duplicates); each is a `skipped` evidence row. */
  readonly unrun: readonly string[];
}

/** Run the whole GATE-1 table and return a structured report (no process exit). */
export async function runGateFixtures(selfTestOnly: boolean): Promise<GateReport> {
  const faults = inventoryFaults();
  // Run each required id's fixture explicitly, in required order, exactly once.
  const byId = new Map(FIXTURES.map((f) => [f.id, f] as const));
  const rows: RowResult[] = [];
  for (const id of REQUIRED_IDS) {
    const fixture = byId.get(id);
    if (!fixture) continue; // already recorded as a missing-inventory fault
    rows.push(await runFixtureRow(fixture, selfTestOnly));
  }
  const ok = faults.length === 0 && rows.length === REQUIRED_IDS.length && rows.every((r) => r.ok);
  return {
    ok,
    selfTestOnly,
    platform: process.platform,
    revision: resolveRevision(),
    rows,
    inventoryFaults: faults,
    unrun: unrunEntries(),
  };
}

// ---- GATE-1 fixture evidence (plan section 7, W7-EVID) ------------------------------------

/** The platforms GATE-1 evidence is recorded for (the gate report's `gate1Evidence` keys). */
export type EvidencePlatform = "windows" | "linux";

/** Map a runtime platform to its evidence platform; any other host records no evidence. */
export function evidencePlatformOf(platform: string): EvidencePlatform | undefined {
  if (platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  return undefined;
}

type EvidenceResult = Phase1FixtureEvidence["artifact"]["results"][number];

/**
 * Whether a platform's results support GATE-1: exactly one result per required id
 * (F1..F49, no missing, duplicate or extra row), each a pass with BOTH self-test
 * controls held. This is the per-platform rule the gate report's fixture-evidence
 * binding applies, so `allPassed` is always derived, never asserted.
 */
export function resultsSupportGate1(results: readonly EvidenceResult[]): boolean {
  const ids = new Set(results.map((r) => r.id));
  const complete = results.length === REQUIRED_IDS.length && REQUIRED_IDS.every((id) => ids.has(id));
  return complete && results.every((r) => r.outcome === "pass" && r.selfTest.acceptedGood && r.selfTest.rejectedBad);
}

/** The GATE-1 evidence was refused (a precondition or binding failed); nothing is written. */
export class EvidenceRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvidenceRefusal";
  }
}

/**
 * Build this platform's `fixtureEvidence` object from a FULL-check report at a
 * revision: one result per row run (`pass` / `fail`, with its two controls) plus a
 * `skipped` result for every registry entry that was not run, the artifact digest,
 * the result count and the derived `allPassed`. Pure: the revision is verified by
 * the caller (`verifyEvidenceSource`).
 */
export function fixtureEvidenceOf(report: GateReport, revision: string): Phase1FixtureEvidence {
  if (report.selfTestOnly) throw new EvidenceRefusal("a self-test-only run is not GATE-1 evidence; run the full check");
  const platform = evidencePlatformOf(report.platform);
  if (!platform) throw new EvidenceRefusal(`GATE-1 evidence is recorded on windows and linux only, not on ${report.platform}`);
  const results: EvidenceResult[] = [
    ...report.rows.map((row): EvidenceResult => ({
      id: row.id,
      outcome: row.ok ? "pass" : "fail",
      selfTest: { acceptedGood: row.selfTest.acceptedGood, rejectedBad: row.selfTest.rejectedBad },
    })),
    ...report.unrun.map((id): EvidenceResult => ({ id, outcome: "skipped", selfTest: { acceptedGood: false, rejectedBad: false } })),
  ];
  const artifact = { revision, platform, results };
  return {
    revision,
    evidenceDigest: evidenceDigest(artifact),
    resultCount: results.length,
    allPassed: resultsSupportGate1(results),
    artifact,
  };
}

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const own = Object.keys(value).sort();
  const want = [...keys].sort();
  return own.length === want.length && own.every((key, i) => key === want[i]);
}

/**
 * The fixture-evidence binding, checked on the producer side before a file is
 * written (and by the tests on any evidence file): the exact shape, a revision that
 * is a full commit object id (never `unknown` or another placeholder) shared by the
 * summary and the artifact, a windows/linux platform, the artifact digest, the
 * result count and the derived `allPassed`. `expected` pins the platform and the
 * revision the caller verified. Returns the first violation, or `undefined`.
 */
export function fixtureEvidenceError(
  value: unknown,
  expected: { readonly platform?: EvidencePlatform; readonly revision?: string } = {},
): string | undefined {
  if (!exactKeys(value, ["revision", "evidenceDigest", "resultCount", "allPassed", "artifact"])) {
    return "the fixture evidence must have exactly revision, evidenceDigest, resultCount, allPassed and artifact";
  }
  const { revision, artifact } = value;
  if (!isObjectId(revision)) return `the fixture evidence revision ${JSON.stringify(revision)} is not a verified commit id (placeholder or unknown)`;
  if (expected.revision !== undefined && revision !== expected.revision) return "the fixture evidence is for another revision";
  if (!exactKeys(artifact, ["revision", "platform", "results"])) return "the fixture artifact must have exactly revision, platform and results";
  if (artifact.revision !== revision) return "the fixture artifact revision differs from the evidence revision";
  if (artifact.platform !== "windows" && artifact.platform !== "linux") return "the fixture artifact platform must be windows or linux";
  if (expected.platform !== undefined && artifact.platform !== expected.platform) return "the fixture artifact is for another platform";
  if (!Array.isArray(artifact.results)) return "the fixture artifact results must be an array";
  for (const row of artifact.results as unknown[]) {
    if (!exactKeys(row, ["id", "outcome", "selfTest"])) return "a fixture result must have exactly id, outcome and selfTest";
    if (typeof row.id !== "string" || row.id.length === 0) return "a fixture result id must be a non-empty string";
    if (row.outcome !== "pass" && row.outcome !== "fail" && row.outcome !== "skipped") return `fixture result ${row.id} has an unknown outcome`;
    const selfTest = row.selfTest;
    if (!exactKeys(selfTest, ["acceptedGood", "rejectedBad"]) || typeof selfTest.acceptedGood !== "boolean" || typeof selfTest.rejectedBad !== "boolean") {
      return `fixture result ${row.id} must report both self-test controls as booleans`;
    }
  }
  const results = artifact.results as EvidenceResult[];
  if (value.evidenceDigest !== evidenceDigest(artifact)) return "the fixture evidence digest does not match its artifact";
  if (value.resultCount !== results.length) return "the fixture evidence result count does not match its artifact";
  if (value.allPassed !== resultsSupportGate1(results)) return "the fixture evidence allPassed is not derived from its results";
  return undefined;
}

/** The source identity of a checkout, read from git (every field `undefined` when git cannot say). */
export interface SourceState {
  /** The repository's top-level directory. */
  readonly toplevel: string | undefined;
  /** The full commit object id `HEAD` resolves to. */
  readonly head: string | undefined;
  /** `git status --porcelain` lines: modified, staged, deleted or untracked entries (empty when clean). */
  readonly dirty: readonly string[] | undefined;
}

function git(dir: string, args: readonly string[], timeoutMs: number): string | undefined {
  try {
    return execFileSync("git", [...args], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    // A git stopped by its own bound is named; the field it reads stays unreadable.
    if (stoppedByBound(err)) process.stderr.write(`gate:fixtures: git ${args.join(" ")} did not finish within its own ${timeoutMs} ms timeout; that part of the source state is unreadable\n`);
    return undefined;
  }
}

/**
 * Read the checkout's top level, `HEAD` commit and porcelain status (untracked files count
 * as dirty). Each git command has its own bound, `SOURCE_GIT_MS` unless a caller passes a
 * shorter one (only a test does; the gate runner passes none).
 */
export function readSourceState(dir: string, timeoutMs: number = SOURCE_GIT_MS): SourceState {
  const toplevel = git(dir, ["rev-parse", "--show-toplevel"], timeoutMs)?.trim() || undefined;
  const head = git(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], timeoutMs)?.trim() || undefined;
  const status = git(dir, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"], timeoutMs);
  const dirty = status === undefined ? undefined : status.split("\n").map((line) => line.trimEnd()).filter((line) => line.length > 0);
  return { toplevel, head, dirty };
}

/**
 * Verify the source identity GATE-1 evidence binds to: `HEAD` resolves to a full
 * commit object id, the tree is clean (no modified, staged, deleted or untracked
 * entry), and an explicit `AFW_GATE_REVISION` names exactly that commit (a pinned
 * revision that differs from the checkout, or a placeholder such as `unknown`, is
 * refused rather than recorded). Returns the verified revision or the refusal.
 */
export function verifyEvidenceSource(
  state: SourceState,
  override: string | undefined,
): { readonly revision: string } | { readonly refusal: string } {
  if (state.head === undefined) return { refusal: "the source revision is unknown (git is unavailable or this is not a checkout)" };
  if (!isObjectId(state.head)) return { refusal: `HEAD resolved to ${JSON.stringify(state.head)}, not a full commit object id` };
  const pinned = override?.trim();
  if (pinned) {
    if (!isObjectId(pinned)) return { refusal: `AFW_GATE_REVISION ${JSON.stringify(pinned)} is not a full commit object id (placeholder or unknown)` };
    if (pinned !== state.head) return { refusal: `AFW_GATE_REVISION ${pinned} does not match the checked-out HEAD ${state.head}` };
  }
  if (state.dirty === undefined) return { refusal: "the working tree status could not be read" };
  if (state.dirty.length > 0) {
    const shown = state.dirty.slice(0, 5).join("; ");
    return { refusal: `the working tree is dirty (${state.dirty.length} entr${state.dirty.length === 1 ? "y" : "ies"}: ${shown}${state.dirty.length > 5 ? "; …" : ""}); evidence binds a clean checkout only` };
  }
  return { revision: state.head };
}

/** Whether `candidate` resolves inside `root` (whole path components; case-folded on Windows). */
function isInside(root: string, candidate: string): boolean {
  const fold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const rel = path.relative(fold(path.resolve(root)), fold(path.resolve(candidate)));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Show a path with the external work root replaced by `<AFW_WORK_ROOT>` (never the real location). */
function displayPath(file: string): string {
  const root = process.env.AFW_WORK_ROOT?.trim();
  if (root && isInside(root, file)) {
    const rel = path.relative(path.resolve(root), path.resolve(file)).split(path.sep).join("/");
    return rel ? `<AFW_WORK_ROOT>/${rel}` : "<AFW_WORK_ROOT>";
  }
  return path.basename(file);
}

function printReport(report: GateReport, log: (line: string) => void): void {
  const bySubject = new Map<SubjectId, { pass: number; total: number }>();
  for (const row of report.rows) {
    const key = row.subject as SubjectId;
    const tally = bySubject.get(key) ?? { pass: 0, total: 0 };
    tally.total += 1;
    if (row.ok) tally.pass += 1;
    bySubject.set(key, tally);
  }
  const mode = report.selfTestOnly ? "self-test" : "full check";
  log(`GATE-1 — normative fixture table F1–F49 (${mode}, ${report.platform}, revision ${report.revision})`);
  log("");
  for (const subject of Object.keys(SUBJECTS) as SubjectId[]) {
    const tally = bySubject.get(subject);
    if (!tally) continue;
    log(`  ${subject} ${SUBJECTS[subject]} — ${tally.pass}/${tally.total}`);
  }
  log("");
  for (const row of report.rows) {
    const status = row.ok ? "pass" : "FAIL";
    log(`  [${status}] ${row.id} (${row.subject}) ${row.title}`);
    if (!row.ok) {
      const good = row.selfTest.acceptedGood ? "good accepted" : "good NOT accepted";
      const bad = row.selfTest.rejectedBad ? "bad rejected" : "bad NOT rejected";
      log(`         self-test controls: ${good}; ${bad}`);
      if (row.error) log(`         ${row.error}`);
    }
  }
  if (report.inventoryFaults.length > 0) {
    log("");
    log("  inventory faults:");
    for (const fault of report.inventoryFaults) log(`    - ${fault}`);
  }
  const passed = report.rows.filter((r) => r.ok).length;
  log("");
  log(
    `GATE-1 ${report.ok ? "PASS" : "FAIL"}: ${passed}/${report.rows.length} rows passed; ` +
      `required ${REQUIRED_IDS.length}; inventory faults ${report.inventoryFaults.length}.`,
  );
}

/** What the command line needs from its host (injected so the evidence path is unit-testable). */
export interface Gate1CliDeps {
  /** A directory inside the checkout the evidence binds to. */
  readonly repoDir: string;
  readSourceState(dir: string): SourceState;
  runFixtures(selfTestOnly: boolean): Promise<GateReport>;
  /** `AFW_GATE_REVISION`, when set. */
  readonly revisionOverride: string | undefined;
  /** The runtime platform (`process.platform`). */
  readonly platform: string;
  log(line: string): void;
}

interface Gate1Args {
  readonly selfTestOnly: boolean;
  readonly evidenceOut?: string;
}

function parseArgs(argv: readonly string[]): Gate1Args | { readonly usage: string } {
  let selfTestOnly = false;
  let evidenceOut: string | undefined;
  let evidenceFlags = 0;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--self-test") selfTestOnly = true;
    else if (arg === "--evidence-out" || arg.startsWith("--evidence-out=")) {
      evidenceFlags += 1;
      const value = arg === "--evidence-out" ? argv[++i] : arg.slice("--evidence-out=".length);
      if (value === undefined || value.trim() === "" || value.startsWith("--")) return { usage: "--evidence-out needs a file path" };
      evidenceOut = value;
    }
  }
  if (evidenceFlags > 1) return { usage: "--evidence-out may be given once" };
  if (evidenceOut !== undefined && selfTestOnly) return { usage: "--evidence-out records a full check; it cannot be combined with --self-test" };
  return evidenceOut === undefined ? { selfTestOnly } : { selfTestOnly, evidenceOut };
}

/**
 * The `gate:fixtures` command line: run the table (or its self-tests), print the
 * report, and — with `--evidence-out` — verify the source identity before AND after
 * the run and write this platform's fixture evidence. Returns the exit code.
 */
export async function runGate1Cli(argv: readonly string[], deps: Gate1CliDeps): Promise<0 | 1 | 2> {
  const args = parseArgs(argv);
  if ("usage" in args) {
    deps.log(`gate:fixtures — usage error: ${args.usage}`);
    return 2;
  }
  if (args.evidenceOut === undefined) {
    const report = await deps.runFixtures(args.selfTestOnly);
    printReport(report, deps.log);
    return report.ok ? 0 : 1;
  }

  const refuse = (reason: string): 2 => {
    deps.log(`GATE-1 evidence refused: ${reason}`);
    return 2;
  };
  const destination = path.resolve(args.evidenceOut);
  const before = deps.readSourceState(deps.repoDir);
  if (before.toplevel !== undefined && isInside(before.toplevel, destination)) {
    return refuse("the evidence file must be written outside the repository (under the external work root), never into the tree it binds");
  }
  if (existsSync(destination) && statSync(destination).isDirectory()) return refuse("the evidence destination is a directory");
  // From here on a refused run must never leave an older evidence file behind that looks current.
  rmSync(destination, { force: true });
  const platform = evidencePlatformOf(deps.platform);
  if (!platform) return refuse(`GATE-1 evidence is recorded on windows and linux only, not on ${deps.platform}`);
  if (before.toplevel === undefined) return refuse("the runner is not inside a git checkout");
  const source = verifyEvidenceSource(before, deps.revisionOverride);
  if ("refusal" in source) return refuse(source.refusal);

  const report = await deps.runFixtures(false);
  printReport(report, deps.log);

  const after = deps.readSourceState(deps.repoDir);
  const settled = verifyEvidenceSource(after, deps.revisionOverride);
  if ("refusal" in settled) return refuse(`after the run: ${settled.refusal}`);
  if (settled.revision !== source.revision) return refuse(`HEAD moved during the run (${source.revision} -> ${settled.revision})`);
  if (report.revision !== source.revision) return refuse(`the run reported revision ${report.revision}, not the verified ${source.revision}`);

  let evidence: Phase1FixtureEvidence;
  try {
    evidence = fixtureEvidenceOf(report, source.revision);
  } catch (error) {
    return refuse(errorMessage(error));
  }
  if (evidence.allPassed !== report.ok) return refuse("the derived allPassed disagrees with the run's own verdict (inconsistent report)");
  const problem = fixtureEvidenceError(evidence, { platform, revision: source.revision });
  if (problem) return refuse(problem);

  mkdirSync(path.dirname(destination), { recursive: true });
  const staging = `${destination}.${process.pid}.tmp`;
  writeFileSync(staging, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  renameSync(staging, destination);
  deps.log("");
  deps.log(
    `GATE-1 evidence (${platform}, revision ${evidence.revision}, ${evidence.resultCount} results, ` +
      `allPassed ${evidence.allPassed}) ${evidence.evidenceDigest} -> ${displayPath(destination)}`,
  );
  return report.ok ? 0 : 1;
}

async function main(): Promise<void> {
  const code = await runGate1Cli(process.argv.slice(2), {
    repoDir: import.meta.dir,
    readSourceState,
    runFixtures: runGateFixtures,
    revisionOverride: process.env.AFW_GATE_REVISION,
    platform: process.platform,
    log: (line) => console.log(line),
  });
  process.exit(code);
}

if (import.meta.main) await main();
