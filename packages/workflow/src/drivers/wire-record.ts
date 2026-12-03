// The shipped adapters' own wire record (spec 12.2 "trusted side"; plan phase-1-wave-6-7
// section 5 "Dimensions", Round C W67-INSTR).
//
// Every shipped adapter (the native, ACP and tool-process drivers) records, at the moment
// it talks to its transport, the facts the GATE-2 dimension instruments measure:
//   - each SEND, at its serialization boundary (the payload the transport handed to the
//     wire): the model and effort, whether an author schema left (and its digest) and
//     the per-call output cap read from the SERIALIZED payload — never the request's
//     intent;
//   - each PROMPT turn, where the prompt-bearing payload left (an app-server `turn/start`,
//     an ACP `session/prompt`, an HTTP message, a one-shot child's input);
//   - the adapter's own typed REFUSALS of an attempt before any prompt (its preflight in
//     the dispatch path, a setting the transport would not confirm);
//   - the session identity at start and settlement, the setting the transport confirmed,
//     the model it reported, the provider's output-token total from a VALID terminal, the
//     tool listing the harness reported, the backend handles (snapshotted before any
//     callback sees them), the broker-accepted result-tool receipt, the repair turns, the
//     settlement (with the digest of the accepted value) and the cumulative output-token
//     readings the adapter delivered;
//   - whether the attempt's transport connection closed, and every recovery LOOKUP the
//     adapter answered for the attempt (the handles presented, the answer, whether the
//     transport opened a fresh connection for it and the session it reported there);
//   - for a route that hands requests to a named fallback owner, each fallback admission
//     decision, with the contacts the owner's own wire counted.
//
// Nothing here is a self-report: a worker's text, a harness's claim about itself, an
// exerciser's input, a dispatcher's settlement and the hook's report never reach this
// record.
//
// One writer per adapter, and only for a shipped adapter: `openWireLog` needs a wire
// authority, and each authority is claimed exactly once by the shipped adapter module of
// its family (`claimWireAuthority`), which keeps it module-private. Another module can
// neither open a record for an object of its own nor a second record for an adapter.
// Readers get a deep-frozen copy (`wireLogOf`); a foreign driver (a test double, a library
// driver) keeps no record and the readers in `../instruments/` report that as a missing
// source, never as zero.

import { createHash } from "node:crypto";
import { canonicalJson } from "@afw/schemas";
import type { BackendHandle, OperationBinding, OperationLookupResult } from "../contracts/backend-handle.ts";
import type { DispatchRequest, OutputSource, ResultToolReceipt, Settlement } from "./types.ts";

/** How the transport confirmed an applied setting. */
export type WireConfirmation = "set-config-option" | "thread-settings" | "init-frame" | "turn-frame";

/** How the harness reported its own tool listing. */
export type WireToolListing = "init-frame" | "session/new";

/** The sha-256 (hex) over the canonical JSON of a value: the digest the record keeps of schemas, values and lookup results. */
export function wireDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value === undefined ? null : value)).digest("hex");
}

/** What one send carried, read by the adapter from the payload it serialized. */
export interface WireDelivered {
  /** The author schema the payload carried (absent: none left). */
  readonly schema?: unknown;
  /** The per-call output cap the SERIALIZED payload carried (absent: none). */
  readonly outputCap?: number;
}

/** One request payload the adapter handed to its transport (the wire send). */
export interface WireSend {
  readonly model: string;
  readonly effort: string;
  /** Whether an author schema left with this payload. */
  readonly schema: boolean;
  /** The digest of the author schema that left (`wireDigest`). */
  readonly schemaDigest?: string;
  /** The per-call output cap read from the serialized payload (absent: the payload carried none). */
  readonly outputCap?: number;
}

/** The adapter's own typed refusal of an attempt before any prompt. */
export interface WireRefusal {
  readonly code: string;
  readonly model: string;
  readonly effort: string;
  /** `preflight`: before any transport contact; `before-prompt`: after the session opened, before any prompt. */
  readonly stage: "preflight" | "before-prompt";
}

/** One recovery lookup the adapter answered for an attempt. */
export interface WireLookup {
  /** The backend handles the lookup presented (snapshotted). */
  readonly presented: readonly BackendHandle[];
  readonly status: OperationLookupResult["status"];
  readonly acceptanceId?: string;
  readonly state?: "pending" | "settled";
  /** The digest of the result the lookup recovered (absent: it recovered none). */
  readonly resultDigest?: string;
  /** The transport answered on a connection it opened for the lookup (never the dispatch's). */
  readonly freshConnection: boolean;
  /** The session identity the fresh connection's transport reported (absent: it reported none). */
  readonly reattachedSession?: string;
  /** The attempt had settled and its transport connection had closed before the lookup. */
  readonly afterClose: boolean;
}

/** A transport's answer to a lookup, with what the transport measured about its own connection. */
export type TransportLookupResult = OperationLookupResult & {
  readonly freshConnection?: boolean;
  readonly reattachedSession?: string;
};

/** Everything the adapter's wire recorded for one operation attempt. */
export interface WireOperation {
  readonly runId: string;
  readonly opId: string;
  readonly attemptId: string;
  /** Every send of this attempt, in order. */
  readonly sends: readonly WireSend[];
  /** Prompt turns delivered to the transport for this attempt (a repair retry included). */
  readonly prompts: number;
  /** The adapter's own typed refusals of this attempt before any prompt. */
  readonly refusals: readonly WireRefusal[];
  /** The first session (or thread) identity the transport reported for the operation. */
  readonly sessionAtStart?: string;
  /** The session identity the transport reported with the terminal settlement. */
  readonly sessionAtSettle?: string;
  /** The model and effort the transport itself confirmed applying (absent when it confirmed nothing). */
  readonly confirmed?: { readonly model?: string; readonly effort?: string; readonly via: WireConfirmation };
  /** The model id the transport reported for the turn (the admitted `observedModel`). */
  readonly reportedModel?: string;
  /** The provider's output-token total from the transport's own VALID terminal frame. */
  readonly providerOutputTokens?: number;
  /** Every cumulative output-token reading the adapter delivered for the attempt (`usage.outputTokens`), in order. */
  readonly usageReadings: readonly number[];
  /** The tools the harness itself listed (absent: it reported no listing; an empty list is an explicit empty listing). */
  readonly toolListing?: { readonly tools: readonly string[]; readonly via: WireToolListing };
  /** The backend handles the transport checkpointed, in order (snapshots taken before any callback). */
  readonly backendHandles: readonly BackendHandle[];
  /** The receipt the broker-invoked result-tool session accepted (never the settlement's own claim). */
  readonly resultToolReceipt?: ResultToolReceipt;
  /** Repair turns run inside the operation's session before the acceptance. */
  readonly repairTurns: number;
  /** The attempt's transport connection closed (the child exited, the session was closed). */
  readonly closed: boolean;
  /** Every recovery lookup the adapter answered for the attempt, in order. */
  readonly lookups: readonly WireLookup[];
  /** The settlement the adapter returned for the attempt, with the digest of the value it accepted. */
  readonly settled?: {
    readonly outcome: Settlement["outcome"]; readonly outputSource: OutputSource; readonly failureCode?: string; readonly acceptedDigest?: string;
  };
}

/** One fallback admission decision of a route that hands requests to a named fallback owner. */
export interface WireFallbackDecision {
  readonly runId: string;
  readonly opId: string;
  readonly attemptId: string;
  /** The peer the route's fallback owner is bound to. */
  readonly expectedPeer: string;
  /** The peer the dispatch context's authorization named (absent: none). */
  readonly authorizedPeer?: string;
  readonly admitted: boolean;
  readonly code?: string;
  /** The sends and prompts the fallback owner's OWN wire recorded for the attempt (absent: its bounded record dropped attempts). */
  readonly ownerContacts?: { readonly sends: number; readonly prompts: number };
}

/** What an adapter's transport family can report at all (a missing capability is a missing source). */
export interface WireCapabilities {
  /** The selected transport (`acp-stdio`, a named route, or `<driver> <mode>` for a native wire). */
  readonly transport: string;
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
  /** The route's named fallback owner and its admission decisions (absent: the route has no fallback path). */
  readonly fallback?: { readonly peer: string; readonly decisions: readonly WireFallbackDecision[] };
}

/** The writer an adapter receives once, at construction. */
export interface WireLogWriter {
  send(req: DispatchRequest, delivered: WireDelivered): void;
  prompt(req: DispatchRequest): void;
  refused(req: DispatchRequest, code: string, stage: WireRefusal["stage"]): void;
  sessionStart(req: DispatchRequest, session: string): void;
  confirmed(req: DispatchRequest, setting: { readonly model?: unknown; readonly effort?: unknown }, via: WireConfirmation): void;
  /** Record the provider's total of a terminal frame the adapter ACCEPTED as the attempt's valid terminal. */
  providerUsage(req: DispatchRequest, outputTokens: unknown): void;
  toolListing(req: DispatchRequest, tools: readonly unknown[], via: WireToolListing): void;
  /** Record a handle snapshot (take it with `snapshotHandle` BEFORE any callback sees the handle). */
  handle(req: DispatchRequest, handle: BackendHandle): void;
  resultReceipt(req: DispatchRequest, receipt: ResultToolReceipt | undefined): void;
  repairTurn(req: DispatchRequest): void;
  closed(req: DispatchRequest): void;
  lookup(binding: OperationBinding, presented: readonly BackendHandle[], result: TransportLookupResult): void;
  /** Bind the route's named fallback owner (another shipped adapter) once. */
  linkFallbackOwner(owner: object, peer: string): void;
  fallback(req: DispatchRequest, decision: { readonly authorizedPeer?: string | undefined; readonly admitted: boolean; readonly code?: string | undefined }): void;
  settled(req: DispatchRequest, settlement: Settlement): void;
}

/** The bound on recorded attempts per adapter (the oldest is dropped first). */
export const WIRE_LOG_CAPACITY = 512;

/** A shipped adapter family (one wire authority each). */
export type WireFamily = "native" | "acp" | "pi-rpc" | "copilot";

/** The capability a shipped adapter module holds to open its adapters' wire records. */
export interface WireAuthority { readonly family: WireFamily }

const claimed = new Set<WireFamily>();
const authorities = new WeakSet<object>();

/**
 * Claim the wire authority of one shipped adapter family. Each family's authority is
 * claimed exactly once — by its shipped adapter module, at load, which keeps it private —
 * so a second claim (by anyone) throws.
 */
export function claimWireAuthority(family: WireFamily): WireAuthority {
  if (claimed.has(family)) throw new Error(`the ${family} wire authority is already held by its shipped adapter module`);
  claimed.add(family);
  const authority: WireAuthority = Object.freeze({ family });
  authorities.add(authority);
  return authority;
}

/** A frozen copy of a backend handle, taken before any callback can change it. */
export function snapshotHandle(handle: BackendHandle): BackendHandle {
  return Object.freeze(structuredClone(handle));
}

interface MutableOperation {
  runId: string;
  opId: string;
  attemptId: string;
  sends: WireSend[];
  prompts: number;
  refusals: WireRefusal[];
  sessionAtStart?: string;
  sessionAtSettle?: string;
  confirmed?: { model?: string; effort?: string; via: WireConfirmation };
  reportedModel?: string;
  providerOutputTokens?: number;
  usageReadings: number[];
  toolListing?: { tools: string[]; via: WireToolListing };
  backendHandles: BackendHandle[];
  resultToolReceipt?: ResultToolReceipt;
  repairTurns: number;
  closed: boolean;
  lookups: WireLookup[];
  settled?: { outcome: Settlement["outcome"]; outputSource: OutputSource; failureCode?: string; acceptedDigest?: string };
}

interface Log {
  /** The adapter's identity, read when the record is read (a subclass sets its id after the base constructor). */
  readonly identity: () => { readonly id: string; readonly version: string };
  /** The transport's capabilities, read when the record is read (the selected route is a subclass's). */
  readonly capabilities: () => WireCapabilities;
  readonly operations: Map<string, MutableOperation>;
  evicted: number;
  fallbackOwner?: { readonly owner: object; readonly peer: string };
  readonly fallbacks: Map<string, Omit<WireFallbackDecision, "ownerContacts">>;
}

const logs = new WeakMap<object, Log>();

function keyOf(req: Pick<DispatchRequest, "runId" | "opId" | "attemptId">): string {
  return `${req.runId}\n${req.opId}\n${req.attemptId}`;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function bounded<V>(map: Map<string, V>, onEvict?: () => void): void {
  while (map.size > WIRE_LOG_CAPACITY) {
    map.delete(map.keys().next().value as string);
    onEvict?.();
  }
}

/**
 * Open the single wire record of one shipped adapter (called by the adapter's constructor
 * with its module's wire authority). A foreign authority, or a second open for the same
 * object, throws.
 */
export function openWireLog(authority: WireAuthority, adapter: object, identity: () => { readonly id: string; readonly version: string },
  capabilities: () => WireCapabilities): WireLogWriter {
  if (!authorities.has(authority)) throw new Error("only a shipped adapter module's wire authority opens a wire record");
  if (logs.has(adapter)) throw new Error("the adapter's wire record is already open");
  const log: Log = { identity, capabilities, operations: new Map(), evicted: 0, fallbacks: new Map() };
  logs.set(adapter, log);
  const create = (req: DispatchRequest): MutableOperation => {
    let op = log.operations.get(keyOf(req));
    if (!op) {
      op = { runId: req.runId, opId: req.opId, attemptId: req.attemptId, sends: [], prompts: 0, refusals: [], usageReadings: [],
        backendHandles: [], repairTurns: 0, closed: false, lookups: [] };
      log.operations.set(keyOf(req), op);
      bounded(log.operations, () => { log.evicted += 1; });
    }
    return op;
  };
  // The attempt's record; created only by a send or a refusal (any other fact needs one first).
  const existing = (req: Pick<DispatchRequest, "runId" | "opId" | "attemptId">) => log.operations.get(keyOf(req));
  return Object.freeze({
    send(req: DispatchRequest, delivered: WireDelivered) {
      const op = create(req);
      const cap = count(delivered.outputCap);
      op.sends.push({ model: req.model, effort: req.effort, schema: delivered.schema !== undefined,
        ...(delivered.schema !== undefined ? { schemaDigest: wireDigest(delivered.schema) } : {}),
        ...(cap !== undefined ? { outputCap: cap } : {}) });
    },
    prompt(req: DispatchRequest) {
      const op = existing(req);
      if (op) op.prompts += 1;
    },
    refused(req: DispatchRequest, code: string, stage: WireRefusal["stage"]) {
      const typed = text(code);
      if (!typed) return;
      create(req).refusals.push({ code: typed, model: req.model, effort: req.effort, stage });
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
      const total = count(outputTokens);
      if (op && total !== undefined) op.providerOutputTokens = total;
    },
    toolListing(req: DispatchRequest, tools: readonly unknown[], via: WireToolListing) {
      const op = existing(req);
      if (!op || !Array.isArray(tools)) return;
      op.toolListing = { tools: tools.filter((tool): tool is string => typeof tool === "string"), via };
    },
    handle(req: DispatchRequest, handle: BackendHandle) {
      const op = existing(req);
      if (!op) return;
      const copy = structuredClone(handle);
      op.backendHandles.push(copy);
      if ((copy.kind === "session" || copy.kind === "thread") && op.sessionAtStart === undefined) {
        const id = text(copy.value);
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
    closed(req: DispatchRequest) {
      const op = existing(req);
      if (op) op.closed = true;
    },
    lookup(binding: OperationBinding, presented: readonly BackendHandle[], result: TransportLookupResult) {
      const op = existing(binding);
      if (!op) return;
      const unique = result.status === "unique";
      const acceptanceId = unique ? text(result.acceptanceId) : undefined;
      const reattached = text(result.reattachedSession);
      op.lookups.push({
        presented: presented.map((handle) => structuredClone(handle)), status: result.status,
        ...(acceptanceId !== undefined ? { acceptanceId } : {}),
        ...(unique ? { state: result.state } : {}),
        ...(unique && result.result !== undefined ? { resultDigest: wireDigest(result.result) } : {}),
        freshConnection: result.freshConnection === true,
        ...(reattached !== undefined ? { reattachedSession: reattached } : {}),
        afterClose: op.settled !== undefined && op.closed,
      });
    },
    linkFallbackOwner(owner: object, peer: string) {
      if (log.fallbackOwner || !text(peer)) return;
      log.fallbackOwner = Object.freeze({ owner, peer });
    },
    fallback(req: DispatchRequest, decision: { readonly authorizedPeer?: string | undefined; readonly admitted: boolean; readonly code?: string | undefined }) {
      if (!log.fallbackOwner) return;
      const authorizedPeer = text(decision.authorizedPeer);
      const code = text(decision.code);
      log.fallbacks.set(keyOf(req), {
        runId: req.runId, opId: req.opId, attemptId: req.attemptId, expectedPeer: log.fallbackOwner.peer,
        ...(authorizedPeer !== undefined ? { authorizedPeer } : {}), admitted: decision.admitted === true,
        ...(code !== undefined ? { code } : {}),
      });
      bounded(log.fallbacks);
    },
    settled(req: DispatchRequest, settlement: Settlement) {
      const op = existing(req);
      if (!op) return;
      const session = text(settlement.nativeSessionId);
      if (session) op.sessionAtSettle = session;
      const model = text(settlement.observedModel);
      if (model) op.reportedModel = model;
      const delivered = count((settlement.usage as { readonly outputTokens?: unknown } | undefined)?.outputTokens);
      if (delivered !== undefined) op.usageReadings.push(delivered);
      op.settled = { outcome: settlement.outcome, outputSource: settlement.outputSource,
        ...(settlement.failure?.code ? { failureCode: settlement.failure.code } : {}),
        ...(settlement.outcome === "value" ? { acceptedDigest: wireDigest(settlement.value) } : {}) };
    },
  });
}

/** The contacts one adapter's own wire recorded for an attempt (undefined: its bounded record dropped attempts). */
function contactsOf(adapter: object, binding: Pick<DispatchRequest, "runId" | "opId" | "attemptId">): { sends: number; prompts: number } | undefined {
  const log = logs.get(adapter);
  if (!log) return undefined;
  const op = log.operations.get(keyOf(binding));
  if (op) return { sends: op.sends.length, prompts: op.prompts };
  return log.evicted > 0 ? undefined : { sends: 0, prompts: 0 };
}

/**
 * The deep-frozen copy of one adapter's wire record, or undefined for an object that
 * keeps none (a foreign driver, a test double). Every read is a fresh copy. A route that
 * hands its requests to a named fallback owner never drives a transport of its own: its
 * operations and capabilities are the OWNER's record (the transport its requests reach),
 * with the route's own fallback admissions beside them.
 */
export function wireLogOf(adapter: object): WireLogView | undefined {
  const own = logs.get(adapter);
  if (!own) return undefined;
  const { id, version } = own.identity();
  const linked = own.fallbackOwner;
  const log = (linked && logs.get(linked.owner)) || own;
  const fallback = linked ? {
    peer: linked.peer,
    decisions: [...own.fallbacks.values()].map((decision) => {
      const contacts = contactsOf(linked.owner, decision);
      return { ...decision, ...(contacts ? { ownerContacts: contacts } : {}) };
    }),
  } : undefined;
  return deepFreeze(structuredClone({
    driver: { id: String(id), version: String(version) }, capabilities: { ...log.capabilities() },
    operations: [...log.operations.values()], evicted: log.evicted, ...(fallback ? { fallback } : {}),
  }) as WireLogView);
}
