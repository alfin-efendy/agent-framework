// Each run starts with one format-selecting header. The owner checks later rows
// against the same run, flushes each accepted line and rechecks the whole prefix
// before exposing it to replay. Settlement becomes durable at the settle fsync.
// An append reuses the state folded from the exact bytes the instance last verified
// on disk; a prefix that differs in any byte is checked again from its first byte.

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
import { checkSequence, checkShape, openSequence, type SequenceState } from "./sequence.ts";
import { dispatchInputDigest } from "./input-digest.ts";

function validated(row: unknown): JournalRecord {
  const result = validate("journal", row);
  if (!result.ok) throw new Error("Invalid journal record: " + formatErrors(result.errors));
  return row as JournalRecord;
}

/** Parse the framed rows that begin at `offset`: 0, or just past a row's newline. */
function parseRows(bytes: Uint8Array, offset = 0): JournalRecord[] {
  if (bytes.length === offset) return [];
  // A byte-order mark is skipped only at the start of the file; later it is row content.
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: offset > 0 }).decode(bytes.subarray(offset));
  if (text === "") return [];
  if (!text.endsWith("\n")) throw new Error("The final journal record was not durably framed");
  return text.slice(0, -1).split("\n").map(line => validated(JSON.parse(line)));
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
  /** The length of the bytes this instance last verified on disk and the state they fold to. */
  private verified: { readonly length: number; readonly state: SequenceState } | undefined;
  /** Its first `verified.length` bytes are that verified prefix. */
  private store = Buffer.alloc(0);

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
    const { record, line, row } = this.prepare(input);
    this.underLock(() => {
      const durable = this.readDurable();
      const { state, kept } = this.checkAppend(durable, row);
      this.flush(record, line + "\n");
      this.remember(durable, kept, Buffer.from(line + "\n"), state);
    });
  }

  /**
   * Validate and durably append several records as ONE checked, fsync'd write, in order.
   * Each row is checked exactly as a sequence of single appends would check it (against
   * the durable prefix and every earlier row of the batch); the first refused row refuses
   * the whole batch and writes nothing. For bulk evidence (a large group's member
   * outcomes) whose rows would otherwise cost one locked re-read and fsync each.
   */
  appendAll(inputs: readonly unknown[]): void {
    if (inputs.length === 0) return;
    const prepared = inputs.map((input) => this.prepare(input));
    if (prepared.some(({ record }) => record.kind === "run-open" || record.kind === "settle")) {
      throw new Error("A batch append carries neither a run header nor a settlement");
    }
    this.underLock(() => {
      const durable = this.readDurable();
      const { state, kept } = this.checkAppend(durable, prepared[0]!.row);
      for (const { row } of prepared.slice(1)) {
        checkShape(state.header, row);
        state.fold(row, true);
        state.close(row);
      }
      const framed = Buffer.from(prepared.map(({ line }) => line + "\n").join(""));
      this.flush(prepared[prepared.length - 1]!.record, framed.toString("utf8"));
      this.remember(durable, kept, framed, state);
    });
  }

  /** Project, validate and frame one input exactly as an append would, without writing it. */
  private prepare(input: unknown): { readonly record: JournalRecord; readonly line: string; readonly row: JournalRecord } {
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
    // The checked row is this exact copy of the line, so no caller-held object enters the kept state.
    const row = JSON.parse(line) as JournalRecord;
    if (!isDeepStrictEqual(record, row)) throw new Error("Journal input is not losslessly representable as JSON");
    this.admitInput(line);
    return { record, line, row };
  }

  /**
   * Check `row` against the bytes now on disk, exactly as a complete check of those bytes
   * plus the row would. Bytes that still begin with the prefix this instance last verified
   * reuse its folded state: only rows another writer added since then and the new row are
   * parsed and folded, and the repository evidence is read again. Any other content (a
   * rewritten, reordered, truncated or torn prefix) is checked from its first byte.
   */
  private checkAppend(durable: Buffer, row: JournalRecord): { state: SequenceState; kept: number } {
    const verified = this.verified;
    // A refused row can leave the state partly folded, so only a completed append keeps one.
    this.verified = undefined;
    if (verified && durable.length >= verified.length &&
        durable.subarray(0, verified.length).equals(this.store.subarray(0, verified.length))) {
      const { state, length } = verified;
      const added = parseRows(durable, length);
      // The same order as a complete check: every row's shape, then the folds in journal order.
      for (const later of [...added, row]) checkShape(state.header, later);
      state.recheck();
      for (const later of added) state.fold(later, false);
      state.fold(row, true);
      state.close(row);
      return { state, kept: length };
    }
    const rows = parseRows(durable);
    rows.push(row);
    return { state: openSequence(rows, this.repository, row)!, kept: 0 };
  }

  /** Keep the bytes now on disk, the checked prefix and the flushed row, as the verified prefix. */
  private remember(durable: Buffer, kept: number, framed: Buffer, state: SequenceState): void {
    const length = durable.length + framed.length;
    if (length > this.store.length) {
      const grown = Buffer.alloc(Math.max(length, 2 * this.store.length));
      this.store.copy(grown, 0, 0, kept);
      this.store = grown;
    }
    durable.copy(this.store, kept, kept);
    framed.copy(this.store, durable.length);
    this.verified = { length, state };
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

  private readDurable(): Buffer {
    return existsSync(this.path) ? readFileSync(this.path) : Buffer.alloc(0);
  }

  private readRows(): JournalRecord[] {
    return parseRows(this.readDurable());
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
