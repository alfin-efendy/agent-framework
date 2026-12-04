// The COMMITTED producer attestation (`tests/gate/attestations/producer-backfill.json`) is
// verified against the repository's own history (plan phase-1-wave-6-7 section 8; the
// integrated review's attestation finding).
//
// Every commit in `<phase base>..<subject>` that carries no `Produced-By-Family` trailer
// must have exactly one attested row; every attested row must name exactly one commit of
// that range that carries no trailer (no stale or redundant row); the producer set derives
// through the contract's `producerFamiliesFromTrailers`; and the work-root copy, when an
// operator placed one, is byte-identical to the committed file. The subject is HEAD, or —
// for a hosted pull-request run, whose HEAD is the platform's synthetic merge commit —
// that merge's second parent (the pull request's own head).
//
// This test runs in hosted CI (the checkout fetches the full history). It is skipped only
// outside CI in a source tree that has no `.git` (an exported archive); in CI a missing or
// shallow history FAILS it.

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import {
  parseProducerBackfill, producerFamiliesFromTrailers, trailerFamiliesOf, type PhaseCommit, type ProducerBackfill,
} from "@afw/schemas";
import { PHASE1_BASE_REVISION, phaseCommitsFromGit } from "./lib/review.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const repoRoot = path.resolve(import.meta.dir, "..", "..");
const committedPath = path.join(repoRoot, "tests", "gate", "attestations", "producer-backfill.json");
const inCi = process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true";
const hasGit = existsSync(path.join(repoRoot, ".git"));

const git = (args: readonly string[]): string => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", windowsHide: true }).trim();

/** The commit whose phase range is verified (see the header). */
function subject(): string {
  const head = git(["rev-parse", "HEAD"]);
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    const parents = git(["rev-list", "--parents", "-n", "1", head]).split(/\s+/).slice(1);
    if (parents.length === 2) return parents[1]!;
  }
  return head;
}

/**
 * Every way an attestation fails to cover a phase range exactly: a trailerless commit
 * without exactly one row, or a row that does not name exactly one trailerless commit of
 * the range (a stale, redundant or ambiguous row). Empty when the coverage is exact.
 */
export function attestationCoverageProblems(commits: readonly PhaseCommit[], backfill: readonly ProducerBackfill[]): string[] {
  const problems: string[] = [];
  const trailerless = commits.filter((row) => trailerFamiliesOf(row.message).length === 0).map((row) => row.commit);
  for (const commit of trailerless) {
    const rows = backfill.filter((row) => commit.startsWith(row.commit)).length;
    if (rows !== 1) problems.push(`trailerless commit ${commit} has ${rows} attested row(s), not exactly one`);
  }
  for (const row of backfill) {
    const matches = trailerless.filter((commit) => commit.startsWith(row.commit)).length;
    if (matches !== 1) problems.push(`attested row ${row.commit} names ${matches} trailerless commit(s) of the range, not exactly one`);
  }
  return problems;
}

describe("the attestation coverage check rejects every inexact attestation", () => {
  const id = (c: string) => c.repeat(40);
  const commits: PhaseCommit[] = [
    { commit: id("a"), message: "feat: untrailered" },
    { commit: id("b"), message: "feat: trailered\n\nProduced-By-Family: anthropic\n" },
  ];
  const row = (commit: string): ProducerBackfill => ({ commit, families: ["anthropic"] } as ProducerBackfill);

  test("an exact attestation passes", () => {
    expect(attestationCoverageProblems(commits, [row(id("a"))])).toEqual([]);
  });
  test("a trailerless commit without a row is rejected", () => {
    expect(attestationCoverageProblems(commits, [])).toEqual([`trailerless commit ${id("a")} has 0 attested row(s), not exactly one`]);
  });
  test("a stale row (a trailered commit, or one outside the range) is rejected", () => {
    expect(attestationCoverageProblems(commits, [row(id("a")), row(id("b"))]).join("\n")).toContain(`attested row ${id("b")}`);
    expect(attestationCoverageProblems(commits, [row(id("a")), row(id("c"))]).join("\n")).toContain(`attested row ${id("c")}`);
  });
  test("a duplicated row is rejected", () => {
    expect(attestationCoverageProblems(commits, [row(id("a")), row(id("a"))]).join("\n")).toContain("has 2 attested row(s)");
  });
});

describe.skipIf(!hasGit && !inCi)("the committed producer attestation covers the Phase-1 history", () => {
  // Plain: 32 / 33 / 32 ms on Windows, 2 ms on WSL2; spawns processes.
  test("the history is complete (never a shallow clone)", () => {
    expect(hasGit).toBe(true);
    expect(git(["rev-parse", "--is-shallow-repository"])).toBe("false");
  }, BUDGET_30_S);

  // Plain: 217 / 224 / 247 ms on Windows, 86 ms on WSL2; spawns processes.
  test("every trailerless commit in the phase range is attested once, and every attested row is such a commit", () => {
    const raw = readFileSync(committedPath, "utf8");
    expect(JSON.parse(raw).phaseBase).toBe(PHASE1_BASE_REVISION);
    const backfill = parseProducerBackfill(raw);
    const commits = phaseCommitsFromGit(repoRoot, subject());
    expect(commits.length).toBeGreaterThan(0);
    expect(attestationCoverageProblems(commits, backfill)).toEqual([]);
    // The producer set derives (never an unknown producer); it is at least one family.
    expect(producerFamiliesFromTrailers(commits, backfill).length).toBeGreaterThan(0);
  }, BUDGET_30_S);

  // Plain: 209 / 216 / 221 ms on Windows, 78 ms on WSL2; spawns processes.
  test("removing any attested row makes the producer set unknown (the attestation is load-bearing)", () => {
    const backfill = parseProducerBackfill(readFileSync(committedPath, "utf8"));
    const commits = phaseCommitsFromGit(repoRoot, subject());
    for (const removed of backfill) {
      expect(() => producerFamiliesFromTrailers(commits, backfill.filter((row) => row !== removed))).toThrow(/no Produced-By-Family trailer/);
    }
  }, BUDGET_30_S);

  test.skipIf(!process.env.AFW_WORK_ROOT)("the work-root copy, when placed, is byte-identical to the committed file", () => {
    const copy = path.join(process.env.AFW_WORK_ROOT!, "reviews", "producer-backfill.json");
    if (!existsSync(copy)) return;
    expect(readFileSync(copy).equals(readFileSync(committedPath))).toBe(true);
  });
});
