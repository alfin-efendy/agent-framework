// The cross-run admission owner keyed by the shared turn identity (spec 6.2, 6.6).
// It proves the atomicity a per-run authority cannot provide: sibling runs sharing
// a turn share ONE balance and ONE per-tree agent cap, a parent and its child share
// a tree, stopping a tree refuses its admissions, and distinct turns are isolated.
// Each assertion feeds the exact triggering input and a negative control proves the
// sharing is real (the budget leg of F21).

import { describe, expect, test } from "bun:test";
import { PER_TREE_AGENT_CAP } from "../src/contracts/limits.ts";
import type { ObservedTurnFeed } from "../src/budget/sources.ts";
import type { SourceReading } from "../src/contracts/admission.ts";
import { AdmissionOwner } from "../src/supervisor/admission-owner.ts";

/** A minimal observed-turn feed with an authenticated usage adapter for one turn id. */
function feed(identity: string): { feed: ObservedTurnFeed; proof(source: string, counter: number, op?: { runId: string; opId: string }): object } {
  const authenticated = new Map<object, SourceReading & { turnIdentity: string }>();
  return {
    feed: {
      observeTurn: () => ({ identity, observationRef: `${identity}-ref` }),
      authenticate(evidence, id) {
        const reading = authenticated.get(evidence as object);
        if (id !== identity || !reading) throw new Error("Unverified source");
        return reading;
      },
    },
    proof(source, counter, op) {
      const receipt = {};
      authenticated.set(receipt, { source, counter, evidenceRef: `${source}-${counter}`, turnIdentity: identity, ...op });
      return receipt;
    },
  };
}

describe("workflow-compatible shared turn across sibling runs", () => {
  test("two siblings in one turn share a single token balance (bad: distinct turns do not)", () => {
    const owner = new AdmissionOwner();
    const turn = feed("turn-shared");
    const authority = owner.open({ mode: "workflow-compatible", identity: "turn-shared", total: 10, feed: turn.feed });
    owner.registerRoot("turn-shared", "parent", "parent-tree");
    owner.registerRoot("turn-shared", "sibling", "sibling-tree");

    // The parent reserves 7 of the 10 shared tokens; the SAME authority serves the
    // sibling. A per-call cap requires an enforcing route (spec 4.3).
    expect(owner.authorityFor("turn-shared").admit({ runId: "parent", opId: "p1", outputTokenCap: 7, route: "fake" }))
      .toEqual({ admitted: true, reservation: 7 });
    // A sibling call for 7 cannot be admitted: only 3 unreserved tokens remain across the turn.
    expect(authority.admit({ runId: "sibling", opId: "s1", outputTokenCap: 7, route: "fake" }))
      .toEqual({ admitted: false, reason: "call-budget-refused" });

    // Negative control: the sibling in its OWN turn gets a fresh 10-token balance.
    const other = feed("turn-other");
    const independent = owner.open({ mode: "workflow-compatible", identity: "turn-other", total: 10, feed: other.feed });
    owner.registerRoot("turn-other", "sibling2", "sibling2-tree");
    expect(independent.admit({ runId: "sibling2", opId: "s1", outputTokenCap: 7, route: "fake" }))
      .toEqual({ admitted: true, reservation: 7 });
  });

  test("the per-tree agent cap is atomic across the whole tree, counted once (bad: per-run would allow 2,000)", () => {
    const owner = new AdmissionOwner();
    const turn = feed("turn-cap");
    const authority = owner.open({ mode: "workflow-compatible", identity: "turn-cap", total: null, feed: turn.feed });
    owner.registerRoot("turn-cap", "parent", "tree");
    owner.registerChild("turn-cap", "child", "parent");
    // Parent and child alternate; the 1,001st agent ACROSS the tree is refused.
    for (let i = 0; i < PER_TREE_AGENT_CAP; i++) {
      expect(authority.admit({ runId: i % 2 ? "parent" : "child", opId: `a${i}` }).admitted).toBe(true);
    }
    expect(authority.admit({ runId: "child", opId: "overflow" }))
      .toEqual({ admitted: false, reason: "agent-cap-exceeded" });

    // Negative control: a sibling run tree in the same turn has its OWN tree slots.
    owner.registerRoot("turn-cap", "sibling", "sibling-tree");
    expect(authority.admit({ runId: "sibling", opId: "first" }).admitted).toBe(true);
  });
});

describe("standalone run tree", () => {
  test("a parent and its child share the tree's balance and the queue of tokens", () => {
    const owner = new AdmissionOwner();
    owner.open({ mode: "standalone", identity: "root", total: 5 });
    owner.registerChild("root", "child", "root");
    const authority = owner.authorityFor("root");
    expect(authority.admit({ runId: "root", opId: "r1", outputTokenCap: 3, route: "fake" }))
      .toEqual({ admitted: true, reservation: 3 });
    // The child shares the tree: with 3 of 5 tokens reserved by the parent, a 3-token
    // child call cannot be admitted (only 2 remain) — the balance is one shared pool.
    expect(authority.admit({ runId: "child", opId: "c1", outputTokenCap: 3, route: "fake" }))
      .toEqual({ admitted: false, reason: "call-budget-refused" });
  });

  test("stopping the tree refuses its queued and new admissions (the abort leg of F21)", () => {
    const owner = new AdmissionOwner();
    const authority = owner.open({ mode: "standalone", identity: "run", total: null });
    expect(authority.admit({ runId: "run", opId: "first" }).admitted).toBe(true);
    owner.abort("run", "run");
    expect(authority.admit({ runId: "run", opId: "after-stop" }))
      .toEqual({ admitted: false, reason: "aborted" });
  });
});

describe("owner identity discipline", () => {
  test("opening the same turn twice returns the same authority; a different contract is refused", () => {
    const owner = new AdmissionOwner();
    const first = owner.open({ mode: "standalone", identity: "t", total: 10 });
    const again = owner.open({ mode: "standalone", identity: "t", total: 10 });
    expect(again).toBe(first); // one shared authority, not a second
    expect(() => owner.open({ mode: "standalone", identity: "t", total: 20 })).toThrow(/different contract/);
  });

  test("an authority cannot be resolved for a turn that was never opened", () => {
    const owner = new AdmissionOwner();
    expect(() => owner.authorityFor("missing")).toThrow(/no admission authority/);
    expect(owner.has("missing")).toBe(false);
  });
});
