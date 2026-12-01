// Capability-token redaction in workflow diagnostics (review finding #8).
//
// No capability or child-credential token may surface in a workflow diagnostic or
// in a value the workflow catches and logs. The supervisor injects the parent-bound
// child credential into the worker environment (section 9.4); if a driver ever
// leaked that token into an error, the sandbox's internal-dispatch-failure
// diagnostic — which the workflow can catch and return — must have it redacted
// before it reaches the guest.

import { FakeDriver } from "../src/drivers/fake.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import {
  Journal,
  Supervisor,
  TransportBoundaryError,
  recordsOfKind,
  workspaceWriteGrant,
  type AgentDriver,
  type CancelResult,
  type DispatchRequest,
  type DriverContext,
  type Settlement,
} from "../src/index.ts";
import { ControlError } from "../src/index.ts";
import { freshWorkRoot } from "./helpers.ts";

const HOST_OS = process.platform === "win32" ? "windows" : "linux";

/** An in-process driver that LEAKS the injected child-credential token into an ordinary error. */
class LeakingDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "0.0.0";
  readonly launch = "in-process" as const;
  seenToken: string | undefined = undefined;
  private readonly inner = new FakeDriver({});

  capability(ctx: DriverContext): ReturnType<FakeDriver["capability"]> {
    return this.inner.capability(ctx);
  }
  dispatch(req: DispatchRequest): Promise<Settlement> {
    // The worker env carries the parent-bound child credential (section 9.4). A
    // buggy driver that interpolated it into an error would leak it to the guest
    // diagnostic unless the supervisor/sandbox redacts it.
    this.seenToken = req.workerEnv?.["AFW_CHILD_CREDENTIAL"];
    throw new Error(`internal driver error leaking token=${this.seenToken}`);
  }
  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

describe("capability token redaction in workflow diagnostics (finding #8)", () => {
  test("a child-credential token is REDACTED from the dispatch-failure diagnostic the workflow catches", async () => {
    const driver = new LeakingDriver();
    const workRoot = freshWorkRoot("redact");
    const supervisor = new Supervisor({
      workRoot,
      drivers: { fake: driver },
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: HOST_OS,
    });
    const runId = "run-redact";
    const result = await supervisor.run(
      {
        // The workflow CATCHES the internal dispatch failure and returns the string.
        script: "async function run(){ try { await agent('x'); return 'no-throw'; } catch (e) { return String(e); } }",
        scriptId: "redact",
        args: null,
        driverId: "fake",
        callerGrant: workspaceWriteGrant(),
        runId,
      },
      workspaceWriteGrant(),
    );

    // The worker received a per-attempt child credential in its env (B6); the driver
    // genuinely observed THAT token, so a leak was really possible.
    const token = driver.seenToken!;
    expect(typeof token).toBe("string");
    expect(result.status).toBe("completed");
    const surfaced = String(result.value);
    // The surfaced diagnostic carries the redaction marker and NOT the raw token.
    expect(surfaced).toContain("***redacted***");
    expect(surfaced).not.toContain(token);
  });

  test("a RETURNED driver failure whose envelope carries a run-scoped token is REDACTED in the journal (finding #8)", async () => {
    // A driver that RETURNS a failure envelope (not throws) whose message AND remediation
    // interpolate the injected child credential. The envelope reaches the durable journal
    // through writeSettleFailure; the token must be redacted BEFORE it is written.
    class ReturningLeakDriver implements AgentDriver {
      readonly id = "fake";
      readonly version = "0.0.0";
      readonly launch = "in-process" as const;
      seen: string | undefined;
      async capability(ctx: DriverContext): Promise<ReturnType<FakeDriver["capability"]> extends Promise<infer T> ? T : never> {
        return new FakeDriver({}).capability(ctx);
      }
      async dispatch(req: DispatchRequest): Promise<Settlement> {
        this.seen = req.workerEnv?.["AFW_CHILD_CREDENTIAL"];
        return {
          opId: req.opId,
          outcome: "failure",
          failure: makeErrorEnvelope({
            code: `driver-${this.seen}`,
            details: { nested: [{ [this.seen!]: this.seen }] },
            message: `the driver failed; token=${this.seen}`,
            remediation: `retry presenting token=${this.seen}`,
            retriable: true,
          }),
          usage: {},
          sideEffect: "none",
          outputSource: "repair",
          raw: {},
        };
      }
      async cancel(opId: string): Promise<CancelResult> {
        return { opId, cancelled: "best-effort" };
      }
    }
    const driver = new ReturningLeakDriver();
    const workRoot = freshWorkRoot("redact-return");
    const supervisor = new Supervisor({
      workRoot,
      drivers: { fake: driver },
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: HOST_OS,
    });
    const runId = "run-redact-return";
    await supervisor.run(
      {
        script: "async function run(){ await agent('x'); return 'done'; }",
        scriptId: "redact-return",
        args: null,
        driverId: "fake",
        callerGrant: workspaceWriteGrant(),
        runId,
      },
      workspaceWriteGrant(),
    );
    const token = driver.seen!; // the per-attempt child credential the worker observed (B6)
    expect(typeof token).toBe("string"); // the leak was genuinely possible
    const records = new Journal(path.join(workRoot, "runs", runId, "journal.jsonl")).readAll();
    const settle = recordsOfKind(records, "settle")[0]!;
    const failure = settle.failure!;
    // The journalled failure envelope has the token redacted from BOTH diagnostic fields.
    expect(`${failure.message} ${failure.remediation}`).not.toContain(token);
    expect(`${failure.message} ${failure.remediation}`).toContain("***redacted***");
    // And the raw token appears NOWHERE in the journal file.
    expect(readFileSync(path.join(workRoot, "runs", runId, "journal.jsonl"), "utf8")).not.toContain(token);
  });

  test("a typed launcher refusal whose REMEDIATION carries a run-scoped token is REDACTED in the CLI-facing envelope (finding #8)", async () => {
    // An in-process driver that THROWS a typed TransportBoundaryError whose remediation
    // interpolates the injected child credential. The supervisor carries it through the
    // run-level fail-closed path and must redact BOTH message and remediation, so the
    // ControlError the CLI prints (runner.ts error/remediation lines) leaks no token.
    class ThrowingRefusalDriver implements AgentDriver {
      readonly id = "fake";
      readonly version = "0.0.0";
      readonly launch = "in-process" as const;
      seen: string | undefined;
      async capability(ctx: DriverContext): Promise<ReturnType<FakeDriver["capability"]> extends Promise<infer T> ? T : never> {
        return new FakeDriver({}).capability(ctx);
      }
      async dispatch(req: DispatchRequest): Promise<Settlement> {
        this.seen = req.workerEnv?.["AFW_CHILD_CREDENTIAL"];
        throw new TransportBoundaryError(
          makeErrorEnvelope({
            code: "launcher-leak",
            message: "the launcher refused to spawn a restricted worker",
            remediation: `re-provision presenting token=${this.seen}`,
            retriable: false,
          }),
        );
      }
      async cancel(opId: string): Promise<CancelResult> {
        return { opId, cancelled: "best-effort" };
      }
    }
    const driver = new ThrowingRefusalDriver();
    const workRoot = freshWorkRoot("redact-refusal");
    const supervisor = new Supervisor({
      workRoot,
      drivers: { fake: driver },
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: HOST_OS,
    });
    const runId = "run-redact-refusal";
    let caught: unknown;
    try {
      await supervisor.run(
        {
          script: "async function run(){ return await agent('x'); }",
          scriptId: "redact-refusal",
          args: null,
          driverId: "fake",
          callerGrant: workspaceWriteGrant(),
          runId,
        },
        workspaceWriteGrant(),
      );
    } catch (err) {
      caught = err;
    }
    const token = driver.seen!; // the per-attempt child credential the worker observed (B6)
    expect(typeof token).toBe("string");
    expect(caught).toBeInstanceOf(ControlError);
    const envelope = (caught as ControlError).envelope;
    // The CLI prints the code, message and remediation; none may carry the raw token.
    expect(`${envelope.message} ${envelope.remediation}`).not.toContain(token);
    expect(envelope.remediation).toContain("***redacted***");
  });
});
