// The Codex capability-record probe (spec sections 1.1, 9.2, 16; plan task T11).
//
// `bun run probe:codex` runs SEPARATELY from the five-gate critical path: it fills
// the `codex-exec` capability-record fixture and records Codex presence, but it
// gates NONE of G-A..G-E. A Codex quota limit, a missing binary or an
// unauthenticated login therefore NEVER fails the exit gate — it is recorded as a
// capability-record fixture outcome only (spec section 1.1: "Codex captured in a
// capability-record fixture by a separate probe off the gate path").
//
// The filled record is written into this suite's own private work-root
// subdirectory; the shipped template stays immutable.

import * as path from "node:path";
import { codexExecTemplate } from "@afw/workflow";
import { validate, formatErrors } from "@afw/schemas";
import { freshDir, resolvedWorkRoot, suiteRoot, writeJson } from "./lib/env.ts";
import { probeHarness } from "./lib/harness.ts";

const SUITE_ID = "probe-codex";

/** The result of the Codex probe (never consumed by the five gates). */
export interface CodexProbeResult {
  readonly present: boolean;
  readonly version?: string;
  readonly recordPath: string;
  readonly offGatePath: true;
}

/** Run the Codex probe and persist the capability-record fixture. */
export function probeCodex(): CodexProbeResult {
  const recordsDir = freshDir(SUITE_ID, "records");
  const harness = probeHarness("codex");

  // The shipped template is immutable; persist a validated copy as the fixture.
  const record = JSON.parse(JSON.stringify(codexExecTemplate("windows", "default"))) as ReturnType<
    typeof codexExecTemplate
  >;
  const result = validate("capability-record", record);
  if (!result.ok) {
    throw new Error(`codex-exec capability record is invalid: ${formatErrors(result.errors)}`);
  }
  const recordPath = path.join(recordsDir, "codex-exec.capability.json");
  writeJson(recordPath, record);
  writeJson(path.join(recordsDir, "codex-exec.probe-report.json"), {
    driver: "codex-exec",
    present: harness.present,
    responded: harness.responded,
    version: harness.version ?? null,
    offGatePath: true,
    note:
      "codex-exec is OFF the five-gate critical path (spec section 1.1): a missing, " +
      "unauthenticated or rate-limited Codex never fails the exit gate; this record is a " +
      "capability-record fixture only",
  });

  return {
    present: harness.present,
    ...(harness.version ? { version: harness.version } : {}),
    recordPath,
    offGatePath: true,
  };
}

/** `bun run probe:codex` entry. */
function main(): void {
  suiteRoot(SUITE_ID);
  const result = probeCodex();
  process.stdout.write(
    [
      `probe:codex — work root: ${resolvedWorkRoot()}`,
      `codex: ${result.present ? `present (${result.version ?? "version unknown"})` : "absent"}`,
      `record: ${result.recordPath}`,
      "codex-exec is OFF the five-gate critical path: this outcome never fails the exit gate",
    ].join("\n") + "\n",
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.path)) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`probe:codex failed: ${(err as Error).stack ?? String(err)}\n`);
    process.exit(1);
  }
}
