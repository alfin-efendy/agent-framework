// The per-worker MCP broker transport seam (spec 7.2, 7.5).
//
// Each concurrently confined worker reaches the outside world through exactly ONE
// allow-listed loopback broker endpoint owned by the supervisor. The run-scoped
// result tool and any brokered callback travel through THAT endpoint, never
// through a fresh out-of-boundary loopback mount. This seam lets the result-tool
// session (W2-STR) and the drivers (wave 3) compose against a broker the
// execution boundary (W3-B) implements and the supervisor (W4-SUP) injects, with
// no task importing another's concrete code. It is PURE TypeScript — no schema
// import, no transport library.

/** The brokered callbacks a worker may make back through its endpoint (spec 7.2). */
export type BrokeredCallbackKind = "agent" | "result-tool";

/**
 * An attempt-scoped MCP tool the broker mounts for one worker (spec 7.5). The
 * descriptor is opaque to the broker beyond its name and input schema; the
 * result-tool session (W2-STR) supplies the outer-envelope input schema that
 * keeps the inner `result` exactly the author's output schema.
 */
export interface BrokeredToolDescriptor {
  /** The tool name advertised to the worker. */
  readonly name: string;
  /** The tool input schema (the outer envelope wrapping the author's schema). */
  readonly inputSchema: Record<string, unknown>;
}

/** A mounted attempt-scoped tool: how to tear it down, and where it is reachable. */
export interface BrokeredMount {
  /** The broker endpoint the worker addresses (loopback host:port). */
  readonly endpoint: string;
  /** The tool name as advertised to the worker. */
  readonly name: string;
  /** Tear the mount down; idempotent. Called at attempt settlement/cleanup. */
  unmount(): Promise<void>;
}

/**
 * The per-worker MCP broker transport. One instance per worker: a worker reaches
 * only its own broker, and a peer or stale attempt invoking it is denied (spec
 * 7.2). The supervisor routes the attempt-scoped result tool through `mount`, so
 * the tool stays within the production network boundary (spec 7.5).
 */
export interface McpBrokerTransport {
  /** The single allow-listed loopback endpoint this worker's egress may reach. */
  readonly endpoint: string;
  /** The worker this broker instance is bound to (never shared). */
  readonly workerId: string;
  /** The brokered callbacks permitted for this worker. */
  permittedCallbacks(): readonly BrokeredCallbackKind[];
  /**
   * Mount an attempt-scoped MCP tool for this worker and return its handle. The
   * mount is bound to the current attempt; a submission from a superseded attempt
   * is rejected by the tool itself (W2-STR), and the broker denies any peer worker.
   */
  mount(descriptor: BrokeredToolDescriptor): Promise<BrokeredMount>;
}
