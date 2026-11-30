// Combine the capability records written by the probe, the loader suite (T9) and
// the acceptance suite (T11) into a merged set keyed by the concrete route.
//
// The shipped `@afw/workflow` capability-record TEMPLATES stay immutable: this
// module reads them read-only (never mutates them) and overlays filled records onto
// deep copies. Each suite writes its filled records into its own private work-root
// subdirectory; this is the single downstream combination of them.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { validate, verifyCapabilityEvidence } from "@afw/schemas";
import type { CapabilityRecord } from "@afw/schemas";

/** One merged entry: a filled capability record plus where it came from. */
export interface MergedEntry {
  /** JSON tuple identifying the driver, installed harness, mode, versions, model, OS and policy. */
  readonly key: string;
  readonly driver: string;
  readonly version: string;
  readonly os: string;
  readonly policy: string;
  /** The validated capability record. */
  readonly record: CapabilityRecord;
  /** The source file the record was read from. */
  readonly source: string;
  /** How many `states` are `observed` (used to prefer the richer record per key). */
  readonly observedCount: number;
}

/** A route includes its actual harness and mode. Legacy templates have neither. */
export function capabilityKey(r: Pick<CapabilityRecord, "driver" | "harness" | "harnessVersion" | "mode" | "adapterVersion" | "model" | "hostOS" | "policy">): string {
  return JSON.stringify([r.driver, r.harness ?? null, r.harnessVersion ?? null, r.mode ?? null, r.adapterVersion, r.model, r.hostOS, r.policy]);
}

/** Count the `observed` states of a record (a richer record wins on a key clash). */
function countObserved(record: CapabilityRecord): number {
  return Object.values(record.states).filter((s) => s === "observed").length;
}

/** Recursively find every `*.capability.json` file under a directory. */
export function findCapabilityRecordFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  const walk = (d: string): void => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(d, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full);
      else if (name.endsWith(".capability.json")) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/**
 * Merge every valid capability record found under `searchDirs` into one set keyed by
 * the complete route tuple. On a key clash the record with more `observed`
 * states wins (ties: the later source), so a richer, more-observed record is never
 * displaced by a sparser one. Malformed or schema-invalid records are skipped. The
 * merge rejects missing or mismatched linked reports.
 */
export function mergeCapabilityRecords(searchDirs: readonly string[]): Map<string, MergedEntry> {
  const merged = new Map<string, MergedEntry>();
  for (const dir of searchDirs) {
    for (const file of findCapabilityRecordFiles(dir).sort()) {
      let record: CapabilityRecord;
      try {
        record = JSON.parse(readFileSync(file, "utf8")) as CapabilityRecord;
      } catch {
        continue;
      }
      if (!validate("capability-record", record).ok) continue;
      if (record.probeReportRef) {
        const reportPath = file.replace(/\.capability\.json$/, ".probe-report.json");
        // The reference selects the content, never a filesystem path from the record.
        const report = JSON.parse(readFileSync(reportPath, "utf8")) as unknown;
        verifyCapabilityEvidence(record, report);
      }
      const key = capabilityKey(record);
      const entry: MergedEntry = {
        key,
        driver: record.driver,
        version: record.adapterVersion,
        os: record.hostOS,
        policy: record.policy,
        record,
        source: file,
        observedCount: countObserved(record),
      };
      const prev = merged.get(key);
      if (!prev || entry.observedCount >= prev.observedCount) merged.set(key, entry);
    }
  }
  return merged;
}

/**
 * Overlay the merged records onto the shipped templates WITHOUT mutating the
 * templates. Each template is deep-copied (templates are read-only), keyed by
 * its route tuple; a filled record for the same key replaces the copy.
 * The returned set is a plain object keyed by the composite key.
 */
export function capabilitySetWithTemplates(
  templates: Record<string, CapabilityRecord>,
  merged: Map<string, MergedEntry>,
): Record<string, CapabilityRecord> {
  const out: Record<string, CapabilityRecord> = {};
  for (const tpl of Object.values(templates)) {
    out[capabilityKey(tpl)] = structuredClone(tpl); // deep copy: the template is untouched
  }
  for (const [key, entry] of merged) out[key] = entry.record;
  return out;
}
