// The pinned-checker runner (spec section 7.4). The trusted supervisor runs the
// pinned checker from trusted material against the immutable candidate in a
// read-only view, capturing the actual exit status and the checked evidence. The
// evidence and its digest are derived here, on the trusted side — never taken from
// a worker's claim (fixture F49). A missing or unpinnable checker is `unverified`;
// a non-passing checker is `fail`; only an exit-zero, verified, correctly-revisioned
// result is `pass`, which is the only result that can produce a commit receipt.
//
// The checker CLI contract (Phase 0, unchanged): `<interp> <check> --input <json>
// --artifact <path>` prints `{ outcome, evidenceLevel, revision, digest }` and
// exits non-zero on failure. The runner is an interface so the offline suites can
// inject a double; `ProcessCheckerRunner` is the production, process-backed path.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CheckerIdentity } from "./contracts/commit-service.ts";

/** What the trusted side runs the checker against. */
export interface CheckerInvocation {
  /** The pinned checker identity (id, revision, digest) from the approved assignment. */
  readonly checker: CheckerIdentity;
  /** A read-only materialisation of the immutable candidate tree. */
  readonly artifactView: string;
  /** The verified payload value captured for this operation. */
  readonly payload: unknown;
  /** The complete base-to-candidate diff digest the receipt binds. */
  readonly fullDiffDigest: string;
}

/** The trusted-side checker result; `pass` is the only receipt-eligible outcome. */
export type CheckerResult =
  | { readonly outcome: "pass"; readonly exitCode: 0; readonly evidence: unknown; readonly evidenceDigest: string }
  | { readonly outcome: "fail"; readonly exitCode: number; readonly evidence: unknown; readonly evidenceDigest: string }
  | { readonly outcome: "unverified"; readonly evidence: unknown; readonly evidenceDigest: string };

/** Runs a pinned checker against an immutable candidate view and reports a trusted result. */
export interface CheckerRunner {
  run(invocation: CheckerInvocation): Promise<CheckerResult>;
}

export function evidenceDigest(evidence: unknown): string {
  return "sha-256:" + createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
}

/** Build a `pass` result with an independently derived evidence digest. */
export function passResult(evidence: unknown): CheckerResult {
  return { outcome: "pass", exitCode: 0, evidence, evidenceDigest: evidenceDigest(evidence) };
}

/** Build a `fail` result (a non-zero exit or a non-passing report) with its evidence digest. */
export function failResult(exitCode: number, evidence: unknown): CheckerResult {
  return { outcome: "fail", exitCode, evidence, evidenceDigest: evidenceDigest(evidence) };
}

/** Build an `unverified` result (a missing or unpinnable checker) with its evidence digest. */
export function unverifiedResult(evidence: unknown): CheckerResult {
  return { outcome: "unverified", evidence, evidenceDigest: evidenceDigest(evidence) };
}

/** How to locate the trusted checker executable for a pinned checker identity. */
export interface CheckerResolution {
  /** The absolute path to the trusted checker program for this id, or undefined when absent. */
  readonly command: string | undefined;
}

export interface ProcessCheckerOptions {
  /** Map a pinned checker id to its trusted executable; a miss is `unverified`. */
  readonly resolve: (checker: CheckerIdentity) => CheckerResolution;
  /** The interpreter the checker is launched with (defaults to the current runtime). */
  readonly interpreter?: string;
}

interface CheckerReport {
  readonly outcome: unknown;
  readonly evidenceLevel: unknown;
  readonly revision: unknown;
  readonly digest: unknown;
}

/**
 * The production checker runner. It resolves the pinned checker, verifies the
 * on-disk program's bytes against the pinned digest (so an unpinned or substituted
 * checker is `unverified`), writes the trusted input to a temporary file, and runs
 * `<interp> <check> --input <json> --artifact <view>` with the candidate view as
 * the working directory. The parsed report is the checked evidence; its digest is
 * computed here. The process never trusts a worker-supplied outcome or digest.
 */
export class ProcessCheckerRunner implements CheckerRunner {
  private readonly interpreter: string;
  constructor(private readonly options: ProcessCheckerOptions) {
    this.interpreter = options.interpreter ?? process.execPath;
  }

  async run(invocation: CheckerInvocation): Promise<CheckerResult> {
    const { checker, artifactView, payload, fullDiffDigest } = invocation;
    const resolution = this.options.resolve(checker);
    const command = resolution.command;
    if (!command || !existsSync(command)) {
      return unverifiedResult({ reason: "missing-checker", checker });
    }
    // Pinned checker: the trusted program's bytes must match the approved digest.
    const programDigest = "sha-256:" + createHash("sha256").update(readFileSync(command)).digest("hex");
    if (programDigest !== checker.digest) {
      return unverifiedResult({ reason: "checker-digest-mismatch", checker, observed: programDigest });
    }

    const scratch = mkdtempSync(path.join(os.tmpdir(), "afw-checker-"));
    const inputFile = path.join(scratch, "input.json");
    try {
      writeFileSync(inputFile, JSON.stringify({ payload, fullDiffDigest, checker }), "utf8");
      let stdout = "";
      let exitCode = 0;
      try {
        stdout = execFileSync(this.interpreter, [command, "--input", inputFile, "--artifact", artifactView], {
          cwd: artifactView, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        const status = (error as { status?: unknown }).status;
        const captured = (error as { stdout?: unknown }).stdout;
        stdout = typeof captured === "string" ? captured : Buffer.isBuffer(captured) ? captured.toString("utf8") : "";
        exitCode = typeof status === "number" ? status : 1;
      }
      let report: CheckerReport | undefined;
      try {
        report = JSON.parse(stdout.trim()) as CheckerReport;
      } catch {
        return failResult(exitCode || 1, { reason: "unparseable-checker-report", stdout });
      }
      const evidence = { report, exitCode };
      const verified = exitCode === 0 && report.outcome === "pass" && report.evidenceLevel === "verified" &&
        report.revision === checker.revision;
      return verified ? passResult(evidence) : failResult(exitCode, evidence);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}
