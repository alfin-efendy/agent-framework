import { ControlError, type IpcClientTransport, type OsLocalTransport, type RunRegistryReader } from "@afw/workflow";
import type { IpcCreationHandoff } from "@afw/schemas";
import type { CreateDial, SupervisorDialer } from "./supervisor-client.ts";

export interface OsControlDialerConfig {
  readonly transport: OsLocalTransport;
  readonly creationAddress: string | (() => string);
  readonly registry: RunRegistryReader;
  readonly hostProof?: string;
  /** Executables must have an inherited descriptor. Embedded clients can retain authority in memory. */
  readonly requirePrivateDescriptor?: boolean;
  readonly privateDescriptor?: (pair: IpcCreationHandoff) => Promise<void>;
  readonly verifyPrivateDescriptor?: () => boolean;
}

function unavailable(): ControlError {
  return new ControlError({
    code: "daemon-unavailable", message: "the detached supervisor could not be verified or reached",
    remediation: "start afw daemon under the same OS user and confirm its discovery address", retriable: true,
  });
}

export class OsControlDialer implements SupervisorDialer {
  constructor(private readonly config: OsControlDialerConfig) {}

  async dialCreate(): Promise<CreateDial> {
    const handoff = Promise.withResolvers<IpcCreationHandoff>();
    let received: IpcCreationHandoff | undefined;
    // A caller must be able to await the typed request refusal first.
    void handoff.promise.catch(() => {});
    const { privateDescriptor, verifyPrivateDescriptor, requirePrivateDescriptor } = this.config;
    let client: IpcClientTransport;
    try {
      const source = this.config.creationAddress;
      const address = typeof source === "function" ? source() : source;
      client = await this.config.transport.connect({ address }, {
        ...this.hostOptions(),
        ...(verifyPrivateDescriptor ? { verifyPrivateDescriptor } : {}),
        ...(!requirePrivateDescriptor || privateDescriptor ? {
          privateDescriptor: async (pair) => {
            await privateDescriptor?.(pair);
            received = pair;
          },
        } : {}),
      });
    } catch {
      throw unavailable();
    }
    const connected = this.wrap(client);
    return {
      handoff: handoff.promise,
      client: {
        connect: () => connected.connect(),
        async request(...args) {
          try {
            const reply = await connected.request(...args);
            if (!reply.ok) handoff.reject(new ControlError(reply.error));
            else if (received && (reply.result as { runId?: unknown } | null)?.runId === received.runId) {
              handoff.resolve(received);
            } else {
              handoff.reject(new ControlError({
                code: "invalid-creation-ack", message: "creation did not confirm the private handoff",
                remediation: "retry creation against the detached supervisor", retriable: false,
              }));
            }
            return reply;
          } catch (error) {
            handoff.reject(error);
            throw error;
          }
        },
        async close() {
          handoff.reject(unavailable());
          await connected.close();
        },
      },
    };
  }

  async dialRun(runId: string): Promise<IpcClientTransport> {
    try {
      const entry = await this.config.registry.get(runId);
      if (!entry?.controlAddress || !entry.controlAddress.trim()) throw unavailable();
      return this.wrap(await this.config.transport.connect({ address: entry.controlAddress }, this.hostOptions()));
    } catch {
      throw unavailable();
    }
  }

  private hostOptions(): { hostProof?: string } {
    return this.config.hostProof ? { hostProof: this.config.hostProof } : {};
  }

  private wrap(client: IpcClientTransport): IpcClientTransport {
    return {
      connect: () => client.connect(),
      async request(...args) {
        try { return await client.request(...args); }
        catch { throw unavailable(); }
      },
      close: () => client.close(),
    };
  }
}
