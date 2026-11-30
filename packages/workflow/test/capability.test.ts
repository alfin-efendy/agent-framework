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
  codexExecTemplate,
  agyCliTemplate,
  acpGenericTemplate,
  opencodeTemplate,
  hermesTemplate,
  piRpcTemplate,
  copilotTemplate,
  fakeTemplate,
  EXECUTION_BOUNDARY_DEFERRAL,
} from "../src/index.ts";
// The observed-boundary SHAPE builder is TEST-ONLY (review runtime-r3 #6): the shipping
// surface offers no way to fabricate an observed boundary, so the shape proof imports
// the construction from the unit-test fixture, not from the package.
import { observedExecutionBoundary } from "./_observed-boundary.ts";

// Phase-1 capability-record (§12.2): when a dimension state is `observed` the
// record must carry its top-level witness, and an observed boundary references
// its linked probe report. These are the fields a real probe would fill; mirror
// the shape of packages/schemas/test-fixtures/capability-record/good.json.
const OBSERVED_BOUNDARY_TOP_LEVEL = {
  harness: "test-route",
  harnessVersion: "1.0.0",
  mode: "recording",
  witnesses: {
    executionBoundary: {
      witness:
        "launcher-owned bootstrap; executor and egress denials plus cross-run control denials observed with positive controls",
      failureOutcome:
        "dead destinations, missing positive controls or receipts from another profile fail the check",
    },
  },
  probeReportRef: {
    probeId: "probe-1",
    revision: "rev-1",
    digest: "sha-256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  },
};

describe("capability record templates", () => {
  test("the eight production driver templates exist and validate", () => {
    const templates = capabilityTemplates();
    expect(Object.keys(templates).sort()).toEqual([
      "acp-generic",
      "agy-cli",
      "claude-cli",
      "codex-exec",
      "copilot",
      "hermes",
      "opencode",
      "pi-rpc",
    ]);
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
    expect(codexExecTemplate().structuredOutput).toBe("native");
    expect(agyCliTemplate().structuredOutput).toBe("native");
    expect(acpGenericTemplate().structuredOutput).toBe("tool");
    expect(opencodeTemplate().structuredOutput).toBe("tool");
    expect(hermesTemplate().structuredOutput).toBe("tool");
    expect(piRpcTemplate().structuredOutput).toBe("tool");
    expect(copilotTemplate().structuredOutput).toBe("tool");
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
      executorReceiptDigest: "sha-256:" + "1".repeat(64),
      egressReceiptDigest: "sha-256:" + "2".repeat(64),
    });
    const writeGrant = observedExecutionBoundary({
      workerAccount: "afw-worker",
      jobObject: "afw-job",
      effectiveGrant: "workspace-write",
      writableRoots: ["/afw/work/worktrees/run-1/main"],
      brokerEndpoint: "127.0.0.1:52001",
      permittedCallbacks: ["agent", "result-tool"],
      executorReceiptDigest: "sha-256:" + "1".repeat(64),
      egressReceiptDigest: "sha-256:" + "2".repeat(64),
    });
    // Each embeds in a full observed record and validates.
    const base = { ...claudeCliTemplate() };
    const roRecord = {
      ...base,
      executionBoundary: readOnly,
      states: { ...base.states, executionBoundary: "observed", model: "untested", hardCallCap: "untested", interaction: "untested", hostChat: "untested", hostTurnFeed: "untested" },
      ...OBSERVED_BOUNDARY_TOP_LEVEL,
    };
    const wRecord = {
      ...base,
      executionBoundary: writeGrant,
      states: { ...base.states, executionBoundary: "observed", model: "untested", hardCallCap: "untested", interaction: "untested", hostChat: "untested", hostTurnFeed: "untested" },
      ...OBSERVED_BOUNDARY_TOP_LEVEL,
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
        executorReceiptDigest: "sha-256:" + "1".repeat(64),
        egressReceiptDigest: "sha-256:" + "2".repeat(64),
      }),
      states: { ...base.states, executionBoundary: "observed", model: "untested", hardCallCap: "untested", interaction: "untested", hostChat: "untested", hostTurnFeed: "untested" },
      // Everything else is valid, so the only fault is the writable root under
      // a read-only grant (the invariant this test pins).
      ...OBSERVED_BOUNDARY_TOP_LEVEL,
    };
    expect(validate("capability-record", invalid).ok).toBe(false);
  });
});
