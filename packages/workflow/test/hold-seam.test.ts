// The TEST-ONLY crash-staging seam the G-E origin needs (review acceptance-r3 #1).
//
// At the durable journal fault point the origin must be able to HOLD (block, still
// LIVE) instead of throw-and-unwind, so an external force-kill catches the process
// truly mid-flight BEFORE the supervisor writes any interrupted report. This proves the
// Journal exposes that seam via `injectHoldAtSettleFlush`: after the Nth settle flush
// the NEXT append reaches the hold point and invokes the origin's signal hook (here a
// sentinel throw stands in for "then block forever", so the unit test is deterministic
// and never hangs). The normal throwing `injectFaultAfterSettleFlush` behaviour is
// untouched. In the real origin, `onHold` writes the parent marker and RETURNS, so the
// append then blocks live until the parent force-terminates the process.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Journal, InjectedFault } from "../src/index.ts";
import type { JournalRecord } from "@afw/schemas";

function tmpJournal(): string {
  const base = process.env["AFW_WORK_ROOT"]
    ? path.join(process.env["AFW_WORK_ROOT"], "suites")
    : path.join(os.tmpdir(), "afw-suites");
  const dir = mkdtempSync(path.join(base, "hold-"));
  return path.join(dir, "journal.jsonl");
}

function settle(opId: string, order: number): JournalRecord {
  return {
    kind: "settle",
    opId,
    value: null,
    usage: {},
    sideEffect: "none",
    outputSource: "repair",
    settlementOrder: order,
  } as JournalRecord;
}

class HoldSignal extends Error {}

function openJournal(file: string): Journal {
  const journal = new Journal(file);
  const grant = { level: "read-only", network: "off", tools: { allow: [], deny: [] } };
  journal.append({
    kind: "run-open", runId: "held", script: { id: "script", hash: "original" },
    args: {}, argsIdentity: "args", callerGrant: grant, projectPolicy: grant,
    resolvedGrant: grant, runCapabilityDigest: "binding",
  });
  return journal;
}

describe("journal hold-at-fault crash-staging seam (review acceptance-r3 #1)", () => {
  test("hold mode reaches the hold point after the Nth settle flush, invokes onHold, and does NOT throw InjectedFault or append", () => {
    const journalPath = tmpJournal();
    const journal = openJournal(journalPath);
    let held = 0;
    journal.injectHoldAtSettleFlush(1, () => {
      held += 1;
      // Stand in for "then block live until force-killed": throw a sentinel so the unit
      // test is deterministic. In the real origin this writes the marker and returns.
      throw new HoldSignal("held");
    });

    // The first settle flushes (settleFlushes 0 -> 1), below the hold threshold.
    journal.appendSync(settle("op-0", 0));
    expect(held).toBe(0);
    const afterFirst = readFileSync(journalPath, "utf8");

    // The NEXT append reaches the durable hold point: onHold runs once, and the hold
    // takes over BEFORE the record is written and BEFORE any InjectedFault is thrown.
    let caught: unknown;
    try {
      journal.appendSync(settle("op-1", 1));
    } catch (err) {
      caught = err;
    }
    expect(held).toBe(1);
    expect(caught).toBeInstanceOf(HoldSignal);
    expect(caught).not.toBeInstanceOf(InjectedFault);
    // Nothing was appended at the hold point (the process would be force-killed here).
    expect(readFileSync(journalPath, "utf8")).toBe(afterFirst);
  });

  test("the normal throwing fault behaviour is untouched (no hold armed)", () => {
    const journal = openJournal(tmpJournal());
    journal.injectFaultAfterSettleFlush(1);
    journal.appendSync(settle("op-0", 0));
    expect(() => journal.appendSync(settle("op-1", 1))).toThrow(InjectedFault);
  });
});
