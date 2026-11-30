// The on-disk run-registry format and reader seam (spec 8.1).
//
// Run state lives at `<work root>/runs/<run id>/`. Clients discover runs through
// this registry and then talk to the supervisor over authenticated IPC; the
// registry supplies DISCOVERY METADATA ONLY and never any bearer material (a
// public client cannot recover an owner capability from a run id, spec 8.1). The
// transport/registry primitives (W2-IPC) implement these interfaces; `afw gc`
// (W4-CLI) reads the lifecycle to avoid collecting an active run. The path helpers
// derive everything from a passed `workRoot`, so no machine-specific absolute path
// is ever embedded (AGENTS.md). PURE TypeScript apart from `node:path`.

import * as path from "node:path";

/** The directory under the work root that holds every run's state (spec 8.1). */
export const RUN_REGISTRY_DIRNAME = "runs";

/** The registry entry file name inside a run directory (discovery metadata only). */
export const RUN_REGISTRY_ENTRY_FILENAME = "registry.json";

/**
 * A run's lifecycle state, as the registry records it for discovery and for the
 * `gc` eligibility re-check (spec 10: never collect a running, paused or
 * awaiting-reconciliation run).
 */
export type RunLifecycle =
  | "created"
  | "running"
  | "paused"
  | "awaiting-input"
  | "awaiting-reconciliation"
  | "completed"
  | "failed"
  | "cancelled";

/**
 * One on-disk registry entry: discovery metadata only. It carries the control
 * address a same-user client connects to, but DELIBERATELY no capability, token or
 * other bearer material (spec 8.1).
 */
export interface RunRegistryEntry {
  readonly runId: string;
  /** The entrypoint the run was created for (for the progress card and `watch`). */
  readonly entrypoint: string;
  /** The current lifecycle state. */
  readonly lifecycle: RunLifecycle;
  /** The IPC discovery address for reaching the owning supervisor. */
  readonly controlAddress: string;
  /** Creation and last-update timestamps (ISO-8601; written by the supervisor). */
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The lifecycle states at which `afw gc` must never collect a run (spec 10). */
export const GC_PROTECTED_LIFECYCLES: readonly RunLifecycle[] = [
  "created",
  "running",
  "paused",
  "awaiting-input",
  "awaiting-reconciliation",
];

/** True when a run in this lifecycle state is protected from `gc` (spec 10). */
export function isGcProtected(lifecycle: RunLifecycle): boolean {
  return GC_PROTECTED_LIFECYCLES.includes(lifecycle);
}

/** The directory holding one run's state: `<work root>/runs/<run id>/`. */
export function runDir(workRoot: string, runId: string): string {
  return path.join(workRoot, RUN_REGISTRY_DIRNAME, runId);
}

/** The absolute path of one run's registry entry file. */
export function runRegistryEntryPath(workRoot: string, runId: string): string {
  return path.join(runDir(workRoot, runId), RUN_REGISTRY_ENTRY_FILENAME);
}

/** The read seam over the on-disk run registry (discovery metadata only). */
export interface RunRegistryReader {
  /** List every discoverable run, most-recent first is not guaranteed. */
  list(): Promise<readonly RunRegistryEntry[]>;
  /** Read one run's entry, or `undefined` when it is absent. */
  get(runId: string): Promise<RunRegistryEntry | undefined>;
}

/** The write seam over the on-disk run registry (the supervisor owns writes). */
export interface RunRegistryWriter {
  /** Create or replace a run's entry (durably). */
  put(entry: RunRegistryEntry): Promise<void>;
  /** Remove a run's entry (used by `gc` after a re-checked eligibility, spec 10). */
  remove(runId: string): Promise<void>;
}
