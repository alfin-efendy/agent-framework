// The GATE-1 normative fixture table F1–F49 (spec section 5), run as the
// CROSS-PACKAGE conformance verdict under `bun:test`. This file is a thin driver
// over the SAME fixture registry the standalone GATE-1 runner (`run.ts`,
// `bun run gate:fixtures`) imports: each row's module gathers its known-good and
// known-bad references, runs its `--self-test` FIRST (accept the good, reject the
// bad), and then asserts its full value and side effects — against the committed
// `@afw/workflow` runtime with the `fake` driver and recording in-process
// transports, deterministically and offline on Windows and Linux. No model call,
// no network.
//
// Keeping one registry for both the `bun:test` verdict and the standalone gate means
// a row is proven exactly once (no duplicated fixture logic), and the completeness
// checks below mirror the gate's own one-result-per-id requirement.

import { describe, expect, test } from "bun:test";
import { FIXTURES, REQUIRED_IDS } from "./fixtures/index.ts";
import { SUBJECTS, type SubjectId } from "./fixtures/_fixture.ts";

// The per-row budget (the standalone runner's `ROW_TIMEOUT_MS` in `run.ts` is the same
// value). The slowest row is F41, which races two real resumers at every publication
// boundary: three plain runs of this file took 48.3, 48.1 and 50.1 s on Windows and one
// took 3.7 s on WSL2 (earlier, on the designated Windows runner sharing the machine with
// other suites, 53.3 to 87.2 s). The budget is at least ten times the slowest plain run;
// a stuck row still fails at the budget, and no assertion changed.
const ROW_BUDGET_MS = 600_000;

// The budget of the self-test sweep below, which runs every row's self-test in one test:
// three plain runs took 57.9, 55.7 and 61.7 s on Windows and one took 8.4 s on WSL2
// (earlier, sharing the machine with other suites, up to 100.2 s). The budget is at least
// ten times the slowest plain run, and no assertion changed.
const SELF_TEST_SWEEP_BUDGET_MS = 900_000;

describe("GATE-1 — the normative fixture table F1–F49 (fake + recording drivers)", () => {
  for (const fixture of FIXTURES) {
    // Plain (slowest of 49 cases: "F41 [5.L] provider recovery resolves the single original ..."): 48256 / 48096 / 50081 ms on Windows, 3742 ms on WSL2; spawns processes, waits on a timer.
    test(
      `${fixture.id} [${fixture.subject}] ${fixture.title}`,
      async () => {
        // `check()` runs the row's self-test FIRST (accept good / reject bad), then its
        // full expected value and side-effect assertions; it throws on any failure.
        await fixture.check();
      },
      ROW_BUDGET_MS,
    );
  }
});

describe("GATE-1 inventory: exactly one result per id over F1–F49", () => {
  test("the registry contains exactly the required id set, each once (no missing/duplicate/extra)", () => {
    const ids = FIXTURES.map((f) => f.id);
    const seen = new Map<string, number>();
    for (const id of ids) seen.set(id, (seen.get(id) ?? 0) + 1);
    for (const [id, count] of seen) expect(count, `fixture ${id} occurs ${count} times`).toBe(1);
    expect([...seen.keys()].sort(idOrder)).toEqual([...REQUIRED_IDS].sort(idOrder));
  });

  test("every fixture names a valid subject-index section (5.A–5.L)", () => {
    const sections = new Set<string>(Object.keys(SUBJECTS));
    for (const fixture of FIXTURES) expect(sections.has(fixture.subject), `${fixture.id} subject ${fixture.subject}`).toBe(true);
  });

  test("every subject-index section 5.A–5.L is covered by at least one fixture", () => {
    const covered = new Set(FIXTURES.map((f) => f.subject));
    for (const section of Object.keys(SUBJECTS) as SubjectId[]) {
      expect(covered.has(section), `section ${section} (${SUBJECTS[section]}) has no fixture`).toBe(true);
    }
  });

  // Plain: 57900 / 55684 / 61654 ms on Windows, 8379 ms on WSL2; spawns processes, waits on a timer.
  test("each fixture's self-test accepts its good reference and rejects its bad reference", async () => {
    for (const fixture of FIXTURES) {
      const report = await fixture.selfTest();
      expect(report.goodCount, `${fixture.id} has no good reference`).toBeGreaterThan(0);
      expect(report.badCount, `${fixture.id} has no bad reference`).toBeGreaterThan(0);
    }
  }, SELF_TEST_SWEEP_BUDGET_MS);
});

function idOrder(a: string, b: string): number {
  return Number(a.slice(1)) - Number(b.slice(1));
}
