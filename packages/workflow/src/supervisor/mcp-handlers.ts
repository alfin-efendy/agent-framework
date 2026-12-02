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
import { createSupervisorMcpMountPoint } from "@afw/schemas";
import type {
  Grant as SchemaGrant,
  SupervisorHandlerRequest,
  SupervisorHandlerResult,
  SupervisorMcpHandler,
  SupervisorMcpRegistration,
  SupervisorReaderGrant,
  LegacySupervisorMcpRegistration,
} from "@afw/schemas";
import { intersectGrants, type Grant } from "../permissions/grant.ts";
import { ControlError } from "../contracts/control-error.ts";
import type { RunRequest, Supervisor } from "./supervisor.ts";
import type { IpcOperationName } from "@afw/schemas";

/** The schema-shaped grant (mutable arrays) and the supervisor grant (readonly) are
 * structurally identical; one cast at the receiver aligns their type origins. */
function asSupervisorGrant(grant: SchemaGrant): Grant {
  return grant as unknown as Grant;
}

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

// --- The full always-on `workflow` family (spec 8.3) ---------------------------
//
// Phase 1 mounts the five always-on tools plus the distinct child-creation endpoint
// through the extended two-name registration contract. Run creation is a two-name
// mount: `workflow_run` is the TOP-LEVEL creation path on the trusted control
// channel (the ceiling is supplied by the authenticated receiver in
// `request.creation.grant`, never from the request), and `childRunCreation` is the
// child-only path a worker reaches with its parent-bound child credential. Only the
// run id reaches model-visible content; the capability is delivered on the private
// reply channel. `workflow_result { wait }` streams progress notifications.

const RESULT_INPUT_SCHEMA = {
  type: "object",
  properties: { runId: { type: "string", minLength: 1 }, wait: { type: "boolean" } },
  required: ["runId"],
  additionalProperties: false,
} as const;

/**
 * The installed workflow-guidance catalog (spec 8.3): per-topic guidance bytes the
 * production `workflow_guide` handler selects from, so a `topic` argument actually
 * changes the returned bytes instead of always returning a fixed note. Published so a
 * consumer (and the byte-parity test) can resolve the exact bytes independently of the
 * handler. A minimal real catalog — not a test fixture.
 */
export const WORKFLOW_GUIDE_CATALOG: Readonly<Record<string, string>> = Object.freeze({
  overview:
    "The afw workflow family. Create a run with workflow_run (child creation presents the " +
    "parent-bound child credential); read progress with workflow_status; read the terminal " +
    "result with workflow_result { wait }; stop a run with workflow_stop. Authority is derived " +
    "at the receiver; a run capability is delivered only on the private creation handoff.",
  creation:
    "workflow_run starts a parent-bound child run on the distinct child-creation route: the " +
    "worker presents its run-scoped child credential as caller evidence. A credential-less " +
    "request is never a fresh top-level caller (use the trusted control channel for that). The " +
    "receiver resolves driver eligibility, the effective grant and the interaction policy.",
  results:
    "workflow_result reads a run's outcome, authenticated by the run capability. A non-waiting " +
    "read returns a pending snapshot immediately; with { wait } it streams the current card and " +
    "resolves with the terminal value or error. A large value is summary-first behind a " +
    "capability-checked handle.",
  decisions:
    "A suspended needs-input question is answered, and a paused approval gate is approved or " +
    "denied, through the authenticated decision operations: each requires the run capability and " +
    "a trusted interactive human identity bound to the connection, the run, the operation and the " +
    "exact revision. A deny is a deny; a refusal is a refusal.",
});

/** The installed guidance topics, in canonical order (the `topic` selector's domain). */
export const WORKFLOW_GUIDE_TOPICS: readonly string[] = Object.freeze(Object.keys(WORKFLOW_GUIDE_CATALOG).sort());

/** The default topic returned when a caller selects none. */
export const WORKFLOW_GUIDE_DEFAULT_TOPIC = "overview";

/**
 * Resolve the installed guidance bytes for a topic. An absent topic selects the
 * default; an UNKNOWN topic returns `undefined` so the handler fails closed rather than
 * silently returning a fixed note (the review's "ignores its topic" defect).
 */
export function workflowGuideBytes(topic?: string): string | undefined {
  if (topic === undefined) return WORKFLOW_GUIDE_CATALOG[WORKFLOW_GUIDE_DEFAULT_TOPIC];
  return Object.hasOwn(WORKFLOW_GUIDE_CATALOG, topic) ? WORKFLOW_GUIDE_CATALOG[topic] : undefined;
}

const GUIDE_INPUT_SCHEMA = {
  type: "object",
  properties: { topic: { type: "string" } },
  additionalProperties: false,
} as const;

function evidence(value: JsonValue, level: "verified" | "unverified" = "verified"): SupervisorHandlerResult {
  return {
    outcome: evidenceOutcome({
      evidenceLevel: level,
      value,
      hashes: [{ algo: "sha-256", value: hashString(JSON.stringify(value)) }],
    }),
  };
}

function runRequestFromArgs(args: Record<string, unknown>): Omit<RunRequest, "callerGrant" | "capability" | "onCreated"> {
  return {
    script: String(args["script"]),
    scriptId: String(args["scriptId"]),
    driverId: String(args["driverId"]),
    args: args["args"],
    ...(args["requestedGrant"] ? { requestedGrant: args["requestedGrant"] as Grant } : {}),
  };
}

/** Trusted composition options for the in-process `workflow` family. */
export interface SupervisorMcpFamilyOptions {
  /**
   * The connection's LIVE reader grant for one request (spec 6.1, plan 1.1 item 9b),
   * supplied by the trusted mount that authenticated the connection — never read from
   * the request's arguments or evidence. Consulted on EVERY read (`workflow_status`,
   * `workflow_result`, and again when a waiting result completes), so a reader narrowed
   * mid-wait is refused the broad value. When configured, a connection with no live
   * grant (`undefined`) fails CLOSED to the read-only default, exactly as the IPC owner
   * authority does for a sessionless reader.
   */
  readonly readerGrant?: (request: SupervisorHandlerRequest) => Grant | undefined;
}

/**
 * Build the full `workflow` family registration (spec 8.3), validated and frozen by
 * the shared mount point. `projectPolicy` is read by the supervisor, never from a
 * request. The returned registration carries the five control handlers plus the
 * distinct child-creation handler.
 */
export function createSupervisorMcpFamily(
  supervisor: Supervisor,
  projectPolicy: Grant | string,
  options: SupervisorMcpFamilyOptions = {},
): SupervisorMcpRegistration {
  return createWorkflowMcpRegistration({ supervisor, projectPolicy, ...(options.readerGrant ? { readerGrant: options.readerGrant } : {}) });
}

/**
 * The live reader grant of one request (plan 1.1 item 9b; review B2). EVERY status,
 * progress and result delivery is authorized against it, and it is re-read on every
 * delivery. Its sources are both trusted and both consulted: the request's own
 * `readerGrant` (the contract field the authenticated mount supplies for the connection;
 * never a request argument) and the composition's resolver. With both, the reader holds
 * only what BOTH grant (their intersection); a mount that supplies neither, or a source
 * that reports no live grant, fails CLOSED to the read-only default — a direct mount never
 * skips the reader check.
 */
function liveReader(
  supervisor: Supervisor, resolve: SupervisorMcpFamilyOptions["readerGrant"], request: SupervisorHandlerRequest,
): { readonly liveReaderGrant: () => Grant } {
  const connection = typeof request.readerGrant === "function" ? request.readerGrant : undefined;
  return {
    liveReaderGrant: () => {
      const grants: Grant[] = [];
      if (connection) {
        const live = readerGrantOf(connection());
        if (!live) return supervisor.resolvedGrantFallback();
        grants.push(live);
      }
      if (resolve) {
        const composed = resolve(request);
        if (!composed) return supervisor.resolvedGrantFallback();
        grants.push(composed);
      }
      const [only, ...rest] = grants;
      if (!only) return supervisor.resolvedGrantFallback();
      return rest.length === 0 ? only : intersectGrants(grants);
    },
  };
}

/**
 * A live connection grant as a runtime `Grant` (a fresh copy; never shared with the mount).
 * Each field is carried explicitly and checked by the return type, so a future shape
 * divergence between the contract's reader grant and the runtime grant fails to compile.
 */
function readerGrantOf(live: SupervisorReaderGrant | undefined): Grant | undefined {
  if (!live || typeof live !== "object") return undefined;
  const grant: Grant = {
    level: live.level,
    tools: { allow: [...live.tools.allow], deny: [...live.tools.deny] },
    network: live.network,
    ...(live.enforcement !== undefined ? { enforcement: live.enforcement } : {}),
  };
  return grant;
}

type ForwardWorkflow = (
  op: Extract<IpcOperationName, "run" | "create-child" | "status" | "result" | "stop">,
  request: SupervisorHandlerRequest,
) => Promise<SupervisorHandlerResult>;

/** Mount the same tool contracts on a front end that forwards to the daemon. */
export function createForwardedWorkflowMcpFamily(forward: ForwardWorkflow): SupervisorMcpRegistration {
  return createWorkflowMcpRegistration({ forward });
}

function createWorkflowMcpRegistration(
  backend: { supervisor: Supervisor; projectPolicy: Grant | string; readerGrant?: SupervisorMcpFamilyOptions["readerGrant"] } |
    { forward: ForwardWorkflow },
): SupervisorMcpRegistration {
  const topLevelRun: SupervisorMcpHandler = {
    name: "workflow_run",
    creationScope: "top-level",
    title: "Start a top-level workflow run",
    description:
      "Start a top-level run on the trusted control channel. The ceiling is derived " +
      "at the receiver; the run id is returned and the capability is delivered privately.",
    inputSchema: RUN_INPUT_SCHEMA,
    invoke: async (request): Promise<SupervisorHandlerResult> => {
      if ("forward" in backend) return backend.forward("run", request);
      const { supervisor, projectPolicy } = backend;
      if (request.creation?.scope !== "top-level" || !request.creation.grant) {
        return failure("unauthorized", "a top-level run requires an authenticated creation route",
          "create the run on the trusted control channel");
      }
      try {
        const created = await supervisor.createDetachedRun(
          runRequestFromArgs((request.args ?? {}) as Record<string, unknown>),
          projectPolicy,
          {
            ceiling: asSupervisorGrant(request.creation.grant),
            deliver: (handoff) => request.creation!.privateReply.deliver({ runId: handoff.runId, runCapability: handoff.runCapability }),
          },
        );
        // Only the run id reaches model-visible tool content (spec 8.3).
        return evidence({ runId: created.runId }, "unverified");
      } catch (err) {
        return err instanceof ControlError
          ? { outcome: failureOutcome(err.envelope) }
          : failure("run-failed", `the run could not be started: ${String(err)}`, "inspect the supervisor and retry");
      }
    },
  };

  const childRunCreation: SupervisorMcpHandler = {
    name: "workflow_run",
    creationScope: "child",
    title: "Start a child workflow run",
    description:
      "Start a parent-bound child run. The worker presents its run-scoped child " +
      "credential; a credential-less request is never a fresh top-level caller.",
    inputSchema: RUN_INPUT_SCHEMA,
    invoke: async (request): Promise<SupervisorHandlerResult> => {
      if ("forward" in backend) return backend.forward("create-child", request);
      const { supervisor, projectPolicy } = backend;
      if (request.creation?.scope !== "child" || !request.creation.grant) {
        return failure("unauthorized", "child creation requires the child-only route",
          "present the parent-bound child credential");
      }
      try {
        const created = await supervisor.createDetachedChild(
          request.callerEvidence,
          runRequestFromArgs((request.args ?? {}) as Record<string, unknown>),
          projectPolicy,
          (handoff) => request.creation!.privateReply.deliver({ runId: handoff.runId, runCapability: handoff.runCapability }),
        );
        return evidence({ runId: created.runId }, "unverified");
      } catch (err) {
        return err instanceof ControlError
          ? { outcome: failureOutcome(err.envelope) }
          : failure("run-failed", `the child run could not be started: ${String(err)}`, "inspect the supervisor and retry");
      }
    },
  };

  const status: SupervisorMcpHandler = {
    name: "workflow_status",
    title: "Read a workflow run's progress card",
    description: "Return the progress card for a run, authenticated by the run capability.",
    inputSchema: STATUS_INPUT_SCHEMA,
    invoke: async (request): Promise<SupervisorHandlerResult> => {
      if ("forward" in backend) return backend.forward("status", request);
      const { supervisor } = backend;
      if (!request.callerEvidence) return failure("unauthorized", "status requires the run capability", "present the run capability");
      try {
        const runId = String((request.args as { runId: unknown }).runId);
        return evidence(supervisor.status(runId, request.callerEvidence,
          liveReader(supervisor, backend.readerGrant, request)) as unknown as JsonValue);
      } catch (err) {
        return err instanceof ControlError ? { outcome: failureOutcome(err.envelope) }
          : failure("status-failed", `status could not be read: ${String(err)}`, "verify the run id and capability");
      }
    },
  };

  const result: SupervisorMcpHandler = {
    name: "workflow_result",
    emitsProgress: true,
    title: "Read a workflow run's result",
    description: "Return a run's result, authenticated by the run capability; with wait, stream progress then the final result.",
    inputSchema: RESULT_INPUT_SCHEMA,
    invoke: async (request): Promise<SupervisorHandlerResult> => {
      if ("forward" in backend) return backend.forward("result", request);
      const { supervisor } = backend;
      if (!request.callerEvidence) return failure("unauthorized", "result requires the run capability", "present the run capability");
      const args = (request.args ?? {}) as { runId: unknown; wait?: unknown };
      const runId = String(args.runId);
      const wait = args.wait === true;
      // The connection's LIVE reader grant, re-read on every authorization (plan 1.1 item 9b).
      const reader = liveReader(supervisor, backend.readerGrant, request);
      try {
        if (wait && request.onProgress) {
          try { request.onProgress({ runId, card: supervisor.status(runId, request.callerEvidence, reader) }); }
          catch { /* progress is best-effort */ }
        }
        const onProgress = request.onProgress;
        const outcome = await supervisor.result(runId, request.callerEvidence, {
          wait, ...reader,
          // Subscribe to LIVE run changes so a later phase/question/approval reaches this
          // waiting result (#8); the card is identity-checked to this run in result().
          ...(wait && onProgress ? { onProgress: (card) => { try { onProgress({ runId, card }); } catch { /* best-effort */ } } } : {}),
        });
        return evidence(outcome as unknown as JsonValue, outcome.status === "completed" ? "verified" : "unverified");
      } catch (err) {
        return err instanceof ControlError ? { outcome: failureOutcome(err.envelope) }
          : failure("result-failed", `the result could not be read: ${String(err)}`, "verify the run id and capability");
      }
    },
  };

  const stop: SupervisorMcpHandler = {
    name: "workflow_stop",
    title: "Stop a workflow run",
    description: "Request cancellation of a run, authenticated by the run capability.",
    inputSchema: STATUS_INPUT_SCHEMA,
    invoke: async (request): Promise<SupervisorHandlerResult> => {
      if ("forward" in backend) return backend.forward("stop", request);
      const { supervisor } = backend;
      if (!request.callerEvidence) return failure("unauthorized", "stop requires the run capability", "present the run capability");
      try {
        const runId = String((request.args as { runId: unknown }).runId);
        return evidence(await supervisor.stop(runId, request.callerEvidence));
      } catch (err) {
        return err instanceof ControlError ? { outcome: failureOutcome(err.envelope) }
          : failure("stop-failed", `stop could not be requested: ${String(err)}`, "verify the run id and capability");
      }
    },
  };

  const guide: SupervisorMcpHandler = {
    name: "workflow_guide",
    title: "Workflow family guidance",
    description: "Return the installed guidance for a workflow topic (overview, creation, results, decisions).",
    inputSchema: GUIDE_INPUT_SCHEMA,
    invoke: async (request): Promise<SupervisorHandlerResult> => {
      // Honor the optional `topic` from the INSTALLED catalog (spec 8.3): different
      // topics return different bytes; an unknown topic fails closed rather than
      // silently returning a fixed note.
      const requested = (request.args as { topic?: unknown } | undefined)?.topic;
      const topic = typeof requested === "string" ? requested : undefined;
      const bytes = workflowGuideBytes(topic);
      if (bytes === undefined) {
        return failure("unknown-guide-topic", "the requested guidance topic is unavailable",
          `select an installed topic: ${WORKFLOW_GUIDE_TOPICS.join(", ")}`);
      }
      return evidence({
        topic: topic ?? WORKFLOW_GUIDE_DEFAULT_TOPIC,
        family: ["workflow_run", "workflow_status", "workflow_result", "workflow_stop", "workflow_guide"],
        guide: bytes,
      });
    },
  };

  let published: SupervisorMcpRegistration | undefined;
  createSupervisorMcpMountPoint((registration) => { published = registration; }).mount({
    handlers: {
      workflow_run: topLevelRun,
      workflow_status: status,
      workflow_result: result,
      workflow_stop: stop,
      workflow_guide: guide,
    },
    childRunCreation,
  });
  return published!;
}
