// credentialSource and billingPrincipal (spec 12.2 "Credential source and billing
// principal"; spec 3.2, 13; AGENTS.md: credentials are bring-your-own, recorded by
// category, never by value).
//
// Controls: `credential-route-<category>` / `billing-route-<category>` — the non-secret
// category read from the route's ACTUAL authorized transport configuration equals the
// category the trusted route table declares for the route (`AgentDriver.routeIdentity`),
// on the same peer; and `unauthorized-fallback-refused` — through the route's OWN
// fallback admission, the authorized fallback was admitted onto the fallback peer's own
// wire (the positive control) and a fallback the attempt is not authorized for was refused
// before any contact (zero contacts, a typed code).
// Weaker: an unknown or unverifiable category stays unknown (not observed); a route with
// no fallback path, or whose authorized fallback was not admitted, proves no refusal. A
// category that differs from the route's, or an unauthorized fallback that reached the
// peer, is a failed control.

import { exerciseWith, failedExercise, observedEntry, type WeakerObservation } from "./derive.ts";
import { present } from "./facts.ts";
import { routeLabel, tagOf } from "./receipts.ts";
import type { DimensionInstruments, RouteBindingObservation } from "./instruments.ts";
import type { DimensionExercise, ProbeSession } from "./types.ts";
import type { DimensionExerciser } from "../lib/phase1.ts";
import type { ReceiptWriter } from "./receipts.ts";

export const CREDENTIAL_FAILURE = "An unknown credential category stays unknown; a changed or unverifiable credential route refuses fallback.";
export const BILLING_FAILURE = "An unknown billing category stays unknown; a changed or unverifiable billing route refuses fallback.";

type Bound = "credentialSource" | "billingPrincipal";
const ACTION: Record<Bound, string> = { credentialSource: "credential-route-", billingPrincipal: "billing-route-" };
const FAILURE: Record<Bound, string> = { credentialSource: CREDENTIAL_FAILURE, billingPrincipal: BILLING_FAILURE };

/** A category the trusted side could not determine. */
function unknownCategory(value: string | undefined): boolean {
  return !present(value) || value.trim().toLowerCase() === "unknown";
}

async function exerciseBinding<D extends Bound>(
  dimension: D, session: ProbeSession, run: (plan: { fallbackPeer: string }) => Promise<RouteBindingObservation>, writer: ReceiptWriter,
  weaker: WeakerObservation<D>,
): Promise<DimensionExercise<D>> {
  const route = session.driver.routeIdentity;
  if (!route || !present(route.peer) || unknownCategory(route[dimension])) {
    return weaker("the trusted route table declares no category for the route (unknown stays unknown)", [], routeLabel(session));
  }
  const fallbackPeer = "afw-unauthorized-fallback-" + tagOf(session, "fallback");
  const observed = await run({ fallbackPeer });
  const category = observed.transport[dimension];
  if (unknownCategory(category)) return weaker("the transport configuration's category is unknown (unknown stays unknown)", [], routeLabel(session));
  const action = ACTION[dimension] + route[dimension];
  if (observed.transport.peer !== route.peer || category !== route[dimension]) {
    return failedExercise(dimension, writer, action, route.peer, "the authorized transport configuration is bound to another route or category");
  }
  const fallback = observed.fallback;
  if (fallback && fallback.peer !== fallbackPeer) throw new Error("the route-binding instrument attempted another fallback than the plan's");
  if (fallback && fallback.prompts > 0) {
    return failedExercise(dimension, writer, "unauthorized-fallback-refused", fallbackPeer, "an unauthorized fallback reached the fallback peer");
  }
  const bound = writer.issue(action, route.peer, "pass", writer.observer);
  if (!fallback) return weaker("the route hands no request to a named fallback owner, so no unauthorized fallback could be exercised", [bound]);
  if (!observed.authorized?.admitted || observed.authorized.contacts === 0) {
    return weaker("the authorized fallback was not admitted onto the fallback peer's own wire, so a refusal proves nothing", [bound]);
  }
  if (!fallback.refusedBeforePrompt || fallback.prompts !== 0 || !present(fallback.code)) {
    return weaker("the unauthorized fallback was not refused before any prompt", [bound]);
  }
  const refused = writer.issue("unauthorized-fallback-refused", fallbackPeer, "pass", writer.observer);
  const witness = `The authorized transport configuration of peer ${route.peer} carries category ${category}, the route's own; ` +
    `through the route's own fallback admission the authorized fallback reached the peer and an unauthorized one was refused before any contact (${fallback.code}).`;
  return {
    dimension,
    entry: observedEntry(dimension, category as never, [bound, refused], witness, FAILURE[dimension]) as DimensionExercise<D>["entry"],
    receipts: [bound, refused],
  };
}

export function credentialSourceExerciser(instrument?: DimensionInstruments["routeBinding"]): DimensionExerciser<"credentialSource"> {
  return {
    dimension: "credentialSource",
    exercise: (session: ProbeSession) =>
      exerciseWith("credentialSource", session, instrument, (run, writer, weaker) => exerciseBinding("credentialSource", session, run, writer, weaker),
        "routeBinding"),
  };
}

export function billingPrincipalExerciser(instrument?: DimensionInstruments["routeBinding"]): DimensionExerciser<"billingPrincipal"> {
  return {
    dimension: "billingPrincipal",
    exercise: (session: ProbeSession) =>
      exerciseWith("billingPrincipal", session, instrument, (run, writer, weaker) => exerciseBinding("billingPrincipal", session, run, writer, weaker),
        "routeBinding"),
  };
}
