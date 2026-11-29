// The exit-gate runner (spec section 16; plan task T12).
//
// `bun run gate` runs G-A..G-E in order on Windows against the required external
// work root, REUSING the acceptance runner (`tests/acceptance/run.ts` — never a
// second copy of the five checks), emits `gate-report.json` validated by
// `gate-report.schema.json`, consumes an INDEPENDENT cross-model verification record
// (a reviewer of a DIFFERENT model family from the Opus/Claude producer, bound to the
// passing revision + evidence digest), merges the probe/T9/T11 capability records,
// and confirms the CI wiring. It prints a five-line per-gate report plus an
// "independent verification: <accepted|rejected: reason>" line.
//
// Exit codes: 0 only when ALL five gates pass AND the review is accepted; 1 if any
// gate or the acceptance runner's offline denial-policy probe failed, or the
// review is rejected (a supplied-but-bad review, or an all-pass
// run with no accepted sign-off); 3 if no gate failed but some are `unsupported` (an
// honest non-pass — e.g. an unprovisioned worker boundary / unauthenticated harness
// on this host); 2 on a structural error (a missing gate, an invalid report, or a
// regressed CI wiring).
//
// This file is deliberately THIN: the gate-report assembly, the review consumption,
// the capability merge and the CI-config assertion live under `tests/gate/lib/**`
// (which resolves the `@afw/*` workspace packages); `scripts/gate.ts` only wires the
// real environment, the real acceptance runner and the review source, then prints
// and exits.

import * as path from "node:path";
import { runAcceptance } from "../tests/acceptance/run.ts";
import { repoRoot, resolveWorkRoot } from "./env-bootstrap.ts";
import { executeGate } from "../tests/gate/lib/run-gate.ts";
import { resolveReviewSource } from "../tests/gate/lib/review.ts";

/** Parse `--review <file>` / `--report <file>` (and their `=` forms) from argv. */
function parseArgs(argv: readonly string[]): { review?: string; report?: string } {
  let review: string | undefined;
  let report: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]!;
    if (t === "--review") review = argv[++i];
    else if (t.startsWith("--review=")) review = t.slice("--review=".length);
    else if (t === "--report") report = argv[++i];
    else if (t.startsWith("--report=")) report = t.slice("--report=".length);
  }
  return {
    ...(review ? { review } : {}),
    ...(report ? { report } : {}),
  };
}

async function main(): Promise<void> {
  const { review, report } = parseArgs(process.argv.slice(2));
  const root = repoRoot();

  // Resolve (and validate) the external work root fail-closed, before the gates, so
  // the review default path and the capability-record merge resolve under it.
  let workRoot: string;
  try {
    workRoot = resolveWorkRoot().workRoot;
  } catch (err) {
    process.stderr.write(`gate: ${(err as Error).message}\n`);
    process.exit(2);
    return;
  }

  const reviewSource = resolveReviewSource({
    ...(review ? { reviewArg: review } : {}),
    workRoot,
  });
  const reportPath = report ? path.resolve(report) : path.join(root, "gate-report.json");

  const exec = await executeGate({
    runAcceptance,
    repoRoot: root,
    reviewSource,
    reportPath,
    producerIdentity: process.env.AFW_GATE_PRODUCER_IDENTITY ?? "afw producer (Opus/Claude family)",
    producerFamily: process.env.AFW_GATE_PRODUCER_FAMILY ?? "anthropic",
    workRootForMerge: workRoot,
  });

  process.stdout.write(`${exec.lines.join("\n")}\n`);
  process.exit(exec.code);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.path)) {
  main().catch((err) => {
    process.stderr.write(`gate: structural error: ${(err as Error).stack ?? String(err)}\n`);
    process.exit(2);
  });
}
