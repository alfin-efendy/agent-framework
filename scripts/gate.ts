// The exit-gate runner (spec sections 15 and 16; plan phase-1-wave-6-7 sections 7 and 8).
//
// `bun run gate` runs the Phase-1 exit gate by default (`--phase 1`): GATE-1 (this host's
// fixture table), GATE-2 and GATE-3 over ONE production composition of the clean HEAD
// revision (`tests/acceptance/lib/phase1-wiring.ts`, through the trusted Phase-1 registry
// of `tests/acceptance/run.ts`), executed by `executePhase1Gate`, which writes the
// UNSIGNED candidate and its evidence bundle under `<AFW_WORK_ROOT>/suites/gate/<rev>/`.
// The second pass, `bun run gate --finalize <candidate> --review <receipt>`, re-runs no
// gate: `finalizePhase1Gate` re-verifies the candidate from disk against the same trusted
// inputs, consumes the runtime-minted review receipt and writes the signed report
// (default `gate-report.json` at the repository root, or `--report <file>`).
//
// `bun run gate --phase 0` keeps the Phase-0 architecture-proof gate (G-A..G-E through
// the acceptance runner, `executeGate`) unchanged.
//
// Exit codes: 0 all gates pass and an accepted independent review signs the report; 1 a
// gate failed or a supplied review was rejected (or, on the initial pass, every gate
// passed and the candidate awaits its review); 3 no gate failed but a leg is withheld on
// a named prerequisite, or no third-family reviewer is reachable at finalize; 2 a usage
// error or a structural fault (nothing written).
//
// This file is deliberately THIN: the executors, the report assembly, the review
// consumption and the CI-config assertion live under `tests/gate/lib/**`, the gate
// composition under `tests/acceptance/**`; this file parses the command line, composes,
// prints and exits.

import * as path from "node:path";
import { runAcceptance, composePhase1, phase1GateRunners } from "../tests/acceptance/run.ts";
import { repoRoot, resolveWorkRoot } from "./env-bootstrap.ts";
import { executeGate } from "../tests/gate/lib/run-gate.ts";
import { resolveReviewSource, readPhase1ReviewSource } from "../tests/gate/lib/review.ts";
import { GateArgsError, parseGateArgs, type GateArgs } from "../tests/gate/lib/args.ts";
import { executePhase1Gate, finalizePhase1Gate, trustedContextFields } from "../tests/gate/lib/run-gate-phase1.ts";
import { redactWorkRoot } from "../tests/acceptance/lib/phase1.ts";
import { implementedInventory } from "../packages/build/src/index.ts";

/** The Phase-0 gate (G-A..G-E), unchanged. */
async function phase0(args: GateArgs, root: string, workRoot: string): Promise<number> {
  const reviewSource = resolveReviewSource({ ...(args.review ? { reviewArg: args.review } : {}), workRoot });
  const reportPath = args.report ? path.resolve(args.report) : path.join(root, "gate-report.json");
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
  return exec.code;
}

/** The Phase-1 gate: the initial pass, or `--finalize`. */
async function phase1(args: GateArgs, root: string, workRoot: string): Promise<number> {
  const composition = composePhase1();
  if (args.finalize !== undefined) {
    const exec = await finalizePhase1Gate({
      trusted: composition.trusted,
      repoRoot: root,
      workRoot,
      candidateFile: path.resolve(args.finalize),
      review: readPhase1ReviewSource(args.review),
      reportFile: args.report ? path.resolve(args.report) : path.join(root, "gate-report.json"),
      implementedInventory: () => implementedInventory(),
    });
    process.stdout.write(`${exec.lines.join("\n")}\n`);
    return exec.code;
  }
  const exec = await executePhase1Gate({
    runners: phase1GateRunners(composition),
    repoRoot: root,
    workRoot,
    ...(args.linuxEvidence !== undefined ? { linuxEvidence: path.resolve(args.linuxEvidence) } : {}),
    implementedInventory: () => implementedInventory(),
    policy: trustedContextFields(composition.trusted, composition.revision).policy,
  });
  process.stdout.write(`${exec.lines.join("\n")}\n`);
  return exec.code;
}

async function main(): Promise<void> {
  let args: GateArgs;
  try {
    args = parseGateArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`gate: usage error: ${(err as Error).message}\n` +
      "usage: bun run gate [--phase 0|1] [--linux-evidence <file>] | --finalize <candidate> [--review <receipt>] [--report <file>]\n");
    process.exit(2);
    return;
  }
  const root = repoRoot();
  // Resolve (and validate) the external work root fail-closed before anything runs.
  let workRoot: string;
  try {
    workRoot = resolveWorkRoot().workRoot;
  } catch (err) {
    process.stderr.write(`gate: ${(err as Error).message}\n`);
    process.exit(2);
    return;
  }
  try {
    process.exit(args.phase === 0 ? await phase0(args, root, workRoot) : await phase1(args, root, workRoot));
  } catch (err) {
    const message = err instanceof GateArgsError ? err.message : (err as Error).stack ?? String(err);
    process.stderr.write(`gate: structural error: ${redactWorkRoot(message, workRoot)}\n`);
    process.exit(2);
  }
}

// The entry AWAITS the run at the top level: a long gate (the GATE-1 fixture table runs in
// this process) can briefly hold no active handle while a step is still pending, and an
// un-awaited `main()` would let the process end there with exit 0 and no report.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.path)) {
  await main();
}
