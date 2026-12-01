// Trusted caller identity and parent-bound child credentials (spec section 9.4).
//
// Knowing a run id is never authority. On run creation the supervisor mints an
// **unguessable run capability** and delivers it to the starting client over the
// control channel (and, for a worker, into its environment). Every control
// operation must present it; one presented without it, or with a wrong one, is
// refused with a typed envelope error. The capability cannot be derived from the
// run id.
//
// When the supervisor dispatches a worker it issues a **parent-bound,
// run-scoped child credential** bound to the parent run id and the worker's
// resolved ceiling, injected into the worker's environment. A worker reaches the
// supervisor through a dedicated child-creation endpoint presenting that
// credential; a request carrying none is rejected (fail closed).

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Grant } from "../permissions/grant.ts";

/** SHA-256 hex digest of a token (what the journal records; never the token). */
export function digestToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Constant-time comparison of two equal-length hex digests. */
export function digestsEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** A minted run capability: the token (secret) and its digest (recorded). */
export interface RunCapability {
  readonly runId: string;
  readonly token: string;
  readonly digest: string;
}

/** Mint an unguessable run capability. The token cannot be derived from the run id. */
export function mintRunCapability(runId: string): RunCapability {
  const token = randomBytes(32).toString("hex");
  return { runId, token, digest: digestToken(token) };
}

/** A parent-bound, run-scoped child credential. */
export interface ChildCredential {
  readonly parentRunId: string;
  readonly ceiling: Grant;
  readonly token: string;
  readonly digest: string;
  /**
   * The nesting depth the credential authorizes creating AT (1 for a top-level
   * parent's child). A credential whose depth exceeds the one-nesting-level limit
   * is refused at the child-creation route, so the authenticated routes cannot
   * reset the nesting depth (spec 6.6, 8.3, fixture F22).
   */
  readonly depth: number;
  /**
   * The parent step and attempt this credential is bound to (spec 9.4, B6). A
   * per-attempt credential is injected into exactly one worker's environment and is
   * revoked on that attempt's settlement/timeout/stop, so a finished, timed-out or
   * sibling worker cannot retain child-creation authority.
   */
  readonly stepId?: string;
  readonly attemptId?: string;
}

/** Mint a child credential bound to the parent run, ceiling, nesting depth and attempt. */
export function mintChildCredential(
  parentRunId: string, ceiling: Grant, depth = 1,
  binding: { readonly stepId?: string; readonly attemptId?: string } = {},
): ChildCredential {
  const token = randomBytes(32).toString("hex");
  return {
    parentRunId, ceiling, token, digest: digestToken(token), depth,
    ...(binding.stepId ? { stepId: binding.stepId } : {}),
    ...(binding.attemptId ? { attemptId: binding.attemptId } : {}),
  };
}

/**
 * A registry of issued credentials, held by the supervisor. Run capabilities and
 * child credentials are verified against it; a token that is absent (or wrong) is
 * rejected, so a confined, credential-less worker can never present itself as a
 * fresh initial caller.
 */
export class CredentialRegistry {
  private readonly runCapabilities = new Map<string, RunCapability>();
  private readonly childCredentials = new Map<string, ChildCredential>();

  /** Receiver-owned bearer literals for the public-frame and redaction boundaries. */
  *liveBearers(): Iterable<string> {
    for (const capability of this.runCapabilities.values()) yield capability.token;
    for (const credential of this.childCredentials.values()) yield credential.token;
  }

  /** Register a minted run capability. */
  registerRunCapability(cap: RunCapability): void {
    this.runCapabilities.set(cap.runId, cap);
  }

  /** Register a minted child credential by its digest. */
  registerChildCredential(cred: ChildCredential): void {
    this.childCredentials.set(cred.digest, cred);
  }

  /**
   * Revoke a child credential (on its attempt's settlement, timeout or a run stop),
   * so a finished, timed-out or sibling worker that still presents it is refused at
   * the child-creation route (spec 9.4; B6). Idempotent.
   */
  revokeChildCredential(digest: string): void {
    this.childCredentials.delete(digest);
  }

  /**
   * Verify a presented run-capability token for a run. Returns true only when a
   * capability is registered for the run and the presented token matches it.
   */
  verifyRunCapability(runId: string, presentedToken: string | undefined): boolean {
    if (!presentedToken) return false;
    const cap = this.runCapabilities.get(runId);
    if (!cap) return false;
    return digestsEqual(cap.digest, digestToken(presentedToken));
  }

  /**
   * Verify a presented child-credential token. Returns the bound credential when
   * it is registered and matches, else `undefined` (fail closed). A request with
   * no token therefore cannot be mistaken for an initial caller.
   */
  verifyChildCredential(presentedToken: string | undefined): ChildCredential | undefined {
    if (!presentedToken) return undefined;
    const cred = this.childCredentials.get(digestToken(presentedToken));
    if (!cred) return undefined;
    if (!digestsEqual(cred.digest, digestToken(presentedToken))) return undefined;
    return cred;
  }
}
