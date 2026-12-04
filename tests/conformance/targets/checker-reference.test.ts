// Checker-on-reference over the committed targets (spec section 12).
//
// The committed `proof/line-count` checker verifies a reference artifact: a
// representative shipped artifact (the playbook's own PLAYBOOK.md) is counted,
// the recorded result is confirmed by the checker's RECOMPUTED count (a claimed
// count is never accepted as evidence), and the shipped checker's own self-test
// (its known-good / known-bad fixtures) passes. The checker exercised here is the
// exact file committed into the target, not the source, so the delivered artifact
// is proven, not just the authored one.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COMMITTED_TARGETS, childEnv, childStopped, suiteDir } from "./helpers.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

/** The own timeout of one committed checker run. */
const CHECKER_CHILD_MS = 10_000;
// The budget of each test: at least three times the slowest duration measured (three runs
// alone, three beside a second full `bun test packages`, three beside it plus 16 CPU-bound
// processes, on Windows and on WSL2 ext4; six tests each) AND above the one checker run it
// makes. Windows 62–92 ms alone, 61–103 ms under load, 160–293 ms heavy; WSL2 26–36,
// 26–60 and 78–166 ms.
const CHECKER_TEST_MS = CHECKER_CHILD_MS + 10_000;

/** The `sha-256:<hex>` digest the checker records over the artifact's raw bytes. */
function referenceDigest(artifactPath: string): string {
  return "sha-256:" + createHash("sha256").update(readFileSync(artifactPath)).digest("hex");
}

/**
 * Count lines the way the checker does: a line is a run terminated by a line feed;
 * a final line without a trailing line feed still counts; a carriage return is
 * ignored wherever it appears (so the count is identical on Windows and Linux).
 */
function countLines(text: string): number {
  if (text.length === 0) return 0;
  const newlines = (text.match(/\n/g) || []).length;
  return text.endsWith("\n") ? newlines : newlines + 1;
}

/**
 * Run a committed checker; return { code, stdout }. A non-zero exit does not throw; a
 * checker stopped by its own timeout (or a signal, or one that never started) throws
 * naming that, before any of its output is read.
 */
function runChecker(checker: string, args: string[]): { code: number; stdout: string } {
  const result = spawnSync("node", [checker, ...args], {
    encoding: "utf8",
    env: childEnv({}),
    timeout: CHECKER_CHILD_MS,
  });
  const stopped = childStopped("the committed checker", result, CHECKER_CHILD_MS);
  if (stopped) throw new Error(stopped);
  return { code: result.status ?? 1, stdout: result.stdout ?? "" };
}

for (const target of COMMITTED_TARGETS) {
  describe(`${target.id}: the committed proof/line-count checker`, () => {
    const checker = join(target.root, "packs", "proof", "line-count", "check.mjs");
    const artifact = join(target.root, "packs", "proof", "line-count", "PLAYBOOK.md");

    // Plain (slowest of 2 cases: "verifies a reference artifact with the correct recorded c..."): 59 / 72 / 64 ms on Windows, 40 ms on WSL2; spawns processes.
    test("verifies a reference artifact with the correct recorded count (pass)", () => {
      const lines = countLines(readFileSync(artifact, "utf8"));
      const inputPath = join(suiteDir("checker"), "result.json");
      writeFileSync(inputPath, JSON.stringify({ lines }), "utf8");

      const { code, stdout } = runChecker(checker, ["--input", inputPath, "--artifact", artifact]);
      expect(code).toBe(0);
      const receipt = JSON.parse(stdout.trim());
      expect(receipt.outcome).toBe("pass");
      expect(receipt.evidenceLevel).toBe("verified");
      expect(receipt.revision).toBe(1);
      // The receipt digest is bound to the reference artifact itself: an
      // independent hash of PLAYBOOK.md must equal it (a constant digest fails).
      expect(receipt.digest).toBe(referenceDigest(artifact));
    }, BUDGET_30_S);

    // Plain (slowest of 2 cases: "rejects a wrong recorded count: the recomputed count is t..."): 60 / 55 / 61 ms on Windows, 38 ms on WSL2; spawns processes.
    test("rejects a wrong recorded count: the recomputed count is the only evidence (fail)", () => {
      const lines = countLines(readFileSync(artifact, "utf8"));
      const inputPath = join(suiteDir("checker-bad"), "result.json");
      // A claimed count that does not match the artifact: a model's claim is not evidence.
      writeFileSync(inputPath, JSON.stringify({ lines: lines + 1 }), "utf8");

      const { code, stdout } = runChecker(checker, ["--input", inputPath, "--artifact", artifact]);
      expect(code).not.toBe(0);
      const receipt = JSON.parse(stdout.trim());
      expect(receipt.outcome).toBe("fail");
      expect(receipt.evidenceLevel).toBe("failed");
      // Even on a FAILED receipt the digest stays bound to the real artifact bytes,
      // so a wrong recorded count cannot smuggle in a different (constant) digest.
      expect(receipt.digest).toBe(referenceDigest(artifact));
    }, BUDGET_30_S);

    // Plain (slowest of 2 cases: "the committed checker's own self-test passes (known-good ..."): 72 / 76 / 63 ms on Windows, 30 ms on WSL2; spawns processes.
    test("the committed checker's own self-test passes (known-good and known-bad)", () => {
      const { code, stdout } = runChecker(checker, ["--self-test"]);
      expect(code).toBe(0);
      expect(JSON.parse(stdout.trim()).ok).toBe(true);
    }, BUDGET_30_S);
  });
}
