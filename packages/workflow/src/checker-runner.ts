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
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { runScratch } from "./candidate-tree.ts";
import * as path from "node:path";
import type { CheckerIdentity } from "./contracts/commit-service.ts";

/** What the trusted side runs the checker against. */
export interface ImmutableCandidateView {
  readonly paths: readonly string[];
  /** Each read returns a copy of the immutable Git blob, including link text for symlinks. */
  read(name: string): Uint8Array;
}
export interface CheckerInvocation {
  readonly runId: string;
  readonly deadlineAt: number;
  readonly permittedPaths: readonly string[];
  readonly payloadJson: string;
  readonly fullDiff: Uint8Array;
  /** The pinned checker identity (id, revision, digest) from the approved assignment. */
  readonly checker: CheckerIdentity;
  /** A read-only materialisation of the immutable candidate tree. */
  readonly artifactView: ImmutableCandidateView;
  readonly baseView: ImmutableCandidateView;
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
  admitsPin?(checker: CheckerIdentity, permittedPaths: readonly string[]): boolean;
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
  readonly artifact?: string;
}

export interface ProcessCheckerOptions {
  /** Map a pinned checker id to its trusted executable; a miss is `unverified`. */
  readonly resolve: (checker: CheckerIdentity) => CheckerResolution;
  /** The trusted Node runtime implementing the read-only permission arguments (defaults to node on PATH). */
  readonly interpreter?: string;
  readonly timeoutMs?: number;
}

function safeName(name: string): boolean {
  return !/[\\:\0]/.test(name) && name.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

/** Run the pinned, standalone JavaScript checker with filesystem reads restricted to its snapshot. */
export class ProcessCheckerRunner implements CheckerRunner {
  constructor(private readonly options: ProcessCheckerOptions) {}

  admitsPin(checker: CheckerIdentity, permittedPaths: readonly string[]): boolean {
    const { command, artifact = permittedPaths.length === 1 ? permittedPaths[0] : undefined } = this.options.resolve(checker);
    if (!command || !artifact || !safeName(artifact) || !permittedPaths.includes(artifact)) return false;
    try {
      return "sha-256:" + createHash("sha256").update(readFileSync(command)).digest("hex") === checker.digest;
    } catch {
      return false;
    }
  }

  async run(inv: CheckerInvocation): Promise<CheckerResult> {
    const { checker, artifactView } = inv;
    const { command, artifact = inv.permittedPaths.length === 1 ? inv.permittedPaths[0] : undefined } = this.options.resolve(checker);
    if (!command) return unverifiedResult({ reason: "missing-checker" });
    let program: Buffer;
    try {
      program = readFileSync(command);
    } catch {
      return unverifiedResult({ reason: "missing-checker" });
    }
    if ("sha-256:" + createHash("sha256").update(program).digest("hex") !== checker.digest) {
      return unverifiedResult({ reason: "checker-digest-mismatch" });
    }
    if (!artifact || !safeName(artifact) || !inv.permittedPaths.includes(artifact)) {
      return unverifiedResult({ reason: "missing-approved-artifact" });
    }
    const removed = !artifactView.paths.includes(artifact);
    if (removed && !inv.baseView.paths.includes(artifact)) return unverifiedResult({ reason: "missing-approved-artifact" });
    const scratch = runScratch(inv.runId, "checker-");
    try {
      const view = path.join(scratch, "tree");
      mkdirSync(view);
      for (const name of artifactView.paths) {
        if (!safeName(name)) return unverifiedResult({ reason: "unsupported-artifact-name" });
        const file = path.join(view, name);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, artifactView.read(name), { flag: "wx" });
      }
      const checkerFile = path.join(scratch, "checker.mjs");
      const input = path.join(scratch, "input.json");
      const diff = path.join(scratch, "diff-v1");
      const artifactPath = removed ? path.join(scratch, "removed-artifact") : path.join(view, artifact);
      const artifactBytes = (removed ? inv.baseView : artifactView).read(artifact);
      if (removed) writeFileSync(artifactPath, artifactBytes);
      writeFileSync(checkerFile, program);
      writeFileSync(input, inv.payloadJson);
      writeFileSync(diff, inv.fullDiff);
      const timeout = Math.min(this.options.timeoutMs ?? 30_000, inv.deadlineAt - Date.now(), 30_000);
      if (!(timeout > 0)) return failResult(1, { reason: "checker-deadline" });
      const args = ["--permission", "--allow-fs-read=" + scratch, checkerFile, "--input", input, "--artifact", artifactPath];
      const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, AFW_CHECKER_DIFF_V1: diff };
      const execution = await new Promise<{ stdout: string; exitCode: number; killed: boolean }>(resolve => {
        execFile(this.options.interpreter ?? "node", args, {
          env, cwd: view, windowsHide: true, timeout, killSignal: "SIGKILL", maxBuffer: 256 * 1024, encoding: "utf8",
        }, (error, stdout) => resolve({ stdout, exitCode: error ? typeof error.code === "number" ? error.code : 1 : 0,
          killed: !!error?.killed }));
      });
      if (execution.killed) return failResult(execution.exitCode, { reason: "checker-deadline" });
      let report;
      try {
        report = JSON.parse(execution.stdout);
      } catch {
        return failResult(execution.exitCode, { reason: "invalid-checker-report" });
      }
      const artifactDigest = "sha-256:" + createHash("sha256").update(artifactBytes).digest("hex");
      if (!report || typeof report !== "object" || !["pass", "fail"].includes(report.outcome) ||
          report.evidenceLevel !== "verified" || report.revision !== checker.revision || report.digest !== artifactDigest) {
        return failResult(execution.exitCode, { reason: "invalid-checker-report" });
      }
      const evidence = { report, exitCode: execution.exitCode };
      return execution.exitCode === 0 && report.outcome === "pass" ? passResult(evidence) : failResult(execution.exitCode, evidence);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}
