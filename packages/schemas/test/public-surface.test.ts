import { describe, expect, test } from "bun:test";
import * as pkg from "../src/index.ts";
import type {
  SupervisorMcpRegistration,
  SupervisorMcpMountPoint,
  SupervisorMcpHandler,
  SupervisorHandlerName,
} from "../src/registration.ts";
import type { JournalRecord, Outcome, EvalCase } from "../src/types.ts";

describe("@afw/schemas publishes its exports", () => {
  test("the runtime surface is present", () => {
    expect(typeof pkg.validate).toBe("function");
    expect(typeof pkg.loadYaml).toBe("function");
    expect(typeof pkg.parseYaml).toBe("function");
    expect(typeof pkg.runSelfTest).toBe("function");
    expect(typeof pkg.getValidator).toBe("function");
    expect(Array.isArray(pkg.SCHEMA_KEYS)).toBe(true);
    expect(pkg.SCHEMA_KEYS.length).toBe(15);
    expect(pkg.SCHEMA_FILES.plugin).toBe("plugin.afw.schema.json");
  });

  test("validate is wired end to end through the package entry", () => {
    const manifest = {
      id: "afw",
      version: "0.1.0",
      entrypoints: [
        { name: "proof", path: "entrypoints/proof", description: "Count lines and verify." },
      ],
      packs: [{ id: "proof", enabledByDefault: true }],
      mcp: "mcp.afw.yaml",
      hooks: "hooks.afw.yaml",
      license: "Apache-2.0",
    };
    expect(pkg.validate("plugin", manifest).ok).toBe(true);
  });
});

describe("the typed registration/mounting contract is usable", () => {
  // @afw/workflow would produce these; @afw/server would mount them. Each
  // handler takes a post-validation request whose `args` are `unknown` and
  // narrows them, and returns the generated `Outcome` type.
  const runHandler: SupervisorMcpHandler = {
    name: "workflow_run",
    title: "Run a workflow",
    description: "Start a top-level run from the trusted control channel.",
    inputSchema: { type: "object", properties: { script: { type: "string" } } },
    invoke: async (req) => {
      const args = req.args as { script: string };
      return {
        outcome: { kind: "administrative", handle: args.script, status: "running" },
      };
    },
  };
  const statusHandler: SupervisorMcpHandler = {
    name: "workflow_status",
    title: "Status of a run",
    description: "Report the status of a run started on the control channel.",
    inputSchema: { type: "object", properties: { runId: { type: "string" } } },
    invoke: async (req) => {
      const args = req.args as { runId: string };
      return {
        outcome: {
          kind: "evidence",
          evidenceLevel: "verified",
          hashes: [{ algo: "sha-256", value: "b5bb9d80" }],
          value: { runId: args.runId },
        },
      };
    },
  };

  test("a registration carries both required handlers, keyed by name", () => {
    const registration: SupervisorMcpRegistration = {
      handlers: { workflow_run: runHandler, workflow_status: statusHandler },
    };
    const names = Object.keys(registration.handlers).sort();
    expect(names).toEqual(["workflow_run", "workflow_status"]);
  });

  test("a consumer mounts and invokes both handlers", async () => {
    const registration: SupervisorMcpRegistration = {
      handlers: { workflow_run: runHandler, workflow_status: statusHandler },
    };

    let mounted: SupervisorMcpRegistration["handlers"] | undefined;
    const mountPoint: SupervisorMcpMountPoint = {
      mount(reg) {
        mounted = reg.handlers;
      },
    };
    mountPoint.mount(registration);

    expect(mounted).toBeDefined();
    const names: SupervisorHandlerName[] = ["workflow_run", "workflow_status"];
    for (const name of names) {
      expect(mounted![name].name).toBe(name);
    }

    const runResult = await mounted!.workflow_run.invoke({
      name: "workflow_run",
      args: { script: "s.ts" },
    });
    expect(runResult.outcome).toMatchObject({ kind: "administrative", handle: "s.ts" });

    const statusResult = await mounted!.workflow_status.invoke({
      name: "workflow_status",
      args: { runId: "run-1" },
    });
    expect(statusResult.outcome).toMatchObject({ kind: "evidence" });
  });
});

describe("generated payload types accept arbitrary JSON values", () => {
  // These are compile-time assertions: a settlement value and an evidence value
  // are any JSON value (object, array, string, number, boolean or null), and an
  // eval expectation may be null. A string-indexed-object type would reject
  // these, which is the regression this guards (generated types issue).
  test("a string, array, object and null settlement value type-check", () => {
    const structured: JournalRecord = {
      kind: "settle",
      opId: "op-1",
      value: { lines: 42 },
      usage: {},
      sideEffect: "none",
      outputSource: "native",
      settlementOrder: 0,
    };
    const text: JournalRecord = {
      kind: "settle",
      opId: "op-2",
      value: "forty-two",
      usage: {},
      sideEffect: "none",
      outputSource: "repair",
      settlementOrder: 1,
    };
    const list: JournalRecord = {
      kind: "settle",
      opId: "op-3",
      value: [1, 2, 3],
      usage: {},
      sideEffect: "none",
      outputSource: "native",
      settlementOrder: 2,
    };
    const nulled: JournalRecord = {
      kind: "settle",
      opId: "op-4",
      value: null,
      usage: {},
      sideEffect: "none",
      outputSource: "native",
      settlementOrder: 3,
    };
    for (const record of [structured, text, list, nulled]) {
      expect(pkg.validate("journal", record).ok).toBe(true);
    }
  });

  test("a numeric evidence value and a null eval expectation type-check", () => {
    const numericEvidence: Outcome = {
      kind: "evidence",
      evidenceLevel: "verified",
      hashes: [{ algo: "sha-256", value: "ab" }],
      value: 42,
    };
    expect(pkg.validate("outcome", numericEvidence).ok).toBe(true);

    const nullExpectation: EvalCase = {
      id: "case-null",
      kind: "outcome",
      arms: [{ id: "baseline" }],
      grader: { ref: "graders/outcome" },
      pass: 0.9,
      inputs: { file: "README.md" },
      expected: null,
    };
    expect(pkg.validate("eval", nullExpectation).ok).toBe(true);
  });
});
