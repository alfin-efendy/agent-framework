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
  grant: { keyword: "enum", instancePath: "/enforcement/write" },
  budget: { keyword: "required", instancePath: "", missingProperty: "turnIdentity" },
  approval: { keyword: "oneOf", instancePath: "" },
  "probe-report": { keyword: "required", instancePath: "/dimensions/cancellation", missingProperty: "witness" },
  "harness-tools-registry": { keyword: "required", instancePath: "/rows/0/provenance", missingProperty: "probe" },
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

function crossRunControlDenial() {
  return {
    ownWorktreeAccess: { probe: "own-worktree", allowed: true, digest: "sha-256:a0" },
    peerWorktree: {
      denial: { probe: "peer-worktree", denied: true, digest: "sha-256:b0" },
      positiveControl: { probe: "peer-worktree-own", allowed: true, digest: "sha-256:c0" },
    },
    runStore: {
      denial: { probe: "run-store", denied: true, digest: "sha-256:d0" },
      positiveControl: { probe: "run-store-own", allowed: true, digest: "sha-256:e0" },
    },
    peerControl: {
      denial: { probe: "peer-control", denied: true, digest: "sha-256:f0" },
      positiveControl: { probe: "peer-control-stop", allowed: true, digest: "sha-256:11" },
    },
  };
}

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
    witness: "cross-run two-worker probe observed all denials with positive controls",
    crossRunControlDenial: crossRunControlDenial(),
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
    witnesses: {
      executionBoundary: {
        witness: "launcher-owned bootstrap; denials observed with positive controls",
        failureOutcome: "a test-double launcher or a dead destination fails the check",
      },
    },
    probeReportRef: {
      probeId: "probe-1",
      digest: "sha-256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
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
  test("done requires the verified commit and publication receipt; the provider handle is optional", () => {
    // A local checkout-only reconcile: done needs the durable receipt but no
    // provider handle (spec 13.3: provider handle optional; local receipt and
    // publication are sufficient evidence).
    expect(validate("journal", { kind: "reconcile", opId: "op-1", resolution: "done" }).ok).toBe(false);
    expect(
      validate("journal", { kind: "reconcile", opId: "op-1", resolution: "done", receipt }).ok,
    ).toBe(true);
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

// ---- Capability record: per-dimension witnesses + cross-run control-denial ----

describe("capability-record: observed dimensions require a witness", () => {
  test("an observed boundary without a witness is rejected", () => {
    const b = readOnlyBoundary() as Record<string, unknown>;
    delete b.witness;
    expect(validate("capability-record", capabilityRecordWith(b)).ok).toBe(false);
  });

  test("an observed boundary without cross-run control-denial is rejected", () => {
    const b = readOnlyBoundary() as Record<string, unknown>;
    delete b.crossRunControlDenial;
    expect(validate("capability-record", capabilityRecordWith(b)).ok).toBe(false);
  });

  test("a cross-run denial missing its positive control is rejected", () => {
    const b = readOnlyBoundary();
    delete (b.crossRunControlDenial.peerWorktree as Record<string, unknown>).positiveControl;
    expect(validate("capability-record", capabilityRecordWith(b)).ok).toBe(false);
  });

  test("an observed boundary without a referenced probe report is rejected", () => {
    const record = capabilityRecordWith(readOnlyBoundary()) as Record<string, unknown>;
    delete record.probeReportRef;
    expect(validate("capability-record", record).ok).toBe(false);
  });

  test("a dimension marked observed without its witness is rejected", () => {
    const record = capabilityRecordWith(readOnlyBoundary()) as Record<string, unknown>;
    (record.states as Record<string, unknown>).usageAccounting = "observed";
    expect(validate("capability-record", record).ok).toBe(false);
    (record.witnesses as Record<string, unknown>).usageAccounting = {
      witness: "two completed operations reconciled to provider totals",
      failureOutcome: "counts without source reconciliation support only estimated",
    };
    expect(validate("capability-record", record).ok).toBe(true);
  });
});

// ---- Grant: level + tools + network + per-permission enforcement minima ----

describe("grant: per-permission enforcement minima", () => {
  function grantData(extra: Record<string, unknown> = {}) {
    return {
      level: "workspace-write",
      tools: { allow: ["read"], deny: ["network"] },
      network: "broker-only",
      enforcement: { write: "os-sandbox" },
      ...extra,
    };
  }
  test("a bare level without tools/network/enforcement is rejected", () => {
    expect(validate("grant", { level: "read-only" }).ok).toBe(false);
  });
  test("the enforcement minima are the ordered set none/tool-policy/os-sandbox", () => {
    for (const minimum of ["none", "tool-policy", "os-sandbox"]) {
      expect(validate("grant", grantData({ enforcement: { write: minimum } })).ok).toBe(true);
    }
    expect(validate("grant", grantData({ enforcement: { write: "os-only" } })).ok).toBe(false);
  });
  test("enforcement must name at least one permission", () => {
    expect(validate("grant", grantData({ enforcement: {} })).ok).toBe(false);
  });
});

// ---- Budget: two modes + ordered observations ----

describe("budget: modes and ordered observations", () => {
  function budget(extra: Record<string, unknown> = {}) {
    return {
      mode: "standalone",
      admissionUnit: "output-tokens",
      total: 1000,
      spent: 0,
      reserved: 0,
      observations: [],
      ...extra,
    };
  }
  test("a standalone ledger needs no turn identity", () => {
    expect(validate("budget", budget()).ok).toBe(true);
  });
  test("a Workflow-compatible ledger requires the shared turn identity", () => {
    expect(validate("budget", budget({ mode: "workflow-compatible" })).ok).toBe(false);
    expect(validate("budget", budget({ mode: "workflow-compatible", turnIdentity: "turn-1" })).ok).toBe(true);
  });
  test("an unbounded remaining read uses unbounded, not a value", () => {
    const unbounded = budget({ total: null, observations: [{ kind: "read", order: 0, metric: "remaining", unbounded: true }] });
    expect(validate("budget", unbounded).ok).toBe(true);
  });
  test("a read cannot carry both a value and a fault", () => {
    const both = budget({ observations: [{ kind: "read", order: 0, metric: "spent", value: 1, fault: "telemetry-unknown" }] });
    expect(validate("budget", both).ok).toBe(false);
  });
  test("a refusal observation needs no dispatch but names its reason", () => {
    const refused = budget({ observations: [{ kind: "admission-refused", order: 0, reason: "call-budget-refused" }] });
    expect(validate("budget", refused).ok).toBe(true);
    const bad = budget({ observations: [{ kind: "admission-refused", order: 0, reason: "nonsense" }] });
    expect(validate("budget", bad).ok).toBe(false);
  });
});

// ---- Approval: human/run/gate/exact-revision binding ----

describe("approval: decision binding", () => {
  function decision(extra: Record<string, unknown> = {}) {
    return {
      kind: "decision",
      decision: "approve",
      runId: "run-1",
      opId: "op-1",
      revision: "rev-1",
      humanIdentity: "human-1",
      runCapabilityDigest: "sha-256:cap",
      target: { kind: "approval-gate", gateId: "gate-1" },
      ...extra,
    };
  }
  test("a decision binds human, run capability, operation and exact revision", () => {
    expect(validate("approval", decision()).ok).toBe(true);
    for (const missing of ["humanIdentity", "runCapabilityDigest", "revision", "opId"]) {
      const d = decision() as Record<string, unknown>;
      delete d[missing];
      expect(validate("approval", d).ok).toBe(false);
    }
  });
  test("an answer decision must carry its answer value", () => {
    const needsAnswer = decision({ decision: "answer", target: { kind: "needs-input", question: "which branch?" } });
    expect(validate("approval", needsAnswer).ok).toBe(false);
    expect(validate("approval", { ...needsAnswer, answer: "main" }).ok).toBe(true);
  });
  test("a pending item carries operation, revision and evidence", () => {
    const pending = {
      kind: "pending",
      runId: "run-1",
      opId: "op-1",
      revision: "rev-1",
      target: { kind: "needs-input", question: "which branch?" },
      evidence: { summary: "1 file changed" },
    };
    expect(validate("approval", pending).ok).toBe(true);
  });
});

// ---- Probe report: per-dimension witness + failure outcome ----

describe("probe-report: observed dimensions carry a witness", () => {
  test("the good fixture validates and every dimension is present", () => {
    const good = loadFixture("probe-report", "good") as { dimensions: Record<string, unknown> };
    expect(validate("probe-report", good).ok).toBe(true);
    expect(Object.keys(good.dimensions).length).toBe(10);
  });
  test("a test-double launcher kind is still structurally valid but recorded, not observed", () => {
    const good = loadFixture("probe-report", "good") as Record<string, unknown>;
    (good.bootstrap as Record<string, unknown>).launcherKind = "test-double";
    // The schema records the launcher kind; the gate runner rejects a test-double on a provisioned runner.
    expect(validate("probe-report", good).ok).toBe(true);
  });
});

// ---- Harness-tools registry: provenance ----

describe("harness-tools-registry: provenance", () => {
  test("zero rows are permitted for an absent host", () => {
    expect(validate("harness-tools-registry", { rows: [] }).ok).toBe(true);
  });
  test("a row with empty provenance is a failure", () => {
    const good = loadFixture("harness-tools-registry", "good") as { rows: Record<string, unknown>[] };
    const row = { ...good.rows[0], provenance: {} };
    expect(validate("harness-tools-registry", { rows: [row] }).ok).toBe(false);
  });
});

// ---- Gate report: the phase-discriminated union ----

function phase1GateReport(extra: Record<string, unknown> = {}) {
  const driver = { delivered: true, probe: { state: "observed" } };
  return {
    revision: "r1",
    evidenceDigest: "d1",
    host: "windows-runner",
    workRoot: "<AFW_WORK_ROOT>",
    pins: {},
    phase: "phase-1",
    gates: [
      { id: "GATE-1", outcome: "pass", evidenceLevel: "local-verified" },
      { id: "GATE-2", outcome: "pass", evidenceLevel: "local-verified" },
      { id: "GATE-3", outcome: "unsupported", evidenceLevel: "local-verified", reason: "OS confinement prerequisite not provisioned" },
    ],
    drivers: {
      "claude-cli": driver,
      "codex-exec": driver,
      "agy-cli": { delivered: true, probe: { state: "auth-required", reason: "consumer login; API key or eligible Enterprise required" } },
      opencode: driver,
      "pi-rpc": driver,
      hermes: driver,
      copilot: driver,
      "acp-generic": driver,
    },
    inventory: [
      { name: "portable", implemented: true, offlineValidated: true, liveProvisioning: "provisioned" },
      { name: "codex-native", implemented: true, offlineValidated: true, liveProvisioning: "deferred" },
    ],
    gate1Evidence: {
      windows: { revision: "r1", evidenceDigest: "d-win", resultCount: 49, allPassed: true },
      linux: { revision: "r1", evidenceDigest: "d-lin", resultCount: 49, allPassed: true },
    },
    aggregateUnsupported: true,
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

describe("gate-report: phase-discriminated union", () => {
  test("a Phase-0 G-A..G-E report still validates (preserved)", () => {
    expect(validate("gate-report", gateReport()).ok).toBe(true);
  });
  test("a Phase-1 GATE-1..GATE-3 report validates", () => {
    expect(validate("gate-report", phase1GateReport()).ok).toBe(true);
  });
  test("a Phase-1 report missing a gate is rejected", () => {
    const r = phase1GateReport();
    r.gates = r.gates.slice(0, 2);
    expect(validate("gate-report", r).ok).toBe(false);
  });
  test("a Phase-1 report missing a driver outcome is rejected", () => {
    const r = phase1GateReport() as Record<string, unknown>;
    delete (r.drivers as Record<string, unknown>)["acp-generic"];
    expect(validate("gate-report", r).ok).toBe(false);
  });
  test("a Phase-1 unsupported gate must name its prerequisite", () => {
    const r = phase1GateReport();
    r.gates[2] = { id: "GATE-3", outcome: "unsupported", evidenceLevel: "local-verified" } as (typeof r.gates)[number];
    expect(validate("gate-report", r).ok).toBe(false);
  });
  test("a report that is neither shape (Phase-0 checks plus a Phase-1 phase) is rejected", () => {
    const hybrid = { ...gateReport(), phase: "phase-1" };
    expect(validate("gate-report", hybrid).ok).toBe(false);
  });
});

// ---- Journal: Phase-1 record set (format-tagged) + Phase-0 round-trip ----

const F = "afw-journal/phase-1";

describe("journal: Phase-1 record set", () => {
  test("a Phase-0 settle still round-trips unchanged", () => {
    expect(
      validate("journal", { kind: "settle", opId: "op-1", value: { lines: 1 }, usage: {}, sideEffect: "none", outputSource: "native", settlementOrder: 0 }).ok,
    ).toBe(true);
  });

  test("a format-tagged dispatch must be grant-bearing", () => {
    const base = {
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
      format: F,
    };
    expect(validate("journal", base).ok).toBe(false);
    const withGrant = { ...base, resolvedGrant: grant(), effectIdentity: "eff-0" };
    expect(validate("journal", withGrant).ok).toBe(true);
  });

  test("a handle checkpoint needs at least a handle or a provider key", () => {
    expect(validate("journal", { kind: "handle-checkpoint", format: F, opId: "op-1" }).ok).toBe(false);
    expect(validate("journal", { kind: "handle-checkpoint", format: F, opId: "op-1", backendHandle: "h1" }).ok).toBe(true);
    expect(validate("journal", { kind: "handle-checkpoint", format: F, opId: "op-1", providerKey: "k1" }).ok).toBe(true);
  });

  test("a passing receipt carries the checker receipt; a failing one need not", () => {
    const base = {
      kind: "receipt",
      format: F,
      opId: "op-1",
      candidateId: "cand-1",
      expectedBase: "c0",
      scopeDigest: "sha-256:scope",
      fullDiffDigest: "sha-256:diff",
      payloadDigest: "sha-256:payload",
    };
    expect(validate("journal", { ...base, outcome: "pass" }).ok).toBe(false);
    expect(
      validate("journal", {
        ...base,
        outcome: "pass",
        checkerReceipt: { outcome: "pass", evidenceLevel: "verified", revision: 1, digest: "sha-256:r" },
      }).ok,
    ).toBe(true);
    expect(validate("journal", { ...base, outcome: "fail" }).ok).toBe(true);
  });

  test("candidate, publication and revocation records validate", () => {
    expect(validate("journal", { kind: "candidate", format: F, opId: "op-1", candidateId: "cand-1", baseCommit: "c0", payloadDigest: "sha-256:p" }).ok).toBe(true);
    expect(validate("journal", { kind: "publication", format: F, opId: "op-1", branch: "afw/run-1", commit: "c1", candidateId: "c1" }).ok).toBe(true);
    expect(validate("journal", { kind: "revocation", format: F, opId: "op-1", cause: "timeout" }).ok).toBe(true);
    expect(validate("journal", { kind: "revocation", format: F, opId: "op-1", cause: "exploded" }).ok).toBe(false);
  });

  test("a budget observation records an ordered read with a value or fault", () => {
    expect(
      validate("journal", { kind: "budget-observation", format: F, order: 0, observation: { type: "read", metric: "spent", value: 10 } }).ok,
    ).toBe(true);
    expect(
      validate("journal", { kind: "budget-observation", format: F, order: 1, observation: { type: "admission-refused", reason: "budget-exhausted" } }).ok,
    ).toBe(true);
    expect(
      validate("journal", { kind: "budget-observation", format: F, order: 2, observation: { type: "read", metric: "spent", value: 1, fault: "telemetry-unknown" } }).ok,
    ).toBe(false);
  });

  test("a resolved human decision binds the human and run capability", () => {
    const pending = { kind: "human-decision", format: F, opId: "op-1", state: "pending", revision: "rev-1", target: { kind: "needs-input", question: "which branch?" } };
    expect(validate("journal", pending).ok).toBe(true);
    const resolvedMissing = { ...pending, state: "resolved", decision: "answer" };
    expect(validate("journal", resolvedMissing).ok).toBe(false);
    const resolved = { ...pending, state: "resolved", decision: "answer", humanIdentity: "human-1", runCapabilityDigest: "sha-256:cap" };
    expect(validate("journal", resolved).ok).toBe(true);
  });

  test("a Phase-1 record without its format tag is rejected", () => {
    expect(validate("journal", { kind: "candidate", opId: "op-1", candidateId: "cand-1", baseCommit: "c0", payloadDigest: "sha-256:p" }).ok).toBe(false);
  });
});
