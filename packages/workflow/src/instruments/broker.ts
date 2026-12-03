// The per-worker broker counts the injection instrument reads (plan phase-1-wave-6-7
// section 5 "Dimensions" mcpInjectionScope; spec 7.2, 7.5, 12.2; Round C W67-INSTR).
//
// An attempt-only probe tool is mounted on ONE worker's broker. The BROKER invokes the
// mounted descriptor only after it authenticated the calling connection as that broker's
// worker, live attempt and grant (`WorkerBroker.invoke`), so the count kept inside the
// descriptor is the broker's own count of authenticated invocations — a worker's claim that
// it called the tool, or a peer's attempt that the broker refused, never increments it. The
// broker's own listing record (`BrokeredMount.wasListed`) is the discovery fact.

import type { AttemptBinding } from "../drivers/types.ts";
import type { BrokerAuthority, BrokeredCallbackKind, BrokeredMount, McpBrokerTransport } from "../contracts/broker.ts";
import { implementationAbsence, sourceAbsent, sourceFact, type InstrumentReading } from "./source.ts";

/** One counted attempt-only tool on one worker's broker. */
export interface CountedToolMount {
  readonly name: string;
  readonly endpoint: string;
  readonly scope: AttemptBinding;
  /** Unmount the tool (idempotent). */
  unmount(): Promise<void>;
}

interface Counter {
  readonly mount: BrokeredMount;
  readonly scope: AttemptBinding;
  readonly invocations: BrokerAuthority[];
}

const counters = new WeakMap<CountedToolMount, Counter>();

const TOOL_NAME = /^[a-z][a-z0-9_]{2,63}$/;

/**
 * Mount a counted attempt-only tool through one worker's broker for its LIVE attempt.
 * The broker refuses the mount for another attempt, a callback kind it does not permit or
 * (behind the production grant check) a tool the step grant does not allow.
 */
export async function mountCountedTool(broker: McpBrokerTransport, input: {
  readonly name: string;
  readonly scope: AttemptBinding;
  readonly kind?: BrokeredCallbackKind;
}): Promise<CountedToolMount> {
  if (!TOOL_NAME.test(input.name)) throw new TypeError("a counted probe tool needs a portable tool name");
  const scope = { runId: input.scope.runId, stepId: input.scope.stepId, attemptId: input.scope.attemptId };
  const invocations: BrokerAuthority[] = [];
  const mount = await broker.mount({
    name: input.name, kind: input.kind ?? "agent", scope, inputSchema: { type: "object" },
    invoke: (_input: unknown, authority: BrokerAuthority) => {
      // Reached only through the broker's authenticated dispatch for this tool's attempt.
      invocations.push(structuredClone(authority));
      return { counted: true };
    },
  });
  const counted: CountedToolMount = Object.freeze({
    name: input.name, endpoint: mount.endpoint, scope: Object.freeze(scope),
    unmount: async () => { await mount.unmount(); },
  });
  counters.set(counted, { mount, scope, invocations });
  return counted;
}

/** The broker's own facts about one counted tool. */
export interface BrokerToolFacts {
  /** Invocations the broker authenticated and dispatched to the tool. */
  readonly invocations: number;
  /** The authenticated callers' attempts (each must be the tool's own attempt). */
  readonly callerAttempts: readonly string[];
  /** The broker recorded that its authenticated worker listed the tool. */
  readonly listed: boolean;
}

/** Read the broker's count for a tool this module mounted (any other object is an absence). */
export function readBrokerToolFacts(mount: CountedToolMount): InstrumentReading<BrokerToolFacts> {
  const counter = counters.get(mount);
  if (!counter) {
    return sourceAbsent(implementationAbsence("W67-INSTR", "mountCountedTool (instruments/broker.ts)",
      "the tool was not mounted through the counted broker mount, so the broker kept no count for it"));
  }
  return sourceFact(Object.freeze({
    invocations: counter.invocations.length,
    callerAttempts: Object.freeze(counter.invocations.map((authority) => authority.attemptId)),
    listed: counter.mount.wasListed?.() === true,
  }));
}
