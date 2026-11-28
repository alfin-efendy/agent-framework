// Summary-first results under a size budget, with a full-result handle and
// paging (spec section 6, "Summary-first + paging").
//
// A tool that can produce a large result does not dump it into the model's
// context. It returns a summary plus whatever prefix fits inside a declared byte
// budget, and a handle through which the full result is fetched a page at a time.
// The budget is enforced here against the *complete* initial response — the
// summary, the handle, the metadata and the inline prefix, serialized together —
// so the object actually sent to the caller never exceeds the declared budget. A
// budget too small to hold even the minimum response (zero inline items plus the
// handle) is rejected, and a test pins that invariant by serializing the returned
// object independently.
//
// The store owns an isolated JSON snapshot of every result: it is taken (by
// serializing) *before* the handle is published, so a serialization failure
// leaves no dangling handle, and neither the caller's original items nor a
// returned page can mutate what a later page read observes.

import { randomUUID } from "node:crypto";

/** The default maximum byte size of an inline (summary-first) result slice. */
export const DEFAULT_MAX_RESULT_BYTES = 8 * 1024;

/** The default page size used when a caller does not specify one. */
export const DEFAULT_PAGE_SIZE = 50;

/** A summary-first result: a short summary, an inline prefix, and a handle. */
export interface SummaryResult {
  /** A one-line human-readable summary of the full result. */
  readonly summary: string;
  /** The handle through which the full result is paged. */
  readonly handle: string;
  /** The total number of items in the full result. */
  readonly total: number;
  /** The number of items returned inline. */
  readonly returned: number;
  /** True when the inline slice omits items that the full result holds. */
  readonly truncated: boolean;
  /** The inline prefix of items, serialized within the byte budget. */
  readonly items: readonly unknown[];
  /** The byte size of the serialized inline items (not the whole response). */
  readonly byteSize: number;
}

/** One page of a stored full result. */
export interface Page {
  /** The items on this page. */
  readonly items: readonly unknown[];
  /** The offset of the first item on this page. */
  readonly offset: number;
  /** The maximum number of items requested for this page. */
  readonly limit: number;
  /** The total number of items in the full result. */
  readonly total: number;
  /** The offset to request next, or `null` when this page is the last. */
  readonly nextOffset: number | null;
}

/** Options for a `ResultStore`. */
export interface ResultStoreOptions {
  /** The inline byte budget; defaults to `DEFAULT_MAX_RESULT_BYTES`. */
  readonly maxBytes?: number;
  /** The default page size; defaults to `DEFAULT_PAGE_SIZE`. */
  readonly pageSize?: number;
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * Take an isolated JSON snapshot of `value`. This both deep-copies the data (so
 * the caller's own references can never reach into the store, and a returned
 * slice can never mutate the stored result) and *proves* the value serializes:
 * it throws, before any handle is published, on data JSON cannot represent (a
 * `BigInt`, a circular reference, …).
 */
function jsonSnapshot<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Holds full results and serves them summary-first with paging. One store is
 * owned by a server for the lifetime it wants handles to stay resolvable;
 * handles are opaque and unforgeable (a random UUID).
 */
export class ResultStore {
  readonly maxBytes: number;
  readonly pageSize: number;
  private readonly results = new Map<string, readonly unknown[]>();

  constructor(options: ResultStoreOptions = {}) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_RESULT_BYTES;
    this.pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    if (this.maxBytes <= 0) throw new Error("maxBytes must be positive");
    if (this.pageSize <= 0) throw new Error("pageSize must be positive");
  }

  /** Number of stored results currently resolvable by handle. */
  get size(): number {
    return this.results.size;
  }

  /** True when `handle` resolves to a stored result. */
  has(handle: string): boolean {
    return this.results.has(handle);
  }

  /**
   * Store `items` as a full result and produce a summary-first view: the
   * longest prefix of items whose *complete response* (summary, handle, metadata
   * and inline prefix) serializes within the byte budget, plus a handle for
   * paging the rest. `summary` overrides the generated one-line summary.
   *
   * The budget covers the whole response actually sent to the caller, not the
   * inline slice alone. A budget too small to hold even the minimum response
   * (zero inline items plus the handle and summary) is rejected. The isolated
   * JSON snapshot is taken before the handle is published, so a value that JSON
   * cannot serialize throws without leaving a dangling handle in the store.
   */
  summarize(items: readonly unknown[], options: { summary?: string } = {}): SummaryResult {
    // Snapshot first: this proves serialization and deep-copies the data before
    // any handle exists. On failure nothing is stored and no handle leaks.
    const snapshot = jsonSnapshot([...items]);
    const total = snapshot.length;
    const handle = randomUUID();

    const summaryFor = (returned: number): string => {
      if (options.summary !== undefined) return options.summary;
      return returned < total
        ? `${total} item(s); showing ${returned}. Page the rest via handle ${handle}.`
        : `${total} item(s); all shown.`;
    };

    // Build the full response for a given inline count. During the search the
    // inline prefix shares the snapshot's elements (read-only); the response that
    // is returned gets an independent deep copy so the caller cannot reach back
    // into the store.
    const buildResponse = (returned: number, clone: boolean): SummaryResult => {
      const prefix = snapshot.slice(0, returned);
      const inline = clone ? jsonSnapshot(prefix) : prefix;
      return {
        summary: summaryFor(returned),
        handle,
        total,
        returned,
        truncated: returned < total,
        items: inline,
        byteSize: byteLength(inline),
      };
    };
    const responseBytes = (returned: number): number => byteLength(buildResponse(returned, false));

    // The minimum response (no inline items) must itself fit the budget.
    const minBytes = responseBytes(0);
    if (minBytes > this.maxBytes) {
      throw new Error(
        `maxBytes=${this.maxBytes} is too small to hold the minimum summary response ` +
          `(the summary, handle and metadata alone serialize to ${minBytes} bytes)`,
      );
    }

    // Grow the inline prefix one item at a time while the whole response fits.
    let returned = 0;
    while (returned < total && responseBytes(returned + 1) <= this.maxBytes) {
      returned += 1;
    }

    const result = buildResponse(returned, true);
    // Publish the handle only now that the response is fully built.
    this.results.set(handle, snapshot);
    return result;
  }

  /**
   * Fetch one page of a stored full result. Unlike the inline slice, a page is
   * bounded by item count (not bytes): it is an explicit fetch the caller asked
   * for. Throws for an unknown handle.
   */
  page(handle: string, options: { offset?: number; limit?: number } = {}): Page {
    const items = this.results.get(handle);
    if (items === undefined) {
      throw new Error(`unknown result handle "${handle}"`);
    }
    const offset = Math.max(0, options.offset ?? 0);
    const limit = Math.max(1, options.limit ?? this.pageSize);
    // Hand the reader an independent copy so mutating a page cannot change the
    // stored snapshot (and so a later page read of the same result is stable).
    const slice = jsonSnapshot(items.slice(offset, offset + limit));
    const end = offset + slice.length;
    return {
      items: slice,
      offset,
      limit,
      total: items.length,
      nextOffset: end < items.length ? end : null,
    };
  }

  /** Drop a stored result, freeing its handle. */
  delete(handle: string): boolean {
    return this.results.delete(handle);
  }
}
