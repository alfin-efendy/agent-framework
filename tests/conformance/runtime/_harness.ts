// Shared harness for the runtime conformance slice (spec sections 9, 10, 12; plan
// task T10). This is the CROSS-PACKAGE conformance verdict: it drives the
// committed `@afw/workflow` runtime through its published package surface (not the
// package's own internal test helpers), under this suite's own private work-root
// subdirectory, with the `fake` driver and — in the companion fake-harness
// suite — the fake harness command-line programs. No model call, no network.

import { FakeDriver, type FakeDriverConfig } from "../../../packages/workflow/src/drivers/fake.ts";
import { RecordingGitRunner } from "../../../packages/workflow/test/support/git-runner.ts";
import { mkdirSync, mkdtempSync } from "node:fs";
import * as path from "node:path";
import {
  Journal,
  Supervisor,
  recordsOfKind,
  workspaceWriteGrant,
  type RunResult,
  type SupervisorOptions,
} from "@afw/workflow";
import type { JournalRecord } from "@afw/schemas";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";

/**
 * This suite's private work-root subdirectory. The root is resolved through the
 * validated bootstrap resolver (never the raw environment value and never an OS
 * temp fallback), so every observation lands UNDER the external work root — never
 * inside the repository or on the system drive. The resolver fails closed when
 * `AFW_WORK_ROOT` is unset, resolves inside the repo, or resolves onto the system
 * drive (AGENTS.md "The work root — no machine-specific paths").
 */
export function suiteRoot(): string {
  const base = path.join(resolveWorkRoot().workRoot, "suites", "conformance-runtime");
  mkdirSync(base, { recursive: true });
  return base;
}

/** A fresh private work-root subdirectory for one test. */
export function freshWorkRoot(label: string): string {
  return mkdtempSync(path.join(suiteRoot(), `${label}-`));
}

/** A fake-driver harness over a fresh work root. */
export interface FakeHarness {
  readonly supervisor: Supervisor;
  readonly driver: FakeDriver;
  readonly workRoot: string;
}

/** Build a supervisor over a fresh work root with a counting fake driver. */
export function makeFakeHarness(
  label: string,
  fakeConfig: Omit<FakeDriverConfig, "counterPath"> = {},
  supervisorOverrides: Partial<SupervisorOptions> = {},
): FakeHarness {
  const workRoot = freshWorkRoot(label);
  const counterPath = path.join(workRoot, "dispatch-counter.log");
  const driver = new FakeDriver({ ...fakeConfig, counterPath });
  const supervisor = new Supervisor({
    workRoot,
    drivers: { fake: driver },
    gitRunner: new RecordingGitRunner("c".repeat(40)),
    hostOS: process.platform === "win32" ? "windows" : "linux",
    ...supervisorOverrides,
  });
  return { supervisor, driver, workRoot };
}

/** Read a run's journal records. */
export function journalOf(workRoot: string, runId: string): JournalRecord[] {
  return new Journal(path.join(workRoot, "runs", runId, "journal.jsonl")).readAll();
}

/** A run plus its harness and journal, the unit the fixtures assert over. */
export interface Ref {
  readonly result: RunResult;
  readonly harness: FakeHarness;
  readonly records: JournalRecord[];
}

/** Run a workflow through the fake driver and capture its result and journal. */
export async function runFake(
  label: string,
  script: string,
  fakeConfig: Omit<FakeDriverConfig, "counterPath"> = {},
  args: unknown = null,
  supervisorOverrides: Partial<SupervisorOptions> = {},
): Promise<Ref> {
  const harness = makeFakeHarness(label, fakeConfig, supervisorOverrides);
  const result = await harness.supervisor.run(
    { script, scriptId: label, args, driverId: "fake", callerGrant: workspaceWriteGrant() },
    workspaceWriteGrant(),
  );
  return { result, harness, records: journalOf(harness.workRoot, result.runId) };
}

/** The settle records of a ref. */
export function settles(ref: Ref): Extract<JournalRecord, { kind: "settle" }>[] {
  return recordsOfKind(ref.records, "settle");
}

/** The dispatch records of a ref. */
export function dispatches(ref: Ref): Extract<JournalRecord, { kind: "dispatch" }>[] {
  return recordsOfKind(ref.records, "dispatch");
}

export { recordsOfKind, workspaceWriteGrant };
