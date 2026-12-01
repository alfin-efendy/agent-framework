// Test helpers: fixture loading, a private work-root suite directory, a packaged
// stdio server fixture, and a fake supervisor registration for the mount-point
// tests.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { evidenceOutcome, makeErrorEnvelope, failureOutcome, sha256, type Outcome } from "@afw/mcp-kit";
import type {
  Grant,
  IpcCreationHandoff,
  PrivateControlChannel,
  ProgressCard,
  SupervisorHandlerRequest,
  SupervisorMcpRegistration,
} from "@afw/schemas";
import type { CreationAuthority } from "../src/index.ts";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";

/** Absolute path to this package's committed fixtures. */
export const FIXTURES_DIR = join(import.meta.dir, "..", "test-fixtures");

/** The catalog fixtures: a clean one, a failing one, and one over the inline budget. */
export const CLEAN_CATALOG = join(FIXTURES_DIR, "catalog", "clean.json");
export const FAILING_CATALOG = join(FIXTURES_DIR, "catalog", "failing.json");
export const LARGE_CATALOG = join(FIXTURES_DIR, "catalog", "large.json");

/** Read a header fixture (initialize params + the expected refusal). */
export function readHeaderFixture(file: "clean" | "failing"): {
  description: string;
  params: unknown;
  expect: { accepted: boolean; refusedFields: string[] };
} {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, "header", `${file}.json`), "utf8"));
}

/**
 * A private, writable directory for this test suite UNDER the external work root
 * (house rule: each suite uses its own work-root subdirectory for its records and
 * observations). Derived from `AFW_WORK_ROOT`, never a machine-specific path.
 */
export function suiteDir(): string {
  const { workRoot } = resolveWorkRoot();
  const base = join(workRoot, "suites", "server-test");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "run-"));
}

/**
 * The server's launch entry, as the bin points at it. A real target packages the
 * server as a self-contained `mcp/server.mjs` launched by `node`; that fully
 * bundled, node-runnable artifact is produced by the build and exercised by the
 * acceptance task (T11). Here, where only the source tree is present, the launch
 * SHAPE (a relative `mcp/server.mjs` arg resolved under the declared cwd, over
 * stdio) is proven with a packaged shim that boots the same entry under this
 * repository's runtime.
 */
export const SERVER_ENTRY = join(import.meta.dir, "..", "src", "server.ts");

/**
 * Write a packaged `mcp/server.mjs` under a fresh work-root directory that boots
 * the server entry, and return the launch tuple that matches the declared
 * manifest's relative arg and cwd. The returned `command` is this repository's
 * runtime (the node-runnable bundle under the exact declared `node` command is a
 * build artifact, deferred to T11); the relative arg and cwd are exactly as
 * declared, so the arg-resolution-under-cwd contract is genuinely exercised.
 */
export function packagedServerFixture(): {
  root: string;
  command: string;
  args: string[];
  cwd: string;
} {
  const root = join(suiteDir(), "pkg");
  mkdirSync(join(root, "mcp"), { recursive: true });
  const shim =
    `import { main } from ${JSON.stringify(pathToFileURL(SERVER_ENTRY).href)};\n` +
    `main().catch((e) => { process.stderr.write(String((e && e.stack) || e)); process.exit(1); });\n`;
  writeFileSync(join(root, "mcp", "server.mjs"), shim, "utf8");
  return { root, command: process.execPath, args: ["mcp/server.mjs"], cwd: root };
}

/** The minted run capability a creation handler delivers on the private reply. */
export const FAKE_RUN_CAPABILITY = "run-cap-fake-secret-value";
/** The run id a creation handler returns in model-visible content. */
export const FAKE_RUN_ID = "run-fake-1";
export const FAKE_CHILD_RUN_ID = "run-fake-child-1";

/**
 * The fixed guidance bytes `workflow_guide` returns. The byte-parity requirement
 * (spec section 8.3) is that these are relayed to the client verbatim; a test
 * compares the client-received bytes and their digest to these exact bytes.
 */
export const WORKFLOW_GUIDE_TEXT =
  "afw workflow guide:\n- entrypoints: run | status | result | stop\n- select an instruction by phase and playbook.\n";

/** A minimal, schema-valid progress card for a run, used by the progress tests. */
export function validProgressCard(runId: string, entrypoint = "proof/line-count"): ProgressCard {
  return {
    runId,
    entrypoint,
    tasks: [],
    stagesRemaining: 1,
    budget: null,
    worktrees: [],
    blockedCount: 0,
  };
}

/** A recording private control channel plus the handoffs delivered on it. */
export function recordingPrivateReply(): {
  channel: PrivateControlChannel;
  handoffs: IpcCreationHandoff[];
} {
  const handoffs: IpcCreationHandoff[] = [];
  return {
    channel: {
      async deliver(handoff: IpcCreationHandoff): Promise<void> {
        handoffs.push(handoff);
      },
    },
    handoffs,
  };
}

/** A receiver-derived grant stub for a creation authority. */
export function fakeGrant(level: Grant["level"] = "workspace-write"): Grant {
  return { level, tools: { allow: [], deny: [] }, network: "off" };
}

/**
 * A creation authority a test binds to a connection's control-channel context,
 * paired with the handoffs its private reply records. The server supplies this to
 * the routed creation handler; a connection without it cannot create a run.
 */
export function recordingCreation(
  scope: "top-level" | "child",
  grant: Grant = fakeGrant(),
): { creation: CreationAuthority; handoffs: IpcCreationHandoff[] } {
  const { channel, handoffs } = recordingPrivateReply();
  return { creation: { scope, grant, privateReply: channel }, handoffs };
}

/**
 * A fake supervisor registration standing in for `@afw/workflow` (W4-SUP). It
 * carries the full five-tool family plus the distinct child-creation endpoint the
 * Phase-1 mount contract requires. Like the real handlers it is FAIL-CLOSED:
 *   - each creation handler requires `request.creation` with its own scope and
 *     delivers the minted capability on the private reply, returning only the run
 *     id in model-visible content;
 *   - `workflow_status`/`workflow_result`/`workflow_stop` require the connection's
 *     scoped `request.callerEvidence` and refuse when it is absent;
 *   - `workflow_result` emits progress cards through `request.onProgress` when the
 *     call carries `{ wait: true }`, then returns the final result;
 *   - `workflow_guide` returns fixed guidance bytes verbatim (no run scope).
 * The real `@afw/workflow` handlers are wired and exercised end to end by the
 * acceptance task; `@afw/workflow` is not a dependency of `@afw/server`, so the
 * contract is proven here with this double.
 */
export function fakeRegistration(): {
  registration: SupervisorMcpRegistration;
  calls: string[];
  receivedEvidence: string[];
  receivedCreations: string[];
  emittedCards: ProgressCard[];
} {
  const calls: string[] = [];
  const receivedEvidence: string[] = [];
  const receivedCreations: string[] = [];
  const emittedCards: ProgressCard[] = [];

  const unauthorized = (what: string): Outcome =>
    failureOutcome(
      makeErrorEnvelope({
        code: "afw_unauthorized",
        message: `${what} requires the caller's run-scoped credential as caller evidence`,
        remediation:
          "Present the credential over the trusted control channel; it is never carried in the MCP header, the tool arguments or the record.",
        retriable: false,
      }),
    );

  const runSchema = {
    type: "object",
    properties: {
      playbook: { type: "string", minLength: 1 },
      harness: { type: "string", minLength: 1 },
      model: { type: "string", minLength: 1 },
    },
    required: ["playbook"],
    additionalProperties: false,
  } as const;

  const childSchema = {
    type: "object",
    properties: {
      playbook: { type: "string", minLength: 1 },
      parentRunId: { type: "string", minLength: 1 },
      harness: { type: "string", minLength: 1 },
      model: { type: "string", minLength: 1 },
    },
    required: ["playbook", "parentRunId"],
    additionalProperties: false,
  } as const;

  const registration: SupervisorMcpRegistration = {
    handlers: {
      workflow_run: {
        name: "workflow_run",
        title: "Run a workflow",
        description: "Start a top-level workflow run under a supervisor-issued run capability.",
        inputSchema: runSchema,
        creationScope: "top-level",
        async invoke(request: SupervisorHandlerRequest) {
          receivedCreations.push(request.creation?.scope ?? "<none>");
          receivedEvidence.push(request.callerEvidence ?? "<none>");
          calls.push(`workflow_run:${request.creation?.scope ?? "<none>"}`);
          if (!request.creation) {
            return { outcome: unauthorized("a top-level run") };
          }
          // Deliver the minted capability on the private reply only; return just
          // the run id in model-visible content.
          await request.creation.privateReply.deliver({
            runId: FAKE_RUN_ID,
            runCapability: FAKE_RUN_CAPABILITY,
          });
          return {
            outcome: evidenceOutcome({
              evidenceLevel: "verified",
              value: { runId: FAKE_RUN_ID },
              hashes: [sha256(FAKE_RUN_ID)],
            }),
          };
        },
      },
      workflow_status: {
        name: "workflow_status",
        title: "Read a workflow run's status",
        description: "Return the status of a workflow run addressed by its run id.",
        inputSchema: {
          type: "object",
          properties: { runId: { type: "string", minLength: 1 } },
          required: ["runId"],
          additionalProperties: false,
        },
        async invoke(request: SupervisorHandlerRequest) {
          const args = request.args as { runId?: string };
          receivedEvidence.push(request.callerEvidence ?? "<none>");
          calls.push(`workflow_status:${args.runId ?? ""}`);
          if (!request.callerEvidence) {
            return { outcome: unauthorized("status") };
          }
          return {
            outcome: evidenceOutcome({
              evidenceLevel: "unverified",
              value: { runId: args.runId ?? "", status: "running" },
            }),
          };
        },
      },
      workflow_result: {
        name: "workflow_result",
        title: "Read a workflow run's result",
        description: "Return a run's result; with wait, stream progress then the final result.",
        inputSchema: {
          type: "object",
          properties: {
            runId: { type: "string", minLength: 1 },
            wait: { type: "boolean" },
          },
          required: ["runId"],
          additionalProperties: false,
        },
        emitsProgress: true,
        async invoke(request: SupervisorHandlerRequest) {
          const args = request.args as { runId?: string; wait?: boolean };
          receivedEvidence.push(request.callerEvidence ?? "<none>");
          calls.push(`workflow_result:${args.runId ?? ""}:${args.wait === true}`);
          if (!request.callerEvidence) {
            return { outcome: unauthorized("the result") };
          }
          if (args.wait === true) {
            // Emit two progress cards before settling; the mount relays each to a
            // waiting client that requested progress.
            for (let i = 0; i < 2; i += 1) {
              const card = validProgressCard(args.runId ?? FAKE_RUN_ID);
              emittedCards.push(card);
              request.onProgress?.({ runId: args.runId ?? FAKE_RUN_ID, card });
            }
          }
          return {
            outcome: evidenceOutcome({
              evidenceLevel: "verified",
              value: { runId: args.runId ?? "", result: "done" },
              hashes: [sha256(`result:${args.runId ?? ""}`)],
            }),
          };
        },
      },
      workflow_stop: {
        name: "workflow_stop",
        title: "Stop a workflow run",
        description: "Request cancellation of a workflow run addressed by its run id.",
        inputSchema: {
          type: "object",
          properties: { runId: { type: "string", minLength: 1 } },
          required: ["runId"],
          additionalProperties: false,
        },
        async invoke(request: SupervisorHandlerRequest) {
          const args = request.args as { runId?: string };
          receivedEvidence.push(request.callerEvidence ?? "<none>");
          calls.push(`workflow_stop:${args.runId ?? ""}`);
          if (!request.callerEvidence) {
            return { outcome: unauthorized("stop") };
          }
          return {
            outcome: evidenceOutcome({
              evidenceLevel: "unverified",
              value: { runId: args.runId ?? "", cancellation: "requested" },
            }),
          };
        },
      },
      workflow_guide: {
        name: "workflow_guide",
        title: "Workflow catalog and instruction guidance",
        description: "Return the catalog/instruction-selector guidance (byte-parity with the other paths).",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        async invoke(_request: SupervisorHandlerRequest) {
          calls.push("workflow_guide");
          return {
            outcome: evidenceOutcome({
              evidenceLevel: "verified",
              value: { guide: WORKFLOW_GUIDE_TEXT },
              hashes: [sha256(WORKFLOW_GUIDE_TEXT)],
            }),
          };
        },
      },
    },
    childRunCreation: {
      name: "workflow_run",
      title: "Create a child workflow run",
      description: "Create a child run bound to its parent, reached with a parent-bound child credential.",
      inputSchema: childSchema,
      creationScope: "child",
      async invoke(request: SupervisorHandlerRequest) {
        receivedCreations.push(request.creation?.scope ?? "<none>");
        receivedEvidence.push(request.callerEvidence ?? "<none>");
        calls.push(`child_run:${request.creation?.scope ?? "<none>"}`);
        if (!request.creation) {
          return { outcome: unauthorized("a child run") };
        }
        await request.creation.privateReply.deliver({
          runId: FAKE_CHILD_RUN_ID,
          runCapability: FAKE_RUN_CAPABILITY,
        });
        return {
          outcome: evidenceOutcome({
            evidenceLevel: "verified",
            value: { runId: FAKE_CHILD_RUN_ID },
            hashes: [sha256(FAKE_CHILD_RUN_ID)],
          }),
        };
      },
    },
  };
  return { registration, calls, receivedEvidence, receivedCreations, emittedCards };
}
