// Local writer crash recovery through the REAL supervisor resume (spec 7.3 recovery
// table; GATE-1 row F41 asserts the same through the conformance fixture). Each cut
// interrupts a checkout-only writer (no provider handle or key) at one durable
// publication boundary, races two fresh supervisors' resumes over the same work root,
// and checks the outcome against the table from independent observations: the writer
// driver's own dispatch log, git's reflog, the commit and run journals, the verified
// merge set and an explicit merge's tree.

import { expect, test } from "bun:test";
import {
  controlTree,
  cutViolations,
  runRecoveryCut,
  type RecoveryCut,
} from "../../../tests/fixtures/git-double/recovery-cuts.ts";
import { HAVE_GIT } from "../../../tests/fixtures/git-double/writer-run.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_90_S = 90_000;

let expectedTree: Promise<string> | undefined;
const tree = () => (expectedTree ??= controlTree());

// One representative per table row; the GATE-1 fixture F41 runs every cut.
const REPRESENTATIVE: readonly RecoveryCut[] = [
  "after-fence", "candidate", "candidate-checker-fails", "ref-moved", "receipt-unexpected-tip",
];

for (const cut of REPRESENTATIVE) {
  // Plain (slowest of 5 cases: "local recovery at the "candidate" cut follows the spec 7...."): 5569 / 6252 / 5663 ms on Windows, 425 ms on WSL2; spawns processes.
  test.if(HAVE_GIT)(`local recovery at the "${cut}" cut follows the spec 7.3 table`, async () => {
    const outcome = await runRecoveryCut(cut);
    expect(cutViolations(outcome, await tree())).toEqual([]);
  }, BUDGET_90_S);
}

// Plain: 6195 / 6179 / 6509 ms on Windows, 476 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("recovery by redispatch (re-running the writer) violates the table", async () => {
  const outcome = await runRecoveryCut("candidate", { strategy: "redispatch" });
  const violations = cutViolations(outcome, await tree());
  expect(outcome.writerDispatches).toBeGreaterThan(1);
  expect(violations.some((v) => v.includes("zero redispatch"))).toBe(true);
}, BUDGET_90_S);
