// The supervisor MCP handlers (spec section 9.4).
//
// The minimal MCP route is a `workflow_run` / `workflow_status` pair, enough for
// G-D (an MCP child run). The handlers live here, in `@afw/workflow`, and the
// fixture server mounts them through the typed registration/mounting contract
// published by `@afw/schemas` — so neither package depends on the other and the
// MCP route and the CLI route reach the **same** supervisor with the **same**
// authority checks.
//
//   - `workflow_run` is the child-creation endpoint over MCP: a worker presents
//     its parent-bound child credential as `callerEvidence`. A request carrying
//     no valid credential is rejected fail-closed (a credential-less worker is
//     never a fresh initial caller; a fresh top-level caller uses the trusted
//     control channel, not this endpoint).
//   - `workflow_status` returns the progress card, authenticated by the run
//     capability presented as `callerEvidence`.

import { createHash } from "node:crypto";
import { evidenceOutcome, failureOutcome, makeErrorEnvelope } from "@afw/mcp-kit";
import type { JsonValue } from "@afw/mcp-kit";
import type {
  SupervisorHandlerRequest,
  SupervisorHandlerResult,
  LegacySupervisorMcpRegistration,
} from "@afw/schemas";
import type { Grant } from "../permissions/grant.ts";
import { ControlError, type RunRequest, type Supervisor } from "./supervisor.ts";

function failure(code: string, message: string, remediation: string): SupervisorHandlerResult {
  return {
    outcome: failureOutcome(
      makeErrorEnvelope({ code, message, remediation, retriable: false }),
    ),
  };
}

const RUN_INPUT_SCHEMA = {
  type: "object",
  properties: {
    script: { type: "string", minLength: 1 },
    scriptId: { type: "string", minLength: 1 },
    driverId: { type: "string", minLength: 1 },
    args: {},
    requestedGrant: { type: "object" },
  },
  required: ["script", "scriptId", "driverId"],
  additionalProperties: false,
} as const;

const STATUS_INPUT_SCHEMA = {
  type: "object",
  properties: {
    runId: { type: "string", minLength: 1 },
  },
  required: ["runId"],
  additionalProperties: false,
} as const;

/**
 * Build the supervisor MCP registration. `projectPolicy` is the trusted on-disk
 * policy (or a grant, for tests); it is read by the supervisor, never from the
 * request.
 */
export function createSupervisorRegistration(
  supervisor: Supervisor,
  projectPolicy: Grant | string,
): LegacySupervisorMcpRegistration {
  return {
    handlers: {
      workflow_run: {
        name: "workflow_run",
        creationScope: "child",
        title: "Start a child workflow run",
        description:
          "Start a parent-bound child workflow run. The worker must present its " +
          "run-scoped child credential; a request without one is rejected.",
        inputSchema: RUN_INPUT_SCHEMA,
        invoke: async (request: SupervisorHandlerRequest): Promise<SupervisorHandlerResult> => {
          const args = (request.args ?? {}) as Record<string, unknown>;
          const runRequest: Omit<RunRequest, "callerGrant" | "parentRunId" | "childCredentialDigest"> = {
            script: String(args["script"]),
            scriptId: String(args["scriptId"]),
            driverId: String(args["driverId"]),
            args: args["args"],
            ...(args["requestedGrant"]
              ? { requestedGrant: args["requestedGrant"] as Grant }
              : {}),
          };
          try {
            const result = await supervisor.createChildRun(
              request.callerEvidence,
              runRequest,
              projectPolicy,
            );
            return {
              outcome: evidenceOutcome({
                evidenceLevel: result.status === "completed" ? "verified" : "unverified",
                value: {
                  runId: result.runId,
                  status: result.status,
                  resolvedLevel: result.resolvedGrant.level,
                },
                hashes: [
                  { algo: "sha-256", value: hashString(`${result.runId}:${result.status}`) },
                ],
              }),
            };
          } catch (err) {
            if (err instanceof ControlError) {
              return { outcome: failureOutcome(err.envelope) };
            }
            return failure(
              "run-failed",
              `the child run could not be started: ${String(err)}`,
              "inspect the supervisor logs and retry",
            );
          }
        },
      },
      workflow_status: {
        name: "workflow_status",
        title: "Read a workflow run's progress card",
        description:
          "Return the progress card for a run, authenticated by the run capability " +
          "presented as caller evidence.",
        inputSchema: STATUS_INPUT_SCHEMA,
        invoke: async (request: SupervisorHandlerRequest): Promise<SupervisorHandlerResult> => {
          const args = (request.args ?? {}) as Record<string, unknown>;
          const runId = String(args["runId"]);
          if (!request.callerEvidence) {
            return failure(
              "unauthorized",
              "status requires the run capability as caller evidence",
              "present the run capability delivered at run creation",
            );
          }
          try {
            const card = supervisor.status(runId, request.callerEvidence);
            return {
              outcome: evidenceOutcome({
                evidenceLevel: "verified",
                value: card as unknown as JsonValue,
                hashes: [{ algo: "sha-256", value: hashString(JSON.stringify(card)) }],
              }),
            };
          } catch (err) {
            if (err instanceof ControlError) {
              return { outcome: failureOutcome(err.envelope) };
            }
            return failure(
              "status-failed",
              `status could not be read: ${String(err)}`,
              "verify the run id and the run capability",
            );
          }
        },
      },
    },
  };
}

function hashString(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
