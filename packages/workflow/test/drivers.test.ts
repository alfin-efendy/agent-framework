// The driver seam and the three Phase 0 drivers (spec section 9.1). The
// capability() of each returns the probed template (states untested here), the
// fake driver records a dispatch counter for the replay lane, and the claude-cli
// argv builder passes the native print/stream/schema flags.

import { FakeDriver } from "../src/drivers/fake.ts";
import { ScriptedClaudeTransport } from "./support/native.ts";
import { ScriptedAcpTransport } from "./support/acp-transports.ts";
import { describe, expect, test } from "bun:test";
import { validate } from "@afw/schemas";
import { mkdirSync, mkdtempSync } from "node:fs";
import * as path from "node:path";
import {
  ClaudeCliDriver,
  AcpGenericDriver,
  buildClaudeArgs,
  readOnlyGrant,
  type DispatchRequest,
  type DriverContext,
} from "../src/index.ts";

const ctx: DriverContext = {
  hostOS: "windows",
  workRoot: "/afw/work",
  policy: "phase-0",
  model: "default",
};

function dispatchRequest(over: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    opId: "op-1",
    callIdentity: "call-0",
    runId: "run-1",
    stepId: "call-0",
    attemptId: "op-1-a1",
    prompt: "p",
    model: "m",
    effort: "medium",
    grant: readOnlyGrant(),
    worktree: { path: "/afw/wt", baseCommit: "c", owner: "run-1" },
    interaction: "autonomous",
    timeoutMs: 1000,
    attachments: [],
    options: {},
    ...over,
  };
}

describe("fake driver", () => {
  test("records a dispatch counter and the op ids, and probes a valid capability record", async () => {
    // A fresh work root has no suites directory yet: create it, so the test does not depend on run order.
    const suites = path.join(process.env.AFW_WORK_ROOT ?? ".", "suites");
    mkdirSync(suites, { recursive: true });
    const counterPath = path.join(mkdtempSync(path.join(suites, "fake-")), "counter.log");
    const driver = new FakeDriver({ counterPath });
    expect(driver.dispatchCount()).toBe(0);
    await driver.dispatch(dispatchRequest({ opId: "op-a", prompt: "a" }));
    await driver.dispatch(dispatchRequest({ opId: "op-b", prompt: "b" }));
    expect(driver.dispatchCount()).toBe(2);
    expect(driver.dispatchedOpIds()).toEqual(["op-a", "op-b"]);
    const record = await driver.capability(ctx);
    expect(validate("capability-record", record).ok).toBe(true);
    expect(record.driver).toBe("fake");
  });

  test("returns text with no schema and an object with a schema", async () => {
    const driver = new FakeDriver();
    const text = await driver.dispatch(dispatchRequest({ prompt: "hi" }));
    expect(text.value).toBe("fake:hi");
    const obj = await driver.dispatch(dispatchRequest({ prompt: "hi", schema: { type: "object" } }));
    expect(obj.value).toEqual({ text: "fake:hi" });
  });
});

describe("claude-cli driver argv", () => {
  test("passes print mode, stream-json, verbose and the native json-schema flag", () => {
    const args = buildClaudeArgs(dispatchRequest({ schema: { type: "object" } }));
    expect(args).toContain("-p");
    expect(args).toContain("--output-format");
    expect(args).toContain("stream-json");
    expect(args).toContain("--verbose");
    expect(args).toContain("--json-schema");
  });

  test("omits the json-schema flag for a free-text call", () => {
    const args = buildClaudeArgs(dispatchRequest());
    expect(args).not.toContain("--json-schema");
  });

  test("capability() returns a valid claude-cli record (states untested)", async () => {
    const record = await new ClaudeCliDriver(new ScriptedClaudeTransport(() => ({ stdout: "", code: 0 }))).capability(ctx);
    expect(validate("capability-record", record).ok).toBe(true);
    expect(record.driver).toBe("claude-cli");
    expect(record.states.structuredOutput).toBe("untested");
  });
});

describe("acp-generic driver capability", () => {
  test("capability() returns a valid acp-generic record", async () => {
    const transport = new ScriptedAcpTransport({ reply: () => ({ kind: "text", text: "{}" }) });
    const record = await new AcpGenericDriver(transport).capability(ctx);
    expect(validate("capability-record", record).ok).toBe(true);
    expect(record.driver).toBe("acp-generic");
  });
});
