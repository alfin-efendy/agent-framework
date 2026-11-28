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

  /** Validate and durably append one record, fsync'ing before returning. */
  appendSync(record: JournalRecord): void {
    const result = validate("journal", record);
    if (!result.ok) {
      throw new Error(
        `refusing to journal an invalid ${record.kind} record: ${formatErrors(result.errors)}`,
      );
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
