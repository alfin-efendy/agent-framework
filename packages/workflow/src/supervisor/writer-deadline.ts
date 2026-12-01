// Fenced-writer deadline and stop lifecycle (spec 4.3, 6.6, 7.3 step 2; F29).
//
// A deadline or stop resolves the script call independently of the writer's effect.
// For a fenced-capture writer the supervisor, under the writer's commit-journal run
// lock (the same lock capture, verification and publication take):
//
//   1. REVOKES the attempt — appends `revocation` (cause `timeout` or `stop`), the
//      `cancellation-request` naming the OWNING driver, and a `pending` settlement —
//      and fsyncs them BEFORE the call returns null. Once revocation wins, steps 2-4
//      of section 7.3 cannot publish any effect of the closed attempt: the commit
//      service refuses capture and verification of a revoked attempt, and the
//      journal's sequence check refuses its publication. If publication already won
//      the lock, the revocation is refused instead and the published effect stands.
//   2. Treats every LATE settlement of the closed attempt (a result or a commit
//      request submitted after revocation) as non-cacheable: it is offered to the
//      commit service only to be refused under the lock, and recorded as refused.
//      Nothing of it is settled, cached, promoted or merged.
//   3. Keeps the attempt's checkout, its concurrency slot and its budget reservation
//      while its effect is PENDING. The checkout is TAINTED, so any later operation
//      of the run is dispatched in a FRESH checkout cut from the base, never the
//      still-writable one.
//   4. Proceeds to inspection ONLY on an independent fence witness (a launcher-issued
//      termination/fence observation for this exact assignment, never a driver's or
//      worker's claim): records `writer-fenced`, captures the whole checkout delta
//      into an immutable commit retained under a private quarantine reference (never
//      the assigned branch), records the `effect-disposition` (`denied` with the
//      quarantined diff's evidence digest, or `none` for a clean checkout), and only
//      then retires (removes) the checkout and returns the held capacity.
//
// The live OS-enforced fence witness is the Wave-6 launcher's (`LauncherFenceSource`
// via `observeIssuedFence`); without one, a revoked writer stays pending fail-closed.

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import type { JournalRecord } from "@afw/schemas";
import { observeIssuedFence } from "../boundary/os-launcher.ts";
import { captureTree, checkoutEqualsTree } from "../candidate-tree.ts";
import { grantCanonicalString, type Grant } from "../permissions/grant.ts";
import { assignedRefTip, noChangeEvidenceDigest } from "../journal/verified-object.ts";
import type { Journal } from "../journal/journal.ts";
import type {
  CommitReceipt, CommitService, OperationAssignment, PublishOutcome, ValidatedPayload, WriterFenceSource,
} from "../contracts/commit-service.ts";
import type { Settlement, WorktreeBinding } from "../drivers/types.ts";
import type { GitRunner } from "../worktree.ts";

const FORMAT = "afw-journal/phase-1" as const;

/** The supervisor's writer binding (spec 7.3 step 1) the lifecycle drives. */
export interface FencedWriterBinding {
  readonly journal: Journal;
  readonly repository: string;
  readonly assignment: OperationAssignment;
  readonly fenceSource: WriterFenceSource | undefined;
  readonly outputSource: Settlement["outputSource"];
}

/** Why an attempt was closed. */
export type RevocationCause = "timeout" | "stop" | "superseded";

/** The outcome of a revocation request. */
export type RevocationOutcome =
  | { readonly revoked: true; readonly cause: RevocationCause }
  | { readonly revoked: false; readonly reason: "not-a-fenced-writer" | "already-settled" };

/** A late settlement of a closed attempt, offered to the commit service and refused. */
export interface LateRefusal {
  readonly runId: string;
  readonly opId: string;
  readonly attemptId: string;
  /** The effect the late settlement CLAIMED (a written claim is a late commit request). */
  readonly claimedEffect: string;
  readonly outcome: Settlement["outcome"];
  /** The commit service's refusal under the run lock. */
  readonly reason: string;
  /** False only if the closed attempt somehow captured a candidate (an authority violation). */
  readonly refused: boolean;
}

/** The inspection outcome of a fenced, revoked attempt. */
export interface WriterReconciliation {
  readonly opId: string;
  readonly attemptId: string;
  readonly state: "pending" | "reconciled" | "not-revoked";
  readonly cause?: RevocationCause;
  readonly fence?: "terminated" | "fenced";
  readonly effect?: "denied" | "none";
  /** The private quarantine reference retaining the late diff (`denied` only). */
  readonly quarantineRef?: string;
  readonly quarantineCommit?: string;
  readonly evidenceDigest?: string;
  readonly checkout?: string;
  readonly retired?: boolean;
}

/** A per-attempt report row for tests and the status surface. */
export interface FencedWriterAttemptReport extends WriterReconciliation {
  readonly runId: string;
  readonly driverId: string;
  readonly revoked: boolean;
  /** A recorded reconciliation integrity fault (the attempt then stays pending). */
  readonly integrityFault?: string;
  /** Why a settled writer's checkout was retained instead of retired (spec 7.1). */
  readonly retainedCheckout?: string;
}

/** A settled writer's checkout retained at run end because it was not clean (spec 7.1). */
export interface RetainedCheckout {
  readonly runId: string;
  readonly opId: string;
  readonly checkout: string;
  /** The durably retained tree the checkout was compared with (publication or base). */
  readonly retainedTree: string;
  readonly reason: string;
}

interface LiveWriter {
  readonly runId: string;
  readonly opId: string;
  readonly driverId: string;
  readonly binding: FencedWriterBinding;
  readonly checkout: string;
  readonly grant: Grant;
  revoked: boolean;
  cause?: RevocationCause;
  integrityFault?: string;
  retainedCheckout?: string | undefined;
  reconciled?: WriterReconciliation;
  reconciling?: Promise<WriterReconciliation> | undefined;
  heldSlot?: (() => void) | undefined;
}

interface RunCheckouts {
  current: WorktreeBinding;
  readonly tainted: Set<string>;
  readonly fresh: string[];
  creating?: Promise<WorktreeBinding> | undefined;
}

/** The dependencies the supervisor supplies (no test double ever reaches this module). */
export interface WriterDeadlineDeps {
  /** The supervisor's injected git seam (fresh checkout creation, checkout retirement). */
  readonly git: GitRunner;
  /** The launcher-issued fence source for an attempt (undefined keeps a revoked writer pending). */
  readonly fenceFor: (binding: FencedWriterBinding) => WriterFenceSource | undefined;
  /** The trusted commit service over the writer's commit journal. */
  readonly serviceFor: (binding: FencedWriterBinding) => CommitService;
  /** Called once a revoked attempt is fenced, inspected and retired (return its reservation). */
  readonly onReconciled?: (runId: string, opId: string) => void;
}

function digest(value: unknown): string {
  return "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type AttemptRow = Extract<JournalRecord, { attemptId: string; format: string; runId: string }>;
function attemptRows(rows: readonly JournalRecord[], a: OperationAssignment): AttemptRow[] {
  return rows.filter((row): row is AttemptRow => "format" in row && "attemptId" in row &&
    "runId" in row && "opId" in row && row.runId === a.runId && row.opId === a.opId && row.attemptId === a.attemptId);
}

/** Run one trusted git command against the repository object store (never a worker). */
function trustedGit(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  const result = spawnSync("git", ["--no-replace-objects", "-c", "core.autocrlf=false", "-c", "core.safecrlf=false", ...args], {
    cwd, windowsHide: true, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: env ?? process.env,
  });
  if ((result.status ?? 1) !== 0) throw new Error(`git ${args[0]} failed: ${(result.stderr ?? "").trim()}`);
  return (result.stdout ?? "").trim();
}

/** The private quarantine reference for a closed attempt's late diff (never a branch). */
export function lateQuarantineRef(assignment: OperationAssignment): string {
  return "refs/afw/quarantine/late/" + digest([assignment.runId, assignment.opId, assignment.attemptId]).slice(8);
}

/**
 * Inspect a fenced checkout: capture its WHOLE delta against the expected base
 * (including ignored and untracked files, regardless of scope) into one immutable
 * single-parent commit retained under the private late-quarantine ref. A clean
 * checkout is a `none` disposition. The assigned branch is never touched.
 */
function inspectAndQuarantine(binding: FencedWriterBinding, checkout: string, journal: Journal):
    { effect: "none"; evidenceDigest: string } |
    { effect: "denied"; evidenceDigest: string; ref?: string; commit?: string } {
  const { repository, assignment } = binding;
  const base = assignment.expectedBase;
  const baseTree = trustedGit(repository, ["rev-parse", base + "^{tree}"]);
  if (!existsSync(checkout)) {
    return { effect: "denied", evidenceDigest: digest({ ...assignment, checkout: "absent", baseTree }) };
  }
  const captured = captureTree(repository, checkout, assignment, journal, true);
  if ("reason" in captured) {
    return { effect: "denied", evidenceDigest: digest({ assignment, refusal: captured.reason }) };
  }
  const { tree } = captured;
    if (tree === baseTree) return { effect: "none", evidenceDigest: noChangeEvidenceDigest(repository, assignment, tree) };
    const committer = {
      ...process.env, GIT_AUTHOR_NAME: "afw-supervisor", GIT_AUTHOR_EMAIL: "supervisor@afw.local",
      GIT_COMMITTER_NAME: "afw-supervisor", GIT_COMMITTER_EMAIL: "supervisor@afw.local",
    };
    const ref = lateQuarantineRef(assignment);
    // Create-only: an existing quarantine ref for this attempt must already hold this exact object.
    const existing = spawnSync("git", ["show-ref", "--verify", "--hash", ref], { cwd: repository, encoding: "utf8", windowsHide: true });
    let commit: string;
    if (existing.status === 0) {
      commit = existing.stdout.trim();
      if (trustedGit(repository, ["show", "-s", "--format=%T %P", commit]) !== `${tree} ${base}`) {
        throw new Error("The late-quarantine ref differs from the inspected checkout");
      }
    } else {
      commit = trustedGit(repository, ["commit-tree", tree, "-p", base, "-m", "afw quarantined late diff"], committer);
      trustedGit(repository, ["update-ref", ref, commit, "0".repeat(commit.length)]);
    }
    const changed = trustedGit(repository, ["diff", "--name-only", "--no-renames", base, commit, "--"]).split("\n").filter(Boolean).sort();
    return { effect: "denied", ref, commit, evidenceDigest: digest({ runId: assignment.runId, opId: assignment.opId,
      attemptId: assignment.attemptId, base, quarantined: commit, tree, changed }) };
}

/** The supervisor-owned fenced-writer deadline/stop coordinator. */
export class WriterDeadlines {
  private readonly writers = new Map<string, LiveWriter>();
  private readonly checkouts = new Map<string, RunCheckouts>();
  private readonly late = new Map<string, LateRefusal[]>();

  constructor(private readonly deps: WriterDeadlineDeps) {}

  /** Register a live fenced-capture writer attempt once its assignment is durably bound. */
  register(input: { runId: string; opId: string; driverId: string; binding: FencedWriterBinding; checkout: string; grant: Grant }): void {
    this.writers.set(input.opId, { ...input, revoked: false });
  }

  restoreRevocation(input: { runId: string; opId: string; driverId: string; binding: FencedWriterBinding; checkout: string; grant: Grant },
    cause: RevocationCause, main: WorktreeBinding, holdSlot: () => () => void): void {
    if (this.writers.has(input.opId)) return;
    const rows = attemptRows(input.binding.journal.readAll(), input.binding.assignment);
    const disposition = rows.find((row) => row.kind === "effect-disposition");
    const fence = rows.find((row) => row.kind === "writer-fenced");
    const reconciled = disposition && fence && !existsSync(input.checkout) ? {
      opId: input.opId, attemptId: input.binding.assignment.attemptId, checkout: input.checkout, state: "reconciled" as const,
      cause, retired: true, fence: fence.observation, effect: disposition.effect, evidenceDigest: disposition.evidenceDigest,
    } : undefined;
    this.writers.set(input.opId, { ...input, revoked: true, cause,
      ...(reconciled ? { reconciled } : { heldSlot: holdSlot() }) });
    this.taint(input.runId, input.checkout, main);
    if (reconciled) this.deps.onReconciled?.(input.runId, input.opId);
  }

  /** Whether the op is a registered fenced-capture writer. */
  isWriter(opId: string): boolean {
    return this.writers.has(opId);
  }

  /** Whether the writer attempt was revoked (deadline or stop). */
  isRevoked(opId: string): boolean {
    return this.writers.get(opId)?.revoked === true;
  }

  isPendingCheckout(runId: string, checkout: string): boolean {
    return [...this.writers.values()].some((live) => live.runId === runId && live.checkout === checkout &&
      live.revoked && live.reconciled?.state !== "reconciled");
  }

  /**
   * Retire the private checkouts of a run's SETTLED writers (spec 7.1: only a clean
   * checkout is removed). A settled writer's checkout is clean when its whole content is
   * exactly what was durably retained: the published candidate's tree, or the expected
   * base for a no-change settlement. Then nothing in it can be lost and it is retired.
   * Any other content (a file written after capture, say) is RETAINED and returned, so
   * the caller records it; it is never force-removed.
   */
  async cleanupSettled(runId: string, mainCheckout: string): Promise<RetainedCheckout[]> {
    const retained: RetainedCheckout[] = [];
    for (const live of this.writers.values()) {
      if (live.runId !== runId || live.checkout === mainCheckout || live.revoked || !existsSync(live.checkout)) continue;
      const rows = attemptRows(live.binding.journal.readAll(), live.binding.assignment);
      if (!rows.some((row) => row.kind === "writer-fenced")) continue;
      const publication = rows.find((row) => row.kind === "publication");
      const unchanged = rows.some((row) => row.kind === "settle" && row.sideEffect === "none");
      if (!publication && !unchanged) continue;
      const durable = publication?.kind === "publication" ? publication.candidateId : live.binding.assignment.expectedBase;
      if (checkoutEqualsTree(live.binding.repository, live.checkout, durable)) {
        await this.retire(live);
        live.retainedCheckout = undefined;
      } else {
        const reason = "the settled writer's checkout differs from its durably retained tree";
        live.retainedCheckout = reason;
        retained.push({ runId, opId: live.opId, checkout: live.checkout, retainedTree: durable, reason });
      }
    }
    return retained;
  }

  async recoverAppliedPublication(opId: string, receipt: CommitReceipt): Promise<PublishOutcome | undefined> {
    const live = this.writers.get(opId);
    if (!live) return undefined;
    return this.owned(live.binding.journal, async (journal) => {
      if (assignedRefTip(live.binding.repository, receipt.branch) !== receipt.candidateId) return undefined;
      return journal.publish(receipt);
    });
  }

  /**
   * The checkout a run's next dispatch uses: the run's current checkout, or — once a
   * revoked writer has tainted it — a FRESH detached checkout of the base, so a waiting
   * or unrelated operation never shares a checkout a closed attempt may still write.
   */
  async checkoutFor(runId: string, main: WorktreeBinding, repository: string): Promise<WorktreeBinding> {
    const run = this.checkouts.get(runId);
    if (!run) return main;
    if (!run.tainted.has(run.current.path)) return run.current;
    run.creating ??= (async () => {
      // Unique per cut, so a resumed supervisor never collides with an earlier fresh checkout.
      const target = path.join(path.dirname(main.path), `fresh-${run.fresh.length + 1}-${randomUUID().slice(0, 8)}`);
      const result = await this.deps.git.run(["worktree", "add", "--detach", target, main.baseCommit], repository);
      if (result.code !== 0) throw new Error(`git could not cut a fresh checkout for the waiting operation: ${result.stderr || result.stdout}`);
      run.fresh.push(target);
      run.current = { path: target, baseCommit: main.baseCommit, owner: main.owner };
      return run.current;
    })().finally(() => { run.creating = undefined; });
    return run.creating;
  }

  /**
   * Restore, on resume, the fresh checkout a run's recorded dispatch was re-homed into
   * (spec 6.6; plan 1.1 item 8 (ii)). The run checkout it replaced was tainted when the
   * op was dispatched, so it is marked tainted again and the recorded fresh checkout
   * becomes the run's current one: later work continues there, never in the tainted
   * checkout, and the fresh checkout is retired at run end like one cut live.
   */
  restoreFresh(runId: string, main: WorktreeBinding, fresh: WorktreeBinding): void {
    if (fresh.path === main.path || fresh.baseCommit !== main.baseCommit || fresh.owner !== main.owner) return;
    this.taint(runId, main.path, main);
    const run = this.checkouts.get(runId)!;
    if (run.tainted.has(fresh.path)) return;
    if (!run.fresh.includes(fresh.path)) run.fresh.push(fresh.path);
    run.current = { path: fresh.path, baseCommit: fresh.baseCommit, owner: fresh.owner };
  }

  /**
   * Revoke a live writer attempt under its commit-journal run lock (spec 6.6, 7.3).
   * A timeout is recorded only once the durable deadline has passed. If publication
   * already won the lock the revocation is refused and the published effect stands.
   */
  async revoke(opId: string, cause: RevocationCause, main: WorktreeBinding): Promise<RevocationOutcome> {
    const live = this.writers.get(opId);
    if (!live) return { revoked: false, reason: "not-a-fenced-writer" };
    if (live.revoked) return { revoked: true, cause: live.cause ?? cause };
    const { assignment, outputSource } = live.binding;
    if (cause === "timeout") {
      // The in-memory deadline may come from an injected clock; the durable timeout
      // must never precede the durable dispatch deadline the journal enforces.
      const wait = assignment.deadlineAt - Date.now();
      if (wait > 0) await sleep(wait + 1);
    }
    const won = await this.owned(live.binding.journal, async (journal) => {
      const rows = journal.readAll();
      const mine = attemptRows(rows, assignment);
      const prior = mine.find((row) => row.kind === "revocation");
      // Publication (or a no-change settlement) already won the lock: the attempt is closed.
      if (!prior && mine.some((row) => row.kind === "publication" || row.kind === "settle")) return false;
      const tip = assignedRefTip(live.binding.repository, assignment.branch);
      if (!prior && tip !== assignment.expectedBase) {
        const accepted = mine.find((row) => row.kind === "receipt");
        if (!accepted || accepted.candidateId !== tip) throw new Error("The assigned ref moved without its exact durable receipt");
        const { kind: _kind, format: _format, ...receipt } = accepted;
        const repaired = await journal.publish(receipt);
        if (!repaired.published) throw new Error(`Could not reconcile the applied publication: ${repaired.reason}`);
        return false;
      }
      const ids = { format: FORMAT, runId: assignment.runId, opId: assignment.opId, attemptId: assignment.attemptId };
      if (!prior) journal.append({ ...ids, kind: "revocation", cause,
        reason: cause === "timeout" ? "the step deadline expired before the writer settled" : "the run was stopped before the writer settled" });
      if (!mine.some((row) => row.kind === "cancellation-request")) journal.append({ ...ids, kind: "cancellation-request", driver: live.driverId });
      if (!mine.some((row) => row.kind === "settle")) journal.append({ ...ids, kind: "settle", outputSource, usage: {}, sideEffect: "pending",
        settlementOrder: rows.filter((row) => row.kind === "settle").length,
        failure: makeErrorEnvelope({
          code: cause === "timeout" ? "deadline-exceeded" : "run-stopped",
          message: "the writer attempt was revoked; its effect stays pending until it is fenced and inspected",
          remediation: "await the fence witness; the late diff is quarantined and never published",
          retriable: true,
        }) });
      return prior?.cause ?? cause;
    });
    if (!won) return { revoked: false, reason: "already-settled" };
    live.revoked = true;
    live.cause = won;
    this.taint(live.runId, live.checkout, main);
    return { revoked: true, cause: won };
  }

  /**
   * Hold the scheduler slot of a revoked, still-pending writer until it is fenced and
   * inspected (spec 6.6: capacity is kept until fenced or terminated). Returns whether
   * the slot is now held (the caller must then NOT release it).
   */
  holdSlot(opId: string, release: () => void): boolean {
    const live = this.writers.get(opId);
    if (!live?.revoked || live.reconciled?.state === "reconciled") return false;
    live.heldSlot = release;
    return true;
  }

  /**
   * Refuse a late settlement of a closed attempt (spec 7.3 step 2-4, 6.6). The late
   * result is offered to the trusted commit service, which refuses it under the run
   * lock; nothing is settled, cached, promoted or merged.
   */
  async refuseLate(opId: string, settlement: Settlement): Promise<LateRefusal | undefined> {
    const live = this.writers.get(opId);
    if (!live?.revoked) return undefined;
    const { assignment } = live.binding;
    let reason: string;
    let refused = true;
    if (settlement.outcome !== "value") {
      reason = "late-failure-ignored";
    } else {
      const value = (settlement.value ?? null) as ValidatedPayload["value"];
      const payload: ValidatedPayload = { value, digest: digest(value) };
      try {
        const outcome = await this.deps.serviceFor(live.binding).captureCandidate(assignment, payload, {
          reportedEffect: settlement.sideEffect === "written" ? "written" : "none", usage: settlement.usage,
        });
        if ("state" in outcome) {
          reason = `capture-${outcome.state}${"reason" in outcome ? `:${outcome.reason}` : ""}`;
          refused = outcome.state !== "unchanged";
        } else {
          reason = "closed-attempt-captured-a-candidate";
          refused = false;
        }
      } catch (error) {
        reason = error instanceof Error ? error.message : "late capture refused";
      }
    }
    const row: LateRefusal = { runId: live.runId, opId, attemptId: assignment.attemptId,
      claimedEffect: settlement.sideEffect, outcome: settlement.outcome, reason, refused };
    const list = this.late.get(live.runId) ?? [];
    list.push(row);
    this.late.set(live.runId, list);
    return row;
  }

  /**
   * Inspect a revoked attempt once an independent fence witness confirms no process
   * can write its checkout: record the fence, quarantine the whole late diff, record
   * the disposition, then retire the checkout and return the held capacity. Without a
   * witness the effect stays pending (fail-closed) and nothing is inspected or removed.
   */
  async reconcile(opId: string): Promise<WriterReconciliation | undefined> {
    const live = this.writers.get(opId);
    if (!live) return undefined;
    const { assignment } = live.binding;
    if (!live.revoked) return { opId, attemptId: assignment.attemptId, state: "not-revoked" };
    if (live.reconciled) return live.reconciled;
    live.reconciling ??= this.reconcileOnce(live).finally(() => { live.reconciling = undefined; });
    return live.reconciling;
  }

  /** Reconcile every revoked, still-pending writer attempt of a run. */
  async reconcileRun(runId: string): Promise<WriterReconciliation[]> {
    const out: WriterReconciliation[] = [];
    for (const live of [...this.writers.values()]) {
      if (live.runId !== runId || !live.revoked) continue;
      const outcome = await this.reconcile(live.opId);
      if (outcome) out.push(outcome);
    }
    return out;
  }

  /** The late refusals recorded for a run (in arrival order). */
  lateRefusals(runId: string): readonly LateRefusal[] {
    return [...(this.late.get(runId) ?? [])];
  }

  /** The fenced-writer attempts of a run with their revocation and inspection state. */
  report(runId: string): FencedWriterAttemptReport[] {
    return [...this.writers.values()].filter((live) => live.runId === runId).map((live) => ({
      checkout: live.checkout,
      ...(live.cause ? { cause: live.cause } : {}),
      ...(live.reconciled ?? { opId: live.opId, attemptId: live.binding.assignment.attemptId,
        state: live.revoked ? "pending" as const : "not-revoked" as const }),
      runId: live.runId, driverId: live.driverId, revoked: live.revoked,
      ...(live.integrityFault !== undefined ? { integrityFault: live.integrityFault } : {}),
      ...(live.retainedCheckout !== undefined ? { retainedCheckout: live.retainedCheckout } : {}),
    }));
  }

  /**
   * Record that a reconciliation of a revoked attempt failed an integrity check (a fence
   * witness or disposition that differs from the durable record). The attempt is not
   * reconciled: it stays pending, keeps its checkout, slot and reservation.
   */
  recordIntegrityFault(opId: string, reason: string): void {
    const live = this.writers.get(opId);
    if (live && live.reconciled?.state !== "reconciled") live.integrityFault = reason;
  }

  /** Remove the run's clean fresh checkouts at run end (a dirty one is retained, never forced). */
  async cleanupFresh(runId: string, removeIfClean: (checkout: string) => Promise<boolean>): Promise<void> {
    const run = this.checkouts.get(runId);
    if (!run) return;
    for (const checkout of run.fresh) {
      if (run.tainted.has(checkout) || !existsSync(checkout)) continue;
      try { await removeIfClean(checkout); } catch { /* retained for inspection */ }
    }
  }

  private taint(runId: string, checkout: string, main: WorktreeBinding): void {
    let run = this.checkouts.get(runId);
    if (!run) {
      run = { current: main, tainted: new Set<string>(), fresh: [] };
      this.checkouts.set(runId, run);
    }
    run.tainted.add(checkout);
  }

  private async reconcileOnce(live: LiveWriter): Promise<WriterReconciliation> {
    const { assignment } = live.binding;
    const base = { opId: live.opId, attemptId: assignment.attemptId, ...(live.cause ? { cause: live.cause } : {}), checkout: live.checkout };
    const source = this.deps.fenceFor(live.binding);
    const witness = await observeIssuedFence(source, structuredClone(assignment), live.checkout, grantCanonicalString(live.grant));
    if (!witness || witness.runId !== assignment.runId || witness.opId !== assignment.opId ||
        witness.attemptId !== assignment.attemptId || !/^sha-256:[0-9a-f]{64}$/.test(witness.evidenceDigest) ||
        (witness.observation !== "terminated" && witness.observation !== "fenced")) {
      return { ...base, state: "pending" };
    }
    const inspected = await this.owned(live.binding.journal, async (journal) => {
      const mine = attemptRows(journal.readAll(), assignment);
      const ids = { format: FORMAT, runId: assignment.runId, opId: assignment.opId, attemptId: assignment.attemptId };
      const fenced = mine.find((row) => row.kind === "writer-fenced");
      if (fenced && (fenced.evidenceDigest !== witness.evidenceDigest || fenced.observation !== witness.observation)) {
        throw new Error("The fence witness differs from the recorded fence");
      }
      if (!fenced) journal.append({ ...ids, kind: "writer-fenced", observation: witness.observation, evidenceDigest: witness.evidenceDigest });
      const inspection = inspectAndQuarantine(live.binding, live.checkout, journal);
      const disposition = mine.find((row) => row.kind === "effect-disposition");
      if (disposition) {
        if (disposition.effect !== inspection.effect || disposition.evidenceDigest !== inspection.evidenceDigest) {
          throw new Error("The recorded disposition differs from the inspected checkout");
        }
      } else {
        journal.append({ ...ids, kind: "effect-disposition", effect: inspection.effect, evidenceDigest: inspection.evidenceDigest });
      }
      return inspection;
    });
    // Safe cleanup: the witness confirmed no process can write the checkout and the
    // whole late diff is durably retained, so the checkout is retired.
    const retired = await this.retire(live);
    const outcome: WriterReconciliation = {
      ...base, state: "reconciled", fence: witness.observation, effect: inspected.effect,
      evidenceDigest: inspected.evidenceDigest, retired,
      ...(inspected.effect === "denied" && inspected.ref && inspected.commit
        ? { quarantineRef: inspected.ref, quarantineCommit: inspected.commit } : {}),
    };
    live.reconciled = outcome;
    const slot = live.heldSlot;
    live.heldSlot = undefined;
    slot?.();
    this.deps.onReconciled?.(live.runId, live.opId);
    return outcome;
  }

  private async retire(live: LiveWriter): Promise<boolean> {
    const checkout = live.checkout;
    if (!existsSync(checkout)) return true;
    const repository = live.binding.repository;
    const removed = await this.deps.git.run(["worktree", "remove", "--force", "--force", checkout], repository);
    if (removed.code !== 0 && existsSync(checkout)) rmSync(checkout, { recursive: true, force: true });
    await this.deps.git.run(["worktree", "prune"], repository);
    return !existsSync(checkout);
  }

  /** Run `work` as the commit journal's lock owner, waiting out a concurrent decision. */
  private async owned<T>(journal: Journal, work: (owned: Journal) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await journal.withOwner(work);
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (attempt >= 400 || !/live owner|another decision/.test(message)) throw error;
        await sleep(5);
      }
    }
  }
}
