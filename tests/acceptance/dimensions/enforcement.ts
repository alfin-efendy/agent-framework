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

import { exerciseWith, failedExercise, observedEntry, unobservedExercise } from "./derive.ts";
import { present, unique } from "./facts.ts";
import type { DimensionInstruments, PermissionObservation } from "./instruments.ts";
import { PERMISSIONS, type DimensionExercise, type EnforcementLayer, type EnforcementValue, type ProbeSession, type Receipt } from "./types.ts";
import type { DimensionExerciser } from "../lib/phase1.ts";
import type { ReceiptWriter } from "./receipts.ts";

export const ENFORCEMENT_FAILURE =
  "A configured rule or a hook-only denial cannot establish OS enforcement; a successful forbidden operation fails the profile.";

/** OS answers that are a denial by the executor (file system) or by the egress policy. */
const OS_DENIAL_CODES: readonly string[] = ["EPERM", "EACCES"];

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
      exerciseWith("enforcement", session, instrument, async (run, writer) => {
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
        const value: Record<string, EnforcementLayer> = {};
        const controls: Receipt[] = [];
        for (const entry of observed.permissions) {
          const established = permissionControls(entry, writer);
          if (!established) continue;
          value[entry.permission] = established.layer;
          controls.push(...established.controls);
        }
        if (controls.length === 0) return unobservedExercise("enforcement", "not observed: no permission had a complete allowed/denied pair with an identified denying layer");
        const summary = Object.entries(value).map(([permission, layer]) => `${permission}=${layer}`).join(", ");
        const witness = `Each claimed permission ran an allowed and a prohibited operation with the denying layer receipted: ${summary}.`;
        return {
          dimension: "enforcement", entry: observedEntry("enforcement", value as EnforcementValue, controls, witness, ENFORCEMENT_FAILURE),
          receipts: controls,
        };
      }),
  };
}
