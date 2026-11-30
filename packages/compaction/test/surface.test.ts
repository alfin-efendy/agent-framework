// Surface tests for @afw/compaction (the W1-COMPACT skeleton).
//
// Two properties are asserted:
//   1. the public surface exists — the barrel re-exports the redaction boundary
//      and the raw-first contract (interfaces as types, stubs + marker as values);
//   2. every behavioural stub throws the honest `unimplemented` marker rather than
//      returning a fabricated value (AGENTS.md: never fake a guarantee). The real
//      behaviour lands in Wave 2 (W2-RDC).
//
// The type-only imports below are compile-time surface assertions: they are erased
// at runtime, but they force the barrel to actually export each named type.

import { describe, expect, it } from "bun:test";
import {
  bindCompactionStore,
  UnimplementedError,
  unimplemented,
  unimplementedRedactor,
  unimplementedCompactionStore,
} from "../src/index.ts";
import type {
  RawBytes,
  RawHandle,
  RunCapability,
  Redactor,
  RedactionOutcome,
  RedactionError,
  RedactionErrorCode,
  RedactionSink,
  CaptureBinding,
  Capture,
  Projection,
  CompactionStore,
} from "../src/index.ts";

/** Assert `fn` throws the honest `unimplemented` marker (not a fake value). */
function expectUnimplemented(fn: () => unknown): void {
  let thrown: unknown;
  let returned: unknown;
  try {
    returned = fn();
  } catch (err) {
    thrown = err;
  }
  expect(returned).toBeUndefined();
  expect(thrown).toBeInstanceOf(UnimplementedError);
  expect((thrown as UnimplementedError).code).toBe("unimplemented");
  expect((thrown as Error).message).toContain("unimplemented");
}

describe("@afw/compaction public surface", () => {
  it("exports the unimplemented marker and helper", () => {
    expect(typeof unimplemented).toBe("function");
    expect(typeof UnimplementedError).toBe("function");
    const err = new UnimplementedError("sample");
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("unimplemented");
    expect(err.name).toBe("UnimplementedError");
    expect(err.message).toContain("sample");
  });

  it("exports the Redactor stub implementing the boundary (spec 13.1)", () => {
    expect(typeof unimplementedRedactor).toBe("object");
    expect(typeof unimplementedRedactor.admitArgs).toBe("function");
    expect(typeof unimplementedRedactor.project).toBe("function");
    expect(typeof unimplementedRedactor.resolve).toBe("function");
  });

  it("exports the CompactionStore stub implementing the raw-first contract (spec 13.2)", () => {
    expect(typeof unimplementedCompactionStore).toBe("object");
    expect(typeof unimplementedCompactionStore.capture).toBe("function");
    expect(typeof unimplementedCompactionStore.compact).toBe("function");
    expect(typeof unimplementedCompactionStore.open).toBe("function");
  });
});

describe("@afw/compaction stubs throw `unimplemented` (honest, not a fake pass)", () => {
  const handle: RawHandle = { handle: "h-0" };
  const raw: RawBytes = new Uint8Array([1, 2, 3]);
  const producer: CaptureBinding = { runId: "r", grant: { level: "workspace-write", network: "off", tools: { allow: ["read"], deny: [] } } };
  const capture: Capture = { producer, handle, raw };

  it("the unimplemented() helper throws the marker", () => {
    expectUnimplemented(() => unimplemented("probe"));
  });

  it("every Redactor method throws", () => {
    expectUnimplemented(() => unimplementedRedactor.admitArgs({ safe: true }));
    const sink: RedactionSink = "journal";
    expectUnimplemented(() => unimplementedRedactor.project("evidence", sink));
    expectUnimplemented(() => unimplementedRedactor.resolve(handle, unimplementedCompactionStore));
  });

  it("every CompactionStore method throws", () => {
    expectUnimplemented(() => unimplementedCompactionStore.capture(raw));
    expectUnimplemented(() => unimplementedCompactionStore.compact(capture));
    expectUnimplemented(() => unimplementedCompactionStore.open(handle));
  });
});

describe("@afw/compaction contract shapes are usable by composing code", () => {
  it("a RedactionOutcome can be matched on its `kind` discriminator", () => {
    const outcomes: RedactionOutcome<string>[] = [
      { kind: "admitted", value: "safe" },
      { kind: "reference", handle: { handle: "h-1" } },
      { kind: "error", error: { code: "projection-failed", message: "safe diagnostic" } },
    ];
    const kinds = outcomes.map((o) => o.kind);
    expect(kinds).toEqual(["admitted", "reference", "error"]);
  });

  it("every RedactionErrorCode is representable as a typed error", () => {
    const codes: RedactionErrorCode[] = [
      "credential-bearing-input",
      "projection-failed",
      "capability-required",
    ];
    const errors: RedactionError[] = codes.map((code) => ({ code, message: "safe" }));
    expect(errors.map((e) => e.code)).toEqual(codes);
  });

  it("a Projection is summary-first and never larger than its raw (documented invariant)", () => {
    // The skeleton only fixes the shape; W2-RDC enforces the byte-length invariant.
    const projection: Projection = { bytes: new Uint8Array([1]), handle: { handle: "h-2" }, compacted: true };
    const source: RawBytes = new Uint8Array([1, 2, 3]);
    expect(projection.bytes.byteLength).toBeLessThanOrEqual(source.byteLength);
  });

  it("the Redactor and CompactionStore stubs satisfy their declared interfaces", () => {
    // Compile-time assertions: assigning the stubs to the interface types proves
    // the stubs implement the published surface.
    const r: Redactor = unimplementedRedactor;
    const s: CompactionStore = unimplementedCompactionStore;
    expect(r).toBe(unimplementedRedactor);
    expect(s).toBe(unimplementedCompactionStore);
  });
});

it("the bound store checks the current read authority against durable provenance on each lookup", () => {
  const capability: RunCapability = { capabilityId: "c" };
  const producer: CaptureBinding = { runId: "r", grant: { level: "workspace-write", network: "off", tools: { allow: ["read"], deny: [] } } };
  const raw = Uint8Array.of(3);
  const handle = { handle: "h" };
  let stored: Capture | undefined;
  let current = "workspace-write";
  const store = bindCompactionStore({
    capture(raw, producer) { return stored = { raw, producer, handle }; },
    producer: id => id.handle === handle.handle ? stored?.producer : undefined,
    open: () => raw,
    compact: unimplementedCompactionStore.compact,
  }, producer, capability, {
    allowsRead: (presented, origin) => presented === capability && origin.runId === producer.runId && origin.grant.level === current,
  });
  const captured = store.capture(raw);
  expect(captured.producer).toEqual(producer);
  expect(store.open(handle)).toEqual(raw);
  current = "read-only";
  expect(() => store.open(handle)).toThrow("denied");
  expect(() => store.compact(captured)).toThrow("denied");
});
