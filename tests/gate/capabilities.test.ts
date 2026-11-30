// Offline unit tests for the merged capability set keyed by (driver, version, OS,
// policy), proving the shipped @afw/workflow templates stay immutable (spec section
// 16; plan task T12). No work root dependency, no harness, no model.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acpGenericTemplate, capabilityTemplates, claudeCliTemplate } from "@afw/workflow";
import type { CapabilityRecord } from "@afw/schemas";
import {
  capabilityKey,
  capabilitySetWithTemplates,
  mergeCapabilityRecords,
} from "./lib/capabilities.ts";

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

/** A richer copy of a template with two `observed` states (same merge key). */
function observedCopy(base: CapabilityRecord): CapabilityRecord {
  const rich = structuredClone(base);
  rich.states = { ...rich.states, enforcement: "observed", structuredOutput: "observed" };
  // Phase-1 capability-record (§12.2): an observed dimension must carry its
  // witness, or the record fails validation and mergeCapabilityRecords skips it.
  // This is a merge-precedence unit fixture, so the witnesses are declared as
  // such — the point is only that this record has more observed states than the
  // sparse one, so it wins on a key clash.
  rich.witnesses = {
    ...(rich.witnesses ?? {}),
    enforcement: {
      witness: "merge-precedence unit fixture: enforcement observed to make this the richer record on a key clash",
      failureOutcome: "a sparser record with fewer observed states does not displace it",
    },
    structuredOutput: {
      witness: "merge-precedence unit fixture: structuredOutput observed to make this the richer record on a key clash",
      failureOutcome: "a sparser record with fewer observed states does not displace it",
    },
  };
  return rich;
}

afterAll(() => {
  for (const dir of created) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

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

    // The key is exactly driver/version/OS/policy, in order.
    const entry = merged.get(capabilityKey(claudeCliTemplate("windows", "default")))!;
    expect([entry.driver, entry.version, entry.os, entry.policy]).toEqual(["claude-cli", "0.0.0", "windows", "phase-0"]);
    expect(entry.key).toBe(["claude-cli", "0.0.0", "windows", "phase-0"].join("\u0000"));
  });

  test("on a key clash the more-observed record wins (either file order)", () => {
    const dir = tempBase("clash");
    writeRecord(dir, "a-sparse", claudeCliTemplate("windows", "default"));
    writeRecord(dir, "z-rich", observedCopy(claudeCliTemplate("windows", "default")));
    const merged = mergeCapabilityRecords([dir]);
    const entry = merged.get(capabilityKey(claudeCliTemplate("windows", "default")))!;
    expect(entry.observedCount).toBe(2);
    expect(entry.record.states.enforcement).toBe("observed");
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
    writeRecord(dir, "claude-cli", observedCopy(claudeCliTemplate("windows", "default")));
    const merged = mergeCapabilityRecords([dir]);

    const set = capabilitySetWithTemplates(capabilityTemplates(), merged);
    // The merged, observed record overrides the template-derived default for its key.
    const key = capabilityKey(claudeCliTemplate("windows", "default"));
    expect(set[key]?.states.enforcement).toBe("observed");
    // The sparse acp template default is still present (read-only overlay).
    expect(set[capabilityKey(acpGenericTemplate("windows", "default"))]).toBeDefined();

    // The shipped templates are byte-for-byte unchanged after the merge + overlay.
    expect(JSON.stringify(capabilityTemplates())).toBe(before);
  });
});
