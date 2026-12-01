// The CLI's client of the detached supervisor over authenticated IPC (spec 8.1/8.2).
//
// The CLI is an IPC CLIENT: it never constructs an in-process supervisor. It
// dials the detached supervisor through an injected `SupervisorDialer` (the
// wave-2 `ipc` client in production; an in-process detached-supervisor fixture
// offline), presents bearer material (the run capability, a child credential, a
// human identity) ONLY out of band on the authenticated channel, and receives
// the minted run capability on the creating connection's private control
// descriptor — never in a reply body, argv, env echoed to a log, or MCP header.
//
// This module builds each control request, presents the right evidence, and
// parses the typed reply. Authority is derived at the receiver (section 7.6); the
// client only transmits what it holds and renders what comes back.

import { randomUUID } from "node:crypto";
import { IPC_PROTOCOL, parseDecisionReply, parseIpcMergeParams, parseIpcMergeReply } from "@afw/schemas";
import type {
  ErrorEnvelope,
  IpcCreationHandoff,
  IpcMergeReply,
  IpcOperationName,
  IpcRequestEnvelope,
  ProgressCard,
} from "@afw/schemas";
import { ControlError } from "@afw/workflow";
import type { IpcClientTransport, IpcPresentation, IpcReply } from "@afw/workflow";

/** A dialled creating connection: the client plus its private handoff channel. */
export interface CreateDial {
  /** The connected client transport for this creating request. */
  readonly client: IpcClientTransport;
  /**
   * Resolves with the private creation handoff (run id + run capability) once the
   * supervisor delivers it on this connection's private control descriptor. It is
   * rejected if the connection closes before a handoff arrives.
   */
  readonly handoff: Promise<IpcCreationHandoff>;
}

/**
 * Dials the detached supervisor over authenticated, same-user IPC. A creating op
 * (`run`/`create-child`) needs a connection that carries a private handoff; an
 * existing-run op resolves the run's control endpoint through the run registry.
 */
export interface SupervisorDialer {
  /** Connect for a creating op; the dial carries the private handoff channel. */
  dialCreate(): Promise<CreateDial>;
  /** Connect to an existing run's control endpoint (resolved via the registry). */
  dialRun(runId: string): Promise<IpcClientTransport>;
}

/** The summary view of a terminal run result the CLI renders (summary-first). */
export interface RunResultView {
  readonly runId: string;
  readonly status: string;
  readonly value?: unknown;
  readonly meta?: unknown;
  readonly error?: string;
  readonly blockedOps?: readonly string[];
  /** The run's relayed `log(...)` lines of its latest execution (redacted at the receiver). */
  readonly logs?: readonly (readonly unknown[])[];
}

/** The outcome of an authenticated human answer. */
export interface AnswerOutcome {
  readonly runId: string;
  readonly opId: string;
  /** The resulting validated value the answered call returns once. */
  readonly answer?: unknown;
  readonly outcome: string;
}

/** The outcome of an authenticated human approval decision. */
export interface ApproveOutcome {
  readonly runId: string;
  readonly opId: string;
  readonly decision: "approve" | "deny";
  readonly outcome: string;
}

function controlErrorFrom(error: ErrorEnvelope): ControlError {
  return new ControlError(error);
}

function refusal(code: string, message: string, remediation: string): ControlError {
  return new ControlError({ code, message, remediation, retriable: false });
}

function envelope(op: IpcOperationName, params: unknown): IpcRequestEnvelope {
  return { protocol: IPC_PROTOCOL, id: randomUUID(), op, params };
}

function requireResult(reply: IpcReply): unknown {
  if (!reply.ok) throw controlErrorFrom(reply.error);
  return reply.result;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/**
 * The high-level control surface the CLI drives. It holds the run capability for
 * runs it started (received on the private handoff) and, for a run it did not
 * start, presents a capability transferred to it out of band (`capabilityProvider`,
 * e.g. an inherited private pipe). It never recovers an owner capability from a
 * run id — a public client cannot (section 8.1).
 */
export class SupervisorClient {
  private readonly dialer: SupervisorDialer;
  private readonly capabilities = new Map<string, string>();
  private readonly capabilityProvider: ((runId: string) => string | undefined) | undefined;

  constructor(opts: {
    readonly dialer: SupervisorDialer;
    readonly capabilityProvider?: (runId: string) => string | undefined;
  }) {
    this.dialer = opts.dialer;
    this.capabilityProvider = opts.capabilityProvider;
  }

  /** The run capability the client holds for a run it started. */
  capabilityFor(runId: string): string | undefined {
    return this.capabilities.get(runId);
  }

  /** The capability to present for a run, held or transferred; never recovered by id. */
  private presentedCapability(runId: string): string {
    const held = this.capabilities.get(runId) ?? this.capabilityProvider?.(runId);
    if (!held) {
      throw refusal(
        "no-run-capability",
        `no run capability is held for ${runId}; the operation is refused`,
        "present the run capability delivered at creation, transferred on a private control pipe",
      );
    }
    return held;
  }

  /**
   * Create a top-level run. Returns the run id from the reply and stores the
   * capability received on the private descriptor. The capability is never
   * returned in a shape that could reach a log or argv.
   */
  async createRun(
    params: {
      readonly script: string;
      readonly scriptId: string;
      readonly driverId: string;
      readonly args: unknown;
      readonly requestedGrant?: unknown;
    },
    hostEvidence: string | undefined,
  ): Promise<{ readonly runId: string }> {
    return this.create("run", params, hostEvidence ? { hostEvidence } : {});
  }

  /** Create a parent-bound child run on the distinct child-creation path. */
  async createChild(
    params: {
      readonly parentRunId: string;
      readonly script: string;
      readonly scriptId: string;
      readonly driverId: string;
      readonly args: unknown;
      readonly requestedGrant?: unknown;
    },
    childCredential: string | undefined,
  ): Promise<{ readonly runId: string }> {
    return this.create("create-child", params, childCredential ? { childCredential } : {});
  }

  private async create(
    op: "run" | "create-child",
    params: unknown,
    presentation: IpcPresentation,
  ): Promise<{ readonly runId: string }> {
    const dial = await this.dialer.dialCreate();
    try {
      const reply = await dial.client.request(envelope(op, params), presentation);
      const result = requireResult(reply);
      const handoff = await dial.handoff;
      this.capabilities.set(handoff.runId, handoff.runCapability);
      const ackId = asRecord(result)["runId"];
      if (ackId !== handoff.runId) {
        throw refusal(
          "creation-ack-mismatch",
          "the creation acknowledgement did not match the handed-off run id",
          "retry creation against a conforming supervisor",
        );
      }
      return { runId: handoff.runId };
    } finally {
      await dial.client.close();
    }
  }

  /** The progress card for a run, authenticated by the run capability. */
  async status(runId: string): Promise<ProgressCard> {
    const capability = this.presentedCapability(runId);
    const client = await this.dialer.dialRun(runId);
    try {
      const reply = await client.request(envelope("status", { runId }), { runCapability: capability });
      return requireResult(reply) as ProgressCard;
    } finally {
      await client.close();
    }
  }

  /**
   * Read the result. With `wait`, holds open and streams progress cards to
   * `onProgress` before the final result. The reply is parsed into a summary view.
   */
  async result(
    runId: string,
    opts: { readonly wait: boolean; readonly onProgress?: (card: ProgressCard) => void },
  ): Promise<RunResultView> {
    const capability = this.presentedCapability(runId);
    const client = await this.dialer.dialRun(runId);
    try {
      const reply = await client.request(
        envelope("result", { runId, wait: opts.wait }),
        { runCapability: capability },
        opts.wait && opts.onProgress ? (note) => opts.onProgress!(note.card) : undefined,
      );
      return this.parseRunResult(runId, requireResult(reply));
    } finally {
      await client.close();
    }
  }

  /** Request cancellation; returns the truthful running/not-running outcome. */
  async stop(runId: string): Promise<{ readonly stopped: boolean }> {
    const capability = this.presentedCapability(runId);
    const client = await this.dialer.dialRun(runId);
    try {
      const reply = await client.request(envelope("stop", { runId }), { runCapability: capability });
      const result = asRecord(requireResult(reply));
      return { stopped: result["stopped"] === true };
    } finally {
      await client.close();
    }
  }

  /**
   * Resume a run, optionally selecting a CLI-only revised script (F12). The
   * revised source is transmitted under the run capability and the receiver-derived
   * authority; strict-prefix replay is the supervisor's (section 6.1).
   */
  async resume(
    runId: string,
    revisedScript: string | undefined,
  ): Promise<RunResultView> {
    const capability = this.presentedCapability(runId);
    const client = await this.dialer.dialRun(runId);
    try {
      const params = revisedScript === undefined ? { runId } : { runId, revisedScript };
      const reply = await client.request(envelope("resume", params), { runCapability: capability });
      return this.parseRunResult(runId, requireResult(reply));
    } finally {
      await client.close();
    }
  }

  /**
   * Answer a suspended needs-input call, bound to the human identity on this
   * connection, the run, the operation and the exact revision (section 9.3).
   */
  async answer(
    args: { readonly runId: string; readonly opId: string; readonly revision: string; readonly answer: unknown },
    humanEvidence: string,
  ): Promise<AnswerOutcome> {
    const capability = this.presentedCapability(args.runId);
    const client = await this.dialer.dialRun(args.runId);
    try {
      const reply = await client.request(
        envelope("answer", { runId: args.runId, opId: args.opId, revision: args.revision, answer: args.answer }),
        { runCapability: capability, humanEvidence },
      );
      // Parse the shared, validated decision reply so a refusal is a refusal — never
      // read as an answered continuation (one source of truth for both sides).
      const parsed = parseDecisionReply(requireResult(reply));
      if (parsed.status === "unauthorized") {
        throw refusal("unauthorized", "the answer was not authorized", "present the run capability and a verified human identity");
      }
      if (parsed.status !== "answered") {
        const code = parsed.status === "refused" ? parsed.code : parsed.status;
        throw refusal(code, `the answer was refused (${code})`, "resolve the refusal and retry the answer");
      }
      return { runId: args.runId, opId: args.opId, answer: parsed.value, outcome: "answered" };
    } finally {
      await client.close();
    }
  }

  /** Approve or deny a paused approval gate, bound as the answer is (section 9.3). */
  async approve(
    args: { readonly runId: string; readonly opId: string; readonly revision: string; readonly decision: "approve" | "deny" },
    humanEvidence: string,
  ): Promise<ApproveOutcome> {
    const capability = this.presentedCapability(args.runId);
    const client = await this.dialer.dialRun(args.runId);
    try {
      const reply = await client.request(
        envelope("approve", { runId: args.runId, opId: args.opId, revision: args.revision, decision: args.decision }),
        { runCapability: capability, humanEvidence },
      );
      // Parse the shared, validated decision reply. A DENY propagates as a deny
      // (`approval-denied`), an APPROVE as `approved`, and any refusal/unauthorized is
      // raised as an error — never silently rendered as success (the review's
      // deny-treated-as-approve defect).
      const parsed = parseDecisionReply(requireResult(reply));
      if (parsed.status === "unauthorized") {
        throw refusal("unauthorized", "the decision was not authorized", "present the run capability and a verified human identity");
      }
      if (parsed.status === "refused") {
        throw refusal(parsed.code, `the decision was refused (${parsed.code})`, "resolve the refusal and retry the decision");
      }
      const outcome = parsed.status === "denied" ? "approval-denied" : parsed.status; // "approved" | "approval-denied"
      return { runId: args.runId, opId: args.opId, decision: args.decision, outcome };
    } finally {
      await client.close();
    }
  }

  /**
   * The explicit merge of exactly the selected verified commit ids into `destination`
   * at the expected integration base (spec 7.3 step 5). The run capability is presented
   * out of band; the receiver derives write authority from this connection and returns
   * the published merge or a typed refusal. The selection is never a branch name.
   */
  async merge(args: {
    readonly runId: string; readonly commitIds: readonly string[]; readonly destination: string; readonly expectedIntegrationBase: string;
  }): Promise<IpcMergeReply> {
    const params = parseIpcMergeParams({ runId: args.runId, commitIds: [...args.commitIds], destination: args.destination,
      expectedIntegrationBase: args.expectedIntegrationBase });
    const capability = this.presentedCapability(args.runId);
    const client = await this.dialer.dialRun(args.runId);
    try {
      const reply = await client.request(envelope("merge", params), { runCapability: capability });
      return parseIpcMergeReply(requireResult(reply));
    } finally {
      await client.close();
    }
  }

  private parseRunResult(runId: string, result: unknown): RunResultView {
    const record = asRecord(result);
    const status = typeof record["status"] === "string" ? record["status"] : "unknown";
    const blocked = Array.isArray(record["blockedOps"])
      ? (record["blockedOps"] as unknown[]).filter((o): o is string => typeof o === "string")
      : undefined;
    return {
      runId: typeof record["runId"] === "string" ? record["runId"] : runId,
      status,
      ...("value" in record ? { value: record["value"] } : {}),
      ...("meta" in record ? { meta: record["meta"] } : {}),
      ...(typeof record["error"] === "string" ? { error: record["error"] } : {}),
      ...(blocked ? { blockedOps: blocked } : {}),
      ...(Array.isArray(record["logs"])
        ? { logs: (record["logs"] as unknown[]).filter((line): line is unknown[] => Array.isArray(line)) }
        : {}),
    };
  }
}
