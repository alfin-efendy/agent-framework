// The pure runtime seams published by W1-CONTRACTS (spec plan section 1, "Pure
// runtime seams"). These are the contracts every later wave composes against, so
// this suite proves two things offline and deterministically: the runtime helpers
// behave, and each interface is actually implementable (a small conforming stub
// type-checks and runs). No schema import, no model call, no network.

import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import {
  MAX_NESTING_DEPTH,
  PER_TREE_AGENT_CAP,
  MAX_GROUP_ITEMS,
  RECOVERY_UNAVAILABLE,
  hasOperationRecovery,
  hasProviderKey,
  RUN_REGISTRY_DIRNAME,
  RUN_REGISTRY_ENTRY_FILENAME,
  GC_PROTECTED_LIFECYCLES,
  isGcProtected,
  runDir,
  runRegistryEntryPath,
} from "../src/index.ts";
import type {
  RecoveryMapping,
  AdmissionAuthority,
  AdmissionRequest,
  AdmissionDecision,
  JournalWriter,
  JournalEntry,
  McpBrokerTransport,
  BrokeredMount,
  RunLifecycle,
  RunRegistryReader,
  RunRegistryEntry,
  CommitService,
  WriterVerification,
  BackendHandle,
} from "../src/index.ts";

describe("fixed runtime limits (spec 4.1, 6.6)", () => {
  test("one nesting level, the per-tree agent cap and the pure-item limit are fixed", () => {
    expect(MAX_NESTING_DEPTH).toBe(1);
    expect(PER_TREE_AGENT_CAP).toBe(1000);
    expect(MAX_GROUP_ITEMS).toBe(4096);
  });
});

describe("recovery mapping (spec 3.1)", () => {
  test("the unavailable literal declares no recovery", () => {
    expect(RECOVERY_UNAVAILABLE.idempotencyKeyField).toBe("unavailable");
    expect(hasProviderKey(RECOVERY_UNAVAILABLE)).toBe(false);
    expect(hasOperationRecovery(RECOVERY_UNAVAILABLE)).toBe(false);
  });

  test("a locator plus lookup is operation recovery; a key field is a provider key", () => {
    const withLocator: RecoveryMapping = {
      idempotencyKeyField: "unavailable",
      operationLocator: "session.id",
      lookupOperation: "session/load",
    };
    expect(hasOperationRecovery(withLocator)).toBe(true);
    expect(hasProviderKey(withLocator)).toBe(false);

    const withKey: RecoveryMapping = {
      idempotencyKeyField: "idempotency_key",
      operationLocator: "unavailable",
      lookupOperation: "unavailable",
    };
    expect(hasProviderKey(withKey)).toBe(true);
    expect(hasOperationRecovery(withKey)).toBe(false);
  });
});

describe("on-disk run registry (spec 8.1, 10)", () => {
  test("paths derive from the work root only (no machine-specific path baked in)", () => {
    const root = path.join("D:", "work");
    expect(runDir(root, "r1")).toBe(path.join(root, RUN_REGISTRY_DIRNAME, "r1"));
    expect(runRegistryEntryPath(root, "r1")).toBe(
      path.join(root, RUN_REGISTRY_DIRNAME, "r1", RUN_REGISTRY_ENTRY_FILENAME),
    );
    expect(RUN_REGISTRY_DIRNAME).toBe("runs");
  });

  test("gc never collects a running/paused/awaiting run; terminal states are collectable", () => {
    const protectedStates: RunLifecycle[] = [
      "created", "running", "paused", "awaiting-input", "awaiting-reconciliation",
    ];
    for (const s of protectedStates) expect(isGcProtected(s)).toBe(true);
    for (const s of ["completed", "failed", "cancelled"] as RunLifecycle[]) {
      expect(isGcProtected(s)).toBe(false);
    }
    expect(GC_PROTECTED_LIFECYCLES).toContain("awaiting-reconciliation");
  });
});

describe("the seams are implementable (a conforming stub type-checks and runs)", () => {
  test("AdmissionAuthority: admit, reserve, debit, release, spent/remaining", () => {
    class StubAdmission implements AdmissionAuthority {
      readonly mode = "standalone" as const;
      private total = 10;
      private used = 0;
      private slots = 0;
      admit(req: AdmissionRequest): AdmissionDecision {
        if (this.used >= this.total) return { admitted: false, reason: "budget-exhausted" };
        if (req.outputTokenCap === 0) return { admitted: false, reason: "call-budget-refused" };
        return { admitted: true, reservation: req.outputTokenCap ?? null };
      }
      reserveAgentSlot(_runId: string): boolean {
        if (this.slots >= PER_TREE_AGENT_CAP) return false;
        this.slots += 1;
        return true;
      }
      debit(_opId: string, outputTokens: number): void {
        this.used += outputTokens;
      }
      release(): void {}
      spent(): number {
        return this.used;
      }
      remaining(): number {
        return Math.max(0, this.total - this.used);
      }
    }
    const a = new StubAdmission();
    expect(a.admit({ runId: "r", opId: "o", outputTokenCap: 4 })).toEqual({
      admitted: true,
      reservation: 4,
    });
    expect(a.admit({ runId: "r", opId: "o2", outputTokenCap: 0 })).toEqual({
      admitted: false,
      reason: "call-budget-refused",
    });
    a.debit("o", 10);
    expect(a.spent()).toBe(10);
    expect(a.remaining()).toBe(0);
    expect(a.admit({ runId: "r", opId: "o3" })).toEqual({
      admitted: false,
      reason: "budget-exhausted",
    });
    expect(a.reserveAgentSlot("r")).toBe(true);
  });

  test("JournalWriter: a structural record is appended (agrees with journal.schema by shape)", () => {
    const written: JournalEntry[] = [];
    const writer: JournalWriter = { append: (record) => { written.push(record); } };
    writer.append({ kind: "dispatch", opId: "o1", runId: "r1" });
    expect(written).toHaveLength(1);
    expect(written[0]?.kind).toBe("dispatch");
  });

  test("McpBrokerTransport: a per-worker endpoint mounts an attempt-scoped tool", async () => {
    let unmounted = false;
    const broker: McpBrokerTransport = {
      endpoint: "127.0.0.1:52001",
      workerId: "w1",
      permittedCallbacks: () => ["result-tool"],
      mount: async (descriptor): Promise<BrokeredMount> => ({
        endpoint: "127.0.0.1:52001",
        name: descriptor.name,
        unmount: async () => { unmounted = true; },
      }),
    };
    expect(broker.permittedCallbacks()).toEqual(["result-tool"]);
    const mount = await broker.mount({ name: "afw_submit_result", inputSchema: {} });
    expect(mount.endpoint).toBe(broker.endpoint);
    await mount.unmount();
    expect(unmounted).toBe(true);
  });

  test("RunRegistryReader: discovery entries carry no bearer material", async () => {
    const entry: RunRegistryEntry = {
      runId: "r1",
      entrypoint: "demo",
      lifecycle: "running",
      controlAddress: "127.0.0.1:52001",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
    };
    const reader: RunRegistryReader = {
      list: async () => [entry],
      get: async (id) => (id === "r1" ? entry : undefined),
    };
    expect((await reader.list())[0]?.runId).toBe("r1");
    expect(await reader.get("missing")).toBeUndefined();
    // The entry type has no capability/token field at all.
    expect(Object.keys(entry)).not.toContain("capability");
  });

  test("CommitService + WriterVerification: a passing verdict yields a receipt", async () => {
    const verifier: WriterVerification = {
      verify: async (assignment, candidate) => ({
        verdict: "pass",
        receipt: {
          runId: assignment.runId,
          opId: assignment.opId,
          attemptId: assignment.attemptId,
          branch: assignment.branch,
          expectedBase: assignment.expectedBase,
          commit: candidate.candidateId,
          fullDiffDigest: candidate.fullDiffDigest,
          checker: assignment.checker,
          payloadDigest: candidate.payloadDigest,
        },
      }),
    };
    const svc: Pick<CommitService, "verifyCandidate"> = {
      verifyCandidate: (assignment, candidate) => verifier.verify(assignment, candidate),
    };
    const verdict = await svc.verifyCandidate(
      {
        runId: "r1", opId: "o1", attemptId: "a1", branch: "afw/o1",
        expectedBase: "b".repeat(40), permitted: [{ path: "out.txt", kinds: ["add"] }],
        checker: { id: "c", revision: 1, digest: "sha-256:" + "0".repeat(64) },
      },
      {
        opId: "o1", candidateId: "c".repeat(40), base: "b".repeat(40),
        fullDiffDigest: "sha-256:" + "1".repeat(64), payloadDigest: "sha-256:" + "2".repeat(64),
      },
    );
    expect(verdict.verdict).toBe("pass");
    if (verdict.verdict === "pass") {
      expect(verdict.receipt.commit).toBe("c".repeat(40));
    }
  });

  test("a backend handle emitted before settlement is a plain durable locator", () => {
    const seen: BackendHandle[] = [];
    const onBackendHandle = (h: BackendHandle) => seen.push(h);
    onBackendHandle({ kind: "session", value: "sess-1", wireMethod: "init", field: "session_id" });
    expect(seen[0]?.kind).toBe("session");
    expect(seen[0]?.value).toBe("sess-1");
  });
});
