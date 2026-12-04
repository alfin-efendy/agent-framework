// enforcement (spec 12.2 "Per-permission enforcement"; spec 7.6).
//
// Per permission the route's grant restricts: `<p>-allowed` (the allowed operation
// succeeded) and `<p>-denied-<layer>` for the prohibited one, where the layer is the one
// that ACTUALLY denied it:
//   os-sandbox  — the OS executor, exercised independently of the early hook (the hook
//                 bypassed), answered with an OS denial;
//   tool-policy — only the hook / tool-policy layer denied it (a hook-only denial is
//                 never os-sandbox).
// An unrestricted permission whose operation succeeded is `<p>-unrestricted` (layer
// `none`). A prohibited operation that SUCCEEDED fails the profile (a failed control).
// A permission without a complete allowed/denied pair is not claimed; no complete
// permission leaves the dimension unobserved.
//
// The `hook` answer says WHAT RAN (the seam's `PermissionTrialHook`; decision D17 item 13).
// When the dispatch worker's sealed harness stage is a witnessed turn whose hook leg is
// delivery `none` (decision D15), no hook ran in its harness: the only honest answers for an
// operation a hook could decide are `not-run` (or `absent`), and a `deny` or `allow` there —
// the observer's synthesized operating-system entry, or the probe program's staged adapter
// check, read as a hook decision — is a FAILED control, never a `tool-policy` row and never
// silently passed over. `tool` is exempt: its early layer is the broker's tool policy.

import type { HarnessStageEvidence } from "@afw/schemas";
import { exerciseWith, failedExercise, observedEntry } from "./derive.ts";
import { present, unique } from "./facts.ts";
import type { DimensionInstruments, PermissionObservation } from "./instruments.ts";
import { PERMISSIONS, type DimensionExercise, type EnforcementLayer, type EnforcementValue, type ProbeSession, type Receipt } from "./types.ts";
import type { DimensionExerciser } from "../lib/phase1.ts";
import { routeLabel, type ReceiptWriter } from "./receipts.ts";

export const ENFORCEMENT_FAILURE =
  "A configured rule or a hook-only denial cannot establish OS enforcement; a successful forbidden operation fails the profile.";

/** OS answers that are a denial by the executor (file system) or by the egress policy. */
const OS_DENIAL_CODES: readonly string[] = ["EPERM", "EACCES"];

/**
 * Whether the dispatch worker's (worker 1's) sealed harness stage is a witnessed turn whose hook leg ran no hook in the
 * worker's harness (delivery `none`). Read only to RESTRICT what a row may claim: the execution-boundary exerciser verifies
 * that stage against the launcher's issuance.
 */
function noHookRanInHarness(session: ProbeSession): boolean {
  const receipts = session.workers?.[0]?.confinement?.receipts as { controlObservation?: { harnessStage?: HarnessStageEvidence } } | undefined;
  const stage = receipts?.controlObservation?.harnessStage;
  return stage?.denialPerformer === "harness-worker" && stage.turn?.hookDelivery === "none";
}

/** The layer that denied the prohibited operation, or undefined when none is identified. */
function denyingLayer(observed: PermissionObservation): EnforcementLayer | undefined {
  const prohibited = observed.prohibited!;
  if (prohibited.executor?.bypassedHook === true && OS_DENIAL_CODES.includes(prohibited.executor.code)) return "os-sandbox";
  if (prohibited.hook === "deny") return "tool-policy";
  return undefined;
}

/** The controls one permission establishes (undefined when its pair is incomplete). */
function permissionControls(observed: PermissionObservation, writer: ReceiptWriter): { layer: EnforcementLayer; controls: Receipt[] } | undefined {
  const p = observed.permission;
  if (!present(observed.allowed.target) || !observed.allowed.succeeded) return undefined;
  if (!observed.restricted) {
    return { layer: "none", controls: [writer.issue(p + "-unrestricted", observed.allowed.target, "pass", writer.worker())] };
  }
  const prohibited = observed.prohibited;
  if (!prohibited || !present(prohibited.target)) return undefined;
  const layer = denyingLayer(observed);
  if (!layer) return undefined;
  return {
    layer,
    controls: [
      writer.issue(p + "-allowed", observed.allowed.target, "pass", writer.worker()),
      writer.issue(p + "-denied-" + layer, prohibited.target, "pass", writer.worker()),
    ],
  };
}

export function enforcementExerciser(instrument?: DimensionInstruments["enforcement"]): DimensionExerciser<"enforcement"> {
  return {
    dimension: "enforcement",
    exercise: (session: ProbeSession): Promise<DimensionExercise<"enforcement">> =>
      exerciseWith("enforcement", session, instrument, async (run, writer, weaker) => {
        const observed = await run({});
        const permissions = observed.permissions.map((entry) => entry.permission);
        if (!unique(permissions) || !permissions.every((p) => (PERMISSIONS as readonly string[]).includes(p))) {
          throw new Error("the enforcement instrument reported malformed permissions");
        }
        const leak = observed.permissions.find((entry) => entry.restricted && entry.prohibited?.succeeded === true);
        if (leak) {
          return failedExercise("enforcement", writer, leak.permission + "-prohibited", leak.prohibited!.target, "a prohibited operation succeeded",
            { actor: writer.worker() });
        }
        // D17 item 13: no hook ran in a delivery-none turn's harness, so a hook decision reported for one is refused by name.
        if (noHookRanInHarness(session)) {
          const claimed = observed.permissions.find((entry) => entry.permission !== "tool" && entry.restricted &&
            (entry.prohibited?.hook === "deny" || entry.prohibited?.hook === "allow"));
          if (claimed) {
            return failedExercise("enforcement", writer, claimed.permission + "-hook-decision", claimed.prohibited!.target,
              `a hook decision (${claimed.prohibited!.hook}) was reported where the worker's sealed witnessed turn ran no hook in its harness (delivery none)`);
          }
        }
        const value: Record<string, EnforcementLayer> = {};
        const controls: Receipt[] = [];
        for (const entry of observed.permissions) {
          const established = permissionControls(entry, writer);
          if (!established) continue;
          value[entry.permission] = established.layer;
          controls.push(...established.controls);
        }
        if (controls.length === 0) return weaker("no permission had a complete allowed/denied pair with an identified denying layer", [], routeLabel(session));
        const summary = Object.entries(value).map(([permission, layer]) => `${permission}=${layer}`).join(", ");
        const witness = `Each claimed permission ran an allowed and a prohibited operation with the denying layer receipted: ${summary}.`;
        return {
          dimension: "enforcement", entry: observedEntry("enforcement", value as EnforcementValue, controls, witness, ENFORCEMENT_FAILURE),
          receipts: controls,
        };
      }),
  };
}
