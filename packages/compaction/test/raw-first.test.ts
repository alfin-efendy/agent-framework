// Raw-first compaction contract tests for @afw/compaction (spec 13.2).
//
// Asserts the raw-first invariants:
//   - exact admitted-raw capture + durable storage + handle creation happen in one
//     operation, BEFORE any projection is published;
//   - a projection falls back to the raw when a transform throws or is not smaller;
//   - a projection is never larger than the raw;
//   - failures and exit codes are kept in full (house style);
//   - the capability-bound handle retrieves the complete recoverable original, and a
//     broad vs a narrowed read of the same handle differ by the read authority.

import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { createDurableCaptureStorage, createInMemoryCaptureStorage, bindCompactionStore } from "../src/index.ts";
import type {
  CaptureBinding, RunCapability, RawBytes, StorageEvent, Projector,
} from "../src/index.ts";

const producer: CaptureBinding = {
  runId: "run-1",
  grant: { level: "workspace-write", network: "off", tools: { allow: ["read"], deny: [] } },
};

function bigRaw(size: number, fill = 65): RawBytes {
  return new Uint8Array(size).fill(fill);
}

describe("raw-first capture (spec 13.2)", () => {
  it("stores the raw and the handle in one operation, before any projection", () => {
    const events: StorageEvent[] = [];
    const storage = createInMemoryCaptureStorage({ events });
    const raw = bigRaw(4096);

    const capture = storage.capture(raw, producer);

    // After capture, the only event is the durable store, and the handle already
    // resolves to the complete recoverable original — no projection has published.
    expect(events.map((e) => e.op)).toEqual(["store"]);
    expect(storage.open(capture.handle)).toEqual(raw);

    const projection = storage.compact(capture);
    // The store event strictly precedes the first compact event.
    const storeSeq = events.find((e) => e.op === "store")!.seq;
    const compactSeq = events.find((e) => e.op === "compact")!.seq;
    expect(storeSeq).toBeLessThan(compactSeq);
    expect(projection.compacted).toBe(true);
    expect(projection.handle).toEqual(capture.handle);
  });

  it("the handle retrieves the complete recoverable original even after compaction", () => {
    const storage = createInMemoryCaptureStorage();
    const raw = bigRaw(8192);
    const capture = storage.capture(raw, producer);
    const projection = storage.compact(capture);
    expect(projection.bytes.byteLength).toBeLessThan(raw.byteLength); // summary-first
    expect(storage.open(capture.handle)).toEqual(raw); // full original still available
  });
});

describe("fallback and the never-larger-than-raw invariant (spec 13.2)", () => {
  it("falls back to the raw when the transform throws", () => {
    const throwingProjector: Projector = () => {
      throw new Error("transform failed");
    };
    const storage = createInMemoryCaptureStorage();
    const raw = bigRaw(4096);
    const capture = storage.capture(raw, producer);
    const projection = storage.compact(capture, { projector: throwingProjector });
    expect(projection.compacted).toBe(false);
    expect(projection.bytes).toEqual(raw);
  });

  it("falls back to the raw when the transform is not smaller", () => {
    const enlargingProjector: Projector = (r) => new Uint8Array(r.byteLength + 10).fill(1);
    const storage = createInMemoryCaptureStorage();
    const raw = bigRaw(4096);
    const capture = storage.capture(raw, producer);
    const projection = storage.compact(capture, { projector: enlargingProjector });
    expect(projection.compacted).toBe(false);
    expect(projection.bytes).toEqual(raw);
    expect(projection.bytes.byteLength).toBeLessThanOrEqual(raw.byteLength);
  });

  it("never emits a projection larger than the raw, for any size", () => {
    const storage = createInMemoryCaptureStorage();
    for (const size of [0, 1, 16, 512, 1024, 4096, 65536]) {
      const raw = bigRaw(size, size % 256);
      const capture = storage.capture(raw, producer);
      const projection = storage.compact(capture);
      expect(projection.bytes.byteLength).toBeLessThanOrEqual(raw.byteLength);
    }
  });

  it("small raws are kept whole (no projection smaller than the raw exists)", () => {
    const storage = createInMemoryCaptureStorage();
    const raw = bigRaw(32);
    const capture = storage.capture(raw, producer);
    const projection = storage.compact(capture);
    expect(projection.compacted).toBe(false);
    expect(projection.bytes).toEqual(raw);
  });
});

describe("failures and exit codes are kept in full (spec 13.2 / house style)", () => {
  it("keeps the raw in full and preserves the exit code for a failed result", () => {
    const storage = createInMemoryCaptureStorage();
    const raw = new TextEncoder().encode(`error: command failed\n${"detail ".repeat(1000)}`);
    const capture = storage.capture(raw, producer);
    const projection = storage.compact(capture, { exitCode: 17 });
    expect(projection.compacted).toBe(false);
    expect(projection.bytes).toEqual(raw); // failure output preserved in full
    expect(storage.compact(capture, { keepInFull: true }).bytes).toEqual(raw);
    expect(projection.exitCode).toBe(17); // exit code preserved
  });

  it("preserves a zero exit code when provided (compaction still allowed)", () => {
    const storage = createInMemoryCaptureStorage();
    const raw = bigRaw(8192);
    const capture = storage.capture(raw, producer);
    const projection = storage.compact(capture, { exitCode: 0 });
    expect(projection.exitCode).toBe(0);
    expect(projection.compacted).toBe(true);
  });
});

describe("a broad vs a narrowed read of the same handle (spec 13.1)", () => {
  it("returns the full original under a broad grant and refuses it under a narrowed grant", () => {
    const capability: RunCapability = { capabilityId: "c" };
    const storage = createInMemoryCaptureStorage();
    let level = "workspace-write";
    const store = bindCompactionStore(storage, producer, capability, {
      allowsRead: (presented, origin) =>
        presented === capability && origin.runId === producer.runId && origin.grant.level === level,
    });
    const raw = bigRaw(4096);
    const capture = store.capture(raw);

    // Broad read: the same handle yields the complete recoverable original.
    expect(store.open(capture.handle)).toEqual(raw);
    expect(store.compact(capture).handle).toEqual(capture.handle);

    // Narrowed read authority: the identical handle is now refused, fail-closed.
    level = "read-only";
    expect(() => store.open(capture.handle)).toThrow("denied");
    expect(() => store.compact(capture)).toThrow("denied");
  });

  it("refuses a handle whose producing run does not match the bound origin", () => {
    const capability: RunCapability = { capabilityId: "c" };
    const storage = createInMemoryCaptureStorage();
    // Capture under a different run, then bind to run-1 and try to read it.
    const otherProducer: CaptureBinding = { ...producer, runId: "run-2" };
    const foreign = storage.capture(bigRaw(16), otherProducer);
    const store = bindCompactionStore(storage, producer, capability, { allowsRead: () => true });
    expect(() => store.open(foreign.handle)).toThrow("denied");
  });
});

it("isolates storage and fallback bytes from callers and a throwing projector", () => {
  const storage = createInMemoryCaptureStorage({ newHandle: () => "one" });
  const input = Buffer.from("ABC");
  const capture = storage.capture(input, producer);
  input[0] = 70;
  capture.raw[1] = 70;
  storage.open(capture.handle)[2] = 70;
  const projection = storage.compact(capture, { projector: raw => { raw.fill(70); throw Error(); } });
  expect(new TextDecoder().decode(projection.bytes)).toBe("ABC");
  expect(() => storage.capture(input, producer)).toThrow();
  expect(new TextDecoder().decode(storage.open(capture.handle))).toBe("ABC");
});

it("reopens capture bytes and provenance before and after the projection is delivered", () => {
  const suites = join(resolveWorkRoot().workRoot, "suites");
  mkdirSync(suites, { recursive: true });
  const dir = mkdtempSync(join(suites, "captures-"));
  const options = { newHandle: () => "immutable" };
  const first = createDurableCaptureStorage(dir, options);
  const captured = first.capture(Buffer.from("first"), producer);
  first.close();
  const resumed = createDurableCaptureStorage(dir, options);
  const projected = resumed.compact(captured, { projector: () => Buffer.from("1") });
  expect(new TextDecoder().decode(projected.bytes)).toBe("1");
  expect(() => resumed.capture(Buffer.from("second"), { ...producer, runId: "other" })).toThrow();
  resumed.close();
  const published = createDurableCaptureStorage(dir);
  expect(published.producer(captured.handle)).toEqual(producer);
  expect(new TextDecoder().decode(published.open(projected.handle))).toBe("first");
  published.close();
});
