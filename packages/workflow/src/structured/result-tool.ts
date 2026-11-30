// The run/step/attempt-scoped result tool (spec section 9.7).
//
// The testable ACP wire contract for the OpenCode-via-ACP rung:
//   - **Session injection.** The runtime injects a one-shot result tool as an
//     entry in the ACP `session/new` request's `mcpServers`, scoped to one run,
//     one step and one attempt (per-run injection scope) — not a shared-config
//     tool.
//   - **Attempt-bound input.** The tool input is an outer envelope
//     `{ runId, stepId, attemptId, result }`; `result` stays exactly the
//     author's output schema, so the host validates the inner `result` against
//     the author's original schema.
//   - **Non-consuming callability probe.** Before sending the prompt the runtime
//     confirms the tool is callable with a non-consuming `tools/list` probe that
//     does not count as the one-shot submission; if the tool is absent the
//     attempt fails rather than scraping assistant text.
//   - **Receipt.** On the single accepted submission the runtime persists a
//     receipt (accepted, the attempt id, the SHA-256 of the output bytes). A
//     stale or conflicting submission (a superseded attempt, or a second
//     submission) is rejected.

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import { assertAuthorSchemaValid, validateAgainstAuthorSchema } from "./author-schema.ts";
import { rungFailure, type RungSettlement } from "./native.ts";
import type { AttemptBinding, ResultToolReceipt } from "../drivers/types.ts";
import type { BrokeredMount, McpBrokerTransport } from "../contracts/broker.ts";

/** The canonical name of the injected one-shot result tool. */
export const RESULT_TOOL_NAME = "afw_submit_result";

/** The descriptor injected into the ACP `session/new` request's `mcpServers`. */
export interface ResultToolDescriptor {
  /** The worker's existing allow-listed endpoint when injected through a broker. */
  readonly endpoint?: string;
  /** The MCP server/tool name. */
  readonly name: string;
  /** The injection scope: always per this one run/step/attempt. */
  readonly scope: AttemptBinding;
  /** The tool input schema: the outer envelope wrapping the author's schema. */
  readonly inputSchema: Record<string, unknown>;
}

/** Build the outer-envelope input schema wrapping the author's output schema. */
export function envelopeSchema(authorSchema: unknown): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      runId: { type: "string", minLength: 1 },
      stepId: { type: "string", minLength: 1 },
      attemptId: { type: "string", minLength: 1 },
      result: authorSchema,
    },
    required: ["runId", "stepId", "attemptId", "result"],
    additionalProperties: false,
  };
}

/** A submission to the result tool: the outer envelope. */
export interface ResultEnvelope {
  readonly runId: string;
  readonly stepId: string;
  readonly attemptId: string;
  readonly result: unknown;
}

/** The outcome of a submission. */
export type SubmitResult =
  | { readonly accepted: true; readonly result: unknown; readonly receipt: ResultToolReceipt }
  | { readonly accepted: false; readonly reason: string; readonly code?: "result-invalid" };

/** Reject lossy conversions (undefined, NaN, non-JSON objects) before accepting a payload. */
function snapshot(value: unknown): unknown {
  const bytes = JSON.stringify(value);
  if (bytes === undefined) throw new Error("Missing JSON payload");
  const copy: unknown = JSON.parse(bytes);
  if (!isDeepStrictEqual(value, copy)) throw new Error("Payload does not round-trip as JSON");
  return copy;
}

/**
 * One run/step/attempt-scoped result tool. It injects into `session/new`,
 * answers a non-consuming callability probe, and accepts **exactly one**
 * matching submission, persisting a receipt. A submission whose binding does not
 * match (a superseded attempt), or a second submission after one was accepted,
 * is rejected — so a stale or conflicting submission never settles the step, and
 * assistant text that merely looks like JSON (no submission at all) leaves the
 * tool with no receipt, which the ladder treats as a failure.
 */
export class ResultToolSession {
  readonly #binding: AttemptBinding;
  get binding(): AttemptBinding { return this.#binding; }
  private readonly authorSchema: unknown;
  #acceptedReceipt: ResultToolReceipt | undefined;
  #acceptedBytes: string | undefined;
  private invalid: Extract<SubmitResult, { accepted: false }> | undefined;

  constructor(binding: AttemptBinding, authorSchema: unknown) {
    this.authorSchema = structuredClone(authorSchema);
    assertAuthorSchemaValid(this.authorSchema);
    this.#binding = Object.freeze({ ...binding });
  }

  /** Mount a callable handler on the existing worker endpoint. */
  mount(broker: McpBrokerTransport): Promise<BrokeredMount> {
    return broker.mount({
      ...this.descriptor(), kind: "result-tool",
      invoke: (input) => {
        if (typeof input !== "object" || input === null || Array.isArray(input) ||
            !Object.hasOwn(input, "result") || Object.keys(input).length !== 4) {
          return { accepted: false, reason: "Invalid result envelope" };
        }
        return this.submit(input as ResultEnvelope);
      },
    });
  }

  /** The descriptor to inject into the ACP `session/new` request's `mcpServers`. */
  descriptor(): ResultToolDescriptor {
    return {
      name: RESULT_TOOL_NAME,
      scope: this.binding,
      inputSchema: envelopeSchema(structuredClone(this.authorSchema)),
    };
  }

  /**
   * The non-consuming callability probe. Given the tool names the child reports
   * from `tools/list`, confirm the one-shot result tool is present. Returns false
   * when it is absent (the attempt then fails rather than scraping text). This
   * never counts as the one-shot submission.
   */
  probeCallable(reportedTools: readonly string[]): boolean {
    return reportedTools.includes(RESULT_TOOL_NAME);
  }

  /** The persisted receipt once a submission has been accepted. */
  receipt(): ResultToolReceipt | undefined {
    return this.#acceptedReceipt;
  }

  /** The accepted inner result once a submission has been accepted. */
  result(): unknown {
    return this.#acceptedBytes === undefined ? undefined : JSON.parse(this.#acceptedBytes);
  }

  invalidSubmission() {
    return this.invalid;
  }

  /**
   * Submit the outer envelope. Accepts only when the binding matches this
   * attempt and nothing has been accepted yet; otherwise rejects. On accept it
   * validates the inner result and binds the receipt to the accepted JSON bytes.
   */
  submit(envelope: ResultEnvelope): SubmitResult {
    if (this.#acceptedReceipt !== undefined) {
      return {
        accepted: false,
        reason: "a submission was already accepted for this attempt; the second submission is rejected",
      };
    }
    if (
      envelope.runId !== this.binding.runId ||
      envelope.stepId !== this.binding.stepId ||
      envelope.attemptId !== this.binding.attemptId
    ) {
      return this.invalid = Object.freeze({
        accepted: false as const,
        reason:
          `submission binding (${envelope.runId}/${envelope.stepId}/${envelope.attemptId}) ` +
          `does not match the current attempt (${this.binding.runId}/${this.binding.stepId}/${this.binding.attemptId}); ` +
          "a superseded or stale attempt is rejected",
      });
    }
    try {
      const validated = validateAgainstAuthorSchema(this.authorSchema, snapshot(envelope.result));
      if (!validated.ok) throw new Error(validated.error);
      const bytes = JSON.stringify(validated.value);
      this.#acceptedReceipt = Object.freeze({
        attemptId: this.binding.attemptId,
        outputDigest: createHash("sha256").update(bytes).digest("hex"),
      });
      this.#acceptedBytes = bytes;
      return { accepted: true, result: this.result(), receipt: this.#acceptedReceipt };
    } catch (error) {
      this.invalid = Object.freeze({ accepted: false, code: "result-invalid", reason: (error as Error).message });
      return this.invalid;
    }
  }
}

/**
 * Settle the run/step/attempt-scoped **result-tool** rung (spec 3.2, 7.5) into the
 * transport-agnostic `RungSettlement`. The driver drives its own wire — the
 * non-consuming `tools/list` callability probe, then either the brokered mount's
 * accepted submission or a direct reply envelope — and settles the bound session here. This
 * core makes the section 3.2 decision and NEVER downgrades to text:
 *   - the tool is not callable (the LIVE probe is authoritative, so a contradictory
 *     `session/new` advertisement cannot rescue it) → failure `result-tool-absent`;
 *   - no submission arrived (assistant text only, even text that looks like JSON) →
 *     failure `result-tool-missing-submission`;
 *   - the submission was rejected (a stale/superseded attempt, a second submission,
 *     or an invalid inner result) → failure (`result-invalid` when the schema
 *     rejected it, else `result-tool-rejected-submission`);
 *   - the single matching submission was accepted → success carrying the value AND
 *     the attempt-bound receipt.
 * Every failure carries no receipt and no value: a missing required receipt is a
 * failure on the `result-tool` source, never a text success.
 */
export function settleResultToolRung(input: {
  /** Whether the live callability probe found the tool. */
  readonly callable: boolean;
  readonly session: ResultToolSession;
  readonly expected: AttemptBinding;
  /** The native/ACP session id, when the transport exposes one. */
  readonly nativeSessionId?: string;
}): RungSettlement {
  const source = "result-tool" as const;
  if (!input.callable) {
    return rungFailure(
      source,
      makeErrorEnvelope({
        code: "result-tool-absent",
        message:
          "the live callability probe did not find the run-scoped result tool, but the " +
          "capability record requires it; the attempt fails rather than scraping text",
        remediation:
          "inject the result tool in session/new and confirm it is callable before the prompt",
        retriable: true,
      }),
      input.nativeSessionId,
    );
  }
  const { session, expected } = input;
  const receipt = session.receipt();
  const result = session.result();
  if (!isDeepStrictEqual(expected, session.binding) || (receipt && (receipt.attemptId !== expected.attemptId ||
      receipt.outputDigest !== createHash("sha256").update(JSON.stringify(result)).digest("hex")))) {
    return rungFailure(source, makeErrorEnvelope({ code: "result-tool-binding-mismatch", message: "Result belongs to another attempt",
      remediation: "Settle with the current run, step and attempt", retriable: false }), input.nativeSessionId);
  }
  if (receipt) {
    return {
      outcome: "value", outputSource: source, value: result, resultToolReceipt: receipt,
      ...(input.nativeSessionId ? { nativeSessionId: input.nativeSessionId } : {}),
    };
  }
  const rejected = session.invalidSubmission();
  if (!rejected) {
    return rungFailure(
      source,
      makeErrorEnvelope({
        code: "result-tool-missing-submission",
        message:
          "the attempt produced no result-tool submission; text is never accepted in place " +
          "of the tool submission on the tool rung",
        remediation: "have the agent call the result tool with the outer envelope",
        retriable: true,
      }),
      input.nativeSessionId,
    );
  }
  return rungFailure(
    source,
    makeErrorEnvelope({
      code: rejected.code ?? "result-tool-rejected-submission",
      message: `the result-tool submission was rejected: ${rejected.reason}`,
      remediation: "submit exactly once with the current attempt's binding",
      retriable: true,
    }),
    input.nativeSessionId,
  );
}
