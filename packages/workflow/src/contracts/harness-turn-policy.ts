import type { ProvisioningDeclaration } from "@afw/schemas";
import type { HarnessTurnPolicy } from "../boundary/bootstrap-probe.ts";
import { harnessTurnOf } from "../boundary/route-exercise.ts";

export type { HarnessTurnPolicy } from "../boundary/bootstrap-probe.ts";

/** Create one policy per run. The audit flag is from native detection. */
export function createHarnessTurnPolicy(declaration: ProvisioningDeclaration, denialAuditAvailable: boolean): HarnessTurnPolicy {
  const spend = "operator.live-spend-consent";
  const consented = declaration.items.includes(spend);
  const cap = declaration.harnessTurnCap;
  let paidTurnsStarted = 0;
  return {
    begin(descriptor) {
      if (!denialAuditAvailable) {
        return { permitted: false, prerequisite: "os.denial-audit", reason: "OS denial auditing is unavailable" };
      }
      const turn = harnessTurnOf(descriptor.route, descriptor.executable);
      if (turn?.route === "opencode-free-model" && turn.harness === "opencode") return { permitted: true };
      if (!consented) return { permitted: false, prerequisite: spend, reason: "no live spend consent declared" };
      if (cap === undefined || !Number.isSafeInteger(cap) || cap < 0) {
        return { permitted: false, prerequisite: spend, reason: "no harness-turn cap declared as a nonnegative whole number" };
      }
      if (paidTurnsStarted >= cap) return { permitted: false, prerequisite: spend, reason: "harness-turn cap reached" };
      paidTurnsStarted++;
      return { permitted: true };
    },
  };
}
