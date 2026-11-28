import { describe, expect, test } from "bun:test";
import { validate, formatErrors } from "../src/validate.ts";
import { loadFixture } from "../src/self-test.ts";
import type { SchemaKey } from "../src/registry.ts";

// A single intended fault for each schema's known-bad fixture: a specific
// keyword at a specific instance path. The bad fixtures are single-fault, so if
// the intended constraint ever stops working the fixture validates and the
// self-test goes red; this table additionally pins the exact fault so a
// regression cannot be masked by an unrelated error (non-blocking issue 1).
const EXPECTED_FAULT: Record<SchemaKey, { keyword: string; instancePath: string; missingProperty?: string }> = {
  plugin: { keyword: "pattern", instancePath: "/version" },
  pack: { keyword: "required", instancePath: "", missingProperty: "title" },
  playbook: { keyword: "embeddedSchema", instancePath: "/output" },
  starter: { keyword: "enum", instancePath: "/treeHashAlgo" },
  eval: { keyword: "enum", instancePath: "/kind" },
  transcript: { keyword: "required", instancePath: "/usage", missingProperty: "categories" },
  journal: { keyword: "oneOf", instancePath: "" },
  "capability-record": { keyword: "maxItems", instancePath: "/executionBoundary/writableRoots" },
  catalog: { keyword: "uniqueEntryKey", instancePath: "/entries/1" },
  hooks: { keyword: "enum", instancePath: "/events/0/event" },
  mcp: { keyword: "required", instancePath: "/servers/0", missingProperty: "cwd" },
  progress: { keyword: "enum", instancePath: "/tasks/0/currentAction" },
  "gate-report": { keyword: "required", instancePath: "/checks/4", missingProperty: "reason" },
  "error-envelope": { keyword: "required", instancePath: "", missingProperty: "remediation" },
  outcome: { keyword: "required", instancePath: "", missingProperty: "hashes" },
};

describe("each known-bad fixture fails for its intended single reason", () => {
  for (const key of Object.keys(EXPECTED_FAULT) as SchemaKey[]) {
    test(`${key}: bad fixture reports the intended fault`, () => {
      const result = validate(key, loadFixture(key, "bad"));
      expect(result.ok).toBe(false);
      const fault = EXPECTED_FAULT[key];
      const match = result.errors.some(
        (e) =>
          e.keyword === fault.keyword &&
          e.instancePath === fault.instancePath &&
          (fault.missingProperty === undefined ||
            (e.params as { missingProperty?: string }).missingProperty === fault.missingProperty),
      );
      if (!match) {
        throw new Error(
          `${key} did not report ${fault.keyword} at "${fault.instancePath}": ${formatErrors(result.errors)}`,
        );
      }
      expect(match).toBe(true);
    });
  }
});

// ---- Capability record: effective grant, loopback endpoint, probe receipts ----

function readOnlyBoundary() {
  return {
    workerAccount: "afw-worker",
    jobObject: "afw-job",
    effectiveGrant: "read-only",
    writableRoots: [],
    egressPolicy: { mode: "default-deny", brokerEndpoint: "localhost:7333" },
    permittedCallbacks: ["agent", "result-tool"],
    executorReceipt: { probe: "execution-boundary", denied: true, digest: "sha-256:aa" },
    egressReceipt: { probe: "network-denial", denied: true, digest: "sha-256:bb" },
  };
}

function capabilityRecordWith(boundary: unknown, boundaryState = "observed") {
  return {
    driver: "fake",
    adapterVersion: "0.0.0",
    model: "fake-model",
    hostOS: "windows",
    policy: "read-only",
    structuredOutput: "native",
    effortLevels: ["low"],
    usageAccounting: "estimated",
    cancellation: "best-effort",
    sessionResume: false,
    mcpInjectionScope: "per-run",
    enforcement: { write: "os-sandbox" },
    executionBoundary: boundary,
    credentialSource: "env",
    billingPrincipal: "self",
    states: {
      structuredOutput: "untested",
      effortLevels: "untested",
      usageAccounting: "untested",
      cancellation: "untested",
      sessionResume: "untested",
      mcpInjectionScope: "untested",
      enforcement: "untested",
      executionBoundary: boundaryState,
      credentialSource: "untested",
      billingPrincipal: "untested",
    },
  };
}

describe("capability-record: execution boundary contract", () => {
  test("a read-only observed boundary with a writable root is rejected", () => {
    const b = { ...readOnlyBoundary(), writableRoots: ["worktrees/run-1/task-a"] };
    expect(validate("capability-record", capabilityRecordWith(b)).ok).toBe(false);
  });

  test("a write-enabling grant requires exactly one writable root", () => {
    const none = { ...readOnlyBoundary(), effectiveGrant: "workspace-write", writableRoots: [] };
    expect(validate("capability-record", capabilityRecordWith(none)).ok).toBe(false);
    const one = {
      ...readOnlyBoundary(),
      effectiveGrant: "workspace-write",
      writableRoots: ["worktrees/run-1/task-a"],
    };
    expect(validate("capability-record", capabilityRecordWith(one)).ok).toBe(true);
    const two = {
      ...readOnlyBoundary(),
      effectiveGrant: "workspace-write",
      writableRoots: ["a", "b"],
    };
    expect(validate("capability-record", capabilityRecordWith(two)).ok).toBe(false);
  });

  test("a non-loopback broker endpoint is rejected", () => {
    const b = {
      ...readOnlyBoundary(),
      egressPolicy: { mode: "default-deny", brokerEndpoint: "evil.example.com:443" },
    };
    expect(validate("capability-record", capabilityRecordWith(b)).ok).toBe(false);
  });

  test("an observed boundary missing a probe receipt is rejected", () => {
    const b = readOnlyBoundary() as Record<string, unknown>;
    delete b.egressReceipt;
    expect(validate("capability-record", capabilityRecordWith(b)).ok).toBe(false);
  });

  test("a genuinely unknown boundary is accepted when not observed", () => {
    const unknown = { state: "untested" };
    expect(validate("capability-record", capabilityRecordWith(unknown, "untested")).ok).toBe(true);
  });
});

// ---- Journal: run-open linkage, dispatch inputs, settlement, reconcile ----

function grant(level = "read-only") {
  return { level, tools: { allow: [], deny: [] }, network: "off" };
}

function runOpen(extra: Record<string, unknown> = {}) {
  return {
    kind: "run-open",
    runId: "run-1",
    script: { id: "s.ts", hash: "h" },
    args: { file: "README.md" },
    argsIdentity: "sha-256:args",
    callerGrant: grant(),
    projectPolicy: grant("workspace-write"),
    resolvedGrant: grant(),
    runCapabilityDigest: "sha-256:cap",
    ...extra,
  };
}

function settle(extra: Record<string, unknown> = {}) {
  return {
    kind: "settle",
    opId: "op-1",
    usage: {},
    sideEffect: "none",
    outputSource: "native",
    settlementOrder: 0,
    ...extra,
  };
}

describe("journal: run-open child linkage", () => {
  test("parentRunId requires childCredentialDigest and vice versa", () => {
    expect(validate("journal", runOpen()).ok).toBe(true);
    expect(validate("journal", runOpen({ parentRunId: "run-0" })).ok).toBe(false);
    expect(validate("journal", runOpen({ childCredentialDigest: "sha-256:child" })).ok).toBe(false);
    expect(
      validate(
        "journal",
        runOpen({ parentRunId: "run-0", childCredentialDigest: "sha-256:child" }),
      ).ok,
    ).toBe(true);
  });

  test("a bare grant level without tool/network restrictions is rejected", () => {
    expect(validate("journal", runOpen({ resolvedGrant: "read-only" })).ok).toBe(false);
  });
});

describe("journal: dispatch records resolved inputs and worktree ownership", () => {
  function dispatch(extra: Record<string, unknown> = {}) {
    return {
      kind: "dispatch",
      opId: "op-1",
      callIdentity: "0",
      driver: "fake",
      driverVersion: "0.0.0",
      model: "fake-model",
      effort: "low",
      prompt: "count",
      options: {},
      attachments: [],
      worktree: { path: "wt", baseCommit: "c0", owner: "afw-worker" },
      ...extra,
    };
  }
  test("a complete dispatch validates", () => {
    expect(validate("journal", dispatch()).ok).toBe(true);
  });
  test("a dispatch without owner, options or attachments is rejected", () => {
    const noOwner = dispatch({ worktree: { path: "wt", baseCommit: "c0" } });
    expect(validate("journal", noOwner).ok).toBe(false);
    const noOptions = dispatch();
    delete (noOptions as Record<string, unknown>).options;
    expect(validate("journal", noOptions).ok).toBe(false);
    const noAttachments = dispatch();
    delete (noAttachments as Record<string, unknown>).attachments;
    expect(validate("journal", noAttachments).ok).toBe(false);
  });
});

describe("journal: settlement shapes", () => {
  test("neither value nor failure is rejected; both together is rejected", () => {
    expect(validate("journal", settle()).ok).toBe(false);
    expect(
      validate(
        "journal",
        settle({ value: { lines: 1 }, failure: { code: "x", message: "m", remediation: "r", retriable: false } }),
      ).ok,
    ).toBe(false);
  });

  test("an explicit null result is preserved (accepted)", () => {
    expect(validate("journal", settle({ value: null })).ok).toBe(true);
  });

  test("a plain-text result is accepted", () => {
    expect(validate("journal", settle({ value: "forty-two", outputSource: "repair" })).ok).toBe(true);
  });

  test("a failure must be the canonical envelope, not an empty object", () => {
    expect(validate("journal", settle({ failure: {} })).ok).toBe(false);
    expect(
      validate(
        "journal",
        settle({ failure: { code: "x", message: "m", remediation: "r", retriable: false } }),
      ).ok,
    ).toBe(true);
  });

  test("a written settlement carries branch and commit evidence", () => {
    expect(
      validate("journal", settle({ value: { lines: 1 }, sideEffect: "written" })).ok,
    ).toBe(false);
    expect(
      validate(
        "journal",
        settle({ value: { lines: 1 }, sideEffect: "written", branch: "afw/run-1", commit: "c1" }),
      ).ok,
    ).toBe(true);
  });

  test("a result-tool settlement requires the attempt-bound receipt", () => {
    expect(
      validate("journal", settle({ value: { lines: 1 }, outputSource: "result-tool" })).ok,
    ).toBe(false);
    expect(
      validate(
        "journal",
        settle({
          value: { lines: 1 },
          outputSource: "result-tool",
          resultToolReceipt: { attemptId: "a1", outputDigest: "sha-256:out" },
        }),
      ).ok,
    ).toBe(true);
  });
});

describe("journal: crash reconciliation", () => {
  const receipt = {
    branch: "afw/run-1",
    commit: "c1",
    checkerReceipt: { outcome: "pass", evidenceLevel: "verified", revision: 1, digest: "sha-256:r" },
  };
  test("done requires a complete durable receipt and backend handle", () => {
    expect(validate("journal", { kind: "reconcile", opId: "op-1", resolution: "done" }).ok).toBe(false);
    expect(
      validate("journal", { kind: "reconcile", opId: "op-1", resolution: "done", receipt }).ok,
    ).toBe(false);
    expect(
      validate("journal", {
        kind: "reconcile",
        opId: "op-1",
        resolution: "done",
        receipt,
        backendHandle: "handle-1",
      }).ok,
    ).toBe(true);
  });
  test("blocked requires a reason and tolerates insufficient evidence", () => {
    expect(validate("journal", { kind: "reconcile", opId: "op-1", resolution: "blocked" }).ok).toBe(false);
    expect(
      validate("journal", {
        kind: "reconcile",
        opId: "op-1",
        resolution: "blocked",
        reason: "receipt not durable before crash",
      }).ok,
    ).toBe(true);
  });
});

// ---- Playbook: embedded contracts compiled in the strict dialect ----

function playbook(output: unknown) {
  return {
    id: "proof/line-count",
    revision: 1,
    inputs: { type: "object", properties: { file: { type: "string" } } },
    output,
    evidenceLevel: "verified",
    invocationPolicy: { approval: false, crossModelReview: false, isolation: false, spendReservation: false },
    checker: { script: "scripts/check.mjs", contract: "node <script> --input <json> --artifact <path>" },
  };
}

describe("playbook: embedded input/output contracts are real schemas", () => {
  test("an invalid type name is rejected", () => {
    expect(validate("playbook", playbook({ type: "nonsense" })).ok).toBe(false);
  });
  test("an unknown keyword is rejected", () => {
    expect(validate("playbook", playbook({ type: "object", notAKeyword: true })).ok).toBe(false);
  });
  test("an invalid keyword value is rejected", () => {
    expect(validate("playbook", playbook({ type: "object", required: "file" })).ok).toBe(false);
  });
  test("a supported boolean schema is accepted", () => {
    expect(validate("playbook", playbook(true)).ok).toBe(true);
    expect(validate("playbook", playbook(false)).ok).toBe(true);
  });
  test("a valid object schema is accepted", () => {
    expect(validate("playbook", playbook({ type: "object", required: ["lines"] })).ok).toBe(true);
  });
});

// ---- Catalog: uniqueness and explicit empty resources ----

describe("catalog: lookup key uniqueness", () => {
  function entry(name: string, extra: Record<string, unknown> = {}) {
    return {
      id: "proof/line-count",
      revision: 1,
      name,
      resources: { playbook: "p.yaml", checker: "c.mjs", workflow: null, variants: [], ...extra },
      requires: [],
      invocationPolicy: { approval: false, crossModelReview: false, isolation: false, spendReservation: false },
    };
  }
  test("two entries sharing an id/revision pair are rejected", () => {
    expect(validate("catalog", { entries: [entry("a"), entry("b")] }).ok).toBe(false);
  });
  test("distinct revisions are accepted", () => {
    const e2 = entry("b");
    e2.revision = 2;
    expect(validate("catalog", { entries: [entry("a"), e2] }).ok).toBe(true);
  });
  test("a misspelled variant selector key is rejected", () => {
    const bad = entry("a", { variants: [{ when: { harnes: "claude" }, path: "v.yaml" }] });
    expect(validate("catalog", { entries: [bad] }).ok).toBe(false);
  });
});

// ---- Outcome: verified evidence, unknown coverage ----

describe("outcome: evidence coverage", () => {
  test("verified evidence with no hashes is rejected", () => {
    expect(
      validate("outcome", { kind: "evidence", evidenceLevel: "verified", hashes: [] }).ok,
    ).toBe(false);
  });
  test("an explicit unknown-coverage outcome with no hashes is accepted", () => {
    expect(
      validate("outcome", { kind: "evidence", evidenceLevel: "unknown", hashes: [] }).ok,
    ).toBe(true);
  });
});

// ---- Gate report: one result per gate, inventory, unsupported reason ----

function gateReport(extra: Record<string, unknown> = {}) {
  return {
    revision: "r1",
    evidenceDigest: "d1",
    host: "windows-local",
    workRoot: "<AFW_WORK_ROOT>",
    pins: {},
    emitters: {
      delivered: ["portable", "opencode"],
      deferred: ["hermes", "antigravity", "pi", "gemini", "kimi", "codex", "skills"],
    },
    checks: [
      { id: "G-A", outcome: "pass", evidenceLevel: "local-verified" },
      { id: "G-B", outcome: "pass", evidenceLevel: "local-verified" },
      { id: "G-C", outcome: "pass", evidenceLevel: "local-verified" },
      { id: "G-D", outcome: "pass", evidenceLevel: "local-verified" },
      { id: "G-E", outcome: "pass", evidenceLevel: "local-verified" },
    ],
    independentVerification: {
      reviewerModelFamily: "family-reviewer",
      observedReviewerIdentity: "reviewer-1",
      producerIdentity: "producer-1",
      verdict: "pass",
      boundRevision: "r1",
      boundEvidenceDigest: "d1",
    },
    ...extra,
  };
}

describe("gate-report: full report shape", () => {
  test("the full report validates", () => {
    expect(validate("gate-report", gateReport()).ok).toBe(true);
  });
  test("a duplicate gate result is rejected", () => {
    const r = gateReport();
    r.checks[4] = { id: "G-A", outcome: "pass", evidenceLevel: "local-verified" };
    expect(validate("gate-report", r).ok).toBe(false);
  });
  test("a deferred inventory missing codex or skills is rejected", () => {
    const r = gateReport();
    r.emitters.deferred = ["hermes", "antigravity", "pi", "gemini", "kimi"];
    expect(validate("gate-report", r).ok).toBe(false);
  });
  test("an unsupported result carries a reason", () => {
    const missing = gateReport();
    missing.checks[4] = { id: "G-E", outcome: "unsupported", evidenceLevel: "local-verified" };
    expect(validate("gate-report", missing).ok).toBe(false);
    const withReason = gateReport();
    withReason.checks[4] = {
      id: "G-E",
      outcome: "unsupported",
      evidenceLevel: "local-verified",
      reason: "harness binary not provisioned",
    } as (typeof withReason.checks)[number];
    expect(validate("gate-report", withReason).ok).toBe(true);
  });
});

// ---- Transcript: telemetry counts and unknown ----

describe("transcript: usage categories", () => {
  function transcript(categories: unknown) {
    return {
      runId: "run-1",
      callId: "call-1",
      driver: "fake",
      model: "fake-model",
      effort: "low",
      events: [{ type: "prompt", payload: { text: "x" } }],
      usage: { outputTokens: 10, categories },
      provenance: { rawTranscriptPath: "runs/run-1/raw/call-1.jsonl" },
    };
  }
  test("integer counts and explicit unknown are accepted", () => {
    expect(validate("transcript", transcript({ reasoning: 4, cache: "unknown" })).ok).toBe(true);
    expect(validate("transcript", transcript({})).ok).toBe(true);
  });
  test("a negative or non-count category value is rejected", () => {
    expect(validate("transcript", transcript({ reasoning: -1 })).ok).toBe(false);
    expect(validate("transcript", transcript({ reasoning: "lots" })).ok).toBe(false);
  });
});
