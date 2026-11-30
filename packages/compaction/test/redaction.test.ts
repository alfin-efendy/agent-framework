// Credential-redaction boundary tests for @afw/compaction (spec 13.1).
//
// A synthetic secret is generated at test time (never a committed literal) and a
// safe marker seeded alongside it. The boundary must:
//   - keep the seeded secret ABSENT from every framework-owned write and every
//     delivery surface (storage, logs, cards, notifications, full-result reads,
//     model delivery, cross-model review, host chat), while preserving the marker;
//   - admit safe script args verbatim and refuse credential-bearing args — top-level
//     and as child args — with `credential-bearing-input` and only a safe diagnostic
//     (fixture F9);
//   - resolve a handle to inspected bytes only when the reader is authorized, and
//     fail `capability-required` otherwise.

import { describe, expect, it } from "bun:test";
import {
  createRedactor,
  createInMemoryCaptureStorage,
  captureAdmitted,
  bindCompactionStore,
} from "../src/index.ts";
import type { RedactionSink, CaptureBinding, RunCapability, RawBytes } from "../src/index.ts";

const SAFE_MARKER = "SAFE-MARKER-OK";
const producer: CaptureBinding = {
  runId: "run-1",
  grant: { level: "workspace-write", network: "off", tools: { allow: ["read"], deny: [] } },
};

/** Flatten any surface payload to a string so a raw-secret occurrence can be scanned for. */
function serialize(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  return JSON.stringify(value);
}

function freshSecret(): string {
  return `synthetic-credential-${crypto.randomUUID()}`;
}

describe("the seeded secret is absent from every framework-owned surface (spec 13.1)", () => {
  it("scrubs the secret from every delivery/write sink while keeping the safe marker", () => {
    const secret = freshSecret();
    const redactor = createRedactor({ secrets: [secret] });
    const evidence = {
      note: `result is ${SAFE_MARKER}`,
      token: `Authorization: ${secret}`,
      nested: { child: [`leading ${secret} trailing`, SAFE_MARKER] },
      [`key-${secret}`]: "value in a key with a secret name",
    };

    const sinks: RedactionSink[] = [
      "journal", "transcript", "log", "status-card", "progress-notification",
      "full-result", "model-delivery", "cross-model-review", "host-chat",
    ];

    for (const sink of sinks) {
      const out = redactor.project(evidence, sink);
      expect(out.kind).toBe("admitted");
      if (out.kind !== "admitted") continue;
      const text = serialize(out.value);
      expect(text).not.toContain(secret); // zero raw-credential occurrences
      expect(text).toContain(SAFE_MARKER); // the safe marker survives delivery
    }
  });

  it("keeps the secret out of storage: capture goes through redaction first", () => {
    const secret = freshSecret();
    const redactor = createRedactor({ secrets: [secret] });
    const storage = createInMemoryCaptureStorage();
    const store = bindCompactionStore(storage, producer, { capabilityId: "c" }, { allowsRead: () => true });

    const rawStream = new TextEncoder().encode(`${SAFE_MARKER} body with ${secret} embedded`);
    const admitted = captureAdmitted(store, redactor, rawStream);
    expect(admitted.kind).toBe("admitted");
    if (admitted.kind !== "admitted") return;

    // The stored recoverable original is the credential-free admitted bytes.
    const storedText = serialize(admitted.value.raw);
    expect(storedText).not.toContain(secret);
    expect(storedText).toContain(SAFE_MARKER);

    // Resolving the handle later also never returns the secret.
    const reopened = serialize(store.open(admitted.value.handle));
    expect(reopened).not.toContain(secret);
    expect(reopened).toContain(SAFE_MARKER);
  });

  it("scrubs the secret from raw byte streams (binary-safe substring)", () => {
    const secret = freshSecret();
    const redactor = createRedactor({ secrets: [secret] });
    const raw: RawBytes = new TextEncoder().encode(`prefix\u0000${secret}\u0000${SAFE_MARKER}`);
    const out = redactor.project(raw, "full-result");
    expect(out.kind).toBe("admitted");
    if (out.kind !== "admitted") return;
    const text = serialize(out.value);
    expect(text).not.toContain(secret);
    expect(text).toContain(SAFE_MARKER);
  });
});

describe("script args: verbatim admit vs credential-bearing refusal (spec 13.1, F9)", () => {
  it("admits a safe nested args value verbatim (byte-identical, same reference)", () => {
    const secret = freshSecret();
    const redactor = createRedactor({ secrets: [secret] });
    const args = { task: "build", opts: { retries: 2, tags: ["a", "b"] } };
    const admission = redactor.admitArgs(args);
    expect(admission.kind).toBe("admitted");
    if (admission.kind !== "admitted") return;
    expect(admission.value).toBe(args); // unchanged: the exact same value
  });

  it("refuses a credential-bearing top-level arg with only a safe diagnostic", () => {
    const secret = freshSecret();
    const redactor = createRedactor({ secrets: [secret] });
    const admission = redactor.admitArgs({ apiKey: secret });
    expect(admission.kind).toBe("error");
    if (admission.kind !== "error") return;
    expect(admission.error.code).toBe("credential-bearing-input");
    expect(admission.error.message).not.toContain(secret); // diagnostic carries no secret
  });

  it("refuses a credential carried as a child arg (deep inspection)", () => {
    const secret = freshSecret();
    const redactor = createRedactor({ secrets: [secret] });
    const admission = redactor.admitArgs({ child: { args: { token: secret } }, safe: SAFE_MARKER });
    expect(admission.kind).toBe("error");
    if (admission.kind !== "error") return;
    expect(admission.error.code).toBe("credential-bearing-input");
  });

  it("refuses a credential in a key name", () => {
    const secret = freshSecret();
    const redactor = createRedactor({ secrets: [secret] });
    const admission = redactor.admitArgs({ [`field-${secret}`]: "x" });
    expect(admission.kind).toBe("error");
  });
});

describe("handle resolution is capability-bound (spec 13.1)", () => {
  it("resolves to inspected bytes through an authorized reader", () => {
    const secret = freshSecret();
    const redactor = createRedactor({ secrets: [secret] });
    const storage = createInMemoryCaptureStorage();
    const capability: RunCapability = { capabilityId: "c" };
    const store = bindCompactionStore(storage, producer, capability, { allowsRead: () => true });
    const capture = store.capture(new TextEncoder().encode(`${SAFE_MARKER} payload`));

    const out = redactor.resolve(capture.handle, store);
    expect(out.kind).toBe("admitted");
    if (out.kind !== "admitted") return;
    expect(serialize(out.value)).toContain(SAFE_MARKER);
    expect(serialize(out.value)).not.toContain(secret);
  });

  it("fails `capability-required` when the reader refuses (narrowed read authority)", () => {
    const redactor = createRedactor({ secrets: [] });
    const storage = createInMemoryCaptureStorage();
    const capability: RunCapability = { capabilityId: "c" };
    let allow = true;
    const store = bindCompactionStore(storage, producer, capability, { allowsRead: () => allow });
    const capture = store.capture(new TextEncoder().encode("payload"));

    allow = false; // the read grant narrows after capture
    const out = redactor.resolve(capture.handle, store);
    expect(out.kind).toBe("error");
    if (out.kind !== "error") return;
    expect(out.error.code).toBe("capability-required");
  });
});

describe("projection failure yields a typed error or an authorized reference, never the secret", () => {
  it("returns `projection-failed` when evidence cannot be projected and no escrow is authorized", () => {
    const redactor = createRedactor({ secrets: [freshSecret()] });
    const evidence = { get boom(): string { throw new Error("getter throws"); } };
    const out = redactor.project(evidence, "model-delivery");
    expect(out.kind).toBe("error");
    if (out.kind !== "error") return;
    expect(out.error.code).toBe("projection-failed");
  });

  it("returns an opaque reference when escrow authorizes one", () => {
    const seed = freshSecret();
    let allowed = true;
    const store = bindCompactionStore(createInMemoryCaptureStorage(), producer, { capabilityId: "owner" }, { allowsRead: () => allowed });
    const stored = store.capture(new TextEncoder().encode(SAFE_MARKER));
    const redactor = createRedactor({ secrets: [seed], escrow: handle => store.open(handle) });
    const evidence = { get boom(): string { throw new Error(seed); } };
    expect(redactor.project(evidence, "model-delivery")).toMatchObject({ kind: "error" });
    expect(redactor.project(evidence, "model-delivery", { handle: "absent" })).toMatchObject({ kind: "error" });
    const out = redactor.project(evidence, "model-delivery", stored.handle);
    expect(out).toEqual({ kind: "reference", handle: stored.handle });
    const unsafe = store.capture(new TextEncoder().encode(seed));
    expect(redactor.project(evidence, "model-delivery", unsafe.handle)).toMatchObject({ kind: "error" });
    allowed = false;
    expect(redactor.project(evidence, "model-delivery", stored.handle)).toMatchObject({ kind: "error" });
  });
});

it("rechecks replacement bytes and never escrows uninspected evidence", () => {
  const seed = freshSecret();
  const escrowArgs: unknown[][] = [];
  const redactor = createRedactor({ secrets: [seed], placeholder: seed,
    escrow: (...args) => { escrowArgs.push(args); throw new Error(seed); } });
  const handle = { handle: "already-stored" };
  expect(redactor.resolve(handle, { open: () => new TextEncoder().encode(seed) })).toMatchObject({ kind: "error" });
  expect(redactor.project(seed, "host-chat", handle)).toMatchObject({ kind: "error" });
  expect(escrowArgs).toHaveLength(1);
  expect(JSON.stringify(escrowArgs)).not.toContain(seed);
  const unsafe = { get value(): never { throw new Error(seed); } };
  for (const input of [unsafe, { args: Uint8Array.of(65) }, new Proxy({}, { ownKeys() { throw new Error(seed); } }), { value: () => seed }]) {
    const out = redactor.admitArgs(input);
    expect(out).toMatchObject({ kind: "error", error: { code: "credential-bearing-input" } });
    expect(JSON.stringify(out)).not.toContain(seed);
  }
});

it("buffers one logical delivery across fragments before releasing recipient bytes", async () => {
  const seed = freshSecret();
  const redactor = createRedactor({ secrets: [seed] });
  const bytes = new TextEncoder().encode(SAFE_MARKER + seed);
  for (const sink of ["model-delivery", "cross-model-review", "host-chat"] as const) {
    const received: Uint8Array[] = [];
    const recipient = (part: Uint8Array) => { received.push(part); };
    await redactor.deliver([bytes], sink, recipient);
    await redactor.deliver([bytes.subarray(0, bytes.length - 3), bytes.subarray(-3)], sink, recipient);
    expect(received.map(serialize)).toEqual([SAFE_MARKER + "[redacted]", SAFE_MARKER + "[redacted]"]);
  }
});

it("delivers only admitted bytes after a transform fails and when replay opens the raw handle", async () => {
  const seed = freshSecret();
  const redactor = createRedactor({ secrets: [seed] });
  const store = bindCompactionStore(createInMemoryCaptureStorage(), producer, { capabilityId: "owner" }, { allowsRead: () => true });
  const admission = captureAdmitted(store, redactor, new TextEncoder().encode(SAFE_MARKER + seed));
  if (admission.kind !== "admitted") throw Error("expected capture");
  const fallback = store.compact(admission.value, { projector(bytes) { bytes.fill(0); throw Error(seed); } });
  const received: string[] = [];
  for (const bytes of [fallback.bytes, store.open(fallback.handle)]) {
    await redactor.deliver([bytes], "host-chat", part => { received.push(new TextDecoder().decode(part)); });
  }
  expect(received).toEqual([SAFE_MARKER + "[redacted]", SAFE_MARKER + "[redacted]"]);
});
