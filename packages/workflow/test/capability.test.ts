// Capability records (spec section 9.2): the shipped templates validate against
// the schema with every state `untested`, the execution boundary is left
// untested (its real probe is deferred to the Windows acceptance runner, T11),
// and the observed-boundary builder enforces the grant-conditioned writable-root
// invariant the schema also enforces.

import { describe, expect, test } from "bun:test";
import { validate } from "@afw/schemas";
import {
  capabilityTemplates,
  claudeCliTemplate,
  acpGenericTemplate,
  codexExecTemplate,
  fakeTemplate,
  EXECUTION_BOUNDARY_DEFERRAL,
} from "../src/index.ts";
// The observed-boundary SHAPE builder is TEST-ONLY (review runtime-r3 #6): the shipping
// surface offers no way to fabricate an observed boundary, so the shape proof imports
// the construction from the unit-test fixture, not from the package.
import { observedExecutionBoundary } from "./_observed-boundary.ts";

describe("capability record templates", () => {
  test("claude-cli, acp-generic and codex-exec templates exist and validate", () => {
    const templates = capabilityTemplates();
    expect(Object.keys(templates).sort()).toEqual(["acp-generic", "claude-cli", "codex-exec"]);
    for (const record of Object.values(templates)) {
      expect(validate("capability-record", record).ok).toBe(true);
    }
  });

  test("every state is untested until probed (nothing observed from documentation)", () => {
    for (const record of Object.values(capabilityTemplates())) {
      for (const state of Object.values(record.states)) {
        expect(state).toBe("untested");
      }
    }
  });

  test("the execution boundary is left untested and carries no observed values", () => {
    const record = claudeCliTemplate();
    expect(record.executionBoundary).toEqual({ state: "untested" });
    expect(record.states.executionBoundary).toBe("untested");
    expect(EXECUTION_BOUNDARY_DEFERRAL).toContain("Windows");
  });

  test("structured-output rung matches the driver (native / tool / repair)", () => {
    expect(claudeCliTemplate().structuredOutput).toBe("native");
    expect(acpGenericTemplate().structuredOutput).toBe("tool");
    expect(codexExecTemplate().structuredOutput).toBe("tool");
    expect(fakeTemplate().structuredOutput).toBe("repair");
  });

  test("the observed boundary carries no writable root under read-only and exactly one under a write grant", () => {
    const readOnly = observedExecutionBoundary({
      workerAccount: "afw-worker",
      jobObject: "afw-job",
      effectiveGrant: "read-only",
      writableRoots: [],
      brokerEndpoint: "127.0.0.1:52001",
      permittedCallbacks: ["agent", "result-tool"],
      executorReceiptDigest: "d1",
      egressReceiptDigest: "d2",
    });
    const writeGrant = observedExecutionBoundary({
      workerAccount: "afw-worker",
      jobObject: "afw-job",
      effectiveGrant: "workspace-write",
      writableRoots: ["/afw/work/worktrees/run-1/main"],
      brokerEndpoint: "127.0.0.1:52001",
      permittedCallbacks: ["agent", "result-tool"],
      executorReceiptDigest: "d1",
      egressReceiptDigest: "d2",
    });
    // Each embeds in a full observed record and validates.
    const base = { ...claudeCliTemplate() };
    const roRecord = {
      ...base,
      executionBoundary: readOnly,
      states: { ...base.states, executionBoundary: "observed" },
    };
    const wRecord = {
      ...base,
      executionBoundary: writeGrant,
      states: { ...base.states, executionBoundary: "observed" },
    };
    expect(validate("capability-record", roRecord).ok).toBe(true);
    expect(validate("capability-record", wRecord).ok).toBe(true);
    expect((readOnly["writableRoots"] as unknown[]).length).toBe(0);
    expect((writeGrant["writableRoots"] as unknown[]).length).toBe(1);
  });

  test("the schema rejects an observed read-only boundary that claims a writable root", () => {
    const base = claudeCliTemplate();
    const invalid = {
      ...base,
      executionBoundary: observedExecutionBoundary({
        workerAccount: "afw-worker",
        jobObject: "afw-job",
        effectiveGrant: "read-only",
        writableRoots: ["/afw/work/worktrees/run-1/main"], // illegal under read-only
        brokerEndpoint: "127.0.0.1:52001",
        permittedCallbacks: ["agent"],
        executorReceiptDigest: "d1",
        egressReceiptDigest: "d2",
      }),
      states: { ...base.states, executionBoundary: "observed" },
    };
    expect(validate("capability-record", invalid).ok).toBe(false);
  });
});
