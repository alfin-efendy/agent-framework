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
import { validate, formatErrors } from "@afw/schemas";
import type { JournalRecord } from "@afw/schemas";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { JournalReader, JournalWriter } from "../contracts/journal-writer.ts";
import type { CommitReceipt, CommitService, PublishOutcome } from "../contracts/commit-service.ts";
import { promoteCandidate } from "./verified-object.ts";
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
  readonly path: string;
  private settleFlushes = 0;
  private faultAfterSettleFlush: number | undefined;
  private holdAtSettleFlush: number | undefined;
  private onHold: (() => void) | undefined;

  constructor(path: string, private readonly repository?: string, private readonly lockOwner?: () => void) {
    this.path = path;
  }

  /** The original replay engine cannot authorize tagged effects or interpret new call identities. */
  static validateLegacyReplay(rows: readonly unknown[]): void {
    const records = rows.map(validated);
    if (records.some(row => "format" in row)) throw new Error("Tagged journals require Phase 1 replay");
    checkSequence(records);
  }

  private underLock<T>(work: () => T): T {
    const dir = dirname(this.path);
    if (ownsRunLock(this.lockOwner, dir)) return work();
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
    const line = JSON.stringify(input);
    const parsed: unknown = JSON.parse(line);
    if (!isDeepStrictEqual(input, parsed)) throw new Error("Journal input is not losslessly representable as JSON");
    const record = validated(parsed);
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
          checkSequence(rows, repository, row, true);
          const dispatch = rows.find(record => record.kind === "dispatch" && "attemptId" in record && record.attemptId === attemptId);
          if (!dispatch || !("deadlineAt" in dispatch) || Date.now() >= dispatch.deadlineAt) throw new Error("Publication deadline expired");
          promoteCandidate(repository, receipt);
          this.flush(row, JSON.stringify(row) + "\n");
        }
        return { published: true, publication };
      });
    } catch (error) {
      return { published: false, reason: error instanceof Error ? error.message : "Could not publish the verified candidate" };
    }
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
