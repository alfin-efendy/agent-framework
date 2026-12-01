// A detached-supervisor fixture for the CLI's IPC-client tests (spec 8.1/8.2).
//
// The CLI is an IPC CLIENT; it must never construct an in-process supervisor. This
// fixture stands in for the detached supervisor the CLI dials: an isolated,
// authenticated in-process control channel (the wave-2 `ipc` transport) fronting a
// held run. It mints its own opaque run capabilities, delivers each on the
// creating connection's PRIVATE descriptor (never in a frame/argv/log), and
// enforces authority at the receiver — creator for `run` on a matching host
// evidence, `child` for `create-child` on a registered child credential, and
// `owner` for an existing run on the presented run capability (plus a human
// identity for `answer`/`approve`). It exposes a `SupervisorDialer` for the CLI
// core and test controls to release runs, stream progress, and inspect what the
// client transmitted (the revised script for F12, the human decisions for F45).
//
// It is this package's own fixture (not another task's support file) and composes
// only through the earlier-wave `ipc` contract.

import { randomBytes, randomUUID } from "node:crypto";
import { IPC_PROTOCOL } from "@afw/schemas";
import type { Grant, IpcCreationHandoff, ProgressCard } from "@afw/schemas";
import {
  createInProcessServer,
  digestToken,
  digestsEqual,
  type IpcClientTransport,
  type IpcReply,
  type IpcRequestHandler,
  type InProcessServer,
  type ServerAuthenticator,
} from "@afw/workflow";
import type { CreateDial, SupervisorDialer } from "../../src/supervisor-client.ts";

const CEILING: Grant = { level: "read-only", tools: { allow: [], deny: [] }, network: "off" };

function card(runId: string, over: Partial<ProgressCard> = {}): ProgressCard {
  return {
    runId,
    entrypoint: "proof",
    tasks: [],
    stagesRemaining: 0,
    budget: null,
    worktrees: [],
    blockedCount: 0,
    ...over,
  };
}

/** A pending approval/needs-input item the fixture suspends a call on (F45). */
export interface PendingItem {
  readonly kind: "needs-input" | "approval-gate";
  readonly opId: string;
  readonly revision: string;
}

/** A recorded human decision (F45 assertions). */
export interface RecordedDecision {
  readonly op: "answer" | "approve";
  readonly runId: string;
  readonly opId: string;
  readonly revision: string;
  readonly humanIdentity: string;
  readonly decision?: "approve" | "deny";
  readonly answer?: unknown;
}

interface Held {
  readonly promise: Promise<unknown>;
  settle(outcome: unknown): void;
  settled: boolean;
}

export interface DetachedSupervisorFixture {
  /** The dialer the CLI core consumes (creating + per-run connections). */
  dialer(): SupervisorDialer;
  readonly server: InProcessServer;
  /** Register a child credential bound to a parent run; returns the token to present. */
  registerChildCredential(parentRunId: string): string;
  /** Configure a pending item for a run (so answer/approve are meaningful). */
  setPending(runId: string, item: PendingItem): void;
  /** Push a custom status card for a run (e.g. carrying a pending item / plan). */
  setCard(runId: string, card: ProgressCard): void;
  /** Settle the held run with its terminal result view. */
  release(runId: string, outcome: unknown): void;
  /** Deliver one progress card to every waiting result for the run. */
  emitProgress(runId: string, card?: ProgressCard): Promise<void>;
  /** Resolve once a waiting result is registered for the run. */
  waitForWaiter(runId: string): Promise<void>;
  readonly stops: readonly string[];
  readonly decisions: readonly RecordedDecision[];
  created: number;
  capabilityOf(runId: string): string | undefined;
  /** The revised script the client transmitted on `resume` (F12), if any. */
  revisedScriptFor(runId: string): string | undefined;
  publicWireText(): string;
  close(): Promise<void>;
}

export interface FixtureOptions {
  /** The control credential whose digest grants creator authority on `run`. */
  readonly controlCredential?: string;
}

export function startDetachedSupervisor(options: FixtureOptions = {}): DetachedSupervisorFixture {
  const controlDigest = options.controlCredential ? digestToken(options.controlCredential) : undefined;
  const capabilities = new Map<string, string>();
  const childCredentials = new Map<string, string>(); // digest -> parentRunId
  const held = new Map<string, Held>();
  const cards = new Map<string, ProgressCard>();
  const pending = new Map<string, PendingItem>();
  const answered = new Map<string, unknown>(); // opId -> validated value (once)
  const approved = new Set<string>(); // opId
  const revisedScripts = new Map<string, string>();
  const waiters = new Map<string, Set<(c: ProgressCard) => Promise<void>>>();
  const waiterResolvers = new Map<string, Array<() => void>>();
  const stops: string[] = [];
  const decisions: RecordedDecision[] = [];
  const frames: Uint8Array[] = [];
  let created = 0;

  function registerWaiter(runId: string, fn: (c: ProgressCard) => Promise<void>): void {
    const set = waiters.get(runId) ?? new Set();
    set.add(fn);
    waiters.set(runId, set);
    const resolvers = waiterResolvers.get(runId);
    if (resolvers?.length) {
      waiterResolvers.set(runId, []);
      for (const r of resolvers) r();
    }
  }

  function hold(runId: string): void {
    let settle!: (o: unknown) => void;
    const promise = new Promise<unknown>((resolve) => {
      settle = resolve;
    });
    const h: Held = {
      promise,
      settled: false,
      settle: (o) => {
        h.settled = true;
        settle(o);
      },
    };
    held.set(runId, h);
  }

  const authenticate: ServerAuthenticator = async (request, presentation) => {
    if (request.op === "run") {
      if (!controlDigest) return { kind: "creator", grant: CEILING };
      if (!presentation.hostEvidence || !digestsEqual(controlDigest, digestToken(presentation.hostEvidence))) {
        return undefined;
      }
      return { kind: "creator", grant: CEILING };
    }
    if (request.op === "create-child") {
      const token = presentation.childCredential;
      if (!token) return undefined;
      const parentRunId = childCredentials.get(digestToken(token));
      if (!parentRunId) return undefined;
      return { kind: "child", parentRunId, grant: CEILING };
    }
    const runId = (request.params as { runId?: unknown }).runId;
    if (typeof runId !== "string") return undefined;
    const token = capabilities.get(runId);
    if (!token || !presentation.runCapability || !digestsEqual(digestToken(token), digestToken(presentation.runCapability))) {
      return undefined;
    }
    if (presentation.humanEvidence?.trim()) {
      return { kind: "owner", runId, grant: CEILING, humanIdentity: presentation.humanEvidence };
    }
    return { kind: "owner", runId, grant: CEILING };
  };

  const handler: IpcRequestHandler = async (request, context): Promise<IpcReply> => {
    const ok = (result: unknown): IpcReply => ({ protocol: IPC_PROTOCOL, id: request.id, ok: true, result });
    const fail = (code: string, message = "operation refused"): IpcReply => ({
      protocol: IPC_PROTOCOL,
      id: request.id,
      ok: false,
      error: { code, message, remediation: "present the required authority", retriable: false },
    });

    if (request.op === "run" || request.op === "create-child") {
      const runId = `run-${randomUUID()}`;
      const token = randomBytes(32).toString("hex");
      capabilities.set(runId, token);
      hold(runId);
      const handoff: IpcCreationHandoff = { runId, runCapability: token };
      await context.handoff!.deliver(handoff);
      created++;
      return ok({ runId });
    }

    const runId = (request.params as { runId?: unknown }).runId;
    if (typeof runId !== "string" || !held.has(runId)) return fail("unknown-run");

    switch (request.op) {
      case "status":
        return ok(cards.get(runId) ?? card(runId, { stagesRemaining: held.get(runId)!.settled ? 0 : 1 }));
      case "result": {
        if ((request.params as { wait?: unknown }).wait !== true) {
          return ok(held.get(runId)!.settled ? await held.get(runId)!.promise : { runId, status: "running" });
        }
        const fn = (c: ProgressCard): Promise<void> => context.progress(c);
        registerWaiter(runId, fn);
        try {
          return ok(await held.get(runId)!.promise);
        } finally {
          waiters.get(runId)?.delete(fn);
        }
      }
      case "resume": {
        const revised = (request.params as { revisedScript?: unknown }).revisedScript;
        if (typeof revised === "string") revisedScripts.set(runId, revised);
        const h = held.get(runId)!;
        if (!h.settled) h.settle({ runId, status: "completed", value: "resumed" });
        return ok({ runId, status: "completed", value: typeof revised === "string" ? "revised" : "resumed" });
      }
      case "stop":
        stops.push(runId);
        return ok({ stopped: true });
      case "answer": {
        if (context.authority.kind !== "owner" || !context.authority.humanIdentity?.trim()) {
          return fail("human-evidence-required");
        }
        const item = pending.get(runId);
        const opId = (request.params as { opId?: unknown }).opId;
        const revision = (request.params as { revision?: unknown }).revision;
        if (!item || item.kind !== "needs-input" || item.opId !== opId || item.revision !== revision) {
          return fail("stale-or-wrong-pending");
        }
        const answerValue = (request.params as { answer?: unknown }).answer;
        if (!answered.has(item.opId)) {
          answered.set(item.opId, answerValue);
          decisions.push({
            op: "answer",
            runId,
            opId: item.opId,
            revision: item.revision,
            humanIdentity: context.authority.humanIdentity,
            answer: answerValue,
          });
        }
        // Return the shared validated decision-reply shape (one source of truth with
        // the real receiver): a status, never an ad-hoc field the client must guess.
        return ok({ status: "answered", value: answered.get(item.opId) });
      }
      case "approve": {
        if (context.authority.kind !== "owner" || !context.authority.humanIdentity?.trim()) {
          return fail("human-evidence-required");
        }
        const item = pending.get(runId);
        const opId = (request.params as { opId?: unknown }).opId;
        const revision = (request.params as { revision?: unknown }).revision;
        const decision = (request.params as { decision?: unknown }).decision;
        if (!item || item.kind !== "approval-gate" || item.opId !== opId || item.revision !== revision) {
          return fail("stale-or-wrong-pending");
        }
        if (!approved.has(item.opId)) {
          approved.add(item.opId);
          decisions.push({
            op: "approve",
            runId,
            opId: item.opId,
            revision: item.revision,
            humanIdentity: context.authority.humanIdentity,
            decision: decision === "deny" ? "deny" : "approve",
          });
        }
        // The shared validated decision-reply shape: a deny is a deny (`denied` with
        // `approval-denied`), never defaulted to an approval.
        return ok(decision === "deny" ? { status: "denied", code: "approval-denied" } : { status: "approved" });
      }
      default:
        return fail("unknown-op");
    }
  };

  const server = createInProcessServer({
    authenticate,
    observeFrame: (bytes) => frames.push(new Uint8Array(bytes)),
  });
  void server.listen(handler);

  function dialCreate(): Promise<CreateDial> {
    let resolveHandoff!: (pair: IpcCreationHandoff) => void;
    let rejectHandoff!: (err: unknown) => void;
    const handoff = new Promise<IpcCreationHandoff>((resolve, reject) => {
      resolveHandoff = resolve;
      rejectHandoff = reject;
    });
    // Keep an unhandled-rejection guard: a refused creation never awaits this.
    handoff.catch(() => undefined);
    const client = server.openClient({
      privateDescriptor: async (pair) => {
        resolveHandoff(pair);
      },
    });
    const wrapped: IpcClientTransport = {
      connect: () => client.connect(),
      request: (message, presentation, onProgress) => client.request(message, presentation, onProgress),
      close: async () => {
        rejectHandoff(new Error("creating connection closed before handoff"));
        await client.close();
      },
    };
    return client.connect().then(() => ({ client: wrapped, handoff }));
  }

  async function dialRun(_runId: string): Promise<IpcClientTransport> {
    const client = server.openClient();
    await client.connect();
    return client;
  }

  return {
    dialer: () => ({ dialCreate, dialRun }),
    server,
    registerChildCredential(parentRunId) {
      const token = randomBytes(32).toString("hex");
      childCredentials.set(digestToken(token), parentRunId);
      return token;
    },
    setPending(runId, item) {
      pending.set(runId, item);
    },
    setCard(runId, value) {
      cards.set(runId, value);
    },
    release(runId, outcome) {
      const h = held.get(runId);
      if (!h) throw new Error(`unknown run ${runId}`);
      h.settle(outcome);
    },
    async emitProgress(runId, value = card(runId)) {
      const set = waiters.get(runId);
      if (!set || set.size === 0) throw new Error(`no waiting result registered for ${runId}`);
      for (const fn of [...set]) {
        try {
          await fn(value);
        } catch {
          set.delete(fn);
        }
      }
    },
    waitForWaiter(runId) {
      const set = waiters.get(runId);
      if (set && set.size > 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const resolvers = waiterResolvers.get(runId) ?? [];
        resolvers.push(resolve);
        waiterResolvers.set(runId, resolvers);
      });
    },
    stops,
    decisions,
    get created() {
      return created;
    },
    set created(value: number) {
      created = value;
    },
    capabilityOf: (runId) => capabilities.get(runId),
    revisedScriptFor: (runId) => revisedScripts.get(runId),
    publicWireText: () => frames.map((bytes) => new TextDecoder().decode(bytes.subarray(4))).join("\n"),
    close: () => server.close(),
  };
}
