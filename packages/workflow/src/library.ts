// The workflow runtime library (spec section 8.4).
//
// `run(script, opts) -> handle` where the handle carries a nonempty `runId`, a
// completion `promise`, a progress `events` stream, `stop`, and a private
// `handoff` — all available **as soon as creation is acknowledged**, not after
// the run settles. This is a detachable-supervisor IPC **client**: it does not
// construct an in-process supervisor. It opens the authenticated same-user
// control channel (the wave-2 `ipc` client), sends the `run` creation request,
// and receives the minted run capability out of band on the creating client's
// private control descriptor. The ceiling is derived at the receiver (section
// 7.6): the library only presents evidence and may narrow, never raise.
//
// The run capability is bearer material. It is captured in memory at creation,
// presented out of band on each later operation (`result`, `stop`) through the
// transport's private presentation — never in a frame body, argv, log or
// model-visible content — and transferred only on the caller's private pipe
// through `handoff`.
//
// This corrects the Phase-0 behaviour, where `run()` returned an empty run id
// until the run settled and `stop()` blocked until completion.

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { IPC_PROTOCOL, isRunId } from "@afw/schemas";
import type {
  ErrorEnvelope, IpcCreationAck, IpcRequestEnvelope, PrivateControlChannel,
} from "@afw/schemas";
import type {
  IpcClientTransport, IpcPresentation, RunHandoff,
} from "./contracts/ipc.ts";

/**
 * Opens a connectable authenticated control client whose private control
 * descriptor receives the creation handoff. The supervisor delivers the minted
 * (run id, run capability) pair here, out of band; the concrete transport (an
 * OS-local pipe in production, the in-process pair in tests) owns how that
 * private channel is established. Returning a client that ignores the descriptor
 * makes creation fail closed (`private-handoff-unavailable`).
 */
export type OpenControlClient = (options: {
  readonly privateDescriptor: (pair: RunHandoff) => Promise<void>;
}) => IpcClientTransport;

/** Options for a single library run. */
export interface LibraryRunOptions {
  /** Opens the authenticated control client (the wave-2 IPC client). */
  readonly open: OpenControlClient;
  /**
   * Operation-specific params merged into the `run` creation request (for
   * example the selected driver id, a requested narrowing grant, a script id or
   * the verbatim args). The ceiling is derived at the receiver; a requested
   * grant may only narrow.
   */
  readonly params?: Readonly<Record<string, unknown>>;
  /**
   * Out-of-band caller evidence presented on the authenticated channel at
   * creation (for example host evidence). Never travels in a frame body.
   */
  readonly presentation?: IpcPresentation;
  /** A non-secret digest of the presented caller evidence; never the bearer bytes. */
  readonly callerEvidenceDigest?: string;
  /** Correlation-id factory for the control requests (defaults to a random UUID). */
  readonly newId?: () => string;
}

/** A running workflow handle (spec section 8.4). */
export interface RunHandle {
  /** The run id, nonempty as soon as creation is acknowledged. */
  readonly runId: string;
  /**
   * Resolves to the run's terminal result once it settles, or rejects if the
   * waiting `result` operation is refused or the connection drops. Accessing
   * this starts the authenticated waiting `result` request if it is not already
   * running; progress for it is relayed on `events`.
   */
  readonly promise: Promise<unknown>;
  /**
   * Runtime-rendered progress and lifecycle events (never model-composed):
   * `progress` with each status card, `settled` with the terminal result,
   * `failed` with an error. Subscribing to any of these starts the waiting
   * `result` request if it is not already running.
   */
  readonly events: EventEmitter;
  /**
   * Request best-effort cancellation while the run is pending. Sends the
   * authenticated `stop` request and resolves with its reply result; it does
   * not wait for the run to complete.
   */
  stop(): Promise<unknown>;
  /**
   * Transfer this run's authority to an explicitly chosen second control client
   * by writing the (run id, run capability) pair to the caller's designated
   * private control pipe. The capability travels only on that pipe.
   */
  handoff(pipe: PrivateControlChannel): Promise<void>;
  /**
   * Disconnect this creating client's control connection. The run outlives it;
   * a holder of a transferred capability keeps full control.
   */
  close(): Promise<void>;
}

/** An error carrying the typed control-channel error envelope. */
class IpcOperationError extends Error {
  constructor(message: string, readonly envelope: ErrorEnvelope) {
    super(`${message}: ${envelope.code}`);
    this.name = "IpcOperationError";
  }
}

/**
 * Start a run against the detached supervisor over authenticated IPC and return
 * its handle as soon as creation is acknowledged.
 */
export async function run(script: string, opts: LibraryRunOptions): Promise<RunHandle> {
  const newId = opts.newId ?? (() => randomUUID());
  const events = new EventEmitter();

  // The private descriptor captures the minted run capability out of band at
  // creation. It is populated before the creation acknowledgement returns on a
  // conforming transport (`receiveIpcRequest` delivers the handoff before the
  // creation ack); the guard below fails closed if it did not arrive.
  let handed: RunHandoff | undefined;
  const client = opts.open({ privateDescriptor: async (pair) => { handed = pair; } });

  await client.connect();

  const createRequest: IpcRequestEnvelope = {
    protocol: IPC_PROTOCOL,
    id: newId(),
    op: "run",
    params: { script, ...(opts.params ?? {}) },
    ...(opts.callerEvidenceDigest ? { callerEvidenceDigest: opts.callerEvidenceDigest } : {}),
  };

  let ack;
  try {
    ack = await client.request(createRequest, opts.presentation ?? {});
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
  if (!ack.ok) {
    await client.close().catch(() => {});
    throw new IpcOperationError("run creation refused", ack.error);
  }
  const runId = (ack.result as IpcCreationAck | undefined)?.runId;
  if (!isRunId(runId)) {
    await client.close().catch(() => {});
    throw new Error("creation acknowledgement did not carry a run id");
  }
  if (!handed || handed.runId !== runId || !handed.runCapability) {
    // Fail closed: without the private authority there is nothing to drive the
    // run with, and knowing the id alone is never authority.
    await client.close().catch(() => {});
    throw new Error("private creation handoff did not arrive before the acknowledgement");
  }
  // Bearer material: held in memory only, never logged or placed in a frame.
  const capability = handed.runCapability;

  // The waiting `result` request is started lazily (on first access of
  // `promise` or on the first progress/lifecycle subscription), so a client
  // that only transfers the pair and disconnects never opens one.
  let waiting: Promise<unknown> | undefined;
  function ensureWaiting(): Promise<unknown> {
    if (waiting) return waiting;
    const resultRequest: IpcRequestEnvelope = {
      protocol: IPC_PROTOCOL, id: newId(), op: "result", params: { runId, wait: true },
    };
    const presentation: IpcPresentation = { runCapability: capability };
    waiting = client
      .request(resultRequest, presentation, (note) => { events.emit("progress", note.card); })
      .then(
        (reply) => {
          if (reply.ok) { events.emit("settled", reply.result); return reply.result; }
          const error = new IpcOperationError("run result refused", reply.error);
          events.emit("failed", error);
          throw error;
        },
        (error: unknown) => { events.emit("failed", error); throw error; },
      );
    // Once the run settles (or the wait drops), the creating connection has no
    // further use; close it (an explicit `close()` disconnects earlier). These
    // handlers also keep a transferred-but-unawaited handle from surfacing as an
    // unhandled rejection, without hiding the rejection from a caller that does
    // await `promise` (adding handlers never consumes it for other consumers).
    const closeOnSettle = () => { void client.close().catch(() => {}); };
    waiting.then(closeOnSettle, closeOnSettle);
    return waiting;
  }
  events.on("newListener", (event) => {
    if (event === "progress" || event === "settled" || event === "failed") ensureWaiting();
  });

  return {
    runId,
    get promise() { return ensureWaiting(); },
    events,
    async stop() {
      const request: IpcRequestEnvelope = {
        protocol: IPC_PROTOCOL, id: newId(), op: "stop", params: { runId },
      };
      const reply = await client.request(request, { runCapability: capability });
      if (!reply.ok) throw new IpcOperationError("stop refused", reply.error);
      return reply.result;
    },
    async handoff(pipe: PrivateControlChannel) {
      await pipe.deliver({ runId, runCapability: capability });
    },
    async close() {
      await client.close();
    },
  };
}

/**
 * A runtime bound to one way of opening the authenticated control client. Each
 * `run` dials the detached supervisor afresh; the runtime holds no supervisor.
 */
export interface WorkflowRuntimeOptions {
  /** Opens the authenticated control client for every run. */
  readonly open: OpenControlClient;
  /** Default out-of-band caller evidence presented at creation. */
  readonly presentation?: IpcPresentation;
  /** Default non-secret digest of the presented caller evidence. */
  readonly callerEvidenceDigest?: string;
  /** Default correlation-id factory. */
  readonly newId?: () => string;
}

/** A library runtime that starts runs through an injected control-client opener. */
export class WorkflowRuntime {
  constructor(private readonly options: WorkflowRuntimeOptions) {}

  /** Start a run and return its handle as soon as creation is acknowledged. */
  run(
    script: string,
    opts: Omit<LibraryRunOptions, "open"> = {},
  ): Promise<RunHandle> {
    return run(script, {
      open: this.options.open,
      ...(this.options.presentation ? { presentation: this.options.presentation } : {}),
      ...(this.options.callerEvidenceDigest ? { callerEvidenceDigest: this.options.callerEvidenceDigest } : {}),
      ...(this.options.newId ? { newId: this.options.newId } : {}),
      ...opts,
    });
  }
}
