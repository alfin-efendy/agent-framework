// Offline unit tests for the merged capability set keyed by (driver, version, OS,
// policy), proving the shipped @afw/workflow templates stay immutable (spec section
// 16; plan task T12). No work root dependency, no harness, no model.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acpGenericTemplate, capabilityTemplates, claudeCliTemplate } from "@afw/workflow";
import { loadFixture, type CapabilityRecord } from "@afw/schemas";
import {
  capabilityKey,
  capabilitySetWithTemplates,
  mergeCapabilityRecords,
} from "./lib/capabilities.ts";

// The default-budget sweep: a test or hook whose slowest plain duration (three runs on Windows, one on WSL2)
// was 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit
// budget of at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const created: string[] = [];

/** A private scratch directory (under the work root when set, else the system temp). */
function tempBase(label: string): string {
  const root = process.env.AFW_WORK_ROOT;
  const base = root && root.trim() ? path.join(root, "suites", "gate-unit") : path.join(os.tmpdir(), "afw-gate-unit");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, `${label}-`));
  created.push(dir);
  return dir;
}

function writeRecord(dir: string, name: string, record: CapabilityRecord): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${name}.capability.json`), `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

/** Put the complete, linked example through the same files the gate reads. */
function writeObserved(dir: string, name: string): CapabilityRecord {
  const record = loadFixture("capability-record", "good") as CapabilityRecord;
  writeRecord(dir, name, record);
  writeFileSync(path.join(dir, name + ".probe-report.json"), JSON.stringify(loadFixture("probe-report", "good")));
  return record;
}

// Hook budget: it removes the file's scratch directories; the file's setup and hooks together took at most 227 ms plain on Windows and 4 ms on WSL2.
afterAll(() => {
  for (const dir of created) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}, BUDGET_30_S);

describe("mergeCapabilityRecords keys by (driver, version, OS, policy)", () => {
  test("records differing in driver, OS or policy produce distinct keys", () => {
    const dir = tempBase("keys");
    writeRecord(dir, "claude-win-default", claudeCliTemplate("windows", "default"));
    writeRecord(dir, "claude-linux-default", claudeCliTemplate("linux", "default"));
    writeRecord(dir, "acp-win-default", acpGenericTemplate("windows", "default"));
    const strictPolicy: CapabilityRecord = { ...claudeCliTemplate("windows", "default"), policy: "strict" };
    writeRecord(dir, "claude-win-strict", strictPolicy);

    const merged = mergeCapabilityRecords([dir]);
    // Four distinct composite keys.
    expect(merged.size).toBe(4);
    expect(merged.has(capabilityKey(claudeCliTemplate("windows", "default")))).toBe(true);
    expect(merged.has(capabilityKey(claudeCliTemplate("linux", "default")))).toBe(true);
    expect(merged.has(capabilityKey(acpGenericTemplate("windows", "default")))).toBe(true);
    expect(merged.has(capabilityKey(strictPolicy))).toBe(true);

    // Unlinked templates carry null harness and mode sections in the route key.
    const entry = merged.get(capabilityKey(claudeCliTemplate("windows", "default")))!;
    expect([entry.driver, entry.version, entry.os, entry.policy]).toEqual(["claude-cli", "0.0.0", "windows", "phase-0"]);
    expect(JSON.parse(entry.key)).toEqual(["claude-cli", null, null, null, "0.0.0", "default", "windows", "phase-0"]);
  });

  test("on a key clash the more-observed record wins (either file order)", () => {
    const dir = tempBase("clash");
    const rich = writeObserved(dir, "a-rich");
    const { probeReportRef, witnesses, ...template } = rich;
    const sparse: CapabilityRecord = {
      ...template,
      executionBoundary: { state: "untested" },
      states: { ...rich.states, executionBoundary: "untested" },
    };
    writeRecord(dir, "z-sparse", sparse);
    const entry = mergeCapabilityRecords([dir]).get(capabilityKey(rich))!;
    expect(entry.observedCount).toBe(1);
    expect(entry.record.states.executionBoundary).toBe("observed");
  });

  test("a missing or mismatched probe artifact is rejected on disk", () => {
    const dir = tempBase("link");
    const record = writeObserved(dir, "wrong-mode");
    writeRecord(dir, "wrong-mode", { ...record, mode: "fallback" });
    expect(() => mergeCapabilityRecords([dir])).toThrow("subject mismatch");
    rmSync(path.join(dir, "wrong-mode.probe-report.json"));
    expect(() => mergeCapabilityRecords([dir])).toThrow();
  });

  test("records are collected across several source directories", () => {
    const probe = tempBase("probe");
    const acceptance = tempBase("acceptance");
    writeRecord(probe, "claude-cli", claudeCliTemplate("windows", "default"));
    writeRecord(acceptance, "acp-generic", acpGenericTemplate("windows", "default"));
    const merged = mergeCapabilityRecords([probe, acceptance]);
    expect(merged.size).toBe(2);
  });
});

describe("the shipped @afw/workflow templates stay immutable", () => {
  test("overlaying merged records never mutates the templates", () => {
    const before = JSON.stringify(capabilityTemplates());
    const dir = tempBase("immutable");
    const observed = writeObserved(dir, "linked");
    const merged = mergeCapabilityRecords([dir]);

    const set = capabilitySetWithTemplates(capabilityTemplates(), merged);
    // The complete linked record and the legacy templates retain their own route keys.
    const key = capabilityKey(observed);
    expect(set[key]?.states.executionBoundary).toBe("observed");
    // The sparse acp template default is still present (read-only overlay).
    expect(set[capabilityKey(acpGenericTemplate("windows", "default"))]).toBeDefined();

    // The shipped templates are byte-for-byte unchanged after the merge + overlay.
    expect(JSON.stringify(capabilityTemplates())).toBe(before);
  });
});
