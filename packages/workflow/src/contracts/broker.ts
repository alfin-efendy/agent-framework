import { grantCanonicalString, type Grant } from "../permissions/grant.ts";
import type { AttemptBinding } from "../drivers/types.ts";
import type { BrokerToolCallRecord } from "@afw/schemas";

export type BrokeredCallbackKind = "agent" | "question" | "result-tool";

/** Resolved by the receiver from the private worker connection on every invocation. */
export interface BrokerAuthority extends AttemptBinding {
  readonly workerId: string;
  readonly grant: Grant;
  /** Set by the trusted credential resolver when the original attempt was superseded. */
  readonly superseded?: true;
}

/** Counts of refused tool calls at the receiving worker and attempt, for one tool. */
export interface BrokerRefusalLedger {
  readonly unmounted: number;
  readonly foreignAttempt: number;
  readonly foreignWorker: number;
}

/** This capability is retained by the supervisor observer, outside the worker transport. */
export interface BrokerRefusalObserver {
  readonly workerId: string;
  readonly attempt: AttemptBinding;
  read(tool: string): BrokerRefusalLedger;
}

/** The construction-time observer adds a history of mounts and admitted calls. */
export interface BrokerToolObserver extends BrokerRefusalObserver {
  /** Snapshot of names mounted at any time during this broker's attempt, including zero calls. */
  readMountedTools(): readonly BrokerToolCallRecord[];
}

const observerBrokers = new WeakMap<BrokerRefusalObserver, object>();

/** Consumers holding a worker's broker MUST check this provenance before trusting an
 * observer. Matching worker and attempt fields alone does not establish provenance.
 * Provenance survives close so the counts stay readable. Read the backing broker's
 * `isClosed` property to determine whether it has stopped admitting calls. */
export function brokerObserverBelongsTo(observer: BrokerRefusalObserver, broker: object): observer is BrokerToolObserver {
  const issuer = observerBrokers.get(observer);
  return issuer !== undefined && issuer === broker;
}

declare const brokerCredential: unique symbol;
/** Opaque private connection credential. Never serialize it into a request, header or worker context. */
export type BrokerAttemptCredential = { readonly [brokerCredential]: never };

/** Retained by the supervisor and the broker's private connection resolver. Workers receive
 * neither this manager nor any connection credential. Rotation retains the credential issued
 * to the old attempt and makes its resolution classification-only, even at its original broker. */
export class BrokerAttemptCredentials {
  readonly #authorities = new WeakMap<BrokerAttemptCredential, BrokerAuthority>();
  readonly #issued = new Map<string, BrokerAttemptCredential>();
  #live?: BrokerAttemptCredential;

  constructor(readonly workerId: string) {}

  issue(owner: BrokerAuthority): BrokerAttemptCredential {
    if (owner.workerId !== this.workerId || owner.superseded) throw new Error("Invalid broker credential owner");
    const key = this.#key(owner);
    if (this.#issued.has(key)) throw new Error("The broker attempt already held a credential");
    const credential = Object.freeze({}) as BrokerAttemptCredential;
    this.#authorities.set(credential, structuredClone(owner));
    this.#issued.set(key, credential);
    this.#live = credential;
    return credential;
  }

  /** Only a credential previously issued to this worker and subsequently superseded is available. */
  superseded(attempt: AttemptBinding): BrokerAttemptCredential | undefined {
    const credential = this.#issued.get(this.#key(attempt));
    return credential === this.#live ? undefined : credential;
  }

  resolve(credential: BrokerAttemptCredential): BrokerAuthority | undefined {
    const owner = this.#authorities.get(credential);
    if (!owner) return;
    return { ...structuredClone(owner), ...(credential !== this.#live && { superseded: true }) };
  }

  #key({ runId, stepId, attemptId }: AttemptBinding): string {
    return JSON.stringify([runId, stepId, attemptId]);
  }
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
  readonly #refusals?: Map<string, Record<keyof BrokerRefusalLedger, number>>;
  readonly #admittedCalls = new Map<string, number>();
  #closed = false;

  constructor(readonly endpoint: string, owner: BrokerAuthority, callbacks: readonly BrokeredCallbackKind[],
    private readonly authenticate: (connection: Connection) => BrokerAuthority | undefined,
    observeRefusals?: (observer: BrokerToolObserver) => void) {
    this.workerId = owner.workerId;
    this.scope = { runId: owner.runId, stepId: owner.stepId, attemptId: owner.attemptId };
    this.grant = grantCanonicalString(owner.grant);
    this.allowed = new Set(callbacks);
    if (observeRefusals) {
      const refusals = this.#refusals = new Map();
      const observer = Object.freeze({
        workerId: this.workerId, attempt: Object.freeze({ ...this.scope }),
        read: (tool: string) => Object.freeze({ ...(refusals.get(tool) ?? { unmounted: 0, foreignAttempt: 0, foreignWorker: 0 }) }),
        readMountedTools: () => this.#readAdmittedToolCalls(),
      });
      observerBrokers.set(observer, this);
      observeRefusals(observer);
    }
  }

  permittedCallbacks() { return [...this.allowed]; }

  /** The supervisor and launcher can snapshot cumulative counts across mount lifetimes. */
  static readAdmittedToolCalls(broker: WorkerBroker<unknown>): readonly BrokerToolCallRecord[] {
    return broker.#readAdmittedToolCalls();
  }

  #readAdmittedToolCalls(): readonly BrokerToolCallRecord[] {
    return Object.freeze([...this.#admittedCalls].map(([toolName, admittedCalls]) => Object.freeze({ toolName, admittedCalls })));
  }

  get isClosed(): boolean { return this.#closed; }

  async mount(descriptor: BrokeredToolDescriptor): Promise<BrokeredMount> {
    if (this.#closed || !sameAttempt(descriptor.scope, this.scope) || !this.allowed.has(descriptor.kind)
      || !descriptor.name || this.tools.has(descriptor.name)) throw new Error("Broker mount denied");
    const name = descriptor.name;
    const mounted = { ...descriptor, invoke: descriptor.invoke.bind(descriptor) };
    this.tools.set(name, mounted);
    if (!this.#admittedCalls.has(name)) this.#admittedCalls.set(name, 0);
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

  private authority(connection:Connection, tool?: string):BrokerAuthority {
    if (this.#closed) throw new Error("Broker invocation denied");
    const authority = this.authenticate(connection);
    if (this.#closed || !authority) throw new Error("Broker invocation denied");
    if (authority.workerId !== this.workerId) return this.deny("foreignWorker", tool);
    if (authority.superseded || !sameAttempt(authority, this.scope)) return this.deny("foreignAttempt", tool);
    if (grantCanonicalString(authority.grant) !== this.grant) throw new Error("Broker invocation denied");
    return authority;
  }

  private deny(cause: keyof BrokerRefusalLedger, tool?: string): never {
    if (tool !== undefined && this.#refusals) {
      const counts = this.#refusals.get(tool) ?? { unmounted: 0, foreignAttempt: 0, foreignWorker: 0 };
      counts[cause]++;
      this.#refusals.set(tool, counts);
    }
    throw new Error("Broker invocation denied");
  }

  list(connection:Connection) {
    this.authority(connection);
    for (const discovery of this.discovery.values()) discovery.notify(true);
    return [...this.tools.values()].map(({name,inputSchema}) => ({name,inputSchema:structuredClone(inputSchema)}));
  }

  async invoke(connection: Connection, name: string, input: unknown): Promise<unknown> {
    const authority = this.authority(connection, name);
    const tool = this.tools.get(name);
    if (!tool) return this.deny("unmounted", name);
    this.#admittedCalls.set(name, this.#admittedCalls.get(name)! + 1);
    return tool.invoke(input, authority);
  }

  close() {
    this.#closed = true;
    this.tools.clear();
    for (const discovery of this.discovery.values()) discovery.notify(false);
    this.discovery.clear();
  }
}
