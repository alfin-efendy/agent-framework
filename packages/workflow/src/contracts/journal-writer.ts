import type { JournalRecord } from "@afw/schemas";
export type { GroupOutcome } from "@afw/schemas";

/** Every delivered row has passed the same public wire contract used on append. */
export type JournalEntry = JournalRecord;

/** Validate the supplied record against the persisted run and fsync before returning. */
export interface JournalWriter {
  append(record: unknown): void;
}

/** Readers throw on malformed data, mixed formats or inconsistent durable evidence. */
export interface JournalReader {
  readAll(): readonly JournalEntry[];
}
