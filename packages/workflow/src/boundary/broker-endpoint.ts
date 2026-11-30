// Per-worker MCP broker endpoint (spec section 7.2/7.5).
//
// The authenticated provider connection and the `agent()` / result-tool callbacks
// are brokered **per worker**, never shared: each concurrent worker gets its own
// broker instance on its own allow-listed loopback endpoint. The broker itself is
// the wave-1 `WorkerBroker` (one receiver-owned dispatch table whose identity is
// resolved from the private connection, never from a request body); this module
// allocates the distinct per-worker endpoint and wraps one `WorkerBroker` per
// worker so a peer connection can never mount or invoke on another worker's broker.

import { WorkerBroker } from "../contracts/broker.ts";
import type {
  BrokerAuthority,
  BrokeredCallbackKind,
  BrokeredToolDescriptor,
  BrokeredMount,
} from "../contracts/broker.ts";

/** The loopback-endpoint shape the execution boundary allow-lists for egress. */
const LOOPBACK_ENDPOINT = /^(127\.0\.0\.1|localhost|\[::1\]):(0|[1-9][0-9]{0,4})$/;

/**
 * Allocate a distinct loopback broker endpoint for the worker at `index`. Each
 * concurrent worker reaches a different port, so the single default-deny egress
 * allow-list entry of one worker never names another worker's broker.
 */
export function allocateBrokerEndpoint(index: number, basePort = 52001): string {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error(`worker index must be a non-negative integer, got ${index}`);
  }
  const port = basePort + index;
  if (port > 65535) {
    throw new Error(`broker port ${port} is out of range for worker index ${index}`);
  }
  const endpoint = `127.0.0.1:${port}`;
  if (!LOOPBACK_ENDPOINT.test(endpoint)) {
    throw new Error(`allocated endpoint ${endpoint} is not an allow-listed loopback endpoint`);
  }
  return endpoint;
}

/** The configuration for one worker's broker endpoint. */
export interface PerWorkerBrokerConfig {
  /** The distinct allow-listed loopback endpoint this worker's broker listens on. */
  readonly endpoint: string;
  /** The owner authority (worker id, attempt binding, effective grant). */
  readonly authority: BrokerAuthority;
  /** The brokered callbacks this worker may use (`agent`, `question`, `result-tool`). */
  readonly callbacks: readonly BrokeredCallbackKind[];
}

/**
 * One worker's broker instance on its own endpoint. The `authenticate` callback
 * maps a private connection to a `BrokerAuthority`; the wrapped `WorkerBroker`
 * then denies any mount or invocation whose resolved authority is not this exact
 * worker/attempt/grant — so a peer connection routed here is rejected.
 */
export class PerWorkerBrokerEndpoint<Connection> {
  readonly endpoint: string;
  readonly workerId: string;
  readonly broker: WorkerBroker<Connection>;

  constructor(
    config: PerWorkerBrokerConfig,
    authenticate: (connection: Connection) => BrokerAuthority | undefined,
  ) {
    if (!LOOPBACK_ENDPOINT.test(config.endpoint)) {
      throw new Error(`broker endpoint ${config.endpoint} is not an allow-listed loopback endpoint`);
    }
    this.endpoint = config.endpoint;
    this.workerId = config.authority.workerId;
    this.broker = new WorkerBroker<Connection>(
      config.endpoint,
      config.authority,
      config.callbacks,
      authenticate,
    );
  }

  /** Mount an attempt-scoped brokered tool on this worker's broker only. */
  mount(descriptor: BrokeredToolDescriptor): Promise<BrokeredMount> {
    return this.broker.mount(descriptor);
  }

  /** Invoke a mounted tool, authenticating the caller from its private connection. */
  invoke(connection: Connection, name: string, input: unknown): Promise<unknown> {
    return this.broker.invoke(connection, name, input);
  }

  /** Tear the broker down; no further mounts or invocations are accepted. */
  close(): void {
    this.broker.close();
  }
}

/**
 * Allocate one broker endpoint per concurrent worker. The endpoints are distinct,
 * so each worker's default-deny egress allow-list names only its own broker.
 */
export function allocatePerWorkerBrokers<Connection>(
  workers: readonly {
    readonly authority: BrokerAuthority;
    readonly callbacks: readonly BrokeredCallbackKind[];
    readonly authenticate: (connection: Connection) => BrokerAuthority | undefined;
  }[],
  basePort = 52001,
): PerWorkerBrokerEndpoint<Connection>[] {
  return workers.map((worker, index) =>
    new PerWorkerBrokerEndpoint<Connection>(
      {
        endpoint: allocateBrokerEndpoint(index, basePort),
        authority: worker.authority,
        callbacks: worker.callbacks,
      },
      worker.authenticate,
    ),
  );
}
