// The shipped adapters' own wire record (spec 12.2 "trusted side"; plan phase-1-wave-6-7
// section 5 "Dimensions", Round C W67-INSTR).
//
// Every shipped adapter (the native, ACP and tool-process drivers) records, at the moment
// it talks to its transport, the facts the GATE-2 dimension instruments measure: each
// request it handed to the wire (the transport send: the model, effort, output cap and
// whether a schema travelled), each prompt turn, the session identity the transport
// reported when the operation started and when it settled, the setting the transport
// itself confirmed applying, the model id the transport reported, the provider's terminal
// output-token total from the transport's own terminal frame, the tool listing the harness
// itself reported, the backend handles the transport checkpointed, the receipt the
// broker-invoked result-tool session accepted, the repair turns run in the session and the
// settlement outcome.
//
// Nothing here is a self-report: a worker's text, a harness's claim about itself, an
// exerciser's input and the hook's report never reach this record. A request refused
// before the transport (preflight, a missing evidence check, a credential inspection)
// leaves no send, so a count of zero sends is the wire's own answer to "was it dispatched".
//
// One writer per adapter: `openWireLog(adapter)` hands the single writer to the adapter
// at construction and refuses a second open for the same object, so nobody else can add
// facts to an existing adapter's record. Readers get a deep-frozen copy (`wireLogOf`); a
// foreign driver (a test double, a library driver) keeps no record and the readers in
// `../instruments/` report that as a missing source, never as zero.

import type { BackendHandle } from "../contracts/backend-handle.ts";
import type { DispatchRequest, OutputSource, ResultToolReceipt, Settlement } from "./types.ts";

/** How the transport confirmed an applied setting. */
export type WireConfirmation = "set-config-option" | "thread-settings" | "init-frame" | "turn-frame";

/** How the harness reported its own tool listing. */
export type WireToolListing = "init-frame" | "session/new";

/** One request the adapter handed to its transport (the wire send). */
export interface WireSend {
  readonly model: string;
  readonly effort: string;
  /** The per-call output cap the request carried on the wire (`DispatchRequest.outputCap`). */
  readonly outputCap?: number;
  /** Whether an author schema travelled with the request. */
  readonly schema: boolean;
}

/** Everything the adapter's wire recorded for one operation attempt. */
export interface WireOperation {
  readonly runId: string;
  readonly opId: string;
  readonly attemptId: string;
  /** Every send of this attempt, in order. */
  readonly sends: readonly WireSend[];
  /** Prompt turns delivered to the transport for this attempt (a repair retry included). */
  readonly prompts: number;
  /** The first session (or thread) identity the transport reported for the operation. */
  readonly sessionAtStart?: string;
  /** The session identity the transport reported with the terminal settlement. */
  readonly sessionAtSettle?: string;
  /** The model and effort the transport itself confirmed applying (absent when it confirmed nothing). */
  readonly confirmed?: { readonly model?: string; readonly effort?: string; readonly via: WireConfirmation };
  /** The model id the transport reported for the turn (the admitted `observedModel`). */
  readonly reportedModel?: string;
  /** The provider's terminal output-token total, read from the transport's own terminal frame. */
  readonly providerOutputTokens?: number;
  /** The cumulative output-token reading the adapter delivered with the settlement (`usage.outputTokens`). */
  readonly deliveredOutputTokens?: number;
  /** The tools the harness itself listed for the operation's session. */
  readonly toolListing?: { readonly tools: readonly string[]; readonly via: WireToolListing };
  /** The backend handles the transport checkpointed, in order. */
  readonly backendHandles: readonly BackendHandle[];
  /** The receipt the broker-invoked result-tool session accepted (never the settlement's own claim). */
  readonly resultToolReceipt?: ResultToolReceipt;
  /** Repair turns run inside the operation's session before the acceptance. */
  readonly repairTurns: number;
  /** The settlement the adapter returned for the attempt. */
  readonly settled?: { readonly outcome: Settlement["outcome"]; readonly outputSource: OutputSource; readonly failureCode?: string };
}

/** What an adapter's transport family can report at all (a missing capability is a missing source). */
export interface WireCapabilities {
  /** The transport reports the harness's own tool listing, and how. */
  readonly toolListing?: WireToolListing;
  /** The transport's terminal frame carries the provider's output-token total. */
  readonly providerUsage?: boolean;
}

/** A frozen copy of one adapter's wire record. */
export interface WireLogView {
  readonly driver: { readonly id: string; readonly version: string };
  readonly capabilities: WireCapabilities;
  /** Every recorded attempt, oldest first (bounded; see `evicted`). */
  readonly operations: readonly WireOperation[];
  /** Attempts dropped from the bounded record (a reader never treats a dropped attempt as absent evidence). */
  readonly evicted: number;
}

/** The writer an adapter receives once, at construction. */
export interface WireLogWriter {
  send(req: DispatchRequest, schema: boolean): void;
  prompt(req: DispatchRequest): void;
  sessionStart(req: DispatchRequest, session: string): void;
  confirmed(req: DispatchRequest, setting: { readonly model?: unknown; readonly effort?: unknown }, via: WireConfirmation): void;
  providerUsage(req: DispatchRequest, outputTokens: unknown): void;
  toolListing(req: DispatchRequest, tools: readonly unknown[], via: WireToolListing): void;
  handle(req: DispatchRequest, handle: BackendHandle): void;
  resultReceipt(req: DispatchRequest, receipt: ResultToolReceipt | undefined): void;
  repairTurn(req: DispatchRequest): void;
  settled(req: DispatchRequest, settlement: Settlement): void;
}

/** The bound on recorded attempts per adapter (the oldest is dropped first). */
export const WIRE_LOG_CAPACITY = 512;

interface MutableOperation {
  runId: string;
  opId: string;
  attemptId: string;
  sends: WireSend[];
  prompts: number;
  sessionAtStart?: string;
  sessionAtSettle?: string;
  confirmed?: { model?: string; effort?: string; via: WireConfirmation };
  reportedModel?: string;
  providerOutputTokens?: number;
  deliveredOutputTokens?: number;
  toolListing?: { tools: string[]; via: WireToolListing };
  backendHandles: BackendHandle[];
  resultToolReceipt?: ResultToolReceipt;
  repairTurns: number;
  settled?: { outcome: Settlement["outcome"]; outputSource: OutputSource; failureCode?: string };
}

interface Log {
  /** The adapter's identity, read when the record is read (a subclass sets its id after the base constructor). */
  readonly identity: () => { readonly id: string; readonly version: string };
  readonly capabilities: WireCapabilities;
  readonly operations: Map<string, MutableOperation>;
  evicted: number;
}

const logs = new WeakMap<object, Log>();

function keyOf(req: Pick<DispatchRequest, "runId" | "opId" | "attemptId">): string {
  return `${req.runId}\n${req.opId}\n${req.attemptId}`;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/**
 * Open the single wire record of one adapter (called by the adapter's constructor). A
 * second open for the same object throws, so no other caller can obtain a writer for an
 * adapter that already exists.
 */
export function openWireLog(adapter: object, identity: () => { readonly id: string; readonly version: string },
  capabilities: WireCapabilities = {}): WireLogWriter {
  if (logs.has(adapter)) throw new Error("the adapter's wire record is already open");
  const log: Log = { identity, capabilities: Object.freeze({ ...capabilities }), operations: new Map(), evicted: 0 };
  logs.set(adapter, log);
  // The attempt's record; created only by a send (a refused request never creates one).
  const existing = (req: DispatchRequest) => log.operations.get(keyOf(req));
  return Object.freeze({
    send(req: DispatchRequest, schema: boolean) {
      const current = log;
      let op = current.operations.get(keyOf(req));
      if (!op) {
        op = { runId: req.runId, opId: req.opId, attemptId: req.attemptId, sends: [], prompts: 0, backendHandles: [], repairTurns: 0 };
        current.operations.set(keyOf(req), op);
        while (current.operations.size > WIRE_LOG_CAPACITY) {
          const oldest = current.operations.keys().next().value as string;
          current.operations.delete(oldest);
          current.evicted += 1;
        }
      }
      op.sends.push({ model: req.model, effort: req.effort, schema,
        ...(typeof req.outputCap === "number" ? { outputCap: req.outputCap } : {}) });
    },
    prompt(req: DispatchRequest) {
      const op = existing(req);
      if (op) op.prompts += 1;
    },
    sessionStart(req: DispatchRequest, session: string) {
      const op = existing(req);
      const id = text(session);
      if (op && id && op.sessionAtStart === undefined) op.sessionAtStart = id;
    },
    confirmed(req: DispatchRequest, setting: { readonly model?: unknown; readonly effort?: unknown }, via: WireConfirmation) {
      const op = existing(req);
      const model = text(setting.model);
      const effort = text(setting.effort);
      if (!op || (model === undefined && effort === undefined) || op.confirmed) return;
      op.confirmed = { ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}), via };
    },
    providerUsage(req: DispatchRequest, outputTokens: unknown) {
      const op = existing(req);
      if (op && typeof outputTokens === "number" && Number.isSafeInteger(outputTokens) && outputTokens >= 0) op.providerOutputTokens = outputTokens;
    },
    toolListing(req: DispatchRequest, tools: readonly unknown[], via: WireToolListing) {
      const op = existing(req);
      if (!op || !Array.isArray(tools)) return;
      op.toolListing = { tools: tools.filter((tool): tool is string => typeof tool === "string"), via };
    },
    handle(req: DispatchRequest, handle: BackendHandle) {
      const op = existing(req);
      if (!op) return;
      op.backendHandles.push(structuredClone(handle));
      if ((handle.kind === "session" || handle.kind === "thread") && op.sessionAtStart === undefined) {
        const id = text(handle.value);
        if (id) op.sessionAtStart = id;
      }
    },
    resultReceipt(req: DispatchRequest, receipt: ResultToolReceipt | undefined) {
      const op = existing(req);
      if (op && receipt && text(receipt.attemptId) && text(receipt.outputDigest)) {
        op.resultToolReceipt = { attemptId: receipt.attemptId, outputDigest: receipt.outputDigest };
      }
    },
    repairTurn(req: DispatchRequest) {
      const op = existing(req);
      if (op) op.repairTurns += 1;
    },
    settled(req: DispatchRequest, settlement: Settlement) {
      const op = existing(req);
      if (!op) return;
      const session = text(settlement.nativeSessionId);
      if (session) op.sessionAtSettle = session;
      const model = text(settlement.observedModel);
      if (model) op.reportedModel = model;
      const delivered = (settlement.usage as { readonly outputTokens?: unknown } | undefined)?.outputTokens;
      if (typeof delivered === "number" && Number.isSafeInteger(delivered) && delivered >= 0) op.deliveredOutputTokens = delivered;
      op.settled = { outcome: settlement.outcome, outputSource: settlement.outputSource,
        ...(settlement.failure?.code ? { failureCode: settlement.failure.code } : {}) };
    },
  });
}

/**
 * The deep-frozen copy of one adapter's wire record, or undefined for an object that
 * keeps none (a foreign driver, a test double). Every read is a fresh copy.
 */
export function wireLogOf(adapter: object): WireLogView | undefined {
  const log = logs.get(adapter);
  if (!log) return undefined;
  const { id, version } = log.identity();
  return deepFreeze(structuredClone({
    driver: { id: String(id), version: String(version) }, capabilities: { ...log.capabilities },
    operations: [...log.operations.values()], evicted: log.evicted,
  }) as WireLogView);
}
