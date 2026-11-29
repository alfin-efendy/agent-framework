// The append-only JSONL journal (spec section 9.5).
//
// One record per line at `runs/<id>/journal.jsonl`. Records are `run-open`,
// `dispatch`, `settle` and `reconcile` (plus the Phase 3 `scaffold-*` kinds the
// schema reserves). Every record is validated against `journal.schema.json`
// before it is written, so a malformed record never reaches disk.
//
// **The durable settlement point.** A call is *durably settled* the moment its
// `settle` record is flushed to disk (an `fsync` of the journal). Append order
// alone is not the settlement point: the replay and the crash tests use the
// flushed `settle` record, so "durably settled" is observable and a fault
// injected after that flush is unambiguous. `appendSync` therefore fsyncs the
// file descriptor before returning.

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

/** A fault injected into the journal for the crash tests. */
export class InjectedFault extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InjectedFault";
  }
}

/** An append-only JSONL journal for one run, with durable (fsync'd) appends. */
export class Journal {
  readonly path: string;
  private settleFlushes = 0;
  private faultAfterSettleFlush: number | undefined;
  private holdAtSettleFlush: number | undefined;
  private onHold: (() => void) | undefined;

  constructor(path: string) {
    this.path = path;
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
    const result = validate("journal", record);
    if (!result.ok) {
      throw new Error(
        `refusing to journal an invalid ${record.kind} record: ${formatErrors(result.errors)}`,
      );
    }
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
    const line = `${JSON.stringify(record)}\n`;
    const fd = openSync(this.path, "a");
    try {
      writeSync(fd, line);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (record.kind === "settle") {
      this.settleFlushes += 1;
    }
  }

  /** Read every record in order. A missing journal reads as empty. */
  readAll(): JournalRecord[] {
    if (!existsSync(this.path)) return [];
    const text = readFileSync(this.path, "utf8");
    const records: JournalRecord[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      records.push(JSON.parse(trimmed) as JournalRecord);
    }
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
