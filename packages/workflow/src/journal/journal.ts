// Each run starts with one format-selecting header. The owner checks later rows
// against the same run, flushes each accepted line and rechecks the whole prefix
// before exposing it to replay. Settlement becomes durable at the settle fsync.

import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { createRedactor, type Redactor } from "@afw/compaction";
import { validate, formatErrors } from "@afw/schemas";
import type { JournalRecord } from "@afw/schemas";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { JournalReader, JournalWriter } from "../contracts/journal-writer.ts";
import type { CommitReceipt, CommitService, PublishOutcome } from "../contracts/commit-service.ts";
import { assignedRefTip, promoteCandidate } from "./verified-object.ts";
import { recoverWrittenEffect, type AttemptBinding, type EffectRecovery } from "./replay.ts";
import { ownsRunLock, tryAcquireRunLock } from "../supervisor/run-lock.ts";
import { checkSequence } from "./sequence.ts";
import { dispatchInputDigest } from "./input-digest.ts";

function validated(row: unknown): JournalRecord {
  const result = validate("journal", row);
  if (!result.ok) throw new Error("Invalid journal record: " + formatErrors(result.errors));
  return row as JournalRecord;
}

/** A fault injected into the journal for the crash tests. */
export class InjectedFault extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InjectedFault";
  }
}

/** An append-only JSONL journal for one run, with durable (fsync'd) appends. */
export class Journal implements JournalWriter, JournalReader, Pick<CommitService, "publish"> {
  static readonly inputDigest = dispatchInputDigest;
  private static readonly activeDecisions = new WeakMap<() => void, Journal>();
  readonly path: string;
  private settleFlushes = 0;
  private faultAfterSettleFlush: number | undefined;
  private holdAtSettleFlush: number | undefined;
  private onHold: (() => void) | undefined;

  constructor(path: string, private readonly repository?: string, private readonly lockOwner?: () => void,
    private readonly redactor: Redactor = createRedactor()) {
    this.path = path;
  }

  /** Keep the same ownership transaction across asynchronous capture, checking and recovery. */
  async withOwner<T>(work: (owned: Journal) => Promise<T>): Promise<T> {
    const dir = dirname(this.path);
    const existing = this.lockOwner;
    if (existing && !ownsRunLock(existing, dir)) throw new Error("Invalid journal owner");
    const owner = existing ?? tryAcquireRunLock(dir);
    if (!owner) throw new Error("The run journal has a live owner");
    const active = Journal.activeDecisions.get(owner);
    if (active === this) return work(this);
    if (active) throw new Error("The run owner is making another decision");
    const scoped = new Journal(this.path, this.repository, owner, this.redactor);
    Journal.activeDecisions.set(owner, scoped);
    try {
      return await work(scoped);
    } finally {
      Journal.activeDecisions.delete(owner);
      if (!existing) owner();
    }
  }

  admitInput<T>(input: T): T {
    const admission = this.redactor.admitArgs(input);
    if (admission.kind === "error") throw new Error(admission.error.code);
    return admission.value;
  }

  projectEvidence<T>(value: T): T {
    const safe = this.redactor.project(value, "journal");
    if (safe.kind !== "admitted") throw new Error("projection-failed");
    return safe.value;
  }

  /** The original replay engine cannot authorize tagged effects or interpret new call identities. */
  static validateLegacyReplay(rows: readonly unknown[]): void {
    const records = rows.map(validated);
    if (records.some(row => "format" in row)) throw new Error("Tagged journals require Phase 1 replay");
    checkSequence(records);
  }

  private underLock<T>(work: () => T): T {
    const dir = dirname(this.path);
    if (this.lockOwner) {
      if (!ownsRunLock(this.lockOwner, dir)) throw new Error("Invalid journal owner");
      const active = Journal.activeDecisions.get(this.lockOwner);
      if (active && active !== this) throw new Error("The run owner is making another decision");
      return work();
    }
    const release = tryAcquireRunLock(dir);
    if (!release) throw new Error("The run journal has a live owner");
    try {
      return work();
    } finally {
      release();
    }
  }

  /**
   * Arm a fault: after the Nth `settle` record is durably flushed, the next
   * append throws `InjectedFault` (simulating a supervisor crash at a precise,
   * observable point — after the settle fsync and before the following record).
   */
  injectFaultAfterSettleFlush(n: number): void {
    this.faultAfterSettleFlush = n;
  }

  /**
   * TEST-ONLY crash-staging seam (review acceptance-r3 #1 / G-E). After the Nth
   * `settle` record is durably flushed, the NEXT append HOLDS the process LIVE
   * (blocks, still running) at the durable fault point instead of throwing-and-
   * unwinding, so an external force-kill catches the origin truly mid-flight BEFORE
   * the supervisor can write any interrupted report. `onHold` is invoked ONCE at the
   * hold point (before the process blocks) so the origin can signal its parent. This
   * is distinct from and mutually exclusive with `injectFaultAfterSettleFlush`, whose
   * throwing behaviour is untouched; the normal (unarmed) path is unaffected.
   */
  injectHoldAtSettleFlush(n: number, onHold?: () => void): void {
    this.holdAtSettleFlush = n;
    this.onHold = onHold;
  }

  /** Validate and durably append one record, fsync'ing before returning. */
  appendSync(record: JournalRecord): void {
    this.append(record);
  }

  append(input: unknown): void {
    // Invalid values must not silently turn into missing properties or null on disk.
    const safe = this.projectEvidence(input);
    const record = validated(safe);
    if (record.kind === "run-open") this.admitInput((input as typeof record).args);
    // Rebind evidence digests only when the incoming digest proves the original evidence.
    // Keep sequence validation authoritative for all other identities and malformed digests.
    const digest = (v: unknown) => "sha-256:" + createHash("sha256").update(JSON.stringify(v)).digest("hex");
    if (record.kind === "verification-denied" || (record.kind === "receipt" && "checkerOutcome" in record)) {
      const original = input as typeof record;
      const before = "checkerOutcome" in original ? original.checkerOutcome : original;
      const after = "checkerOutcome" in record ? record.checkerOutcome : record;
      if (!isDeepStrictEqual(before.evidence, after.evidence)) {
        if (before.evidenceDigest !== digest(before.evidence)) throw new Error("Invalid incoming evidence digest");
        after.evidenceDigest = digest(after.evidence);
      }
    }
    const line = JSON.stringify(record);
    if (!isDeepStrictEqual(record, JSON.parse(line))) throw new Error("Journal input is not losslessly representable as JSON");
    this.admitInput(line);
    this.underLock(() => {
      const records = this.readRows();
      records.push(record);
      checkSequence(records, this.repository, record);
      this.flush(record, line + "\n");
    });
  }

  /** Promote only the exact durable receipt under the same run lock as revocation and publication. */
  async publish(receipt: CommitReceipt): Promise<PublishOutcome> {
    const repository = this.repository;
    if (!repository) return { published: false, reason: "A trusted repository is required" };
    try {
      return this.underLock(() => {
        const rows = this.readRows();
        const expected = { ...receipt, kind: "receipt", format: "afw-journal/phase-1" };
        if (!rows.some(row => isDeepStrictEqual(row, expected))) throw new Error("Passing receipt is absent");
        const { runId, opId, attemptId, branch, candidateId } = receipt;
        const publication = { runId, opId, attemptId, branch, candidateId };
        const row = validated({ kind: "publication", format: "afw-journal/phase-1", ...publication });
        if (rows.some(record => isDeepStrictEqual(record, row))) {
          checkSequence(rows, repository);
        } else {
          rows.push(row);
          const applied = assignedRefTip(repository, branch) === candidateId;
          checkSequence(rows, repository, row, !applied);
          const line = this.admitInput(JSON.stringify(row));
          if (!applied) {
            const dispatch = rows.find(record => record.kind === "dispatch" && "attemptId" in record && record.attemptId === attemptId);
            if (!dispatch || !("deadlineAt" in dispatch) || Date.now() >= dispatch.deadlineAt) throw new Error("Publication deadline expired");
            promoteCandidate(repository, receipt);
          }
          this.flush(row, line + "\n");
        }
        return { published: true, publication };
      });
    } catch (error) {
      return { published: false, reason: error instanceof Error ? error.message : "Could not publish the verified candidate" };
    }
  }

  /** Take over a writer using the repository-validated prefix under the original run lock.
   * A tool-rung success also requires its accepted submission receipt from trusted storage. */
  async recoverWrittenEffect(binding: AttemptBinding): Promise<EffectRecovery> {
    const repository = this.repository;
    if (!repository) return { action: "block", reason: "A trusted repository is required" };
    return this.withOwner(async owned => {
      const rows = owned.readAll();
      const refTip = (branch: string) => assignedRefTip(repository, branch);
      let decision = recoverWrittenEffect(rows, binding, { refTip });
      if (decision.action === "block" || decision.action === "verify") return decision;
      const mine = (row: JournalRecord) => "attemptId" in row && row.attemptId === binding.attemptId;
      const dispatch = rows.find(row => mine(row) && row.kind === "dispatch");
      const candidate = rows.find(row => mine(row) && row.kind === "candidate");
      if (dispatch?.kind !== "dispatch" || !("format" in dispatch) || candidate?.kind !== "candidate") {
        return { action: "block", reason: "Missing writer checkpoint" };
      }
      const settled = rows.some(row => mine(row) && row.kind === "settle");
      const toolReceipt = candidate.payload.resultToolReceipt;
      if (!settled && dispatch.outputSource === "result-tool" && (toolReceipt?.attemptId !== binding.attemptId ||
          toolReceipt.outputDigest !== candidate.payload.digest.slice(8))) {
        return { action: "block", reason: "Missing accepted submission receipt" };
      }
      if (decision.action !== "done") {
        const published = await owned.publish(decision.receipt);
        if (!published.published) return { action: "block", reason: published.reason };
        decision = recoverWrittenEffect(owned.readAll(), binding, { refTip });
        if (decision.action !== "done") return decision;
      }
      const ids = { format: "afw-journal/phase-1", runId: binding.runId, opId: binding.opId, attemptId: binding.attemptId };
      if (!rows.some(row => mine(row) && row.kind === "reconcile" && row.resolution === "done")) {
        owned.append({ ...ids, kind: "reconcile", resolution: "done", receipt: decision.receipt,
          publication: decision.publication, ...(decision.backendHandle ? { backendHandle: decision.backendHandle } : {}) });
      }
      if (!settled) {
        owned.append({ ...ids, kind: "settle", outputSource: dispatch.outputSource, value: candidate.payload.value,
          sideEffect: "written", commit: decision.publication.candidateId, branch: decision.publication.branch,
          usage: {}, settlementOrder: rows.filter(row => row.kind === "settle").length,
          ...(dispatch.outputSource === "result-tool" ? { resultToolReceipt: toolReceipt } : {}) });
      }
      return decision;
    });
  }

  private flush(record: JournalRecord, line: string): void {
    if (
      this.holdAtSettleFlush !== undefined &&
      this.settleFlushes >= this.holdAtSettleFlush
    ) {
      // Signal (the origin writes its marker), then HOLD the process LIVE at the
      // durable fault point: block without unwinding, so the supervisor never writes
      // an interrupted report and an external force-kill catches a still-live process
      // mid-flight. In a unit test, `onHold` may throw to assert the hold point was
      // reached deterministically instead of blocking forever.
      if (this.onHold) this.onHold();
      // eslint-disable-next-line no-constant-condition
      for (;;) {
        /* hold live until the parent force-terminates this process */
      }
    }
    if (
      this.faultAfterSettleFlush !== undefined &&
      this.settleFlushes >= this.faultAfterSettleFlush
    ) {
      throw new InjectedFault(
        `injected fault after ${this.settleFlushes} settle flush(es), before writing a ${record.kind} record`,
      );
    }
    this.admitInput(line);
    const created = !existsSync(this.path);
    const fd = openSync(this.path, "a");
    try {
      const bytes = Buffer.from(line);
      let offset = 0;
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (created && process.platform !== "win32") {
      const dir = openSync(dirname(this.path), "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    }
    if (record.kind === "settle") {
      this.settleFlushes += 1;
    }
  }

  private readRows(): JournalRecord[] {
    if (!existsSync(this.path)) return [];
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(this.path));
    if (text === "") return [];
    if (!text.endsWith("\n")) throw new Error("The final journal record was not durably framed");
    return text.slice(0, -1).split("\n").map(line => validated(JSON.parse(line)));
  }

  /** Validate each row, its run format and any durable effect bindings before delivery. */
  readAll(): JournalRecord[] {
    const records = this.readRows();
    if (records[0] && "format" in records[0]) {
      return this.underLock(() => {
        const locked = this.readRows();
        checkSequence(locked, this.repository);
        return locked;
      });
    }
    checkSequence(records);
    return records;
  }
}

/** Narrow a record list to one kind. */
export function recordsOfKind<K extends JournalRecord["kind"]>(
  records: readonly JournalRecord[],
  kind: K,
): Extract<JournalRecord, { kind: K }>[] {
  return records.filter((r) => r.kind === kind) as Extract<
    JournalRecord,
    { kind: K }
  >[];
}
