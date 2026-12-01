// A detached-supervisor stand-in for the library and the Wave-4 composition
// proof (spec sections 8.1/8.4). It is a client-independent control server: an
// isolated in-process authenticated channel fronting a recording driver whose
// dispatch is held until the test releases it. The server owns the run; a client
// drives it only by presenting the capability minted at creation and delivered
// out of band on the creating client's private descriptor.
//
// It mints its own opaque capability tokens so it stays independent of the
// supervisor's credential registry (a parallel Wave-4 task). It never places a
// token in a frame body; the creating client receives it on the private handoff
// descriptor, and every later operation presents it out of band.
//
// W4-INT may reuse this fixture for its composition proof (distinct filename,
// not another task's support file).

import { randomBytes, randomUUID } from "node:crypto";
import { IPC_PROTOCOL } from "@afw/schemas";
import type { Grant, ProgressCard } from "@afw/schemas";
import { createInProcessServer } from "../../src/ipc/index.ts";
import type { InProcessServer } from "../../src/ipc/index.ts";
import type { ServerAuthenticator } from "../../src/ipc/index.ts";
import type { IpcRequestHandler } from "../../src/contracts/ipc.ts";
import type { OpenControlClient } from "../../src/library.ts";

/** The receiver-derived ceiling the stand-in grants (read-only; a request may only narrow). */
const CEILING: Grant = { level: "read-only", tools: { allow: [], deny: [] }, network: "off" };

/** A valid progress card for a run (section 9.8 shape), distinguished by `stagesRemaining`. */
export function progressCard(runId: string, stagesRemaining = 0): ProgressCard {
  return { runId, entrypoint: "proof", tasks: [], stagesRemaining, budget: null, worktrees: [], blockedCount: 0 };
}

interface HeldDispatch {
  /** Resolves when the run is released or cancelled; the waiting `result` awaits it. */
  readonly promise: Promise<unknown>;
  /** Settle the dispatch with its terminal result. */
  settle(outcome: unknown): void;
  settled: boolean;
}

export interface DetachedSupervisorFixture {
  /** The creating control-client opener the library consumes. */
  readonly open: OpenControlClient;
  /** The underlying server, for opening fresh second (recipient) clients. */
  readonly server: InProcessServer;
  /** Run ids for which cancellation was requested, in order. */
  readonly stops: readonly string[];
  /** How many top-level runs were created. */
  readonly created: number;
  /** The capability minted for a run (test-only: leak and negative-authority assertions). */
  capabilityOf(runId: string): string | undefined;
  /** Resolve once at least one waiting `result` is registered for the run. */
  waitForWaiter(runId: string): Promise<void>;
  /** Resolve on the next waiting `result` registration for the run after this call. */
  waitForNextWaiter(runId: string): Promise<void>;
  /** Deliver one progress card to every live waiting `result` for the run; prune dead waiters. */
  emitProgress(runId: string, card?: ProgressCard): Promise<void>;
  /** Settle the held dispatch for the run with its terminal result. */
  release(runId: string, outcome: unknown): void;
  /** Every public wire frame observed on the channel, decoded to text. */
  publicWireText(): string;
  close(): Promise<void>;
}

export function startDetachedSupervisor(): DetachedSupervisorFixture {
  const capabilities = new Map<string, string>();
  const dispatches = new Map<string, HeldDispatch>();
  const waiters = new Map<string, Set<(card: ProgressCard) => Promise<void>>>();
  const nextWaiterResolvers = new Map<string, Array<() => void>>();
  const stops: string[] = [];
  const frames: Uint8Array[] = [];
  let created = 0;

  function registerWaiter(runId: string, fn: (card: ProgressCard) => Promise<void>): void {
    let set = waiters.get(runId);
    if (!set) { set = new Set(); waiters.set(runId, set); }
    set.add(fn);
    const resolvers = nextWaiterResolvers.get(runId);
    if (resolvers && resolvers.length > 0) {
      nextWaiterResolvers.set(runId, []);
      for (const resolve of resolvers) resolve();
    }
  }

  const authenticate: ServerAuthenticator = async (request, presentation) => {
    if (request.op === "run") return { kind: "creator", grant: CEILING };
    const runId = (request.params as { runId?: unknown }).runId;
    if (typeof runId !== "string") return undefined;
    const token = capabilities.get(runId);
    if (!token || !presentation.runCapability || presentation.runCapability !== token) return undefined;
    if (presentation.humanEvidence?.trim()) {
      return { kind: "owner", runId, grant: CEILING, humanIdentity: presentation.humanEvidence };
    }
    return { kind: "owner", runId, grant: CEILING };
  };

  const handler: IpcRequestHandler = async (request, context) => {
    const reply = (result: unknown) => ({ protocol: IPC_PROTOCOL, id: request.id, ok: true as const, result });
    const fail = (code: string) => ({
      protocol: IPC_PROTOCOL, id: request.id, ok: false as const,
      error: { code, message: "operation refused", remediation: "present the required authority", retriable: false },
    });

    if (request.op === "run") {
      const runId = `run-${randomUUID()}`;
      const token = randomBytes(32).toString("hex");
      capabilities.set(runId, token);
      let settle!: (outcome: unknown) => void;
      const promise = new Promise<unknown>((resolve) => { settle = resolve; });
      const dispatch: HeldDispatch = {
        promise,
        settle: (outcome: unknown) => { dispatch.settled = true; settle(outcome); },
        settled: false,
      };
      dispatches.set(runId, dispatch);
      await context.handoff!.deliver({ runId, runCapability: token });
      created++;
      return reply({ runId });
    }

    const runId = (request.params as { runId?: unknown }).runId;
    if (typeof runId !== "string" || !dispatches.has(runId)) return fail("unknown-run");

    switch (request.op) {
      case "status":
        return reply({ runId, lifecycle: dispatches.get(runId)!.settled ? "completed" : "running" });
      case "result": {
        if ((request.params as { wait?: unknown }).wait !== true) {
          return reply({ runId, lifecycle: dispatches.get(runId)!.settled ? "completed" : "running" });
        }
        const fn = (card: ProgressCard) => context.progress(card);
        registerWaiter(runId, fn);
        try {
          const outcome = await dispatches.get(runId)!.promise;
          return reply(outcome);
        } finally {
          waiters.get(runId)?.delete(fn);
        }
      }
      case "stop":
        // Record the cancellation request; confirmation (settlement) is a
        // separate event the test drives with `release`.
        stops.push(runId);
        return reply({ stopped: true });
      default:
        return reply({ ok: true });
    }
  };

  const server = createInProcessServer({
    authenticate,
    observeFrame: (bytes) => frames.push(new Uint8Array(bytes)),
  });
  void server.listen(handler);

  return {
    open: (options) => server.openClient(options),
    server,
    stops,
    get created() { return created; },
    capabilityOf: (runId) => capabilities.get(runId),
    waitForWaiter(runId) {
      const set = waiters.get(runId);
      if (set && set.size > 0) return Promise.resolve();
      return this.waitForNextWaiter(runId);
    },
    waitForNextWaiter(runId) {
      return new Promise<void>((resolve) => {
        const resolvers = nextWaiterResolvers.get(runId) ?? [];
        resolvers.push(resolve);
        nextWaiterResolvers.set(runId, resolvers);
      });
    },
    async emitProgress(runId, card = progressCard(runId)) {
      const set = waiters.get(runId);
      if (!set || set.size === 0) throw new Error(`no waiting result registered for ${runId}`);
      let delivered = 0;
      for (const fn of [...set]) {
        try { await fn(card); delivered++; } catch { set.delete(fn); }
      }
      if (delivered === 0) throw new Error(`no live waiting result received progress for ${runId}`);
    },
    release(runId, outcome) {
      const dispatch = dispatches.get(runId);
      if (!dispatch) throw new Error(`unknown run ${runId}`);
      dispatch.settle(outcome);
    },
    publicWireText() {
      return frames.map((bytes) => new TextDecoder().decode(bytes.subarray(4))).join("\n");
    },
    close: () => server.close(),
  };
}
