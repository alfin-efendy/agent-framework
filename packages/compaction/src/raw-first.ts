// @afw/compaction — the raw-first compaction contract (spec 13.2).
//
// Boundary compaction is applied only at boundaries the runtime owns: the tool
// results it relays and the transcripts it stores. The contract is raw-first:
//
//   - exact admitted-raw capture, durable storage and handle creation happen in
//     ONE operation, before any lossy projection is published;
//   - the raw is the credential-free admitted bytes (spec 13.1);
//   - a projection falls back to the raw when a transform fails or is not smaller,
//     and never emits more than the raw;
//   - failures and exit codes are kept in full (house style);
//   - the capability-bound handle retrieves the complete recoverable original, and
//     the compacted form is summary-first with that handle.
//
// The receiver binds SQLite-backed storage (or the in-memory test store) through
// bindCompactionStore. Inputs are already credential-free admitted bytes — redaction happens
// at the boundary in `redactor.ts` before capture (see `captureAdmitted`).

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import type { RawBytes, RawHandle, CaptureBinding, ReadAuthority, RunCapability } from "./types.ts";
import type { Redactor, RedactionOutcome } from "./redactor.ts";

/**
 * The atomic raw-first capture (spec 13.2): the admitted raw bytes together with
 * the capability-bound handle to their durable, complete recoverable original.
 * Produced before any projection is published. The raw retains the input in full,
 * including any failure output and exit code.
 */
export interface Capture {
  readonly producer: CaptureBinding;
  /** Capability-bound handle to the complete recoverable original. */
  readonly handle: RawHandle;
  /** The admitted (credential-free) raw bytes, retained in full. */
  readonly raw: RawBytes;
}

/**
 * A summary-first projection of a captured raw (spec 13.2). It is never larger
 * than the raw, and it always carries the handle back to the complete original.
 * When no smaller form is produced the projection falls back to the raw.
 */
export interface Projection {
  /** The summary-first projected bytes. Invariant: `bytes.byteLength <= raw.byteLength`. */
  readonly bytes: RawBytes;
  /** The capability-bound handle to the complete recoverable original. */
  readonly handle: RawHandle;
  /** True when a smaller transform was produced; false when it fell back to raw. */
  readonly compacted: boolean;
  /** The result's exit code, preserved in full when the capture carried one. */
  readonly exitCode?: number;
}

/**
 * A pure summary-first transform over admitted raw bytes. It may shrink the raw;
 * the store guarantees the raw-first invariants around it (fall back to raw when a
 * transform throws or is not smaller; never emit more than the raw).
 */
export type Projector = (raw: RawBytes) => RawBytes;

/** Per-call compaction options (spec 13.2). */
export interface CompactOptions {
  /** A custom summary-first projector for this call; default elides the middle. */
  readonly projector?: Projector;
  /**
   * Keep the raw in full regardless of size (house style: failures and their
   * output are never compacted). Set for a failed result.
   */
  readonly keepInFull?: boolean;
  /** The result's exit code, preserved verbatim into the projection. */
  readonly exitCode?: number;
}

/**
 * The raw-first compaction store (spec 13.2). Pure interface; the concrete store
 * is bound at the authenticated receiver. Inputs are already credential-free
 * admitted bytes (redaction happens at the boundary in `redactor.ts` before
 * capture).
 */
export interface CompactionStore {
  /**
   * Atomically capture the admitted raw, store it durably and create its
   * capability-bound handle — all in one operation, before any projection is
   * published (spec 13.2). `raw` must already be credential-free (spec 13.1).
   */
  capture(raw: RawBytes): Capture;

  /**
   * Produce the summary-first projection of a capture. Falls back to the raw when
   * a transform fails or is not smaller; never emits more than the raw (spec 13.2).
   */
  compact(capture: Capture, options?: CompactOptions): Projection;

  /**
   * Retrieve the complete recoverable original for a handle, bound to the run
   * capability (spec 13.1/13.2). A lookup without the run capability is refused.
   */
  open(handle: RawHandle): RawBytes;
}

/** Trusted storage adapter. A handle permanently identifies a single producing binding. */
export interface CaptureStorage extends Omit<CompactionStore, "capture"> {
  capture(raw: RawBytes, producer: CaptureBinding): Capture;
  producer(handle: RawHandle): CaptureBinding | undefined;
}

/** One observable storage operation, in order, for the durability/ordering proof. */
export interface StorageEvent {
  readonly seq: number;
  readonly op: "store" | "open" | "compact";
  readonly handle: string;
}

/** How the reference in-memory storage is configured. */
export interface CaptureStorageOptions {
  /** Default summary-first projector (overridable per `compact` call). */
  readonly projector?: Projector;
  /** Handle minting; default is a monotonic `raw-<n>`. */
  readonly newHandle?: () => string;
  /** An append-only operation log; capture records `store` before any projection. */
  readonly events?: StorageEvent[];
}

const DEFAULT_HEAD = 512;
const DEFAULT_TAIL = 256;
const projectorEncoder = new TextEncoder();

/** Default summary-first projector: keep the head and tail, elide the middle. */
function defaultProjector(raw: RawBytes): RawBytes {
  const marker = projectorEncoder.encode(`\n...[${raw.byteLength} bytes elided; full output via handle]...\n`);
  if (raw.byteLength <= DEFAULT_HEAD + DEFAULT_TAIL + marker.byteLength) return raw;
  const head = raw.subarray(0, DEFAULT_HEAD);
  const tail = raw.subarray(raw.byteLength - DEFAULT_TAIL);
  const out = new Uint8Array(head.byteLength + marker.byteLength + tail.byteLength);
  out.set(head, 0);
  out.set(marker, head.byteLength);
  out.set(tail, head.byteLength + marker.byteLength);
  return out;
}

function buildProjection(bytes: RawBytes, handle: RawHandle, compacted: boolean, exitCode?: number): Projection {
  return exitCode === undefined ? { bytes, handle, compacted } : { bytes, handle, compacted, exitCode };
}

/**
 * Apply the raw-first invariants around a projector (spec 13.2): a failed result
 * keeps the raw in full; a transform that throws or is not smaller falls back to
 * the raw; the projection is never larger than the raw and always carries both the
 * handle and the preserved exit code.
 */
function projectCapture(capture: Capture, fallbackProjector: Projector, options: CompactOptions = {}): Projection {
  const raw = capture.raw;
  const exitCode = options.exitCode;
  if (options.keepInFull || (exitCode !== undefined && exitCode !== 0)) return buildProjection(raw, capture.handle, false, exitCode);

  const projector = options.projector ?? fallbackProjector;
  let candidate: RawBytes;
  try {
    candidate = new Uint8Array(projector(new Uint8Array(raw)));
  } catch {
    candidate = raw; // transform failed -> fall back to the raw
  }
  if (candidate.byteLength >= raw.byteLength) {
    // not smaller (or larger) -> keep the raw; never emit more than the raw
    return buildProjection(raw, capture.handle, false, exitCode);
  }
  return buildProjection(candidate, capture.handle, true, exitCode);
}

/**
 * The reference raw-first storage (spec 13.2), offline and deterministic. Capture
 * stores a stable copy and mints the handle in one operation and records a `store`
 * event before any projection can be published; the real on-disk store wires in at
 * composition (W4-INT). The trusted storage layer does not itself gate reads — the
 * run-capability check lives at the receiver in {@link bindCompactionStore}.
 */
export function createInMemoryCaptureStorage(options: CaptureStorageOptions = {}): CaptureStorage {
  const store = new Map<string, { raw: RawBytes; producer: CaptureBinding }>();
  const fallbackProjector = options.projector ?? defaultProjector;
  const events = options.events;
  let seq = 0;
  let counter = 0;
  const newHandle = options.newHandle ?? (() => `raw-${(counter += 1)}`);

  function record(op: StorageEvent["op"], handle: string): void {
    if (events) events.push({ seq: (seq += 1), op, handle });
  }

  return {
    capture(raw: RawBytes, producer: CaptureBinding): Capture {
      // One operation: durable store + handle creation, before any projection.
      const stored = new Uint8Array(raw);
      const handle: RawHandle = { handle: newHandle() };
      if (store.has(handle.handle)) throw new Error("raw handle collision");
      store.set(handle.handle, { raw: stored, producer: structuredClone(producer) });
      record("store", handle.handle);
      return { producer: structuredClone(producer), handle, raw: new Uint8Array(stored) };
    },
    open(handle: RawHandle): RawBytes {
      const entry = store.get(handle.handle);
      if (!entry) throw new Error("raw handle not found");
      record("open", handle.handle);
      return entry.raw.slice();
    },
    producer(handle: RawHandle): CaptureBinding | undefined {
      const entry = store.get(handle.handle);
      return entry ? structuredClone(entry.producer) : undefined;
    },
    compact(capture: Capture, compactOptions?: CompactOptions): Projection {
      record("compact", capture.handle.handle);
      return projectCapture({ ...capture, raw: this.open(capture.handle) }, fallbackProjector, compactOptions);
    },
  };
}

/** Store bytes, provenance and handle in one durable insert before publication. */
export function createDurableCaptureStorage(runDirectory: string, options: CaptureStorageOptions = {}): CaptureStorage & { close(): void } {
  const directory = realpathSync(runDirectory);
  const suffix = relative(resolveWorkRoot().workRoot, directory);
  if (!suffix || isAbsolute(suffix) || suffix === ".." || suffix.startsWith(".." + sep)) throw new Error("invalid capture directory");
  const file = join(directory, "captures.sqlite");
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("redirected capture database");
  const db = new Database(file, { create: true });
  db.exec("PRAGMA synchronous=FULL");
  db.exec("CREATE TABLE IF NOT EXISTS captures (handle TEXT PRIMARY KEY, raw BLOB NOT NULL, producer TEXT NOT NULL)");
  const insert = db.prepare("INSERT INTO captures(handle, raw, producer) VALUES (?, ?, ?)");
  const read = db.prepare<{ raw: Uint8Array }, [string]>("SELECT raw FROM captures WHERE handle=?");
  const origin = db.prepare<{ producer: string }, [string]>("SELECT producer FROM captures WHERE handle=?");
  return {
    capture(raw, producer) {
      const handle = { handle: options.newHandle?.() ?? randomUUID() };
      const copy = new Uint8Array(raw);
      insert.run(handle.handle, copy, JSON.stringify(producer));
      return { handle, raw: copy, producer: structuredClone(producer) };
    },
    open(handle) {
      const result = read.get(handle.handle);
      if (!result) throw new Error("raw handle not found");
      return new Uint8Array(result.raw);
    },
    producer(handle) {
      const row = origin.get(handle.handle);
      return row ? JSON.parse(row.producer) as CaptureBinding : undefined;
    },
    compact(capture, compactOptions) {
      return projectCapture({ ...capture, raw: this.open(capture.handle) }, options.projector ?? defaultProjector, compactOptions);
    },
    close() { db.close(); },
  };
}

/**
 * Bind at the authenticated receiver, before handing a store to a write or read
 * site. Every lookup re-checks the current read authority against the capture's
 * durable provenance (spec 13.1: "Every handle lookup is bound to the run
 * capability"), so a narrowed grant refuses a handle a broad grant could read.
 */
export function bindCompactionStore(
  storage: CaptureStorage, producer: CaptureBinding, capability: RunCapability, authority: ReadAuthority,
): CompactionStore {
  const origin = structuredClone(producer);
  function authorize(handle: RawHandle): CaptureBinding {
    const stored = storage.producer(handle);
    if (!stored || stored.runId !== origin.runId || !authority.allowsRead(capability, stored)) {
      throw new Error("raw handle access denied");
    }
    return stored;
  }
  return {
    capture(raw) {
      return storage.capture(raw, structuredClone(origin));
    },
    compact(capture, options) {
      const stored = authorize(capture.handle);
      return storage.compact({ producer: stored, handle: capture.handle, raw: storage.open(capture.handle) }, options);
    },
    open(handle) {
      authorize(handle);
      return storage.open(handle);
    },
  };
}

/**
 * The raw-capture boundary (spec 13.1 + 13.2): redact the raw stream to its
 * credential-free admitted bytes, then capture them. Capture happens only on a
 * safe admission, so a credential never reaches storage. On a projection failure
 * the outcome is a typed error or, where authorized, an opaque reference — never
 * the raw secret.
 */
export function captureAdmitted(store: CompactionStore, redactor: Redactor, raw: RawBytes): RedactionOutcome<Capture> {
  const admission = redactor.project(raw, "raw-capture");
  if (admission.kind === "admitted") return { kind: "admitted", value: store.capture(admission.value) };
  if (admission.kind === "reference") return { kind: "reference", handle: admission.handle };
  return { kind: "error", error: admission.error };
}
