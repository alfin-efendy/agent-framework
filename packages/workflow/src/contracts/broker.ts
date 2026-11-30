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
  wasListed?(): boolean;
  waitListed?(signal: AbortSignal): Promise<boolean>;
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
  private readonly discovery = new Map<string, { listed:boolean; notify(value:boolean):void }>();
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
    const waiters = new Set<(listed:boolean)=>void>();
    const discovery = { listed:false, notify(value:boolean) {
      this.listed = value;
      for (const resolve of waiters) resolve(value);
    }};
    this.discovery.set(name, discovery);
    return {
      endpoint:this.endpoint, name,
      wasListed:()=>discovery.listed,
      waitListed:async (signal) => {
        if (this.discovery.get(name) !== discovery || signal.aborted) return false;
        if (discovery.listed) return true;
        return new Promise<boolean>(resolve => {
          const abort = () => finish(false);
          const finish = (value:boolean) => {
            signal.removeEventListener("abort",abort);
            waiters.delete(finish);
            resolve(value);
          };
          waiters.add(finish);
          signal.addEventListener("abort",abort,{ once:true });
        });
      },
      unmount:async () => {
        if (this.tools.get(name) !== mounted) return;
        this.tools.delete(name);
        this.discovery.delete(name);
        discovery.notify(false);
      },
    };
  }

  private authority(connection:Connection):BrokerAuthority {
    const authority = this.authenticate(connection);
    if (this.closed || !authority || authority.workerId !== this.workerId || !sameAttempt(authority,this.scope)
      || grantCanonicalString(authority.grant) !== this.grant) throw new Error("Broker invocation denied");
    return authority;
  }

  list(connection:Connection) {
    this.authority(connection);
    for (const discovery of this.discovery.values()) discovery.notify(true);
    return [...this.tools.values()].map(({name,inputSchema}) => ({name,inputSchema:structuredClone(inputSchema)}));
  }

  async invoke(connection: Connection, name: string, input: unknown): Promise<unknown> {
    const authority = this.authority(connection);
    const tool = this.tools.get(name);
    if (!tool) throw new Error("Broker invocation denied");
    return tool.invoke(input, authority);
  }

  close() {
    this.closed = true;
    this.tools.clear();
    for (const discovery of this.discovery.values()) discovery.notify(false);
    this.discovery.clear();
  }
}
