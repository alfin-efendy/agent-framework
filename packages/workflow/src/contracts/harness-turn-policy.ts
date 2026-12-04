import type { ProvisioningDeclaration } from "@afw/schemas";
import pins from "../../../../scripts/pins.json";
import type { HarnessTurnPolicy as RunnerTurnPolicy } from "../boundary/bootstrap-probe.ts";
import { harnessTurnOf } from "../boundary/route-exercise.ts";

/** The maximum per-route attempts, including retries. Read by the runner from the committed pin. */
export const HARNESS_TURN_MAXIMUM_ATTEMPTS = pins.harnessTurn.maximumAttempts;

export type { HarnessTurnPolicy } from "../boundary/bootstrap-probe.ts";

export interface HarnessTurnDetection {
  readonly denialAudit: boolean;
  readonly liveSpend: boolean;
}

/** Counts belong to this instance. The composition constructs exactly one instance per run. */
export interface RunHarnessTurnPolicy extends RunnerTurnPolicy {
  /** All turns permitted to start, including free turns and retries. */
  readonly turnsStarted: number;
  /** The starts that count against the operator's paid cap. */
  readonly paidTurnsStarted: number;
}

/** An audit-only detection supplied by an older caller provides no live spend detection. */
export function createHarnessTurnPolicy(declaration: ProvisioningDeclaration, detection: HarnessTurnDetection | boolean): RunHarnessTurnPolicy {
  const spend = "operator.live-spend-consent";
  const denialAuditAvailable = typeof detection === "boolean" ? detection : detection.denialAudit === true;
  const consented = typeof detection === "object" && detection.liveSpend === true && declaration.items.includes(spend);
  const cap = declaration.harnessTurnCap;
  let turnsStarted = 0;
  let paidTurnsStarted = 0;
  const permittedEstablishments = new WeakSet<object>();
  return {
    get turnsStarted() { return turnsStarted; },
    get paidTurnsStarted() { return paidTurnsStarted; },
    begin(descriptor) {
      const turn = harnessTurnOf(descriptor.route, descriptor.executable);
      if (!turn) return { permitted: false, prerequisite: "probe.harness-turn", reason: "the route has no registered harness turn" };
      if (!denialAuditAvailable) {
        return { permitted: false, prerequisite: "os.denial-audit", reason: "OS denial auditing is unavailable" };
      }
      if (turn.route === "opencode-free-model" && turn.harness === "opencode") {
        turnsStarted++;
        return { permitted: true };
      }
      if (!consented) return { permitted: false, prerequisite: spend, reason: "live spend consent must be declared and detected" };
      if (cap === undefined || !Number.isSafeInteger(cap) || cap < 0) {
        return { permitted: false, prerequisite: spend, reason: "no harness-turn cap declared as a nonnegative whole number" };
      }
      if (paidTurnsStarted >= cap) return { permitted: false, prerequisite: spend,
        reason: permittedEstablishments.has(descriptor) ? "harness-turn cap reached" : "harness-turn cap reached before the first attempt" };
      permittedEstablishments.add(descriptor);
      paidTurnsStarted++;
      turnsStarted++;
      return { permitted: true };
    },
  };
}
