// Surface tests for @afw/compaction.
//
// Two properties are asserted:
//   1. the public surface exists — the barrel re-exports the redaction boundary
//      (spec 13.1) and the raw-first contract (spec 13.2) as types, and the
//      concrete factories as values;
//   2. the contract shapes are usable by composing code (discriminated outcomes,
//      typed errors, the documented size invariant).
//
// The type-only imports below are compile-time surface assertions: they are erased
// at runtime, but they force the barrel to actually export each named type.

import { describe, expect, it } from "bun:test";
import {
  createRedactor,
  createInMemoryCaptureStorage,
  captureAdmitted,
  bindCompactionStore,
} from "../src/index.ts";
import type {
  RawBytes,
  RawHandle,
  RunCapability,
  Redactor,
  RedactorConfig,
  RedactionOutcome,
  RedactionError,
  RedactionErrorCode,
  RedactionSink,
  CaptureBinding,
  Capture,
  Projection,
  Projector,
  CompactOptions,
  CompactionStore,
  CaptureStorage,
  CaptureStorageOptions,
  StorageEvent,
} from "../src/index.ts";

describe("@afw/compaction public surface", () => {
  it("exports the redaction-boundary factory (spec 13.1)", () => {
    expect(typeof createRedactor).toBe("function");
    const r = createRedactor({ secrets: [] });
    expect(typeof r.admitArgs).toBe("function");
    expect(typeof r.project).toBe("function");
    expect(typeof r.resolve).toBe("function");
  });

  it("exports the raw-first store factory and boundary helper (spec 13.2)", () => {
    expect(typeof createInMemoryCaptureStorage).toBe("function");
    expect(typeof bindCompactionStore).toBe("function");
    expect(typeof captureAdmitted).toBe("function");
    const storage = createInMemoryCaptureStorage();
    expect(typeof storage.capture).toBe("function");
    expect(typeof storage.compact).toBe("function");
    expect(typeof storage.open).toBe("function");
    expect(typeof storage.producer).toBe("function");
  });
});

describe("@afw/compaction contract shapes are usable by composing code", () => {
  it("a RedactionOutcome can be matched on its `kind` discriminator", () => {
    const outcomes: RedactionOutcome<string>[] = [
      { kind: "admitted", value: "safe" },
      { kind: "reference", handle: { handle: "h-1" } },
      { kind: "error", error: { code: "projection-failed", message: "safe diagnostic" } },
    ];
    expect(outcomes.map((o) => o.kind)).toEqual(["admitted", "reference", "error"]);
  });

  it("every RedactionErrorCode is representable as a typed error", () => {
    const codes: RedactionErrorCode[] = ["credential-bearing-input", "projection-failed", "capability-required"];
    const errors: RedactionError[] = codes.map((code) => ({ code, message: "safe" }));
    expect(errors.map((e) => e.code)).toEqual(codes);
  });

  it("every RedactionSink is a valid boundary target", () => {
    const sinks: RedactionSink[] = [
      "raw-capture", "journal", "transcript", "log", "status-card",
      "progress-notification", "full-result", "model-delivery", "cross-model-review", "host-chat",
    ];
    const r = createRedactor({ secrets: ["x"] });
    for (const sink of sinks) {
      const out = r.project("clean", sink);
      expect(out.kind).toBe("admitted");
    }
  });

  it("the factories satisfy their declared interfaces", () => {
    // Compile-time assertions: assigning to the interface types proves the shapes.
    const r: Redactor = createRedactor();
    const storage: CaptureStorage = createInMemoryCaptureStorage();
    const config: RedactorConfig = { secrets: ["a"], placeholder: "[x]" };
    const projector: Projector = (raw) => raw;
    const options: CompactOptions = { projector, keepInFull: false };
    const handle: RawHandle = { handle: "h" };
    const bytes: RawBytes = new Uint8Array([1]);
    const sink: RedactionSink = "journal";
    void config; void options; void handle; void bytes; void sink;
    expect(typeof r.project).toBe("function");
    expect(typeof storage.capture).toBe("function");
  });

  it("a Projection carries the handle and is never larger than its raw", () => {
    const storage = createInMemoryCaptureStorage();
    const producer: CaptureBinding = { runId: "r", grant: { level: "read-only", network: "off", tools: { allow: [], deny: [] } } };
    const raw: RawBytes = new Uint8Array(4096).fill(7);
    const capture: Capture = storage.capture(raw, producer);
    const projection: Projection = storage.compact(capture);
    expect(projection.handle).toEqual(capture.handle);
    expect(projection.bytes.byteLength).toBeLessThanOrEqual(raw.byteLength);
  });
});

it("the bound store checks the current read authority against durable provenance on each lookup", () => {
  const capability: RunCapability = { capabilityId: "c" };
  const producer: CaptureBinding = { runId: "r", grant: { level: "workspace-write", network: "off", tools: { allow: ["read"], deny: [] } } };
  const raw = Uint8Array.of(3);
  let current = "workspace-write";
  const storage: CaptureStorage = createInMemoryCaptureStorage();
  const store = bindCompactionStore(storage, producer, capability, {
    allowsRead: (presented, origin) => presented === capability && origin.runId === producer.runId && origin.grant.level === current,
  });
  const captured = store.capture(raw);
  expect(store.open(captured.handle)).toEqual(raw);
  current = "read-only";
  expect(() => store.open(captured.handle)).toThrow("denied");
  expect(() => store.compact(captured)).toThrow("denied");
});

// Keep a reference to the observability event type so it is exercised by the suite.
it("the storage event log type is part of the surface", () => {
  const events: StorageEvent[] = [];
  const options: CaptureStorageOptions = { events };
  const storage = createInMemoryCaptureStorage(options);
  const producer: CaptureBinding = { runId: "r", grant: { level: "read-only", network: "off", tools: { allow: [], deny: [] } } };
  storage.capture(new Uint8Array([1]), producer);
  expect(events.map((e) => e.op)).toEqual(["store"]);
});

// A compile-time-only reference so the CompactionStore type is proven exported.
function _assertStoreType(s: CompactionStore): CompactionStore {
  return s;
}
void _assertStoreType;
