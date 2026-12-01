// An independent recording provider backend for F41's provider-acceptance half
// (spec 3.1 "Recovery mapping"; GATE-1 row F41).
//
// The backend accepts a `requestKey` BEFORE executing (deduplicating a repeated key to
// the SAME acceptance), emits an `operationHandle` at acceptance, and supports lookup
// of that exact operation by either value across a disconnect. It counts acceptances
// itself — independent of the supervisor journal — so a lost or duplicated acceptance
// is observed at the backend, never inferred from the journal. A lookup resolves only
// the recorded key or handle: an unrecorded value resolves to nothing, and a key and a
// handle that identify different acceptances are ambiguous (never "unique").

import {
  hasProviderKey,
  matchesBackendHandle,
  type OperationLookup,
  type OperationLookupResult,
} from "@afw/workflow";

interface Acceptance {
  readonly acceptanceId: string;
  readonly requestKey: string | undefined;
  readonly operationHandle: string;
}

/** One client connection to the backend; a dropped connection cannot be reused. */
export class BackendConnection {
  private open = true;

  constructor(private readonly backend: RecordingBackend) {}

  private live(): void {
    if (!this.open) throw new Error("the backend connection was dropped");
  }

  /** Submit an operation; a repeated request key returns the SAME acceptance (no new one). */
  submit(requestKey: string | undefined): { readonly acceptanceId: string; readonly operationHandle: string } {
    this.live();
    return this.backend.accept(requestKey);
  }

  lookupByKey(requestKey: string): readonly string[] {
    this.live();
    return this.backend.byKey(requestKey);
  }

  lookupByHandle(operationHandle: string): readonly string[] {
    this.live();
    return this.backend.byHandle(operationHandle);
  }

  /** Drop the connection (the interruption after acceptance, before settlement). */
  disconnect(): void {
    this.open = false;
  }
}

/** The recording backend: the authority on how many operations it actually accepted. */
export class RecordingBackend {
  private readonly accepted: Acceptance[] = [];
  /** Lookups served (each a reconnect), counted at the backend. */
  lookups = 0;

  /** The number of distinct operations the backend accepted. */
  get acceptances(): number {
    return this.accepted.length;
  }

  connect(): BackendConnection {
    return new BackendConnection(this);
  }

  accept(requestKey: string | undefined): { readonly acceptanceId: string; readonly operationHandle: string } {
    if (requestKey !== undefined) {
      const prior = this.accepted.find((a) => a.requestKey === requestKey);
      if (prior) return { acceptanceId: prior.acceptanceId, operationHandle: prior.operationHandle };
    }
    const n = this.accepted.length + 1;
    const acceptance: Acceptance = { acceptanceId: `accepted-${n}`, requestKey, operationHandle: `job-${n}` };
    this.accepted.push(acceptance);
    return { acceptanceId: acceptance.acceptanceId, operationHandle: acceptance.operationHandle };
  }

  byKey(requestKey: string): readonly string[] {
    return this.accepted.filter((a) => a.requestKey === requestKey).map((a) => a.acceptanceId);
  }

  byHandle(operationHandle: string): readonly string[] {
    return this.accepted.filter((a) => a.operationHandle === operationHandle).map((a) => a.acceptanceId);
  }

  /**
   * The driver-side operation lookup over a FRESH connection (a reconnect): resolve the
   * recorded request key and/or the recorded operation handle. Both present must name
   * the same single acceptance; any unresolved recorded value is `missing`.
   */
  async lookupOperation(operation: OperationLookup): Promise<OperationLookupResult> {
    this.lookups++;
    const connection = this.connect();
    try {
      const mapping = operation.recovery.mapping;
      const sets: (readonly string[])[] = [];
      if (operation.recovery.requestKey !== undefined && hasProviderKey(mapping)) {
        sets.push(connection.lookupByKey(operation.recovery.requestKey));
      }
      for (const handle of operation.handles) {
        if (matchesBackendHandle(mapping, handle)) sets.push(connection.lookupByHandle(handle.value));
      }
      if (sets.length === 0) return { status: "ambiguous" };
      if (sets.some((s) => s.length === 0)) return { status: "missing" };
      if (sets.some((s) => s.length > 1)) return { status: "ambiguous" };
      const ids = new Set(sets.map((s) => s[0]!));
      if (ids.size !== 1) return { status: "ambiguous" };
      return { status: "unique", acceptanceId: [...ids][0]!, state: "pending" };
    } finally {
      connection.disconnect();
    }
  }
}
