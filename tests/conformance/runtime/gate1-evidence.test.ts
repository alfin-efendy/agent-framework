// GATE-1 fixture evidence (spec sections 1.1, 15 and 15.4; plan section 7, W7-EVID).
//
// Offline and fast: synthetic fixtures and reports, injected command-line hosts and a
// throwaway git repository under the external work root. It proves that
//   - each row reports its two self-test controls SEPARATELY, observed through the
//     async scope even when a row delegates to another row's check (as F13 does), and a
//     row that "passes" without reporting both controls fails;
//   - `--evidence-out` writes this platform's `fixtureEvidence` object, whose binding
//     agrees with the gate report's own fixture-evidence rule (the evidence is embedded
//     in the committed Phase-1 example and validated through `validate("gate-report")`);
//   - the evidence binds a VERIFIED immutable source identity: a dirty tree, an unknown
//     or placeholder revision, an `AFW_GATE_REVISION` that differs from HEAD, a HEAD that
//     moves during the run, or a destination inside the repository is refused (exit 2)
//     and leaves no evidence file behind.

import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FIXTURES_DIR, evidenceDigest, validate, type Phase1FixtureEvidence } from "@afw/schemas";
import { repoRoot } from "../../../scripts/env-bootstrap.ts";
import { defineFixture, observeSelfTestControls, type Fixture } from "./fixtures/_fixture.ts";
import { FIXTURES, REQUIRED_IDS } from "./fixtures/index.ts";
import {
  EvidenceRefusal,
  fixtureEvidenceError,
  fixtureEvidenceOf,
  readSourceState as readSourceStateOf,
  resultsSupportGate1,
  runFixtureRow,
  runGate1Cli,
  verifyEvidenceSource,
  type Gate1CliDeps,
  type GateReport,
  type RowResult,
  type SourceState,
} from "./run.ts";

// The default-budget sweep: a test or hook whose slowest plain duration (three runs on Windows, one on WSL2)
// was 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit
// budget of at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const ROOT = repoRoot();
const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba98";
const created: string[] = [];
/**
 * The own bound of each git run in the source-state test (its own steps and every git
 * command `readSourceState` runs). A single `git rev-parse HEAD` took at most 290 ms on
 * Windows and 16 ms on WSL2 ext4 beside a second full test run and 16 CPU-bound
 * processes.
 */
const GIT_STEP_MS = 5_000;
// The source-state test runs nine git steps of its own and reads the source state six
// times (three git commands each): its budget is above all 27 bounds in turn, and at
// least three times the slowest duration measured (three runs alone, three beside a
// second full `bun test packages`, three beside it plus 16 CPU-bound processes): Windows
// 1 002 / 1 256 / 1 833, 1 931 / 1 826 / 1 767 and 3 868 / 2 308 / 2 582 ms; WSL2
// 63 / 68 / 70, 94 / 157 / 77 and 280 / 229 / 219 ms.
const SOURCE_STATE_TEST_MS = 27 * GIT_STEP_MS + 15_000;

/** A private scratch directory OUTSIDE the repository (under the work root when set). */
function tempDir(label: string): string {
  const root = process.env.AFW_WORK_ROOT?.trim();
  const base = root ? path.join(root, "suites", "gate1-unit") : path.join(os.tmpdir(), "afw-gate1-unit");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, `${label}-`));
  created.push(dir);
  return dir;
}

// Hook budget: it removes the file's scratch directories; the file's setup and hooks together took at most 32 ms plain on Windows and 11 ms on WSL2.
afterAll(() => {
  for (const dir of created) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}, BUDGET_30_S);

// ---- the separately reported self-test controls -------------------------------------------

function fixture(over: Partial<Parameters<typeof defineFixture<number>>[0]> = {}): Fixture {
  return defineFixture<number>({
    id: "T1",
    subject: "5.A",
    title: "a positive number",
    guarantee: (n) => n > 0,
    good: () => 1,
    bad: () => -1,
    ...over,
  });
}

describe("each row reports its two self-test controls separately", () => {
  test("a sound row reports both controls held, with its reference counts", async () => {
    const run = await observeSelfTestControls("T1", () => fixture().check());
    expect(run.ok).toBe(true);
    expect(run.controls).toEqual({ acceptedGood: true, rejectedBad: true });
    expect(await fixture({ good: () => [1, 2], bad: () => [-1, 0, -3] }).selfTest()).toEqual({
      id: "T1",
      goodCount: 2,
      badCount: 3,
      acceptedGood: true,
      rejectedBad: true,
    });
  });

  test("an accepted bad reference fails ONLY the rejectedBad control", async () => {
    const run = await observeSelfTestControls("T1", () => fixture({ bad: () => [-1, 2] }).check());
    expect(run.ok).toBe(false);
    expect(run.controls).toEqual({ acceptedGood: true, rejectedBad: false });
    expect(run.ok ? "" : String(run.error)).toContain("accepted a bad reference (#1)");
  });

  test("a rejected good reference fails ONLY the acceptedGood control (the bad side is still decided)", async () => {
    const run = await observeSelfTestControls("T1", () => fixture({ good: () => [3, -5] }).check());
    expect(run.ok).toBe(false);
    expect(run.controls).toEqual({ acceptedGood: false, rejectedBad: true });
    expect(run.ok ? "" : String(run.error)).toContain("rejected a good reference (#1)");
  });

  test("both controls failing are both reported", async () => {
    const run = await observeSelfTestControls("T1", () => fixture({ good: () => -1, bad: () => 1 }).selfTest());
    expect(run.ok).toBe(false);
    expect(run.controls).toEqual({ acceptedGood: false, rejectedBad: false });
  });

  test("a side that cannot be gathered, is empty, or makes the guarantee throw does not hold", async () => {
    const boom = await observeSelfTestControls("T1", () => fixture({ good: () => { throw new Error("good scenario crashed"); } }).check());
    expect(boom.controls).toEqual({ acceptedGood: false, rejectedBad: true });
    expect(boom.ok ? "" : String(boom.error)).toContain("good scenario crashed");
    const empty = await observeSelfTestControls("T1", () => fixture({ bad: () => [] }).check());
    expect(empty.controls).toEqual({ acceptedGood: true, rejectedBad: false });
    expect(empty.ok ? "" : String(empty.error)).toContain("no bad reference");
    const throwing = fixture({ guarantee: (n) => { if (n < 0) throw new Error("cannot judge"); return true; } });
    const thrown = await observeSelfTestControls("T1", () => throwing.check());
    expect(thrown.controls).toEqual({ acceptedGood: true, rejectedBad: false });
    expect(thrown.ok ? "" : String(thrown.error)).toContain("cannot judge");
  });

  test("a row that delegates to another check (as F13 does) is still observed", async () => {
    const base = fixture();
    const wrapped: Fixture = { ...base, async check() { await base.check(); } };
    const run = await observeSelfTestControls("T1", () => wrapped.check());
    expect(run.controls).toEqual({ acceptedGood: true, rejectedBad: true });
  });

  test("only the row's OWN evaluations count, and a row that never self-tests reports neither control", async () => {
    const other = fixture();
    const foreign: Fixture = { ...fixture({ id: "T2" }), async check() { await other.selfTest(); } };
    expect((await observeSelfTestControls("T2", () => foreign.check())).controls).toEqual({ acceptedGood: false, rejectedBad: false });
    const silent: Fixture = { ...fixture(), async check() {} };
    const run = await observeSelfTestControls("T1", () => silent.check());
    expect(run.ok).toBe(true);
    expect(run.controls).toEqual({ acceptedGood: false, rejectedBad: false });
  });

  test("the runner fails a row that settles without reporting both controls", async () => {
    const silent: Fixture = { ...fixture(), async check() {} };
    const row = await runFixtureRow(silent, false);
    expect(row.ok).toBe(false);
    expect(row.selfTest).toEqual({ acceptedGood: false, rejectedBad: false });
    expect(row.error).toContain("without reporting both self-test controls");
    const sound = await runFixtureRow(fixture(), false);
    expect(sound).toMatchObject({ ok: true, selfTest: { acceptedGood: true, rejectedBad: true } });
    const selfTestOnly = await runFixtureRow(fixture({ bad: () => 4 }), true);
    expect(selfTestOnly).toMatchObject({ ok: false, selfTestOnly: true, selfTest: { acceptedGood: true, rejectedBad: false } });
  });

  // F1's check runs its two supervised runs in process (the fake driver and the recording
  // git double). Alone, beside a second full `bun test packages` and beside it plus 16
  // CPU-bound processes it took 0.10 to 0.21, 0.09 to 0.54 and 0.13 to 1.5 s on Windows and
  // 0.04 to 0.55, 0.04 to 0.65 and 0.12 to 0.72 s on WSL2, and 7.5 s once on Windows beside
  // about eight other suites. `runFixtureRow` stops the row at the runner's own 600 s row
  // bound (`ROW_TIMEOUT_MS` in run.ts, also each row's budget in fixtures.test.ts) and
  // reports it by name, so this budget sits above that bound.
  const F1_ROW_TEST_MS = 600_000 + 15_000;
  test("a real registry row (F1) reports both controls through the runner", async () => {
    const f1 = FIXTURES.find((f) => f.id === "F1")!;
    const row = await runFixtureRow(f1, false);
    expect(row).toMatchObject({ id: "F1", ok: true, selfTest: { acceptedGood: true, rejectedBad: true } });
  }, F1_ROW_TEST_MS);
});

// ---- the evidence object ------------------------------------------------------------------

function row(id: string, over: Partial<RowResult> = {}): RowResult {
  return { id, subject: "5.A", title: id, ok: true, selfTestOnly: false, selfTest: { acceptedGood: true, rejectedBad: true }, ...over };
}

function report(over: Partial<GateReport> = {}): GateReport {
  return {
    ok: true,
    selfTestOnly: false,
    platform: "win32",
    revision: SHA,
    rows: REQUIRED_IDS.map((id) => row(id)),
    inventoryFaults: [],
    unrun: [],
    ...over,
  };
}

describe("the fixtureEvidence object", () => {
  test("the required set the evidence covers is exactly F1..F49 (the gate report's GATE-1 rule)", () => {
    expect([...REQUIRED_IDS]).toEqual(Array.from({ length: 49 }, (_, i) => `F${i + 1}`));
  });

  test("a passing run yields the revision-bound, digest-bound evidence object", () => {
    const evidence = fixtureEvidenceOf(report(), SHA);
    expect(Object.keys(evidence).sort()).toEqual(["allPassed", "artifact", "evidenceDigest", "resultCount", "revision"]);
    expect(evidence.revision).toBe(SHA);
    expect(evidence.artifact.revision).toBe(SHA);
    expect(evidence.artifact.platform).toBe("windows");
    expect(evidence.resultCount).toBe(49);
    expect(evidence.allPassed).toBe(true);
    expect(evidence.evidenceDigest).toBe(evidenceDigest(evidence.artifact));
    expect(evidence.artifact.results[0]).toEqual({ id: "F1", outcome: "pass", selfTest: { acceptedGood: true, rejectedBad: true } });
    expect(fixtureEvidenceError(evidence, { platform: "windows", revision: SHA })).toBeUndefined();
    expect(fixtureEvidenceOf(report({ platform: "linux" }), SHA).artifact.platform).toBe("linux");
  });

  test("allPassed is derived: a failing row, a failed control, a missing row or an unrun entry clears it", () => {
    const failing = fixtureEvidenceOf(report({ ok: false, rows: REQUIRED_IDS.map((id) => row(id, id === "F7" ? { ok: false } : {})) }), SHA);
    expect(failing.artifact.results.find((r) => r.id === "F7")!.outcome).toBe("fail");
    expect(failing.allPassed).toBe(false);
    const control = fixtureEvidenceOf(report({ rows: REQUIRED_IDS.map((id) => row(id, id === "F9" ? { selfTest: { acceptedGood: true, rejectedBad: false } } : {})) }), SHA);
    expect(control.artifact.results.find((r) => r.id === "F9")).toEqual({ id: "F9", outcome: "pass", selfTest: { acceptedGood: true, rejectedBad: false } });
    expect(control.allPassed).toBe(false);
    const missing = fixtureEvidenceOf(report({ ok: false, rows: REQUIRED_IDS.slice(1).map((id) => row(id)) }), SHA);
    expect(missing.resultCount).toBe(48);
    expect(missing.allPassed).toBe(false);
    const extra = fixtureEvidenceOf(report({ ok: false, unrun: ["F50", "F3"] }), SHA);
    expect(extra.resultCount).toBe(51);
    expect(extra.artifact.results.slice(-2)).toEqual([
      { id: "F50", outcome: "skipped", selfTest: { acceptedGood: false, rejectedBad: false } },
      { id: "F3", outcome: "skipped", selfTest: { acceptedGood: false, rejectedBad: false } },
    ]);
    expect(extra.allPassed).toBe(false);
    for (const evidence of [failing, control, missing, extra]) expect(fixtureEvidenceError(evidence)).toBeUndefined();
  });

  test("a self-test-only run or an unsupported platform yields no evidence", () => {
    expect(() => fixtureEvidenceOf(report({ selfTestOnly: true }), SHA)).toThrow(EvidenceRefusal);
    expect(() => fixtureEvidenceOf(report({ platform: "darwin" }), SHA)).toThrow(EvidenceRefusal);
  });

  test("the producer-side binding rejects every tampered or unbound evidence object", () => {
    const good = fixtureEvidenceOf(report(), SHA);
    const tamper = (edit: (e: Phase1FixtureEvidence & Record<string, unknown>) => void, rehash = true) => {
      const copy = structuredClone(good) as Phase1FixtureEvidence & Record<string, unknown>;
      edit(copy);
      if (rehash) copy.evidenceDigest = evidenceDigest(copy.artifact);
      return copy;
    };
    const cases: Array<[string, unknown, { platform?: "windows" | "linux"; revision?: string }?]> = [
      ["placeholder revision", tamper((e) => { e.revision = "unknown"; e.artifact.revision = "unknown"; })],
      ["short revision", tamper((e) => { e.revision = SHA.slice(0, 12); e.artifact.revision = SHA.slice(0, 12); })],
      ["artifact for another revision", tamper((e) => { e.artifact.revision = OTHER_SHA; })],
      ["expected another revision", good, { revision: OTHER_SHA }],
      ["expected another platform", good, { platform: "linux" }],
      ["unknown platform", tamper((e) => { (e.artifact as { platform: string }).platform = "darwin"; })],
      ["stale digest", tamper((e) => { e.artifact.results[0]!.outcome = "fail"; }, false)],
      ["wrong count", tamper((e) => { e.resultCount = 48; })],
      ["asserted allPassed", tamper((e) => { e.artifact.results[5]!.outcome = "fail"; })],
      ["asserted control", tamper((e) => { e.artifact.results[5]!.selfTest.rejectedBad = false; })],
      ["extra field", tamper((e) => { e.note = "x"; })],
      ["extra result field", tamper((e) => { (e.artifact.results[0] as Record<string, unknown>).error = "x"; })],
      ["non-boolean control", tamper((e) => { (e.artifact.results[0]!.selfTest as Record<string, unknown>).acceptedGood = "yes"; })],
      ["unknown outcome", tamper((e) => { (e.artifact.results[0] as Record<string, unknown>).outcome = "passed"; })],
      ["not an object", null],
    ];
    for (const [label, value, expected] of cases) {
      expect(fixtureEvidenceError(value, expected), label).toBeDefined();
    }
  });

  test("resultsSupportGate1 requires exactly one passing, controlled result per required id", () => {
    const results = fixtureEvidenceOf(report(), SHA).artifact.results;
    expect(resultsSupportGate1(results)).toBe(true);
    expect(resultsSupportGate1([...results.slice(0, 48), { ...results[0]! }])).toBe(false);
    expect(resultsSupportGate1(results.map((r, i) => (i === 3 ? { ...r, outcome: "skipped" as const } : r)))).toBe(false);
  });
});

describe("the evidence agrees with the gate report's fixture-evidence binding", () => {
  const example = JSON.parse(readFileSync(path.join(FIXTURES_DIR, "gate-report", "phase1.json"), "utf8")) as Record<string, unknown>;
  const revision = String(example.revision);

  /**
   * The committed Phase-1 example carrying the given platform evidence, with the report
   * digest recomputed and the review rebound to it (the report rule's own formula: the
   * digest covers the report minus `evidenceDigest` and `independentVerification`).
   */
  function reportWith(windows: unknown, linux: unknown): Record<string, unknown> {
    const next = structuredClone(example);
    next.gate1Evidence = { windows, linux };
    const { independentVerification, evidenceDigest: _previous, ...evidence } = next;
    const digest = evidenceDigest(evidence);
    return { ...next, evidenceDigest: digest, independentVerification: { ...(independentVerification as object), boundEvidenceDigest: digest } };
  }

  test("the committed example is itself a valid report (sanity)", () => {
    expect(validate("gate-report", example).ok).toBe(true);
  });

  test("evidence built by the runner for both platforms validates inside the Phase-1 report", () => {
    const windows = fixtureEvidenceOf(report({ platform: "win32", revision }), revision);
    const linux = fixtureEvidenceOf(report({ platform: "linux", revision }), revision);
    const result = validate("gate-report", reportWith(windows, linux));
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  test("the report rejects runner evidence that cannot support a passing GATE-1 or was tampered with", () => {
    const linux = fixtureEvidenceOf(report({ platform: "linux", revision }), revision);
    const failing = fixtureEvidenceOf(report({ ok: false, revision, rows: REQUIRED_IDS.map((id) => row(id, id === "F2" ? { ok: false } : {})) }), revision);
    expect(validate("gate-report", reportWith(failing, linux)).ok).toBe(false);
    const asserted = { ...failing, allPassed: true };
    expect(validate("gate-report", reportWith(asserted, linux)).ok).toBe(false);
    expect(fixtureEvidenceError(asserted)).toBeDefined();
    const swapped = fixtureEvidenceOf(report({ platform: "win32", revision }), revision);
    expect(validate("gate-report", reportWith(swapped, swapped)).ok).toBe(false);
    const stale = fixtureEvidenceOf(report({ platform: "win32", revision: OTHER_SHA }), OTHER_SHA);
    expect(validate("gate-report", reportWith(stale, linux)).ok).toBe(false);
  });

  test("the producer side additionally refuses the placeholder revision the report rule alone accepts", () => {
    const windows = fixtureEvidenceOf(report({ platform: "win32", revision }), revision);
    expect(revision).not.toMatch(/^[0-9a-f]{40}$/);
    expect(fixtureEvidenceError(windows)).toContain("not a verified commit id");
  });
});

// ---- the verified source identity ---------------------------------------------------------

const CLEAN: SourceState = { toplevel: ROOT, head: SHA, dirty: [] };

describe("the evidence binds a verified, immutable source identity", () => {
  test("a clean checkout at a full commit id, optionally pinned to that same commit, is accepted", () => {
    expect(verifyEvidenceSource(CLEAN, undefined)).toEqual({ revision: SHA });
    expect(verifyEvidenceSource(CLEAN, SHA)).toEqual({ revision: SHA });
    expect(verifyEvidenceSource(CLEAN, "  ")).toEqual({ revision: SHA });
  });

  test("an unknown, placeholder or mismatched revision and a dirty or unreadable tree are refused", () => {
    const refusals: Array<[string, SourceState, string | undefined, string]> = [
      ["git unavailable", { ...CLEAN, head: undefined }, undefined, "unknown"],
      ["placeholder HEAD", { ...CLEAN, head: "unknown" }, undefined, "not a full commit object id"],
      ["placeholder pin", CLEAN, "unknown", "placeholder"],
      ["abbreviated pin", CLEAN, SHA.slice(0, 7), "placeholder"],
      ["pin for another commit", CLEAN, OTHER_SHA, "does not match"],
      ["dirty tree", { ...CLEAN, dirty: [" M packages/schemas/src/index.ts"] }, undefined, "dirty"],
      ["untracked file", { ...CLEAN, dirty: ["?? scratch.txt"] }, SHA, "dirty"],
      ["status unreadable", { ...CLEAN, dirty: undefined }, undefined, "could not be read"],
    ];
    for (const [label, state, pin, reason] of refusals) {
      const verdict = verifyEvidenceSource(state, pin);
      expect("refusal" in verdict ? verdict.refusal : "", label).toContain(reason);
    }
  });

  // Plain: 649 / 624 / 632 ms on Windows, 61 ms on WSL2; spawns processes.
  test("readSourceState reads HEAD and counts modified, staged and untracked entries as dirty", () => {
    const dir = tempDir("repo");
    // Each git run has its own bound; one stopped by it is named, a non-zero exit still throws.
    const git = (...args: string[]) => {
      try {
        execFileSync("git", args, { cwd: dir, stdio: "ignore", timeout: GIT_STEP_MS });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ETIMEDOUT") throw new Error(`git ${args.join(" ")} did not finish within its own ${GIT_STEP_MS} ms timeout`);
        throw err;
      }
    };
    const readSourceState = (at: string) => readSourceStateOf(at, GIT_STEP_MS);
    git("init", "-b", "main");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "gate1 evidence test");
    git("config", "commit.gpgsign", "false");
    writeFileSync(path.join(dir, "a.txt"), "one\n");
    git("add", "a.txt");
    git("commit", "-m", "base");
    const clean = readSourceState(dir);
    expect(clean.head).toMatch(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
    expect(clean.dirty).toEqual([]);
    expect(path.resolve(clean.toplevel!).toLowerCase()).toBe(path.resolve(dir).toLowerCase());
    expect(verifyEvidenceSource(clean, undefined)).toEqual({ revision: clean.head! });
    expect("refusal" in verifyEvidenceSource(clean, OTHER_SHA)).toBe(true);

    writeFileSync(path.join(dir, "untracked.txt"), "x\n");
    expect(readSourceState(dir).dirty!.length).toBe(1);
    expect("refusal" in verifyEvidenceSource(readSourceState(dir), undefined)).toBe(true);
    rmSync(path.join(dir, "untracked.txt"));

    writeFileSync(path.join(dir, "a.txt"), "two\n");
    expect(readSourceState(dir).dirty!.length).toBe(1);
    git("checkout", "--", "a.txt");

    writeFileSync(path.join(dir, "b.txt"), "staged\n");
    git("add", "b.txt");
    expect(readSourceState(dir).dirty!.length).toBe(1);
    git("rm", "--cached", "-q", "b.txt");
    rmSync(path.join(dir, "b.txt"));
    expect(readSourceState(dir).dirty).toEqual([]);
  }, SOURCE_STATE_TEST_MS);
});

// ---- the command line ---------------------------------------------------------------------

interface Host {
  readonly deps: Gate1CliDeps;
  readonly calls: { runs: number; states: number; selfTestOnly: boolean[] };
  readonly lines: string[];
}

function host(opts: { before?: SourceState; after?: SourceState; report?: GateReport; override?: string; platform?: string } = {}): Host {
  const calls = { runs: 0, states: 0, selfTestOnly: [] as boolean[] };
  const lines: string[] = [];
  const before = opts.before ?? CLEAN;
  const after = opts.after ?? before;
  const deps: Gate1CliDeps = {
    repoDir: ROOT,
    readSourceState: () => (++calls.states === 1 ? before : after),
    runFixtures: async (selfTestOnly) => {
      calls.runs += 1;
      calls.selfTestOnly.push(selfTestOnly);
      return opts.report ?? report({ platform: opts.platform ?? "win32" });
    },
    revisionOverride: opts.override,
    platform: opts.platform ?? "win32",
    log: (line) => lines.push(line),
  };
  return { deps, calls, lines };
}

function readEvidence(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

describe("gate:fixtures --evidence-out", () => {
  test("a passing run on a clean checkout writes evidence that passes the binding", async () => {
    const file = path.join(tempDir("cli"), "nested", "evidence.json");
    const h = host({ override: SHA });
    expect(await runGate1Cli(["--evidence-out", file], h.deps)).toBe(0);
    expect(h.calls).toMatchObject({ runs: 1, states: 2, selfTestOnly: [false] });
    const evidence = readEvidence(file) as Phase1FixtureEvidence;
    expect(fixtureEvidenceError(evidence, { platform: "windows", revision: SHA })).toBeUndefined();
    expect(evidence.allPassed).toBe(true);
    expect(readFileSync(file, "utf8").endsWith("}\n")).toBe(true);
    const root = process.env.AFW_WORK_ROOT?.trim();
    if (root) {
      expect(h.lines.join("\n")).not.toContain(path.resolve(root));
      expect(h.lines.at(-1)).toContain("<AFW_WORK_ROOT>/");
    }
  });

  test("the = form and a Linux run record the linux platform", async () => {
    const file = path.join(tempDir("cli"), "linux.json");
    const h = host({ platform: "linux" });
    expect(await runGate1Cli([`--evidence-out=${file}`], h.deps)).toBe(0);
    expect((readEvidence(file) as Phase1FixtureEvidence).artifact.platform).toBe("linux");
  });

  test("a failing run still writes its evidence (allPassed false) and exits 1", async () => {
    const file = path.join(tempDir("cli"), "evidence.json");
    const failing = report({ ok: false, rows: REQUIRED_IDS.map((id) => row(id, id === "F30" ? { ok: false, error: "boom" } : {})) });
    const h = host({ report: failing });
    expect(await runGate1Cli(["--evidence-out", file], h.deps)).toBe(1);
    const evidence = readEvidence(file) as Phase1FixtureEvidence;
    expect(evidence.allPassed).toBe(false);
    expect(fixtureEvidenceError(evidence, { platform: "windows", revision: SHA })).toBeUndefined();
  });

  test("every refused binding exits 2, writes nothing and removes a stale evidence file", async () => {
    const cases: Array<[string, Parameters<typeof host>[0], number, string]> = [
      ["dirty before the run", { before: { ...CLEAN, dirty: [" M tests/conformance/runtime/run.ts"] } }, 0, "working tree is dirty"],
      ["untracked before the run", { before: { ...CLEAN, dirty: ["?? notes.txt"] } }, 0, "working tree is dirty"],
      ["unknown HEAD", { before: { ...CLEAN, head: undefined } }, 0, "source revision is unknown"],
      ["pinned to another commit", { override: OTHER_SHA }, 0, "does not match the checked-out HEAD"],
      ["placeholder pin", { override: "unknown" }, 0, "not a full commit object id"],
      ["unsupported platform", { platform: "darwin" }, 0, "windows and linux only"],
      ["not a checkout", { before: { toplevel: undefined, head: undefined, dirty: undefined } }, 0, "not inside a git checkout"],
      ["dirtied during the run", { after: { ...CLEAN, dirty: [" M packages/workflow/src/journal.ts"] } }, 1, "after the run: the working tree is dirty"],
      ["HEAD moved during the run", { after: { ...CLEAN, head: OTHER_SHA } }, 1, "HEAD moved during the run"],
      ["the run reported another revision", { report: report({ revision: "unknown" }) }, 1, "the run reported revision unknown"],
    ];
    for (const [label, opts, runs, reason] of cases) {
      const file = path.join(tempDir("refuse"), "evidence.json");
      writeFileSync(file, "{\"stale\":true}\n");
      const h = host(opts);
      expect(await runGate1Cli(["--evidence-out", file], h.deps), label).toBe(2);
      expect(existsSync(file), label).toBe(false);
      expect(h.calls.runs, label).toBe(runs);
      const refusal = h.lines.find((l) => l.startsWith("GATE-1 evidence refused:"));
      expect(refusal, label).toContain(reason);
    }
  });

  test("a destination inside the repository or a directory is refused before anything runs", async () => {
    const inside = path.join(ROOT, "tests", "conformance", "runtime", "gate1-evidence-refused.json");
    expect(existsSync(inside)).toBe(false);
    const h = host();
    expect(await runGate1Cli(["--evidence-out", inside], h.deps)).toBe(2);
    expect(existsSync(inside)).toBe(false);
    expect(h.calls.runs).toBe(0);
    const dir = tempDir("dir");
    const d = host();
    expect(await runGate1Cli(["--evidence-out", dir], d.deps)).toBe(2);
    expect(existsSync(dir)).toBe(true);
    expect(d.calls.runs).toBe(0);
  });

  test("malformed invocations are usage errors (exit 2) and run nothing", async () => {
    for (const argv of [["--evidence-out"], ["--evidence-out="], ["--evidence-out", "--self-test"], ["--self-test", "--evidence-out", "x.json"], ["--evidence-out", "a.json", "--evidence-out", "b.json"]]) {
      const h = host();
      expect(await runGate1Cli(argv, h.deps), argv.join(" ")).toBe(2);
      expect(h.calls.runs, argv.join(" ")).toBe(0);
    }
  });

  test("without --evidence-out the runner behaves as before and reads no source state", async () => {
    const pass = host();
    expect(await runGate1Cli([], pass.deps)).toBe(0);
    expect(pass.calls).toMatchObject({ runs: 1, states: 0, selfTestOnly: [false] });
    const selfTest = host({ report: report({ selfTestOnly: true }) });
    expect(await runGate1Cli(["--self-test"], selfTest.deps)).toBe(0);
    expect(selfTest.calls.selfTestOnly).toEqual([true]);
    const fail = host({ report: report({ ok: false, rows: REQUIRED_IDS.map((id) => row(id, id === "F1" ? { ok: false, selfTest: { acceptedGood: true, rejectedBad: false } } : {})) }) });
    expect(await runGate1Cli([], fail.deps)).toBe(1);
    expect(fail.lines.join("\n")).toContain("self-test controls: good accepted; bad NOT rejected");
  });
});
