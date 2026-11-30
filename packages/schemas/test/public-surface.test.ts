import { describe, expect, test } from "bun:test";
import * as pkg from "../src/index.ts";
import type {
  SupervisorMcpRegistration,
  SupervisorMcpMountPoint,
  SupervisorMcpHandler,
  SupervisorHandlerName,
  SupervisorProgressNotification,
} from "../src/registration.ts";
import type {
  IpcRequestEnvelope,
  IpcResponseEnvelope,
  IpcProgressNotification,
  IpcCreationHandoff,
  RunRegistryEntry,
} from "../src/ipc.ts";
import type { JournalRecord, Outcome, EvalCase, ProgressCard } from "../src/types.ts";

describe("@afw/schemas publishes its exports", () => {
  test("the runtime surface is present", () => {
    expect(typeof pkg.validate).toBe("function");
    expect(typeof pkg.loadYaml).toBe("function");
    expect(typeof pkg.parseYaml).toBe("function");
    expect(typeof pkg.runSelfTest).toBe("function");
    expect(typeof pkg.getValidator).toBe("function");
    expect(Array.isArray(pkg.SCHEMA_KEYS)).toBe(true);
    expect(pkg.SCHEMA_KEYS.length).toBe(20);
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
  // narrows them, and returns the generated `Outcome` type. Phase 1 grows the
  // family to five tools, adds a progress-notification channel, and mounts run
  // creation under two names (top-level + child-only).
  function handler(
    name: SupervisorHandlerName,
    extra: Partial<SupervisorMcpHandler> = {},
  ): SupervisorMcpHandler {
    return {
      name,
      title: `Tool ${name}`,
      description: `Handler for ${name}.`,
      inputSchema: { type: "object", properties: { runId: { type: "string" } } },
      invoke: async (req) => {
        const args = req.args as { runId?: string };
        return {
          outcome: {
            kind: "evidence",
            evidenceLevel: "verified",
            hashes: [{ algo: "sha-256", value: "b5bb9d80" }],
            value: { name: req.name, runId: args.runId ?? null },
          },
        };
      },
      ...extra,
    };
  }

  const resultHandler: SupervisorMcpHandler = handler("workflow_result", {
    emitsProgress: true,
    invoke: async (req) => {
      // The mount supplies onProgress for the { wait } route.
      req.onProgress?.({
        runId: "run-1",
        card: {
          runId: "run-1",
          entrypoint: "proof",
          tasks: [],
          stagesRemaining: 1,
          budget: null,
          worktrees: [],
          blockedCount: 0,
        } satisfies ProgressCard,
      });
      return {
        outcome: {
          kind: "evidence",
          evidenceLevel: "verified",
          hashes: [{ algo: "sha-256", value: "b5bb9d80" }],
          value: { final: true },
        },
      };
    },
  });

  function fullRegistration(): SupervisorMcpRegistration {
    return {
      handlers: {
        workflow_run: handler("workflow_run", { creationScope: "top-level" }),
        workflow_status: handler("workflow_status"),
        workflow_result: resultHandler,
        workflow_stop: handler("workflow_stop"),
        workflow_guide: handler("workflow_guide"),
      },
      childRunCreation: handler("workflow_run", { creationScope: "child" }),
    };
  }

  test("a registration carries the five tools keyed by name plus the child-creation route", () => {
    const registration = fullRegistration();
    const names = Object.keys(registration.handlers).sort();
    expect(names).toEqual([
      "workflow_guide",
      "workflow_result",
      "workflow_run",
      "workflow_status",
      "workflow_stop",
    ]);
    // The two-name mount: top-level creation is distinct from the child route.
    expect(registration.handlers.workflow_run.creationScope).toBe("top-level");
    expect(registration.childRunCreation.creationScope).toBe("child");
    expect(registration.handlers.workflow_result.emitsProgress).toBe(true);
  });

  test("a consumer mounts and invokes the family, and the progress channel streams", async () => {
    const registration = fullRegistration();

    let mounted: SupervisorMcpRegistration | undefined;
    const mountPoint: SupervisorMcpMountPoint = pkg.createSupervisorMcpMountPoint(reg => { mounted = reg; });
    const short = { handlers: { workflow_run: registration.handlers.workflow_run, workflow_status: registration.handlers.workflow_status } };
    expect(() => mountPoint.mount(short as SupervisorMcpRegistration)).toThrow();
    expect(() => mountPoint.mount({ ...registration, childRunCreation: registration.handlers.workflow_run })).toThrow();
    expect(() => mountPoint.mount({ ...registration, handlers: {
      ...registration.handlers, workflow_result: { ...registration.handlers.workflow_result, emitsProgress: false },
    } })).toThrow();
    expect(mounted).toBeUndefined();
    mountPoint.mount(registration);

    expect(mounted).toBeDefined();
    const names: SupervisorHandlerName[] = [
      "workflow_run",
      "workflow_status",
      "workflow_result",
      "workflow_stop",
      "workflow_guide",
    ];
    for (const name of names) {
      expect(mounted!.handlers[name].name).toBe(name);
    }

    const statusResult = await mounted!.handlers.workflow_status.invoke({
      name: "workflow_status",
      args: { runId: "run-1" },
    });
    expect(statusResult.outcome).toMatchObject({ kind: "evidence" });

    await expect(mounted!.handlers.workflow_run.invoke({ name: "workflow_run", args: {} })).rejects.toThrow("private creation");
    await expect(mounted!.childRunCreation.invoke({ name: "workflow_run", args: {}, creation: {
      scope: "top-level", privateReply: { async deliver() {} },
      grant: { level: "read-only", network: "off", tools: { allow: [], deny: [] } },
    } })).rejects.toThrow("private creation");
    const notes: SupervisorProgressNotification[] = [];
    const resultResult = await mounted!.handlers.workflow_result.invoke({
      name: "workflow_result",
      args: { runId: "run-1" },
      onProgress: (note) => notes.push(note),
    });
    expect(resultResult.outcome).toMatchObject({ kind: "evidence" });
    expect(notes.length).toBe(1);
    expect(notes[0]?.card.runId).toBe("run-1");
  });
});

describe("the IPC control-channel message shapes are usable", () => {
  test("request/response/progress envelopes carry the protocol tag", () => {
    expect(pkg.IPC_PROTOCOL).toBe("afw-ipc/1");

    const request: IpcRequestEnvelope<{ script: string }> = {
      protocol: pkg.IPC_PROTOCOL,
      id: "corr-1",
      op: "run",
      params: { script: "s.ts" },
      callerEvidenceDigest: "sha-256:" + "a".repeat(64),
    };
    const response: IpcResponseEnvelope<{ runId: string }> = {
      protocol: pkg.IPC_PROTOCOL,
      id: "corr-1",
      ok: true,
      result: { runId: "run-1" },
    };
    const failure: IpcResponseEnvelope = {
      protocol: pkg.IPC_PROTOCOL,
      id: "corr-2",
      ok: false,
      error: { code: "grant-evidence-missing", message: "no evidence", remediation: "present evidence", retriable: false },
    };
    const progress: IpcProgressNotification = {
      protocol: pkg.IPC_PROTOCOL,
      id: "corr-3",
      kind: "progress",
      card: {
        runId: "run-1",
        entrypoint: "proof",
        tasks: [],
        stagesRemaining: 0,
        budget: null,
        worktrees: [],
        blockedCount: 0,
      },
    };

    expect(request.op).toBe("run");
    expect(response.ok).toBe(true);
    expect(failure.error?.code).toBe("grant-evidence-missing");
    expect(progress.card.runId).toBe("run-1");
  });

  test("the creation handoff and the registry entry keep bearer material and metadata separate", () => {
    const handoff: IpcCreationHandoff = { runId: "run-1", runCapability: "cap-opaque" };
    const entry: RunRegistryEntry = {
      runId: "run-1",
      entrypoint: "proof",
      lifecycle: "running",
      updatedAt: "2026-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      controlAddress: "same-user-control",
    };
    // The registry carries discovery metadata only; it has no capability field.
    expect("runCapability" in entry).toBe(false);
    expect(handoff.runCapability).toBe("cap-opaque");
    expect(entry.lifecycle).toBe("running");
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
