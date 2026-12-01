// The production dialer of the DETACHED supervisor over the OS-local transport
// (spec 8.1/8.2). This is what makes the shipped `afw` CLI a pure IPC client: it
// never constructs an in-process supervisor on the detached path — it dials the
// daemon's named pipe / unix socket.
//
//   - a CREATING op dials the daemon's control endpoint, attests the CLI's host at
//     the CONNECTION (so the receiver derives the ceiling from the connection-bound
//     session, never a wire string — spec 7.6), and receives the minted run capability
//     on the connection's PRIVATE descriptor; and
//   - an existing-run op resolves the run's control endpoint from the shared on-disk
//     run registry (discovery metadata) and dials it, carrying the CLI's host
//     attestation so an authorized reader can read a value produced under that ceiling.
//
// The capability is never recovered from a run id (a public client cannot — spec 8.1);
// the CLI presents one it holds (from a creation handoff) or one transferred to it out
// of band.

import { attachRegisteredRun } from "@afw/workflow";
import type {
  IpcClientTransport, OsLocalTransport, RunRegistryReader,
} from "@afw/workflow";
import type { IpcCreationHandoff } from "@afw/schemas";
import type { CreateDial, SupervisorDialer } from "./supervisor-client.ts";

export interface OsControlDialerConfig {
  /** The OS-local transport (a named pipe on Windows / a unix socket on Linux). */
  readonly transport: OsLocalTransport;
  /** The daemon's control endpoint address creating ops dial. */
  readonly creationAddress: string;
  /** The shared on-disk run registry a run's control endpoint is resolved through. */
  readonly registry: RunRegistryReader;
  /** The CLI's trusted host attestation, resolved by the daemon into the connection ceiling. */
  readonly hostEvidence?: string;
}

/** Dials the detached supervisor over the authenticated OS-local control channel. */
export class OsControlDialer implements SupervisorDialer {
  constructor(private readonly config: OsControlDialerConfig) {}

  async dialCreate(): Promise<CreateDial> {
    let resolveHandoff!: (handoff: IpcCreationHandoff) => void;
    let rejectHandoff!: (error: unknown) => void;
    const handoff = new Promise<IpcCreationHandoff>((resolve, reject) => {
      resolveHandoff = resolve;
      rejectHandoff = reject;
    });
    let delivered = false;
    const client = await this.config.transport.connect(
      { address: this.config.creationAddress },
      {
        ...(this.config.hostEvidence ? { hostEvidence: this.config.hostEvidence } : {}),
        privateDescriptor: async (pair) => { delivered = true; resolveHandoff(pair); },
      },
    );
    // Guard against a closed connection that never delivered a handoff, so a creating
    // op never hangs waiting on a capability that will not arrive.
    const close = client.close.bind(client);
    client.close = async (): Promise<void> => {
      if (!delivered) rejectHandoff(new Error("the creating connection closed before a handoff arrived"));
      await close();
    };
    return { client, handoff };
  }

  async dialRun(runId: string): Promise<IpcClientTransport> {
    // Resolve the run's real control endpoint from the shared registry, then dial it
    // carrying the CLI's host attestation (so a reader's authority is the CLI's ceiling).
    if (this.config.hostEvidence === undefined) {
      return attachRegisteredRun(this.config.registry, runId, this.config.transport);
    }
    const entry = await this.config.registry.get(runId);
    if (!entry || !entry.controlAddress || entry.controlAddress.startsWith("afw-ipc-inproc:")) {
      throw new Error("Run has no addressable control endpoint");
    }
    return this.config.transport.connect({ address: entry.controlAddress }, { hostEvidence: this.config.hostEvidence });
  }
}
