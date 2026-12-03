// Library-embedded control processes of the detached-client proof (spec 8.4).
//
// One entry, three roles, each a SEPARATE process started by the proof (the second
// client is `second-client.ts`):
//
//   creator          — the library CREATOR: `run(script, opts)` over the real OS-local
//                      transport with the private host proof it read on its inherited
//                      pipe; the handle's private `handoff` writes each (id, capability)
//                      pair to that pipe. It then keeps its creating connections open
//                      until the proof kills it.
//   negative <runId> — the id alone, then (when the private input holds one) another
//                      run's capability, against the target run.
//   refuse <driver>  — a library creation that selects a test driver on the public route.
//
// Every observation is printed as one JSON line on stdout; no bearer value is ever
// printed, placed in argv or logged.

import {
  attachRegisteredRun,
  createOsLocalTransport,
  run,
  RunRegistry,
  type IpcClientTransport,
  type LibraryRunOptions,
  type OsLocalTransport,
} from "@afw/workflow";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { readDaemonAddress } from "../../../scripts/daemon-address.ts";
import { inheritedPrivateControl, type PrivateControl, type PrivateControlInput } from "../../../scripts/private-control.ts";
import { SERVICE_DRIVER } from "./artifact.ts";
import { probeNegatives, type Dial } from "./ipc-probe.ts";
import { exitFlushed } from "./process.ts";

/** The workflow every proof run executes: one agent call the recording driver holds open. */
export const HELD_SCRIPT = "async function run(){ return await agent('detached-client proof: hold this call'); }";

function say(observation: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(observation) + "\n");
}

/**
 * The library's `OpenControlClient` over the real OS-local transport. The library
 * opens its client synchronously; the OS connection (with the private host proof and
 * the private handoff descriptor) completes behind `connect()`.
 */
function openOver(transport: OsLocalTransport, address: string, hostProof: string): LibraryRunOptions["open"] {
  return ({ privateDescriptor }) => {
    const ready = transport.connect({ address }, { hostProof, privateDescriptor, verifyPrivateDescriptor: () => true });
    ready.catch(() => undefined);
    let client: IpcClientTransport | undefined;
    const connected = async (): Promise<IpcClientTransport> => (client ??= await ready);
    return {
      async connect() { await (await connected()).connect(); },
      async request(message, presentation, onProgress) { return (await connected()).request(message, presentation, onProgress); },
      async close() { await (await ready.catch(() => undefined))?.close(); },
    };
  };
}

async function creator(pipe: PrivateControl | undefined, input: PrivateControlInput): Promise<void> {
  if (!pipe || !input.hostProof) throw new Error("the library creator needs its private host proof");
  const transport = createOsLocalTransport();
  const open = openOver(transport, readDaemonAddress(resolveWorkRoot().workRoot), input.hostProof);
  for (const role of ["other", "proof"] as const) {
    const handle = await run(HELD_SCRIPT, { open, params: { scriptId: `detached-library-${role}`, driverId: SERVICE_DRIVER } });
    // The library's private handoff: the pair travels only on the designated private pipe.
    await handle.handoff(pipe);
    say({ kind: "created", role, runId: handle.runId });
  }
  say({ kind: "ready" });
  // Keep the creating connections open: the proof kills this process while it is alive.
  await new Promise<never>(() => {});
}

async function refuse(input: PrivateControlInput, selection: string): Promise<void> {
  if (!input.hostProof) throw new Error("the library refusal probe needs its private host proof");
  const transport = createOsLocalTransport();
  try {
    const open = openOver(transport, readDaemonAddress(resolveWorkRoot().workRoot), input.hostProof);
    try {
      const handle = await run(HELD_SCRIPT, { open, params: { scriptId: "detached-library-test-driver", driverId: selection } });
      say({ kind: "refusal", selection, denied: false, code: "", runId: handle.runId });
      await handle.close();
    } catch (error) {
      const code = (error as { envelope?: { code?: unknown } }).envelope?.code;
      say({ kind: "refusal", selection, denied: true, code: typeof code === "string" ? code : "creation-error" });
    }
  } finally {
    await transport.close();
  }
}

function dialByDiscovery(transport: OsLocalTransport, runId: string): Dial {
  const registry = new RunRegistry(resolveWorkRoot().workRoot);
  return () => attachRegisteredRun(registry, runId, transport);
}

async function negative(input: PrivateControlInput, target: string): Promise<void> {
  const transport = createOsLocalTransport();
  try {
    const held = input.runId && input.runId !== target ? input.runCapability : undefined;
    for (const negative of await probeNegatives(dialByDiscovery(transport, target), "library", target, ["status", "stop"], held)) {
      say({ kind: "negative", ...negative });
    }
  } finally {
    await transport.close();
  }
}

async function start(): Promise<void> {
  const [role, argument] = process.argv.slice(2);
  const pipe = inheritedPrivateControl();
  const input: PrivateControlInput = pipe ? await pipe.input() : {};
  if (role === "creator") return creator(pipe, input);
  if (role === "negative" && argument) return negative(input, argument);
  if (role === "refuse" && argument) return refuse(input, argument);
  throw new Error(`unknown library client role ${JSON.stringify(role)}`);
}

/**
 * Run one library role as a process. Its observations are read once it ended, so it
 * exits only once its output is flushed (`exitFlushed`).
 */
export function main(): void {
  start().then(
    () => exitFlushed(0),
    (error: unknown) => {
      process.stderr.write(`library client failed: ${error instanceof Error ? error.message : String(error)}\n`);
      exitFlushed(1);
    },
  );
}

if (import.meta.main) main();
