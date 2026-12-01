import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import { BoundaryUnavailableError } from "../execution-boundary.ts";

export type WorkerIsolationKind = "low-privilege-account" | "isolation-primitive";
export interface WorkerIdentity {
  readonly workerId: string;
  readonly account: string;
  readonly principal: string;
  readonly isolation: WorkerIsolationKind;
  readonly profileDir: string;
}
export interface WorkerIdentitySource {
  readonly provisioned: boolean;
  prerequisite(): string;
  allocate(workerId: string): WorkerIdentity;
  release(workerId: string): void;
  activeCount(): number;
}
/**
 * The provisioning items a worker identity pool needs (plan section 2.2 vocabulary):
 * distinct low-privilege local worker accounts, each resolved to its own security
 * identifier, each with a credential reference in the runner's OS credential store.
 * A launcher refusal names exactly these ids, never free text.
 */
export const IDENTITY_POOL_PREREQUISITE = "os.worker-accounts, os.worker-sids, os.worker-credential-refs";

function windowsPrincipal(account: string): string {
  if (process.platform !== "win32") throw new BoundaryUnavailableError(IDENTITY_POOL_PREREQUISITE);
  const ps = "$ErrorActionPreference='Stop';" +
    "$n=[Security.Principal.NTAccount]::new($env:AFW_LOOKUP_ACCOUNT);" +
    "[Console]::Write($n.Translate([Security.Principal.SecurityIdentifier]).Value)";
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    windowsHide: true, timeout: 10000, env: { ...process.env, AFW_LOOKUP_ACCOUNT: account }, encoding: "utf8",
  });
  const sid = result.stdout?.trim();
  if (result.status !== 0 || !sid || !/^S-1-(?:[0-9]+-)+[0-9]+$/.test(sid)) {
    throw new BoundaryUnavailableError("The configured Windows account could not be resolved to an OS security identifier");
  }
  return sid;
}

function claim(directory: string, category: string, key: string): string | undefined {
  const file = path.join(directory, category + "-" + createHash("sha256").update(key).digest("hex"));
  try {
    writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
    return file;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return undefined;
    throw err;
  }
}

/** All supervisors on the provisioned runner share the external work root. An
 * interrupted lease stays occupied until the operator verifies the old job. */
export class PooledIdentitySource implements WorkerIdentitySource {
  private readonly held = new Map<string, { workerFile: string; principalFile: string }>();
  constructor(private readonly accounts: readonly string[]) {}
  protected leaseRoot(): string { return resolveWorkRoot().workRoot; }
  protected resolvePrincipal(account: string): string { return windowsPrincipal(account); }
  get provisioned() { return this.accounts.length !== 0; }
  prerequisite() { return IDENTITY_POOL_PREREQUISITE; }
  activeCount() { return this.held.size; }
  allocate(workerId: string): WorkerIdentity {
    if (!this.provisioned) throw new BoundaryUnavailableError(this.prerequisite());
    const root = this.leaseRoot();
    const directory = path.join(root, "worker-leases");
    mkdirSync(directory, { recursive: true });
    const workerFile = claim(directory, "worker", workerId);
    if (!workerFile) throw new BoundaryUnavailableError("Worker already holds a live identity lease");
    try {
      for (const account of this.accounts) {
        const principal = this.resolvePrincipal(account).trim().toLowerCase();
        if (!principal) throw new BoundaryUnavailableError("Worker has no OS-resolved principal");
        const principalFile = claim(directory, "principal", principal);
        if (!principalFile) continue;
        this.held.set(workerId, { workerFile, principalFile });
        return Object.freeze({ workerId, account, principal, isolation: "low-privilege-account" as const,
          profileDir: path.join(root, "homes", "workers", randomUUID()) });
      }
      throw new BoundaryUnavailableError("The provisioned worker-account pool is exhausted");
    } catch (err) {
      unlinkSync(workerFile);
      throw err;
    }
  }
  release(workerId: string): void {
    const lease = this.held.get(workerId);
    if (!lease) return;
    unlinkSync(lease.principalFile);
    unlinkSync(lease.workerFile);
    this.held.delete(workerId);
  }
}
export function defaultIdentitySource(env: Record<string, string | undefined> = process.env): WorkerIdentitySource {
  return new PooledIdentitySource((env.AFW_WORKER_ACCOUNTS ?? "").split(",").map(a => a.trim()).filter(Boolean));
}
