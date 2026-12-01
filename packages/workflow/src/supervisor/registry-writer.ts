// The run-registry writer (spec 8.1).
//
// Clients discover runs through the on-disk registry at `<work root>/runs/<run
// id>/` and then talk to the supervisor over authenticated IPC. The supervisor is
// the only writer of a run's lifecycle row. The registry carries DISCOVERY
// METADATA ONLY — the run id, entrypoint, lifecycle, timestamps and the control
// address a client dials — and NEVER any bearer material: a public client cannot
// recover an owner capability from a registry row (the capability is delivered
// only on the private handoff, section 8.1). This writer maps the run lifecycle to
// a schema-valid `RunRegistryEntry` and persists it through the lock-respecting
// `RunRegistryWriter`, preserving `createdAt` across updates.

import { RunRegistry, type RunLifecycle, type RunRegistryReader, type RunRegistryWriter } from "../contracts/run-registry.ts";
import type { RunRegistryEntry, RunRegistryStatus } from "@afw/schemas";

/** A terminal run status mapped to its registry lifecycle. */
export type RunTerminalStatus = "completed" | "interrupted" | "blocked" | "failed" | "cancelled";

/** Map the supervisor's run status to the registry lifecycle it records. */
export function lifecycleOf(status: RunTerminalStatus): RunRegistryStatus {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "blocked":
      // A blocked run awaits explicit reconciliation; it is gc-protected.
      return "awaiting-reconciliation";
    case "interrupted":
      // An interrupted run can be resumed; it is gc-protected (never collected live).
      return "paused";
  }
}

/** Writes a run's discovery row as its lifecycle changes. */
export class RegistryWriter {
  private readonly registry: RunRegistryReader & RunRegistryWriter;

  constructor(
    private readonly workRoot: string,
    private readonly controlAddress: () => string,
    registry?: RunRegistryReader & RunRegistryWriter,
  ) {
    this.registry = registry ?? new RunRegistry(workRoot);
  }

  /** The reader clients use to discover runs. */
  reader(): RunRegistryReader {
    return this.registry;
  }

  /**
   * Record (create or update) a run's lifecycle row. `createdAt` is preserved from
   * any existing row; `updatedAt` never precedes it. `owner` is the held run-lock
   * token when the caller already owns it, so the registry write stays under the
   * one run lock.
   */
  async record(
    runId: string,
    entrypoint: string,
    lifecycle: RunLifecycle,
    owner?: () => void,
  ): Promise<void> {
    const now = new Date().toISOString();
    const existing = await this.safeGet(runId);
    const createdAt = existing?.createdAt ?? now;
    const updatedAt = Date.parse(now) < Date.parse(createdAt) ? createdAt : now;
    const entry: RunRegistryEntry = {
      runId,
      entrypoint,
      lifecycle,
      controlAddress: this.controlAddress(),
      createdAt,
      updatedAt,
      supervisorPid: process.pid,
    };
    await this.registry.put(entry, owner);
  }

  /** Record a terminal run status, mapping it to its registry lifecycle. */
  settle(runId: string, entrypoint: string, status: RunTerminalStatus, owner?: () => void): Promise<void> {
    return this.record(runId, entrypoint, lifecycleOf(status), owner);
  }

  private async safeGet(runId: string): Promise<RunRegistryEntry | undefined> {
    try {
      return await this.registry.get(runId);
    } catch {
      return undefined;
    }
  }
}
