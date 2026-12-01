// `afw gc` — collect expired run state under the run-ownership protocol (spec 10).
//
// GC takes the run lock and RE-CHECKS eligibility at deletion, and never collects a
// run that is running, paused or awaiting reconciliation. These tests drive the
// real `RunRegistry` (the lock-protected, re-checking collection primitive) so the
// gating and the race-with-resume are exercised for real, not mocked. Each test
// feeds the exact lifecycle/age and fails on the wrong behaviour.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import * as path from "node:path";
import { RunRegistry, runDir, runRegistryEntryPath } from "@afw/workflow";
import type { RunRegistryEntry } from "@afw/workflow";
import { tryAcquireRunLock } from "../../workflow/src/supervisor/run-lock.ts";
import { FakeDriver } from "../../workflow/src/drivers/fake.ts";
import { RecordingGitRunner } from "../../workflow/test/support/git-runner.ts";
import { workspaceWriteGrant } from "@afw/workflow";
import { Cli } from "../src/runner.ts";
import { runGc } from "../src/gc.ts";

const NOW = Date.parse("2026-06-01T00:00:00Z");
const OLD = "2026-01-01T00:00:00Z"; // ~5 months old
const RECENT = "2026-05-31T23:00:00Z"; // 1 hour old
const RETENTION_MS = 24 * 60 * 60 * 1000; // 1 day

function freshRoot(label: string): string {
  const base = path.join(resolveWorkRoot().workRoot, "suites");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, `gc-${label}-`));
}

function entry(runId: string, lifecycle: RunRegistryEntry["lifecycle"], updatedAt: string): RunRegistryEntry {
  return { runId, entrypoint: "proof", lifecycle, controlAddress: "local", createdAt: OLD, updatedAt };
}

describe("afw gc (spec section 10)", () => {
  test("expired terminal runs are collected; protected and unexpired runs are not", async () => {
    const root = freshRoot("gate");
    const registry = new RunRegistry(root);
    await registry.put(entry("run-old-done", "completed", OLD));
    await registry.put(entry("run-old-failed", "failed", OLD));
    await registry.put(entry("run-recent-done", "completed", RECENT));
    await registry.put(entry("run-running", "running", OLD));
    await registry.put(entry("run-paused", "paused", OLD));
    await registry.put(entry("run-reconcile", "awaiting-reconciliation", OLD));
    const dir = runDir(root, "run-old-done");
    mkdirSync(path.join(dir, "transcripts"));
    writeFileSync(path.join(dir, "transcripts", "raw"), "payload");
    writeFileSync(path.join(dir, "report.json"), "{}");

    const outcome = await runGc(registry, { retentionMs: RETENTION_MS, now: NOW });

    expect([...outcome.collected].sort()).toEqual(["run-old-done", "run-old-failed"]);
    const retained = new Map(outcome.retained.map((r) => [r.runId, r.reason]));
    expect(retained.get("run-recent-done")).toBe("unexpired");
    expect(retained.get("run-running")).toBe("protected");
    expect(retained.get("run-paused")).toBe("protected");
    expect(retained.get("run-reconcile")).toBe("protected");
    // The collected rows are gone; the protected/unexpired rows survive on disk.
    expect(existsSync(runRegistryEntryPath(root, "run-old-done"))).toBe(false);
    expect(existsSync(path.join(dir, "transcripts"))).toBe(false);
    expect(existsSync(path.join(dir, "report.json"))).toBe(false);
    expect(existsSync(path.join(dir, "run.lock.sqlite"))).toBe(true);
    expect(existsSync(runRegistryEntryPath(root, "run-running"))).toBe(true);
    expect(existsSync(runRegistryEntryPath(root, "run-recent-done"))).toBe(true);
  });

  test("a takeover that completes after discovery restarts retention", async () => {
    const registry = new RunRegistry(freshRoot("refreshed"));
    const old = entry("run-revived", "completed", OLD);
    await registry.put(old);
    const outcome = await runGc({
      async list() {
        const discovered = await registry.list();
        await registry.put({ ...old, updatedAt: RECENT });
        return discovered;
      },
      removeIfTerminal: registry.removeIfTerminal.bind(registry),
    }, { retentionMs: RETENTION_MS, now: NOW });
    expect(outcome.collected).toHaveLength(0);
    expect((await registry.get(old.runId))?.updatedAt).toBe(RECENT);
  });

  test("gc racing a resume/takeover must NOT remove a run that has become active (re-check at deletion)", async () => {
    const root = freshRoot("race");
    const registry = new RunRegistry(root);
    // An EXPIRED terminal row on disk — a candidate by the retention policy.
    await registry.put(entry("run-reviving", "completed", OLD));

    // A concurrent resume/takeover holds the run lock (as the owning supervisor would).
    const release = tryAcquireRunLock(runDir(root, "run-reviving"))!;
    expect(release).toBeTruthy();
    try {
      const outcome = await runGc(registry, { retentionMs: RETENTION_MS, now: NOW });
      // The row looked collectable by policy, but the lock-protected deletion refuses:
      // gc cannot acquire the lock the active owner holds.
      expect(outcome.collected).toEqual([]);
      expect(outcome.retained).toContainEqual({ runId: "run-reviving", reason: "active-at-deletion" });
      expect(existsSync(runRegistryEntryPath(root, "run-reviving"))).toBe(true);
    } finally {
      release();
    }
    // Once the owner releases, a later gc may collect it (still terminal on disk).
    const after = await runGc(registry, { retentionMs: RETENTION_MS, now: NOW });
    expect(after.collected).toEqual(["run-reviving"]);
  });

  test("the afw gc command reports the collection outcome", async () => {
    const root = freshRoot("cmd");
    const registry = new RunRegistry(root);
    await registry.put(entry("run-collectme", "cancelled", OLD));
    const cli = new Cli({
      workRoot: root,
      projectPolicy: workspaceWriteGrant(),
      drivers: { fake: new FakeDriver() },
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      stdout: () => undefined,
      stderr: () => undefined,
      gcRegistry: registry,
      retentionMs: RETENTION_MS,
      now: NOW,
    });
    const res = await cli.exec(["gc"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("collected run-collectme");
    expect(existsSync(runRegistryEntryPath(root, "run-collectme"))).toBe(false);
  });

  test("the afw gc command without a registry refuses as an input error", async () => {
    const cli = new Cli({
      workRoot: freshRoot("no-reg"),
      projectPolicy: workspaceWriteGrant(),
      drivers: { fake: new FakeDriver() },
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      stdout: () => undefined,
      stderr: () => undefined,
    });
    const res = await cli.exec(["gc"]);
    expect(res.code).toBe(2);
    expect(res.err).toContain("requires a run registry");
  });
});
