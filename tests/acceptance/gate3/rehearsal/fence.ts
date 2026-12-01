// The REHEARSAL's offline writer fence (a test double; the reason a rehearsal never counts).
//
// The real commit service captures a writer's checkout only after an independent
// witness proves the writer process can no longer write it (`observeIssuedFence`, spec
// 7.3 step 2). Only the OS launcher can issue such a witness, and the designated
// runner's launcher is unprovisioned offline. The rehearsal therefore registers its own
// deterministic witness ("the recording writer returned, so it has exited") and accepts
// it through a `bun:test` spy on `observeIssuedFence` that applies ONLY to sources this
// module created; every other source falls through to the genuine launcher check. The
// real legs never use this module: their witness is the launcher's own fence source.

import { spyOn } from "bun:test";
import { createHash } from "node:crypto";
import type { OperationAssignment, WriterFenceSource } from "@afw/workflow";
import * as launcher from "../../../../packages/workflow/src/boundary/os-launcher.ts";

const rehearsalSources = new WeakSet<WriterFenceSource>();
let installed = false;
const genuine = launcher.observeIssuedFence;

const digest = (value: unknown): string => "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");

function install(): void {
  if (installed) return;
  installed = true;
  spyOn(launcher, "observeIssuedFence").mockImplementation(async (source, assignment, checkout, grant) => {
    if (!source || !rehearsalSources.has(source)) return genuine(source, assignment, checkout, grant);
    const witness = await source.observe(assignment);
    return witness ? { ...witness, bindingDigest: digest(assignment) } : undefined;
  });
}

/** The rehearsal's offline fence source: the recording writer's attempt is reported terminated. */
export function rehearsalFence(): WriterFenceSource {
  install();
  const source: WriterFenceSource = {
    observe: (assignment: OperationAssignment) => ({
      runId: assignment.runId, opId: assignment.opId, attemptId: assignment.attemptId,
      observation: "terminated" as const, evidenceDigest: digest(["gate3-rehearsal-exit", assignment.attemptId]),
    }),
  };
  rehearsalSources.add(source);
  return source;
}
