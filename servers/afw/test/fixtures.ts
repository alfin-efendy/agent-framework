// Test helpers: fixture loading, a private work-root suite directory, a packaged
// stdio server fixture, and a fake supervisor registration for the mount-point
// tests.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { evidenceOutcome, makeErrorEnvelope, failureOutcome, sha256 } from "@afw/mcp-kit";
import type { SupervisorHandlerRequest, LegacySupervisorMcpRegistration } from "@afw/schemas";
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

/**
 * A fake supervisor registration standing in for `@afw/workflow` (T7). It carries
 * exactly the `workflow_run`/`workflow_status` pair the mount contract requires,
 * and — like the real supervisor handlers — it is FAIL-CLOSED on caller evidence:
 * each handler reads `request.callerEvidence` (presented separately from the
 * arguments) and refuses when it is absent, so a test can assert that the server
 * routes the connection's scoped caller evidence to `invoke` and that a
 * credentialless call is refused. The real `@afw/workflow` handlers are wired and
 * exercised end to end by the acceptance task (T11); `@afw/workflow` is not a
 * dependency of `@afw/server`, so the contract is proven here with this double.
 */
export function fakeRegistration(): {
  registration: LegacySupervisorMcpRegistration;
  calls: string[];
  receivedEvidence: string[];
} {
  const calls: string[] = [];
  const receivedEvidence: string[] = [];

  const unauthorized = (what: string) =>
    failureOutcome(
      makeErrorEnvelope({
        code: "afw_unauthorized",
        message: `${what} requires the caller's run-scoped credential as caller evidence`,
        remediation:
          "Present the credential over the trusted control channel; it is never carried in the MCP header, the tool arguments or the record.",
        retriable: false,
      }),
    );

  const registration: LegacySupervisorMcpRegistration = {
    handlers: {
      workflow_run: {
        name: "workflow_run",
        title: "Run a workflow",
        description: "Start a workflow run under a supervisor-issued run capability.",
        inputSchema: {
          type: "object",
          properties: { playbook: { type: "string", minLength: 1 } },
          required: ["playbook"],
          additionalProperties: false,
        },
        async invoke(request: SupervisorHandlerRequest) {
          const args = request.args as { playbook?: string };
          receivedEvidence.push(request.callerEvidence ?? "<none>");
          calls.push(`workflow_run:${args.playbook ?? ""}`);
          if (!request.callerEvidence) {
            return { outcome: unauthorized("a child run") };
          }
          return {
            outcome: evidenceOutcome({
              evidenceLevel: "verified",
              value: { runId: "run-fake-1", playbook: args.playbook ?? "" },
              hashes: [sha256(`run-fake-1:${args.playbook ?? ""}`)],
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
    },
  };
  return { registration, calls, receivedEvidence };
}
