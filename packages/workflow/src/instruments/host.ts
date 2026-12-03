// The host integrations the host-facing dimension instruments read (plan phase-1-wave-6-7
// section 5 "Dimensions", section 1.1 item 9 M6; spec 6.2, 6.3, 9.3, 9.4, 12.2, 14; Round C
// W67-INSTR).
//
// `hostTurnFeed`, `interaction` and `hostChat` measure a HOST's channel: a turn-attested
// usage feed, an authenticated question round trip, a card with the receiving host's
// authenticated delivery receipt. The trusted source is the composition's registry of host
// integrations (keyed by host — the route's harness — and channel kind). A registered
// integration performs the round trip and reports what the HOST's channel returned; the
// registry itself answers whether a channel exists:
//   - a registry with no integration for the host and kind is the definite fact "the host
//     exposes no such channel" (the exercisers record the explicit `*-unavailable` value,
//     plan section 5: "otherwise observed false");
//   - NO registry at all is a missing implementation of the composition (the instrument
//     cannot tell "no channel" from "nobody looked"), never a definite "no channel".
// The registry is frozen once composed: nothing registers a channel after the instruments
// are built, and nothing a worker or harness says can add one.

import { implementationAbsence, sourceAbsent, sourceFact, type InstrumentReading } from "./source.ts";

/** The host channel kinds the instruments measure. */
export type HostChannelKind = "usage-feed" | "interaction" | "chat";

/** One authenticated usage reading the host's feed delivered. */
export interface HostFeedFact {
  readonly sourceId: string;
  readonly kind: "host" | "worker";
  readonly turnId: string;
  readonly reading: number;
}

/** What a host's turn-attested usage feed delivered for one probe turn (the admission owner reconciled it). */
export interface HostTurnFeedFacts {
  readonly turnAtStart?: string;
  readonly turnAtEnd?: string;
  readonly readings: readonly HostFeedFact[];
  readonly missing?: { readonly sourceId: string; readonly faulted: boolean; readonly recovered: boolean };
  readonly ledger: Readonly<Record<string, number>>;
}

/** What a host's interaction channel returned for one pending question. */
export interface HostInteractionFacts {
  readonly asked?: { readonly questionId: string; readonly operationId: string; readonly question: string };
  readonly delivered?: { readonly questionId: string };
  readonly answer?: { readonly questionId: string; readonly authenticated: boolean; readonly resumedOperationId: string; readonly consumed: number };
}

/** What a host's chat channel returned for one emitted card. */
export interface HostChatFacts {
  readonly emitted?: { readonly cardId: string; readonly tag: string };
  readonly hostReceipt?: { readonly cardId: string; readonly authenticated: boolean };
}

/** The probe context a host integration runs its round trip in (portable labels only). */
export interface HostProbeContext {
  readonly host: string;
  readonly route: string;
  readonly challenge: string;
}

/** A host's turn-attested usage feed. */
export interface HostUsageFeedIntegration {
  readonly kind: "usage-feed";
  readonly host: string;
  exerciseTurn(probe: HostProbeContext): Promise<HostTurnFeedFacts>;
}

/** A host's authenticated interaction channel. */
export interface HostInteractionIntegration {
  readonly kind: "interaction";
  readonly host: string;
  roundTrip(probe: HostProbeContext & { readonly question: string }): Promise<HostInteractionFacts>;
}

/** A host's chat posting channel with delivery receipts. */
export interface HostChatIntegration {
  readonly kind: "chat";
  readonly host: string;
  post(probe: HostProbeContext & { readonly cardTag: string }): Promise<HostChatFacts>;
}

/** Any host integration. */
export type HostIntegration = HostUsageFeedIntegration | HostInteractionIntegration | HostChatIntegration;

type IntegrationOf<K extends HostChannelKind> = Extract<HostIntegration, { readonly kind: K }>;

const HOST_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * The composition's registry of host integrations. Integrations are registered while the
 * composition is built, then the registry is frozen (`freeze()`); a lookup before it is
 * frozen, a duplicate registration, or a registration after it is frozen throws.
 */
export class HostIntegrationRegistry {
  readonly #entries = new Map<string, HostIntegration>();
  #frozen = false;

  register(integration: HostIntegration): this {
    if (this.#frozen) throw new Error("the host integration registry is frozen");
    if (!integration || !["usage-feed", "interaction", "chat"].includes(integration.kind) || !HOST_PATTERN.test(String(integration.host))) {
      throw new TypeError("a host integration names its channel kind and a portable host id");
    }
    const key = `${integration.host}\n${integration.kind}`;
    if (this.#entries.has(key)) throw new Error(`a ${integration.kind} integration is already registered for host ${integration.host}`);
    this.#entries.set(key, integration);
    return this;
  }

  /** Freeze the registry (the composition calls this once, before the instruments run). */
  freeze(): this {
    this.#frozen = true;
    return this;
  }

  get frozen(): boolean {
    return this.#frozen;
  }

  /** The integration of one host and channel kind, or undefined when none is registered (a frozen registry only). */
  lookup<K extends HostChannelKind>(host: string, kind: K): IntegrationOf<K> | undefined {
    if (!this.#frozen) throw new Error("the host integration registry is read only after the composition froze it");
    return this.#entries.get(`${host}\n${kind}`) as IntegrationOf<K> | undefined;
  }
}

/**
 * The host channel the instrument may use: the registered integration, or `undefined`
 * (the definite fact that the host exposes no such channel). No registry, or one the
 * composition never froze, is a missing implementation of the composition.
 */
export function readHostChannel<K extends HostChannelKind>(registry: HostIntegrationRegistry | undefined, host: string, kind: K):
    InstrumentReading<IntegrationOf<K> | undefined> {
  if (!registry) {
    return sourceAbsent(implementationAbsence("W67-INT", "the composition's HostIntegrationRegistry (instruments/host.ts)",
      `no host integration registry is composed, so the ${kind} channel of host ${host} cannot be looked up`));
  }
  if (!registry.frozen) {
    return sourceAbsent(implementationAbsence("W67-INT", "the composition's HostIntegrationRegistry (instruments/host.ts)",
      "the host integration registry was never frozen by the composition"));
  }
  return sourceFact(registry.lookup(host, kind));
}
