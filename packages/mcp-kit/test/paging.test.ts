import { describe, expect, test } from "bun:test";
import { DEFAULT_MAX_RESULT_BYTES, ResultStore } from "../src/paging.ts";

/** The UTF-8 byte size of the complete response actually sent to the caller. */
function responseBytes(result: unknown): number {
  return Buffer.byteLength(JSON.stringify(result), "utf8");
}

describe("summary-first results under a size budget", () => {
  test("a small result is returned inline, untruncated, with a resolvable handle", () => {
    const store = new ResultStore();
    const items = [1, 2, 3];
    const result = store.summarize(items);
    expect(result.truncated).toBe(false);
    expect(result.returned).toBe(3);
    expect(result.items).toEqual(items);
    expect(store.has(result.handle)).toBe(true);
    // The whole response (summary + handle + metadata + items) fits the budget.
    expect(responseBytes(result)).toBeLessThanOrEqual(DEFAULT_MAX_RESULT_BYTES);
  });

  test("the budget covers the whole response, not the inline items alone", () => {
    const maxBytes = 320;
    const store = new ResultStore({ maxBytes, pageSize: 10 });
    const items = Array.from({ length: 500 }, (_, i) => ({ i, pad: "xxxxxxxxxx" }));
    const result = store.summarize(items);

    // Serialize the returned object independently rather than trusting a
    // self-reported size: the complete response never exceeds the budget.
    expect(responseBytes(result)).toBeLessThanOrEqual(maxBytes);
    // The summary and handle are inside the same budget as the items.
    expect(result.summary.length).toBeGreaterThan(0);
    expect(result.truncated).toBe(true);
    expect(result.total).toBe(500);
    expect(result.returned).toBeLessThan(500);
    expect(result.summary).toContain(result.handle);
  });

  test("a budget too small to hold the minimum response is rejected", () => {
    const store = new ResultStore({ maxBytes: 8 });
    // Even an empty inline slice needs the summary, handle and metadata, which
    // cannot fit in 8 bytes: summarize refuses rather than overrunning silently.
    expect(() => store.summarize([{ a: 1 }])).toThrow(/too small/);
    // A refused summary leaves nothing in the store.
    expect(store.size).toBe(0);
  });

  test("the full result is recoverable page by page through the handle", () => {
    const store = new ResultStore({ maxBytes: 320, pageSize: 100 });
    const items = Array.from({ length: 250 }, (_, i) => i);
    const result = store.summarize(items);

    const collected: unknown[] = [];
    let offset: number | null = 0;
    let guard = 0;
    while (offset !== null && guard < 100) {
      const page = store.page(result.handle, { offset, limit: 100 });
      collected.push(...page.items);
      expect(page.total).toBe(250);
      offset = page.nextOffset;
      guard += 1;
    }
    expect(collected).toEqual(items);
  });

  test("paging an unknown handle throws", () => {
    const store = new ResultStore();
    expect(() => store.page("nope")).toThrow(/unknown result handle/);
  });

  test("a single item larger than the budget returns an empty inline slice", () => {
    // The budget holds the response envelope but not the one oversized item.
    const store = new ResultStore({ maxBytes: 320 });
    const items = [{ huge: "x".repeat(1000) }];
    const result = store.summarize(items);
    expect(result.returned).toBe(0);
    expect(result.truncated).toBe(true);
    expect(responseBytes(result)).toBeLessThanOrEqual(320);
    // Still fully recoverable via the handle.
    const page = store.page(result.handle, { offset: 0, limit: 10 });
    expect(page.items).toEqual(items);
  });
});

describe("a handle returns exactly the result that was summarized", () => {
  test("mutating an original item after summarizing does not change the stored result", () => {
    const store = new ResultStore();
    const items = [{ v: "original" }, { v: "second" }];
    const result = store.summarize(items);

    // Mutate the caller's own object after the fact.
    items[0]!.v = "tampered";

    const page = store.page(result.handle, { offset: 0, limit: 10 });
    expect(page.items).toEqual([{ v: "original" }, { v: "second" }]);
    // The inline items are an isolated snapshot too.
    expect(result.items).toEqual([{ v: "original" }, { v: "second" }]);
  });

  test("mutating a returned page cannot change a later page of the same result", () => {
    const store = new ResultStore({ pageSize: 10 });
    const items = [{ v: 1 }, { v: 2 }, { v: 3 }];
    const result = store.summarize(items);

    const first = store.page(result.handle, { offset: 0, limit: 10 });
    (first.items[0] as { v: number }).v = 999;

    const second = store.page(result.handle, { offset: 0, limit: 10 });
    expect(second.items).toEqual([{ v: 1 }, { v: 2 }, { v: 3 }]);
  });

  test("a result whose value cannot be serialized leaves the store unchanged", () => {
    const store = new ResultStore();
    // A BigInt cannot be represented as JSON: the snapshot throws before any
    // handle is published, so store.size must not grow.
    expect(() => store.summarize([{ n: 10n }])).toThrow();
    expect(store.size).toBe(0);
  });
});
