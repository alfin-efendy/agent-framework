import { randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  createOsLocalTransport, createWorkflowDaemon, digestToken, type Grant, type WorkflowDaemon, type WorkflowDaemonOptions,
} from "@afw/workflow";
import { daemonAddressPath } from "../../../scripts/daemon-address.ts";
import { tryAcquireRunLock } from "../../workflow/src/supervisor/run-lock.ts";

const HOST = "local-host-integration";
const SESSION_MS = 15 * 60 * 1000;

export function verifierPath(workRoot: string): string {
  return join(workRoot, "control", "host.sha256");
}

export function verifyLocalHost(workRoot: string, proof: string): boolean {
  const verifier = readVerifier(workRoot);
  return verifier !== undefined && timingSafeEqual(Buffer.from(verifier, "hex"), Buffer.from(digestToken(proof), "hex"));
}

function readVerifier(workRoot: string): string | undefined {
  try {
    const verifier = readFileSync(verifierPath(workRoot), "utf8").trim();
    return /^[0-9a-f]{64}$/.test(verifier) ? verifier : undefined;
  } catch {
    return undefined;
  }
}

export async function startDetachedService(options: WorkflowDaemonOptions): Promise<WorkflowDaemon> {
  const addressPath = daemonAddressPath(options.workRoot);
  const serverTransport = options.serverTransport ?? createOsLocalTransport({
    socketDir: join(dirname(addressPath), "s"),
  });
  mkdirSync(dirname(addressPath), { recursive: true, mode: 0o700 });
  const release = tryAcquireRunLock(dirname(addressPath));
  if (!release) throw new Error("a daemon already owns this work root");
  let daemon: WorkflowDaemon | undefined;
  const temporary = addressPath + "." + randomUUID();
  try {
    daemon = await createWorkflowDaemon({ ...options, serverTransport });
    writeFileSync(temporary, daemon.endpoint.address + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temporary, addressPath);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* Nothing was published. */ }
    try { await daemon?.close(); } finally { release(); }
    throw error;
  }
  const service = daemon;
  let closed = false;
  return {
    ...service,
    async close() {
      if (closed) return;
      closed = true;
      try {
        await service.close();
        try {
          if (readFileSync(addressPath, "utf8").trim() === service.endpoint.address) unlinkSync(addressPath);
        } catch { /* A discovery record can already have been removed. */ }
      } finally {
        release();
      }
    },
  };
}

export function localHostAuthority(
  workRoot: string, ceiling: Grant,
): Pick<WorkflowDaemonOptions, "hostIntegrations" | "authenticateHost" | "adapterBearerDigests"> {
  const verifier = readVerifier(workRoot);
  return {
    hostIntegrations: { [HOST]: ceiling },
    ...(verifier ? { adapterBearerDigests: [verifier] } : {}),
    authenticateHost: (_peer, proof) => verifyLocalHost(workRoot, proof)
      ? { reference: HOST, expiresAt: Date.now() + SESSION_MS }
      : undefined,
  };
}
