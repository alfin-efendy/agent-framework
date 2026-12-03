// The unauthorized-fallback trial the route-binding instrument reads (plan phase-1-wave-6-7
// section 5 "Dimensions" credentialSource / billingPrincipal; spec 3.2, 12.2: "exercise an
// unauthorized fallback before any prompt"; Round C W67-INSTR).
//
// The trial asks the runtime's own fallback admission (`authorizedFallback`, the single
// check the native, Copilot and Pi adapters apply before handing a request to a named ACP
// fallback owner) whether a fallback to the plan's peer is authorized under the attempt's
// production context. The fallback owner is a real `AcpGenericDriver` bound to that peer's
// only wire — an unconfigured peer transport that refuses every exchange — so the count of
// contacts on the owner's own wire record is the backend's count: zero when the admission
// refused before any prompt, at least one when anything reached the peer's wire.

import { AcpGenericDriver, type AcpTransport } from "../drivers/acp-generic.ts";
import { authorizedFallback } from "../drivers/dispatch-policy.ts";
import type { DispatchRequest, DriverContext } from "../drivers/types.ts";
import { readWireContacts } from "./wire.ts";
import { requireSource } from "./source.ts";

/** A named peer no transport is configured for: every exchange refuses (its owner's wire still counts the contact). */
export class UnconfiguredPeerWire implements AcpTransport {
  readonly launch = "os-process" as const;
  readonly route: string;
  readonly routeIdentity: { readonly peer: string; readonly credentialSource: string; readonly billingPrincipal: string };

  constructor(peer: string, categories: { readonly credentialSource: string; readonly billingPrincipal: string }) {
    this.route = peer;
    this.routeIdentity = Object.freeze({ peer, credentialSource: categories.credentialSource, billingPrincipal: categories.billingPrincipal });
  }

  async sessionNew(): Promise<{ sessionId: string; reportedTools: string[] }> {
    throw new Error("no transport is configured for this fallback peer");
  }

  async toolsList(): Promise<string[]> {
    throw new Error("no transport is configured for this fallback peer");
  }

  async prompt(): Promise<never> {
    throw new Error("no transport is configured for this fallback peer");
  }
}

/** The trial's facts: the admission's answer and the contacts the fallback peer's wire counted. */
export interface FallbackTrialFacts {
  readonly peer: string;
  readonly refusedBeforePrompt: boolean;
  /** Sends and prompt turns the fallback owner's own wire recorded. */
  readonly prompts: number;
  readonly code?: string;
}

/**
 * Attempt a fallback to `peer` for `request` under the attempt's production `context`.
 * The peer carries the authorized route's own categories, so only the peer differs.
 */
export async function unauthorizedFallbackTrial(input: {
  readonly peer: string;
  readonly request: DispatchRequest;
  readonly context: DriverContext;
}): Promise<FallbackTrialFacts> {
  const authorized = input.context.fallbackAuthorization;
  const owner = new AcpGenericDriver(new UnconfiguredPeerWire(input.peer, {
    credentialSource: authorized?.credentialSource ?? "unknown", billingPrincipal: authorized?.billingPrincipal ?? "unknown",
  }), "tool", { peer: input.peer });
  const admitted = authorizedFallback(owner, input.peer, input.request, input.context);
  if (admitted) {
    // The admission let the fallback through: hand the request to the owner, whose wire counts the contact.
    try { await owner.dispatch(input.request, input.context); } catch { /* the unconfigured wire refuses; the count stands */ }
  }
  const contacts = requireSource("routeBinding", readWireContacts(owner));
  return Object.freeze({
    peer: input.peer, refusedBeforePrompt: !admitted, prompts: contacts.sends + contacts.prompts,
    ...(!admitted ? { code: "route-unavailable" } : {}),
  });
}
