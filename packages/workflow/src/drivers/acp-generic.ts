// The `acp-generic` driver (spec sections 9.1, 9.7).
//
// An Agent Client Protocol (ACP) client over stdio to `opencode acp`. Structured
// output uses the **run/step/attempt-scoped result tool** injected in the
// `session/new` request's `mcpServers`, confirmed by a **non-consuming
// `tools/list` callability probe that is authoritative** (if the live probe says
// the tool is absent the attempt fails, whatever `session/new` advertised),
// submitted through the **outer envelope** `{ runId, stepId, attemptId, result }`,
// with a persisted receipt and rejection of a stale/second submission (9.7). When
// no result tool is available the driver falls to the extract/validate/**repair**
// rung, which re-prompts once in the same session on bad output. The host always
// validates the inner result against the author's schema.
//
// Failed attempts are represented truthfully in the journal contract: a
// result-tool-rung failure carries a `failure` (never a `value`) and an
// attempt-bound receipt, so the settle is journalable yet unambiguously a failure.
//
// The ACP wire is driven through a transport seam so the unit tests exercise the
// contract offline with a scripted transport; the real `opencode acp` connection
// is probed on the Windows runner (T11).

import { createHash } from "node:crypto";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import type { CapabilityRecord, ErrorEnvelope } from "@afw/schemas";
import { acpGenericTemplate } from "../capability.ts";
import { validateAgainstAuthorSchema } from "../structured/author-schema.ts";
import {
  RESULT_TOOL_NAME,
  ResultToolSession,
  type ResultEnvelope,
  type ResultToolDescriptor,
} from "../structured/result-tool.ts";
import type {
  AgentDriver,
  AttemptBinding,
  CancelResult,
  DispatchRequest,
  DriverContext,
  ResultToolReceipt,
  Settlement,
} from "./types.ts";

/** The provider's reply to a prompt over ACP. */
export type AcpPromptReply =
  | { readonly kind: "result-tool"; readonly envelope: ResultEnvelope }
  | { readonly kind: "text"; readonly text: string };

/** The ACP transport seam. */
export interface AcpTransport {
  /**
   * Whether this transport performs a REAL OS process launch (`os-process`) or is a
   * scripted/in-process stand-in (`scripted`). The driver reports `in-process` only
   * for a `scripted` transport; any other transport (including one that omits this)
   * is treated as a real launch (review T11 finding B1).
   */
  readonly launch?: "os-process" | "scripted";
  /** `session/new` with the injected result tool; returns the tools the session reports. */
  sessionNew(
    descriptor: ResultToolDescriptor,
    req: DispatchRequest,
  ): Promise<{ sessionId: string; reportedTools: string[] }>;
  /** Non-consuming `tools/list` (or a ping); returns the tool names in the session. */
  toolsList(sessionId: string): Promise<string[]>;
  /** Send the prompt and return the provider's reply. */
  prompt(sessionId: string, req: DispatchRequest): Promise<AcpPromptReply>;
}

/** The structured-output mode the driver runs in (from the capability record). */
export type AcpStructuredMode = "tool" | "repair";

/** An attempt-bound receipt over the failed attempt's error (keeps a failure journalable). */
function failedAttemptReceipt(attemptId: string, failure: ErrorEnvelope): ResultToolReceipt {
  // Not an "accepted output": the settle carries `failure` and no `value`, so the
  // outcome is unambiguous. The receipt binds the attempt id and digests the
  // failure, so a receipt-less result-tool failure is recorded truthfully rather
  // than silently dropped (the journal contract requires a receipt for the source).
  return {
    attemptId,
    outputDigest: createHash("sha256")
      .update(`failed-attempt|${failure.code}|${failure.message}`, "utf8")
      .digest("hex"),
  };
}

/** The `acp-generic` driver. */
export class AcpGenericDriver implements AgentDriver {
  readonly id = "acp-generic";
  readonly version = "0.0.0";
  /**
   * Real OS launch unless the transport is explicitly scripted. The supervisor uses
   * this to refuse a real dispatch when no verified OS confinement is established.
   */
  readonly launch: "os-process" | "in-process";
  private readonly transport: AcpTransport;
  private readonly mode: AcpStructuredMode;

  constructor(transport: AcpTransport, mode: AcpStructuredMode = "tool") {
    this.transport = transport;
    this.mode = mode;
    this.launch = transport.launch === "scripted" ? "in-process" : "os-process";
  }

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return acpGenericTemplate(ctx.hostOS, ctx.model);
  }

  async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    const binding: AttemptBinding = {
      runId: req.runId,
      stepId: req.stepId,
      attemptId: req.attemptId,
    };
    const session = new ResultToolSession(binding, req.schema ?? true);

    // Session injection: the one-shot result tool travels in the `session/new`
    // request's mcpServers, scoped to this run/step/attempt.
    const mount = ctx?.broker && this.mode === "tool" ? await session.mount(ctx.broker) : undefined;
    try {
      const descriptor = { ...session.descriptor(), ...(mount ? { endpoint: mount.endpoint } : {}) };
      const { sessionId } = await this.transport.sessionNew(descriptor, req);
      if (this.mode === "tool") return await this.dispatchTool(req, session, sessionId, !!mount);
      return await this.dispatchRepair(req, sessionId);
    } finally {
      await mount?.unmount();
    }
  }

  /** The result-tool rung with the authoritative non-consuming callability probe. */
  private async dispatchTool(
    req: DispatchRequest,
    session: ResultToolSession,
    sessionId: string,
    brokered: boolean,
  ): Promise<Settlement> {
    // Non-consuming callability probe: the LIVE `tools/list` is authoritative. A
    // contradictory `session/new` advertisement does not rescue an absent tool;
    // the attempt fails rather than scraping text.
    const listed = await this.transport.toolsList(sessionId);
    if (!session.probeCallable(listed)) {
      return this.failure(
        req,
        makeErrorEnvelope({
          code: "result-tool-absent",
          message:
            "the live tools/list probe did not find the run-scoped result tool in the " +
            "child session, but the capability record requires it; the attempt fails " +
            "rather than scraping text",
          remediation:
            "ensure the result tool is injected in session/new and callable before the prompt",
          retriable: true,
        }),
        "result-tool", !brokered,
      );
    }

    const reply = await this.transport.prompt(sessionId, req);
    const receipt = session.receipt();
    const submission = brokered
      ? (receipt ? { accepted: true as const, receipt, result: session.result() } : session.invalidSubmission())
      : (reply.kind === "result-tool" ? session.submit(reply.envelope) : undefined);
    if (!submission) {
      // Assistant text (even if it looks like valid JSON) arriving without the
      // required result-tool submission must fail — text is never accepted in
      // place of the tool submission on the tool rung.
      return this.failure(
        req,
        makeErrorEnvelope({
          code: "result-tool-missing-submission",
          message:
            "the attempt produced assistant text but no result-tool submission; " +
            "text is never accepted in place of the tool submission on the tool rung",
          remediation: "have the agent call the result tool with the outer envelope",
          retriable: true,
        }),
        "result-tool", !brokered,
      );
    }

    if (!submission.accepted) {
      return this.failure(
        req,
        makeErrorEnvelope({
          code: submission.code ?? "result-tool-rejected-submission",
          message: `the result-tool submission was rejected: ${submission.reason}`,
          remediation: "submit exactly once with the current attempt's binding",
          retriable: true,
        }),
        "result-tool", !brokered,
      );
    }
    return {
      opId: req.opId,
      outcome: "value",
      value: submission.result,
      usage: { driver: "acp-generic" },
      sideEffect: "none",
      outputSource: "result-tool",
      resultToolReceipt: submission.receipt,
      nativeSessionId: sessionId,
      raw: { driver: "acp-generic" },
    };
  }

  /** The extract/validate/repair rung: re-prompt once in the same session on bad output. */
  private async dispatchRepair(req: DispatchRequest, sessionId: string): Promise<Settlement> {
    const first = await this.transport.prompt(sessionId, req);
    const firstValue = first.kind === "text" ? this.extractJson(first.text) : undefined;
    if (firstValue !== undefined) {
      const validated = this.hostValidate(req, firstValue);
      if (validated.ok) {
        return this.repairSuccess(req, validated.value, sessionId);
      }
    }

    // Bad output: one bounded same-session repair, a distinct attempt binding.
    const repairReq: DispatchRequest = { ...req, attemptId: `${req.attemptId}-repair` };
    const repaired = await this.transport.prompt(sessionId, repairReq);
    if (repaired.kind !== "text") {
      return this.failure(
        req,
        makeErrorEnvelope({
          code: "repair-no-text",
          message: "the repair rung expected assistant text but received none",
          remediation: "ensure the session returns an assistant message",
          retriable: true,
        }),
        "repair",
      );
    }
    const extracted = this.extractJson(repaired.text);
    if (extracted === undefined) {
      return this.failure(
        req,
        makeErrorEnvelope({
          code: "repair-extract-failed",
          message: "no JSON value could be extracted from the assistant text after repair",
          remediation: "re-prompt asking for a strict JSON response",
          retriable: true,
        }),
        "repair",
      );
    }
    const validated = this.hostValidate(req, extracted);
    if (!validated.ok) {
      return this.failure(req, validated.failure, "repair");
    }
    return this.repairSuccess(req, validated.value, sessionId);
  }

  private repairSuccess(req: DispatchRequest, value: unknown, sessionId: string): Settlement {
    return {
      opId: req.opId,
      outcome: "value",
      value,
      usage: { driver: "acp-generic" },
      sideEffect: "none",
      outputSource: "repair",
      nativeSessionId: sessionId,
      raw: { driver: "acp-generic" },
    };
  }

  private hostValidate(
    req: DispatchRequest,
    value: unknown,
  ): { ok: true; value: unknown } | { ok: false; failure: ErrorEnvelope } {
    // A boolean `false` schema is a real schema (admits no value); only an ABSENT
    // schema skips validation. Presence is tested with `!== undefined`.
    if (req.schema === undefined) return { ok: true, value };
    const validation = validateAgainstAuthorSchema(req.schema, value);
    if (validation.ok) return { ok: true, value: validation.value };
    return {
      ok: false,
      failure: makeErrorEnvelope({
        code: "result-invalid",
        message: `the structured result failed host validation: ${validation.error}`,
        remediation: "tighten the prompt or schema so the result conforms",
        retriable: true,
      }),
    };
  }

  private extractJson(text: string): unknown {
    const trimmed = text.trim();
    try {
      return JSON.parse(trimmed);
    } catch {
      const start = trimmed.indexOf("{");
      const end = trimmed.lastIndexOf("}");
      if (start >= 0 && end > start) {
        try {
          return JSON.parse(trimmed.slice(start, end + 1));
        } catch {
          return undefined;
        }
      }
      return undefined;
    }
  }

  private failure(
    req: DispatchRequest,
    failure: ErrorEnvelope,
    outputSource: "result-tool" | "repair",
    legacyFailureReceipt = false,
  ): Settlement {
    return {
      opId: req.opId,
      outcome: "failure",
      failure,
      usage: { driver: "acp-generic" },
      sideEffect: "none",
      outputSource,
      // The journal contract requires a receipt whenever outputSource is
      // result-tool, success OR failure; attach an accepted-submission receipt
      // when one exists, else an attempt-bound failed-attempt receipt. A repair
      // failure needs none.
      ...(legacyFailureReceipt
        ? { resultToolReceipt: failedAttemptReceipt(req.attemptId, failure) }
        : {}),
      raw: { driver: "acp-generic", failure: true },
    };
  }

  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

/** A scripted ACP transport for offline tests. */
export class ScriptedAcpTransport implements AcpTransport {
  /** Scripted: no real process is launched, so the driver counts as in-process. */
  readonly launch = "scripted" as const;
  readonly events: string[] = [];
  /** Tools the live `tools/list` probe reports (authoritative). */
  private readonly toolsListed: boolean;
  /** Tools the `session/new` response advertises (NOT authoritative). */
  private readonly sessionAdvertises: boolean;
  private readonly replyFor: (req: DispatchRequest) => AcpPromptReply;
  private sessionCounter = 0;

  constructor(opts: {
    /** Whether the live `tools/list` probe reports the tool (default = toolsPresent). */
    toolsPresent?: boolean;
    /** Whether `tools/list` reports it; overrides `toolsPresent` when set. */
    toolsListed?: boolean;
    /** Whether `session/new` advertises it; overrides `toolsPresent` when set. */
    sessionAdvertises?: boolean;
    reply: (req: DispatchRequest) => AcpPromptReply;
  }) {
    const base = opts.toolsPresent ?? true;
    this.toolsListed = opts.toolsListed ?? base;
    this.sessionAdvertises = opts.sessionAdvertises ?? base;
    this.replyFor = opts.reply;
  }

  async sessionNew(
    descriptor: ResultToolDescriptor,
    _req: DispatchRequest,
  ): Promise<{ sessionId: string; reportedTools: string[] }> {
    this.sessionCounter += 1;
    this.events.push(`session/new injected=${descriptor.name} scope=${descriptor.scope.attemptId}`);
    return {
      sessionId: "acp-session-1",
      reportedTools: this.sessionAdvertises ? [descriptor.name] : [],
    };
  }

  async toolsList(sessionId: string): Promise<string[]> {
    this.events.push(`tools/list ${sessionId}`);
    return this.toolsListed ? [RESULT_TOOL_NAME] : [];
  }

  async prompt(sessionId: string, req: DispatchRequest): Promise<AcpPromptReply> {
    this.events.push(`prompt ${sessionId} attempt=${req.attemptId}`);
    return this.replyFor(req);
  }
}
