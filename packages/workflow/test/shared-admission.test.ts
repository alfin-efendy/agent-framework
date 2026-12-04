import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { evidenceDigest, loadFixture, validate } from "@afw/schemas";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { Journal } from "../src/journal/journal.ts";
import { readOnlyGrant } from "../src/permissions/grant.ts";
import type { AdmissionOptions, BudgetObservation, SourceReading } from "../src/contracts/admission.ts";
import { JournalAdmissionStore, replayBudgetObservations, SharedAdmissionAuthority } from "../src/contracts/budget-authority.ts";

function turn(total: number | null = 10) {
  const events: BudgetObservation[] = [];
  const authenticated = new Map<unknown, SourceReading>();
  const options: AdmissionOptions = {
    identity: "turn", mode: "workflow-compatible", total,
    resolveRun: runId => ({ identity: "turn", treeId: runId === "sibling" ? "other-tree" : "parent", aborted: false }),
    authenticate(evidence, identity) {
      const reading = authenticated.get(evidence);
      if (identity !== "turn" || !reading) throw new Error("Unverified source");
      return reading;
    },
    store: {
      read: () => structuredClone(events),
      append: (_identity, expected, event) => {
        if (expected !== events.length) throw new Error("Conflicting admission owner");
        events.push(structuredClone(event));
      },
    },
  };
  function proof(source: string, counter: number, worker?: {runId: string; opId: string}, faultId?: string) {
    const receipt = {};
    authenticated.set(receipt, { source, counter, evidenceRef: source + "-" + counter, ...worker, ...(faultId ? { faultId } : {}) });
    return receipt;
  }
  return { events, proof, options, open: () => new SharedAdmissionAuthority(options) };
}

test("concurrent sibling reservations share tokens while tree slots and refused calls stay atomic", async () => {
  const tree = turn();
  const a = tree.open();
  const reqs = ["parent", "sibling"].map(runId => ({ runId, opId: "first", outputTokenCap: 7 }));
  const decisions = await Promise.all(reqs.map(async req => a.admit(req)));
  expect(decisions).toEqual([{ admitted: true, reservation: 7 }, { admitted: false, reason: "call-budget-refused" }]);
  expect(a.remaining()).toBe(10);
  const operation = reqs[0]!;
  const report = tree.proof("worker", 3, operation);
  a.debit(report);
  a.debit(report);
  a.release(operation);
  expect(tree.events.find(e => e.kind === "release")).toMatchObject({ amount: 4 });
  expect(a.remaining()).toBe(7);
  expect(a.admit(reqs[1]!)).toEqual({ admitted: true, reservation: 7 });
  expect(replayBudgetObservations("workflow-compatible", 10, tree.events)).toEqual({
    spent: 3, reserved: 7, outstandingSources: [],
  });
  for (const observation of tree.events) {
    expect(validate("journal", { kind: "budget-observation", format: "afw-journal/phase-1", observation }).ok).toBe(true);
  }
});

test("a failed token reservation consumes zero slots across a parent and child", () => {
  const t = turn();
  const a = t.open();
  expect(a.admit({ runId: "parent", opId: "no-budget", outputTokenCap: 11 }).admitted).toBe(false);
  for (let index = 0; index < 1000; index++) {
    expect(a.admit({ runId: index % 2 ? "parent" : "child", opId: String(index) }).admitted).toBe(true);
  }
  expect(a.admit({ runId: "child", opId: "overflow" })).toEqual({ admitted: false, reason: "agent-cap-exceeded" });
  expect(a.admit({ runId: "sibling", opId: "first" }).admitted).toBe(true);
});

test("source faults survive restart and admission resumes only after every authenticated delta", () => {
  const t = turn(20);
  const first = t.open();
  const op = { runId: "child", opId: "call" };
  first.admit(op);
  first.debit(t.proof("host", 3));
  first.debit(t.proof("worker", 4, op));
  const hostFault = first.faultSource("host");
  const workerFault = first.faultSource("worker");
  const after = t.open();
  expect(() => after.spent()).toThrow("telemetry-incomplete");
  expect(() => after.reconcile({ counter: 5 })).toThrow("Unverified");
  expect(() => after.debit(t.proof("worker", 7, op))).toThrow();
  expect(() => after.reconcile(t.proof("host", 3))).toThrow();
  expect(() => after.reconcile(t.proof("host", 2, undefined, hostFault))).toThrow();
  expect(() => after.reconcile(t.proof("host", 5, undefined, workerFault))).toThrow();
  after.reconcile(t.proof("host", 5, undefined, hostFault));
  expect(after.admit({ runId: "sibling", opId: "attempt" })).toEqual({ admitted: false, reason: "telemetry-incomplete" });
  expect(() => after.remaining()).toThrow("telemetry-incomplete");
  after.reconcile(t.proof("worker", 7, op, workerFault));
  expect(() => after.reconcile(t.proof("worker", 7, op))).toThrow();
  after.debit(t.proof("worker", 7, op));
  after.debit(t.proof("host", 5));
  expect(after.remaining()).toBe(8);
  expect(after.spent()).toBe(12);
  expect(t.open().spent()).toBe(12);
  const recovery = t.events.find(event => event.kind === "telemetry-recovered")!;
  expect(() => replayBudgetObservations("workflow-compatible", 20, [recovery])).toThrow();
  expect(() => replayBudgetObservations("workflow-compatible", 20, t.events.map(event =>
    event === recovery ? { ...event, amount: 99 } : event))).toThrow();
});

// Plain Windows runs took 77.14, 66.08, 70.91 ms.
test("reopening a durable turn preserves outstanding faults, its original contract and concurrent owner order", () => {
  const t = turn(20);
  const base = join(resolveWorkRoot().workRoot, "suites");
  mkdirSync(base, { recursive: true });
  const file = join(mkdtempSync(join(base, "turn-ledger-")), "journal.jsonl");
  const grant = readOnlyGrant();
  new Journal(file).append({ kind: "run-open", format: "afw-journal/phase-1", runId: "budget-owner",
    budget: { mode: t.options.mode, total: 20, identity: "turn" }, args: {}, argsIdentity: evidenceDigest({}),
    script: { id: "owner", hash: evidenceDigest("owner") }, resolvedGrant: grant, callerGrant: grant, projectPolicy: grant,
    runCapabilityDigest: evidenceDigest("owner authority") });
  const open = (total: number) => new SharedAdmissionAuthority({ ...t.options, total, store: new JournalAdmissionStore(new Journal(file)) });
  const first = open(20);
  const stale = open(20);
  first.debit(t.proof("host", 4));
  const fault = first.faultSource("host");
  expect(() => stale.admit({ runId: "other", opId: "call" })).toThrow();
  const resumed = open(20);
  expect(() => resumed.remaining()).toThrow("A durable budget read requires the reading run");
  expect(() => resumed.remaining("budget-owner")).toThrow("telemetry-incomplete");
  expect(() => open(30)).toThrow("Original admission");
  resumed.reconcile(t.proof("host", 7, undefined, fault));
  expect(open(20).spent("budget-owner")).toBe(7);
  const rows = new Journal(file).readAll();
  expect(rows.filter(row => row.kind === "budget-observation" && row.observation.kind === "reservation")).toHaveLength(0);
  expect(rows).toContainEqual(expect.objectContaining({ kind: "budget-observation",
    observation: expect.objectContaining({ kind: "read", metric: "remaining", runId: "budget-owner", fault: "telemetry-incomplete" }) }));
}, 30_000);

test("unbounded reads require remaining with no target and both schemas require source identity", () => {
  const ledger = loadFixture("budget", "good") as { total: number | null; observations: unknown[] };
  for (const changed of [
    { observations: [...ledger.observations, { kind: "admission-refused", order: 4, reason: "budget-exhausted",
      treeId: "other-tree", runId: "other-run", opId: "new-call" }] },
    { spent: 3 }, { reserved: 0 }, { outstandingSources: ["host"] }, { sources: [] },
    { observations: ledger.observations.slice().reverse() },
  ]) expect(validate("budget", { ...ledger, ...changed }).ok).toBe(false);
  for (const observation of [
    { kind: "read", order: 0, unbounded: true, metric: "spent" },
    { kind: "telemetry-fault", order: 0 }, { kind: "debit", order: 0, amount: 1, counter: 1 },
    { kind: "reservation", order: 0, amount: 4 }, { kind: "release", order: 0, amount: 1 },
  ]) {
    expect(validate("budget", { ...ledger, observations: [observation] }).ok).toBe(false);
    expect(validate("journal", { kind: "budget-observation", format: "afw-journal/phase-1", observation }).ok).toBe(false);
  }
  const observation = { kind: "read", order: 0, unbounded: true, metric: "remaining" };
  expect(validate("budget", { ...ledger, observations: [observation] }).ok).toBe(false);
  expect(turn(null).open().remaining()).toBe(Infinity);
});
