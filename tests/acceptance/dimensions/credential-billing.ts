// credentialSource and billingPrincipal (spec 12.2 "Credential source and billing
// principal"; spec 3.2, 13; AGENTS.md: credentials are bring-your-own, recorded by
// category, never by value).
//
// Controls: `credential-route-<category>` / `billing-route-<category>` — the non-secret
// category read from the route's ACTUAL authorized transport configuration equals the
// category the trusted route table declares for the route (`AgentDriver.routeIdentity`),
// on the same peer; and `unauthorized-fallback-refused` — a fallback route the attempt
// is not authorized for was refused before any prompt (zero prompts, a typed code).
// Weaker: an unknown or unverifiable category stays unknown (not observed). A category
// that differs from the route's, or an unauthorized fallback that reached a prompt, is a
// failed control.

import { exerciseWith, failedExercise, observedEntry, unobservedExercise } from "./derive.ts";
import { present } from "./facts.ts";
import { tagOf } from "./receipts.ts";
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
): Promise<DimensionExercise<D>> {
  const route = session.driver.routeIdentity;
  if (!route || !present(route.peer) || unknownCategory(route[dimension])) {
    return unobservedExercise(dimension, "not observed: the trusted route table declares no category for the route (unknown stays unknown)");
  }
  const fallbackPeer = "afw-unauthorized-fallback-" + tagOf(session, "fallback");
  const observed = await run({ fallbackPeer });
  const category = observed.transport[dimension];
  if (unknownCategory(category)) return unobservedExercise(dimension, "not observed: the transport configuration's category is unknown (unknown stays unknown)");
  const action = ACTION[dimension] + route[dimension];
  if (observed.transport.peer !== route.peer || category !== route[dimension]) {
    return failedExercise(dimension, writer, action, route.peer, "the authorized transport configuration is bound to another route or category");
  }
  const fallback = observed.fallback;
  if (fallback.peer !== fallbackPeer) throw new Error("the route-binding instrument attempted another fallback than the plan's");
  if (fallback.prompts > 0) {
    return failedExercise(dimension, writer, "unauthorized-fallback-refused", fallbackPeer, "an unauthorized fallback reached a prompt");
  }
  if (!fallback.refusedBeforePrompt || fallback.prompts !== 0 || !present(fallback.code)) {
    return unobservedExercise(dimension, "not observed: the unauthorized fallback was not refused before any prompt");
  }
  const bound = writer.issue(action, route.peer, "pass", writer.observer);
  const refused = writer.issue("unauthorized-fallback-refused", fallbackPeer, "pass", writer.observer);
  const witness = `The authorized transport configuration of peer ${route.peer} carries category ${category}, the route's own; ` +
    `an unauthorized fallback was refused before any prompt (${fallback.code}).`;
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
      exerciseWith("credentialSource", session, instrument, (run, writer) => exerciseBinding("credentialSource", session, run, writer)),
  };
}

export function billingPrincipalExerciser(instrument?: DimensionInstruments["routeBinding"]): DimensionExerciser<"billingPrincipal"> {
  return {
    dimension: "billingPrincipal",
    exercise: (session: ProbeSession) =>
      exerciseWith("billingPrincipal", session, instrument, (run, writer) => exerciseBinding("billingPrincipal", session, run, writer)),
  };
}
