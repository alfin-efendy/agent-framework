import { grantCanonicalString, type Grant } from "../permissions/grant.ts";
import type { AttemptBinding } from "../drivers/types.ts";

export type BrokeredCallbackKind = "agent" | "question" | "result-tool";

/** Resolved by the receiver from the private worker connection on every invocation. */
export interface BrokerAuthority extends AttemptBinding {
  readonly workerId: string;
  readonly grant: Grant;
}

export interface BrokeredToolDescriptor {
  readonly name: string;
  readonly kind: BrokeredCallbackKind;
  readonly scope: AttemptBinding;
  readonly inputSchema: Record<string, unknown>;
  invoke(input: unknown, authority: BrokerAuthority): unknown | Promise<unknown>;
}

export interface BrokeredMount {
  readonly endpoint: string;
  readonly name: string;
  unmount(): Promise<void>;
}

export interface McpBrokerTransport {
  readonly endpoint: string;
  readonly workerId: string;
  permittedCallbacks(): readonly BrokeredCallbackKind[];
  mount(descriptor: BrokeredToolDescriptor): Promise<BrokeredMount>;
}

function sameAttempt(a: AttemptBinding, b: AttemptBinding) {
  return a.runId === b.runId && a.stepId === b.stepId && a.attemptId === b.attemptId;
}

/** One receiver-owned dispatch table. The network adapter supplies its private
 * connection object to invoke. A request body cannot supply caller identity. */
export class WorkerBroker<Connection> implements McpBrokerTransport {
  readonly workerId: string;
  private readonly scope: AttemptBinding;
  private readonly grant: string;
  private readonly tools = new Map<string, BrokeredToolDescriptor>();
  private readonly allowed: ReadonlySet<BrokeredCallbackKind>;
  private closed = false;

  constructor(readonly endpoint: string, owner: BrokerAuthority, callbacks: readonly BrokeredCallbackKind[],
    private readonly authenticate: (connection: Connection) => BrokerAuthority | undefined) {
    this.workerId = owner.workerId;
    this.scope = { runId: owner.runId, stepId: owner.stepId, attemptId: owner.attemptId };
    this.grant = grantCanonicalString(owner.grant);
    this.allowed = new Set(callbacks);
  }

  permittedCallbacks() { return [...this.allowed]; }

  async mount(descriptor: BrokeredToolDescriptor): Promise<BrokeredMount> {
    if (this.closed || !sameAttempt(descriptor.scope, this.scope) || !this.allowed.has(descriptor.kind)
      || !descriptor.name || this.tools.has(descriptor.name)) throw new Error("Broker mount denied");
    const name = descriptor.name;
    const mounted = { ...descriptor, invoke: descriptor.invoke.bind(descriptor) };
    this.tools.set(name, mounted);
    return { endpoint: this.endpoint, name, unmount: async () => {
      if (this.tools.get(name) === mounted) this.tools.delete(name);
    } };
  }

  async invoke(connection: Connection, name: string, input: unknown): Promise<unknown> {
    const authority = this.authenticate(connection);
    const tool = this.tools.get(name);
    if (!tool || !authority || authority.workerId !== this.workerId || !sameAttempt(authority, this.scope)
      || grantCanonicalString(authority.grant) !== this.grant) throw new Error("Broker invocation denied");
    return tool.invoke(input, authority);
  }

  close() {
    this.closed = true;
    this.tools.clear();
  }
}
