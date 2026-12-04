// Approvals and needs-input (spec 9.3; fixtures F45, F46).
//
// The decision engine and its authenticated facade: a question or an approval gate
// suspends exactly one call; a human decision bound to the human, run, gate and
// EXACT revision releases it ONCE; stale/wrong-run/nonhuman/unauthorized attempts
// leave the item pending; re-delivery of a recorded decision starts nothing new.
// Every journaled record is checked schema-valid, so no assertion is vacuous.

import { describe, expect, test } from "bun:test";
import { validate, type JournalRecord } from "@afw/schemas";
import { digestToken, mintRunCapability } from "../src/supervisor/credentials.ts";
import { PendingDecisions } from "../src/supervisor/needs-input.ts";
import { DecisionAuthority } from "../src/supervisor/approval.ts";
import { validateAgainstAuthorSchema } from "../src/structured/author-schema.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

/** A recording journal that asserts every appended record is schema-valid. */
function recordingJournal() {
  const records: JournalRecord[] = [];
  const writer = {
    append(record: unknown) {
      const checked = validate("journal", record);
      if (!checked.ok) throw new Error("journal double received an invalid record");
      records.push(record as JournalRecord);
    },
  };
  return { records, factory: () => writer };
}

/** A pending store + facade over one run, returning the capability and both. */
function setup(runId = "run-0001") {
  const cap = mintRunCapability(runId);
  const journal = recordingJournal();
  const store = new PendingDecisions(journal.factory);
  const authority = new DecisionAuthority(store, (id, token) =>
    id === runId && token !== undefined && digestToken(token) === cap.digest);
  return { cap, store, authority, journal };
}

describe("needs-input questions (F45, F46)", () => {
  // Plain: 323 / 343 / 333 ms on Windows, 34 ms on WSL2.
  test("a question suspends the call; only a bound human answer of the exact revision continues it once", async () => {
    const { cap, store, authority, journal } = setup();
    const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
    const opId = "run-0001-call-0";
    const suspended = store.suspend({
      runId: cap.runId, opId, revision: "rev-1",
      target: { kind: "needs-input", question: "which path?" },
      evidence: { seenSoFar: 2 },
      capabilityDigest: cap.digest,
      validate: (answer) => {
        const v = validateAgainstAuthorSchema(schema, answer);
        return v.ok ? { ok: true, value: v.value } : { ok: false, error: v.error ?? "invalid" };
      },
    });
    // The pending item is journaled and visible on the card before any decision.
    expect(store.isPending(opId)).toBe(true);
    expect(store.pendingFor(cap.runId)?.target).toEqual({ kind: "needs-input", question: "which path?" });
    expect(journal.records.filter((r) => r.kind === "human-decision")).toHaveLength(1);

    // Wrong run leaves it pending.
    expect(authority.answer({ runId: "run-9999", opId, revision: "rev-1", humanIdentity: "ada",
      runCapabilityToken: cap.token, answer: { answer: "left" } })).toEqual({ status: "unauthorized" });
    expect(store.isPending(opId)).toBe(true);

    // A valid run-capability holder lacking human authority leaves it pending.
    expect(authority.answer({ runId: cap.runId, opId, revision: "rev-1", humanIdentity: "",
      runCapabilityToken: cap.token, answer: { answer: "left" } }))
      .toEqual({ status: "refused", code: "human-evidence-required" });

    // A stale revision leaves it pending.
    expect(authority.answer({ runId: cap.runId, opId, revision: "rev-0", humanIdentity: "ada",
      runCapabilityToken: cap.token, answer: { answer: "left" } }))
      .toEqual({ status: "refused", code: "stale-revision" });

    // An answer failing the step schema leaves it pending (no guessed continuation).
    expect(authority.answer({ runId: cap.runId, opId, revision: "rev-1", humanIdentity: "ada",
      runCapabilityToken: cap.token, answer: { answer: 42 } }))
      .toEqual({ status: "refused", code: "invalid-answer" });
    expect(store.isPending(opId)).toBe(true);
    // None of the refused attempts journaled a decision.
    expect(journal.records.filter((r) => r.kind === "human-decision")).toHaveLength(1);

    // The correct, bound answer continues the call with the VALIDATED value, once.
    const ok = authority.answer({ runId: cap.runId, opId, revision: "rev-1", humanIdentity: "ada",
      runCapabilityToken: cap.token, answer: { answer: "left" } });
    expect(ok).toEqual({ status: "answered", value: { answer: "left" } });
    await expect(suspended).resolves.toEqual({ kind: "answered", value: { answer: "left" } });
    expect(store.isPending(opId)).toBe(false);
    expect(store.pendingFor(cap.runId)).toBeUndefined();
    const decision = journal.records.filter((r) => r.kind === "human-decision");
    expect(decision).toHaveLength(2); // the pending item + the one decision

    // Re-delivery of the recorded decision starts nothing new (no second continuation).
    const repeat = authority.answer({ runId: cap.runId, opId, revision: "rev-1", humanIdentity: "ada",
      runCapabilityToken: cap.token, answer: { answer: "left" } });
    expect(repeat).toEqual({ status: "answered", value: { answer: "left" } });
    expect(journal.records.filter((r) => r.kind === "human-decision")).toHaveLength(2); // zero added
  }, BUDGET_30_S);

  test("a decision for an operation with no pending item is refused (refusal with no question)", () => {
    const { cap, authority } = setup();
    expect(authority.answer({ runId: cap.runId, opId: "run-0001-call-7", revision: "r",
      humanIdentity: "ada", runCapabilityToken: cap.token, answer: "x" }))
      .toEqual({ status: "refused", code: "unknown-pending" });
  });
});

describe("approval gates (F45)", () => {
  test("invalid approvals leave the gate pending; a correct approve releases it once", async () => {
    const { cap, store, authority, journal } = setup();
    const opId = "run-0001-call-1";
    const suspended = store.suspend({
      runId: cap.runId, opId, revision: "rev-2",
      target: { kind: "approval-gate", gateId: "write-scope" },
      evidence: { diff: "one file" }, capabilityDigest: cap.digest,
    });
    expect(store.isPending(opId)).toBe(true);

    // Unauthorized (wrong capability) leaves the gate pending.
    expect(authority.decide("approve", { runId: cap.runId, opId, revision: "rev-2",
      humanIdentity: "ada", runCapabilityToken: "wrong-token" })).toEqual({ status: "unauthorized" });
    // Stale revision leaves the gate pending.
    expect(authority.decide("approve", { runId: cap.runId, opId, revision: "stale",
      humanIdentity: "ada", runCapabilityToken: cap.token }))
      .toEqual({ status: "refused", code: "stale-revision" });
    expect(store.isPending(opId)).toBe(true);

    // The correct approval of the exact pending revision releases it, once.
    expect(authority.decide("approve", { runId: cap.runId, opId, revision: "rev-2",
      humanIdentity: "ada", runCapabilityToken: cap.token })).toEqual({ status: "approved" });
    await expect(suspended).resolves.toEqual({ kind: "approved" });
    const before = journal.records.length;
    // Repeated approval adds zero records and starts nothing.
    expect(authority.decide("approve", { runId: cap.runId, opId, revision: "rev-2",
      humanIdentity: "ada", runCapabilityToken: cap.token })).toEqual({ status: "approved" });
    expect(journal.records.length).toBe(before);
  });

  test("a denied gate returns approval-denied and resolves the gated call to null", async () => {
    const { cap, store, authority } = setup();
    const opId = "run-0001-call-2";
    const suspended = store.suspend({
      runId: cap.runId, opId, revision: "rev-3",
      target: { kind: "approval-gate", gateId: "network" },
      evidence: null, capabilityDigest: cap.digest,
    });
    expect(authority.decide("deny", { runId: cap.runId, opId, revision: "rev-3",
      humanIdentity: "ada", runCapabilityToken: cap.token }))
      .toEqual({ status: "denied", code: "approval-denied" });
    await expect(suspended).resolves.toEqual({ kind: "denied" });
  });

  test("answering a gate (or approving a question) is a target mismatch, leaving it pending", () => {
    const { cap, store, authority } = setup();
    store.suspend({ runId: cap.runId, opId: "run-0001-call-3", revision: "r",
      target: { kind: "approval-gate", gateId: "g" }, evidence: null, capabilityDigest: cap.digest });
    expect(authority.answer({ runId: cap.runId, opId: "run-0001-call-3", revision: "r",
      humanIdentity: "ada", runCapabilityToken: cap.token, answer: "x" }))
      .toEqual({ status: "refused", code: "target-mismatch" });
    expect(store.isPending("run-0001-call-3")).toBe(true);
  });
});
