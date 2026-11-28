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
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COMMITTED_TARGETS, childEnv, suiteDir } from "./helpers.ts";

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

/** Run a committed checker; return { code, stdout }. A non-zero exit does not throw. */
function runChecker(checker: string, args: string[]): { code: number; stdout: string } {
  try {
    const stdout = execFileSync("node", [checker, ...args], {
      encoding: "utf8",
      env: childEnv({}),
    });
    return { code: 0, stdout };
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string };
    return {
      code: typeof e.status === "number" ? e.status : 1,
      stdout: e.stdout ? e.stdout.toString() : "",
    };
  }
}

for (const target of COMMITTED_TARGETS) {
  describe(`${target.id}: the committed proof/line-count checker`, () => {
    const checker = join(target.root, "packs", "proof", "line-count", "check.mjs");
    const artifact = join(target.root, "packs", "proof", "line-count", "PLAYBOOK.md");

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
    });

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
    });

    test("the committed checker's own self-test passes (known-good and known-bad)", () => {
      const { code, stdout } = runChecker(checker, ["--self-test"]);
      expect(code).toBe(0);
      expect(JSON.parse(stdout.trim()).ok).toBe(true);
    });
  });
}
