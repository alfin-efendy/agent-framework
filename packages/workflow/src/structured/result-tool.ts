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
import type { AttemptBinding, ResultToolReceipt } from "../drivers/types.ts";

/** The canonical name of the injected one-shot result tool. */
export const RESULT_TOOL_NAME = "afw_submit_result";

/** The descriptor injected into the ACP `session/new` request's `mcpServers`. */
export interface ResultToolDescriptor {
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
  | { readonly accepted: false; readonly reason: string };

/** SHA-256 hex over the canonical JSON of the submitted result. */
function outputDigest(result: unknown): string {
  return createHash("sha256").update(JSON.stringify(result ?? null), "utf8").digest("hex");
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
  readonly binding: AttemptBinding;
  private readonly authorSchema: unknown;
  private acceptedReceipt: ResultToolReceipt | undefined;
  private acceptedResult: unknown;

  constructor(binding: AttemptBinding, authorSchema: unknown) {
    this.binding = binding;
    this.authorSchema = authorSchema;
  }

  /** The descriptor to inject into the ACP `session/new` request's `mcpServers`. */
  descriptor(): ResultToolDescriptor {
    return {
      name: RESULT_TOOL_NAME,
      scope: this.binding,
      inputSchema: envelopeSchema(this.authorSchema),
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
    return this.acceptedReceipt;
  }

  /** The accepted inner result once a submission has been accepted. */
  result(): unknown {
    return this.acceptedResult;
  }

  /**
   * Submit the outer envelope. Accepts only when the binding matches this
   * attempt and nothing has been accepted yet; otherwise rejects. On accept it
   * persists a receipt over the inner result bytes and returns the inner result
   * for the host to validate against the author's schema.
   */
  submit(envelope: ResultEnvelope): SubmitResult {
    if (this.acceptedReceipt !== undefined) {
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
      return {
        accepted: false,
        reason:
          `submission binding (${envelope.runId}/${envelope.stepId}/${envelope.attemptId}) ` +
          `does not match the current attempt (${this.binding.runId}/${this.binding.stepId}/${this.binding.attemptId}); ` +
          "a superseded or stale attempt is rejected",
      };
    }
    const receipt: ResultToolReceipt = {
      attemptId: this.binding.attemptId,
      outputDigest: outputDigest(envelope.result),
    };
    this.acceptedReceipt = receipt;
    this.acceptedResult = envelope.result;
    return { accepted: true, result: envelope.result, receipt };
  }
}
