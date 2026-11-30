// Runtime limits and registry path invariants. Protocol agreement tests exercise the concrete adapters.
import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import {
  MAX_NESTING_DEPTH,
  PER_TREE_AGENT_CAP,
  MAX_GROUP_ITEMS,
  RUN_REGISTRY_DIRNAME,
  RUN_REGISTRY_ENTRY_FILENAME,
  GC_PROTECTED_LIFECYCLES,
  isGcProtected,
  runDir,
  runRegistryEntryPath,
} from "../src/index.ts";
import type { RunLifecycle } from "../src/index.ts";

describe("fixed runtime limits (spec 4.1, 6.6)", () => {
  test("one nesting level, the per-tree agent cap and the pure-item limit are fixed", () => {
    expect(MAX_NESTING_DEPTH).toBe(1);
    expect(PER_TREE_AGENT_CAP).toBe(1000);
    expect(MAX_GROUP_ITEMS).toBe(4096);
  });
});

describe("on-disk run registry (spec 8.1, 10)", () => {
  test("paths derive from the work root only (no machine-specific path baked in)", () => {
    const root = path.resolve("synthetic-work-root");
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
