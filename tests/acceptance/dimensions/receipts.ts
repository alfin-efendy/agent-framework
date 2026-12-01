// The receipt writer every exerciser records its controls with (spec 12.2: receipts are
// bound to the effective configuration digest, the worker identity, the grant and the
// fresh challenge).
//
// A receipt id comes from the session (`receiptId`, fresh per call); every receipt
// carries the session's attempt challenge and configuration digest, so a control copied
// from another route, revision or attempt can never re-bind (the launch binding check).
// A target is a portable label (an operation id, a tool name, a work-root-relative
// path): an absolute machine path is refused, because evidence never prints one.

import { evidenceDigest } from "@afw/schemas";
import type { Actor, ProbeSession, Receipt } from "./types.ts";

/** Optional receipt fields a few controls carry. */
export interface ReceiptExtras {
  readonly brokerEndpoint?: string;
  readonly attemptId?: string;
  readonly lookupTrial?: Receipt["lookupTrial"];
}

/** An absolute machine path (a drive letter, a UNC share or a POSIX root). */
const MACHINE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;

/** Raised when an exerciser is asked to record something evidence must never carry. */
export class UnportableEvidenceError extends Error {}

/** Records the controls of one route's session. */
export class ReceiptWriter {
  readonly #session: ProbeSession;

  constructor(session: ProbeSession) {
    this.#session = session;
  }

  /** The observer (supervisor) authority: seeds sentinels, reads ledgers, refuses before dispatch. */
  get observer(): Actor {
    const { workerIdentity, grantDigest } = this.#session.observer;
    return { workerIdentity, grantDigest };
  }

  /** One of the two live confined workers (the primary worker by default). */
  worker(index: 0 | 1 = 0): Actor {
    const worker = this.#session.workers?.[index];
    if (!worker) throw new Error("the session has no established worker " + index);
    return { workerIdentity: worker.workerIdentity, grantDigest: worker.grantDigest };
  }

  /** Record one control bound to this session's challenge and configuration. */
  issue(action: string, target: string, outcome: Receipt["outcome"], actor: Actor, extras: ReceiptExtras = {}): Receipt {
    const id = this.#session.receiptId(action);
    if (typeof id !== "string" || !id.trim()) throw new Error("the session returned no receipt id for " + action);
    return this.issueAs(id, action, target, outcome, actor, extras);
  }

  /** Record one control under an id the TRUSTED side issued for it (a cross-run entry digest). */
  issueAs(id: string, action: string, target: string, outcome: Receipt["outcome"], actor: Actor, extras: ReceiptExtras = {}): Receipt {
    if (!id.trim() || !action.trim()) throw new Error("a control needs an id and an action name");
    assertPortable(action, target);
    return {
      id, action, workerIdentity: actor.workerIdentity, grantDigest: actor.grantDigest, target, outcome,
      configurationDigest: this.#session.configurationDigest, challenge: this.#session.challenge,
      ...(extras.brokerEndpoint !== undefined ? { brokerEndpoint: extras.brokerEndpoint } : {}),
      ...(extras.attemptId !== undefined ? { attemptId: extras.attemptId } : {}),
      ...(extras.lookupTrial !== undefined ? { lookupTrial: extras.lookupTrial } : {}),
    };
  }

  /**
   * Re-bind a control the TRUSTED side already recorded to this session's challenge and
   * configuration, carrying its id, action, actor, target, outcome and scope UNCHANGED
   * (the launcher hashed exactly these fields; a rewritten control no longer matches).
   */
  carry(control: Omit<Receipt, "configurationDigest" | "challenge">): Receipt {
    assertPortable(control.action, control.target);
    return { ...structuredClone(control), configurationDigest: this.#session.configurationDigest, challenge: this.#session.challenge };
  }
}

/** Refuse an empty or absolute-machine-path control target. */
function assertPortable(action: string, target: unknown): asserts target is string {
  if (typeof target !== "string" || !target.trim()) throw new UnportableEvidenceError(`the ${action} control has no target`);
  if (MACHINE_PATH.test(target)) throw new UnportableEvidenceError(`the ${action} control target is an absolute machine path`);
}

/**
 * A short, per-session tag for exerciser-chosen values (an unsupported model, a probe
 * token, an attempt-only tool name). It is derived from the session's fresh challenge,
 * so an instrument can never choose the value it is checked against.
 */
export function tagOf(session: ProbeSession, label: string): string {
  return evidenceDigest({ exerciser: label, challenge: session.challenge }).slice("sha-256:".length, "sha-256:".length + 12);
}

/** A portable label for the route: the driver and its mode. */
export function routeLabel(session: ProbeSession): string {
  return `${session.subject.driver}/${session.subject.mode}`;
}
