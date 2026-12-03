// The broker principal resolver (spec 7.2, 7.5; plan W6-OSB deliverable 6).
//
// A per-worker broker listens on loopback. For every connection it is handed the peer's
// address and port; this resolver maps that peer to an authority ONLY through the OS:
//   loopback peer -> the process owning that TCP connection -> its token user SID ->
//   the worker authority leased to that SID, AND the process must belong to one of that
//   worker's live restricted jobs.
// Anything else — a non-loopback peer, an unknown connection, a process of another
// principal (including the supervisor's own), a process outside the worker's jobs, a
// released lease — resolves to undefined, which the broker answers with 403.

import type { BrokerAuthority } from "../../contracts/broker.ts";
import type { BrokerPeer } from "../broker-endpoint.ts";
import type { BrokerPrincipalLeases } from "./creator.ts";
import type { WindowsApi, WinHandle } from "./win-api.ts";

interface Lease {
  readonly authority: BrokerAuthority;
  readonly jobs: () => readonly WinHandle[];
}

const LOOPBACK = /^(?:127\.0\.0\.1|::ffff:127\.0\.0\.1)$/i;

export class WindowsBrokerPrincipalResolver implements BrokerPrincipalLeases {
  readonly #leases = new Map<string, Lease>();
  constructor(private readonly api: WindowsApi) {}

  lease(sid: string, authority: BrokerAuthority, jobs: () => readonly WinHandle[]): () => void {
    // A superseded attempt credential is classification-only (contract `BrokerAttemptCredentials`):
    // it is never leased to a principal, so no network peer can ever authenticate as it.
    if (authority.superseded) throw new Error("A superseded broker authority is never leased to a worker principal");
    const key = sid.toUpperCase();
    if (this.#leases.has(key)) throw new Error("The worker principal already holds a broker lease");
    const lease: Lease = { authority: structuredClone(authority), jobs };
    this.#leases.set(key, lease);
    return () => { if (this.#leases.get(key) === lease) this.#leases.delete(key); };
  }

  resolve(peer: BrokerPeer): BrokerAuthority | undefined {
    if (!LOOPBACK.test(peer.address) || !Number.isInteger(peer.port) || peer.port <= 0) return undefined;
    try {
      const pid = this.api.tcpOwnerPid(peer.address.replace(/^::ffff:/i, ""), peer.port);
      if (!pid) return undefined;
      const identity = this.api.processIdentity(pid, []);
      if (!identity) return undefined;
      const sid = identity.sid.toUpperCase();
      const lease = this.#leases.get(sid);
      if (!lease) return undefined;
      const jobs = lease.jobs();
      const member = jobs.length === 0 ? undefined : this.api.processIdentity(pid, jobs);
      if (!member || member.sid.toUpperCase() !== sid || member.inJob !== true) return undefined;
      return structuredClone(lease.authority);
    } catch {
      return undefined;
    }
  }
}
