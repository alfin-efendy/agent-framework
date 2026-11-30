// In-process conformance for the fixture MCP server (spec section 7).
//
// Starts the server in-process, drives it through a real MCP client over a linked
// in-memory transport pair, and asserts: all three proof tools return outcomes
// that validate against the kit schemas; the failure path carries a non-empty
// remediation; proof_catalog returns byte-parity evidence over the RAW bytes, is
// summary-first and untrusted, and is bound to the configured catalog; the server
// records only the required non-secret header fields and GATES initialization on
// acceptance and persistence; the header write is bound to the work root; the
// supervisor handlers mount exactly and atomically and route an authorized call's
// scoped caller evidence to invoke (refusing a credentialless call); a mounted
// handler's invalid outcome or exception becomes an internal failure; and the
// mandatory instructions are present and non-empty.

import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, existsSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Implementation } from "@modelcontextprotocol/sdk/types.js";
import { validate } from "@afw/schemas";
import { assertOutcome, isErrorEnvelope, sha256, ContractRegistry, type Outcome } from "@afw/mcp-kit";
import type { LegacySupervisorMcpRegistration } from "@afw/schemas";
import {
  createAfwServer,
  AfwServer,
  PROOF_PING_SENTINEL,
  PROOF_CONTRACTS,
  CATALOG_INLINE_BUDGET,
  type ControlChannelContext,
} from "../src/index.ts";
import {
  CLEAN_CATALOG,
  FAILING_CATALOG,
  LARGE_CATALOG,
  fakeRegistration,
  readHeaderFixture,
  suiteDir,
} from "./fixtures.ts";
import { recordMcpHeader, extractHeader } from "../src/header-record.ts";

const toClose: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (toClose.length > 0) {
    const closable = toClose.pop();
    try {
      await closable?.close();
    } catch {
      // ignore teardown errors
    }
  }
});

/** A clean, accepted initialize params shape for direct recorder tests. */
function cleanParams(): unknown {
  return { protocolVersion: "2025-06-18", clientInfo: { name: "afw-host", version: "1.0.0" } };
}

/** Connect a client to an app over a linked in-memory transport pair. */
async function connect(
  app: AfwServer,
  clientInfo: Implementation = { name: "afw-test-host", version: "1.0.0" },
  context: ControlChannelContext = {},
): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = await app.connect(serverTransport, context);
  toClose.push({ close: () => server.close() });
  const client = new Client(clientInfo);
  toClose.push({ close: () => client.close() });
  await client.connect(clientTransport);
  return client;
}

/** Attempt a connection, returning whether the client could proceed. */
async function tryConnect(app: AfwServer, clientInfo: Implementation): Promise<boolean> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = await app.connect(serverTransport);
  toClose.push({ close: () => server.close() });
  const client = new Client(clientInfo);
  toClose.push({ close: () => client.close() });
  try {
    await client.connect(clientTransport);
    return true;
  } catch {
    return false;
  }
}

/** The parsed structured outcome of a tool call. */
async function callOutcome(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ outcome: unknown; isError: boolean }> {
  const result = await client.callTool({ name, arguments: args });
  return { outcome: result.structuredContent, isError: result.isError === true };
}

describe("the fixture server proves the kit over an MCP transport", () => {
  test("mandatory server instructions are present and non-empty", async () => {
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    const client = await connect(app);
    const instructions = client.getInstructions();
    expect(typeof instructions).toBe("string");
    expect((instructions ?? "").trim().length).toBeGreaterThan(0);
    expect(instructions).toContain("proof_ping");
  });

  test("tools/list exposes exactly the three proof tools before any mount", async () => {
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    const client = await connect(app);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["proof_catalog", "proof_fail", "proof_ping"]);
  });

  test("proof_ping returns a verified evidence outcome with the sentinel and its SHA-256", async () => {
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    const client = await connect(app);
    const { outcome, isError } = await callOutcome(client, "proof_ping");
    expect(isError).toBe(false);
    assertOutcome(outcome);
    expect(validate("outcome", outcome).ok).toBe(true);
    const evidence = outcome as {
      kind: string;
      evidenceLevel: string;
      value: { token: string };
      hashes: { algo: string; value: string }[];
    };
    expect(evidence.kind).toBe("evidence");
    expect(evidence.evidenceLevel).toBe("verified");
    expect(evidence.value.token).toBe(PROOF_PING_SENTINEL);
    expect(evidence.hashes[0]).toEqual(sha256(PROOF_PING_SENTINEL));
  });

  test("proof_fail returns the error envelope with a non-empty remediation", async () => {
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    const client = await connect(app);
    const { outcome, isError } = await callOutcome(client, "proof_fail");
    expect(isError).toBe(true);
    assertOutcome(outcome);
    const failure = outcome as { kind: string; error: { remediation: string } };
    expect(failure.kind).toBe("failure");
    expect(isErrorEnvelope(failure.error)).toBe(true);
    expect(failure.error.remediation.trim().length).toBeGreaterThan(0);
    expect(validate("error-envelope", failure.error).ok).toBe(true);
  });
});

describe("proof_catalog is a byte-parity, summary-first, untrusted reader bound to its config", () => {
  test("returns byte-parity evidence over the RAW buffer for a small catalog", async () => {
    const app = createAfwServer({
      catalogPath: CLEAN_CATALOG,
      headerRecordPath: join(suiteDir(), "header.json"),
    });
    const client = await connect(app);
    const { outcome, isError } = await callOutcome(client, "proof_catalog");
    expect(isError).toBe(false);
    assertOutcome(outcome);
    const ev = outcome as unknown as {
      untrusted?: boolean;
      value: { bytes?: string; digest: string; byteLength: number; truncated: boolean; path: string };
      hashes: { algo: string; value: string }[];
    };
    // Target-derived text is marked untrusted.
    expect(ev.untrusted).toBe(true);
    // Byte-parity: the digest is over the RAW file buffer, and the reconstructed
    // response bytes equal the raw buffer exactly.
    const raw = readFileSync(CLEAN_CATALOG); // Buffer, no decoding
    const rawDigest = createHash("sha256").update(raw).digest("hex");
    expect(ev.value.byteLength).toBe(raw.byteLength);
    expect(ev.value.digest).toBe(rawDigest);
    expect(ev.hashes[0]).toEqual({ algo: "sha-256", value: rawDigest });
    expect(ev.value.truncated).toBe(false);
    expect(typeof ev.value.bytes).toBe("string");
    expect(Buffer.from(ev.value.bytes as string, "utf8").equals(raw)).toBe(true);
    // The returned bytes parse and validate as a catalog.
    expect(validate("catalog", JSON.parse(ev.value.bytes as string)).ok).toBe(true);
  });

  test("a catalog over the inline budget is summarized with a digest and a retrieval path", async () => {
    const app = createAfwServer({
      catalogPath: LARGE_CATALOG,
      headerRecordPath: join(suiteDir(), "header.json"),
    });
    const client = await connect(app);
    const { outcome, isError } = await callOutcome(client, "proof_catalog");
    expect(isError).toBe(false);
    assertOutcome(outcome);
    const ev = outcome as unknown as {
      untrusted?: boolean;
      value: {
        bytes?: string;
        preview?: string;
        digest: string;
        byteLength: number;
        truncated: boolean;
        path: string;
      };
      hashes: { algo: string; value: string }[];
    };
    const raw = readFileSync(LARGE_CATALOG);
    const rawDigest = createHash("sha256").update(raw).digest("hex");
    // Summary-first: the full bytes are NOT sent inline; a bounded preview is.
    expect(ev.value.truncated).toBe(true);
    expect(ev.value.bytes).toBeUndefined();
    expect(typeof ev.value.preview).toBe("string");
    expect((ev.value.preview as string).length).toBeLessThanOrEqual(512);
    expect(ev.untrusted).toBe(true);
    // The whole outcome stays within the inline budget.
    expect(Buffer.byteLength(JSON.stringify(outcome), "utf8")).toBeLessThanOrEqual(
      CATALOG_INLINE_BUDGET,
    );
    // The digest and byte length describe the raw bytes…
    expect(ev.value.byteLength).toBe(raw.byteLength);
    expect(ev.value.digest).toBe(rawDigest);
    expect(ev.hashes[0]?.value).toBe(rawDigest);
    // …and the configured path is the way to retrieve the exact full bytes for
    // parity: reading it reproduces the same digest.
    const retrieved = readFileSync(ev.value.path);
    expect(createHash("sha256").update(retrieved).digest("hex")).toBe(rawDigest);
  });

  test("returns an explicit unknown when no catalog is configured", async () => {
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    const client = await connect(app);
    const { outcome } = await callOutcome(client, "proof_catalog");
    assertOutcome(outcome);
    expect((outcome as { evidenceLevel: string }).evidenceLevel).toBe("unknown");
  });

  test("rejects a caller-supplied path argument (built-in schema validation)", async () => {
    const app = createAfwServer({
      catalogPath: CLEAN_CATALOG,
      headerRecordPath: join(suiteDir(), "header.json"),
    });
    const client = await connect(app);
    // The tool takes no arguments; a caller cannot steer the reader at another file.
    const { outcome, isError } = await callOutcome(client, "proof_catalog", { path: CLEAN_CATALOG });
    expect(isError).toBe(true);
    assertOutcome(outcome);
    expect((outcome as { kind: string }).kind).toBe("failure");
    expect((outcome as { error: { code: string } }).error.code).toBe("afw_invalid_arguments");
  });
});

describe("the non-secret MCP header is recorded, gated and bound to the work root", () => {
  test("a clean header records only the required fields, accepted, on disk", async () => {
    const recordPath = join(suiteDir(), "header.json");
    const app = createAfwServer({ headerRecordPath: recordPath });
    await connect(app, { name: "afw-example-host", version: "1.4.0" });
    const record = app.headerRecord;
    expect(record?.accepted).toBe(true);
    expect(record?.header.client.name).toBe("afw-example-host");
    expect(existsSync(recordPath)).toBe(true);
    const onDisk = JSON.parse(readFileSync(recordPath, "utf8"));
    expect(onDisk.accepted).toBe(true);
    expect(onDisk.refused).toEqual([]);
    // Only the required fields are persisted — no host-controlled metadata.
    expect(Object.keys(onDisk.header).sort()).toEqual(["client", "protocolVersion"]);
    expect(Object.keys(onDisk.header.client).sort()).toEqual(["name", "version"]);
  });

  test("a credential-shaped header refuses the handshake over the wire and redacts the record", async () => {
    const recordPath = join(suiteDir(), "header.json");
    const app = createAfwServer({ headerRecordPath: recordPath });
    const credential = "Bearer afw-placeholder-value-000000000000aa";
    const proceeded = await tryConnect(app, { name: "afw-host", version: credential });
    // The client cannot proceed.
    expect(proceeded).toBe(false);
    // The record was written, refused and redacted.
    expect(app.headerRecord?.accepted).toBe(false);
    expect(app.headerRecord?.refused.map((r) => r.field)).toContain("client.version");
    const onDisk = readFileSync(recordPath, "utf8");
    expect(JSON.parse(onDisk).accepted).toBe(false);
    expect(onDisk).not.toContain(credential);
  });

  test("a recording failure refuses the handshake (no session without a fresh record)", async () => {
    const dir = suiteDir();
    // A FILE where the record's parent directory must be: mkdir fails, recording throws.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "x", "utf8");
    const app = createAfwServer({ headerRecordPath: join(blocker, "rec.json") });
    const proceeded = await tryConnect(app, { name: "afw-host", version: "1.0.0" });
    expect(proceeded).toBe(false);
  });

  test("the clean header fixture is accepted (clean fixture)", () => {
    const fixture = readHeaderFixture("clean");
    const record = recordMcpHeader(extractHeader(fixture.params), {
      recordPath: join(suiteDir(), "clean-header.json"),
    });
    expect(record.accepted).toBe(fixture.expect.accepted);
    expect(record.refused).toEqual([]);
  });

  test("the credential-shaped header fixture is refused for its intended reason (failing fixture)", () => {
    const fixture = readHeaderFixture("failing");
    const recordPath = join(suiteDir(), "failing-header.json");
    const record = recordMcpHeader(extractHeader(fixture.params), { recordPath });
    expect(record.accepted).toBe(false);
    expect(record.refused.map((r) => String(r.field)).sort()).toEqual(
      [...fixture.expect.refusedFields].sort(),
    );
    for (const r of record.refused) {
      expect(r.reason).toContain("credential-shaped");
    }
    // Redacted on disk: neither credential-shaped source value is written.
    const onDisk = readFileSync(recordPath, "utf8");
    expect(onDisk).not.toContain("Bearer afw-placeholder-value-000000000000aa");
    expect(onDisk).not.toContain("aaaaaaaa.bbbbbbbb.cccccccc");
  });

  test("an in-root override is written", () => {
    const recordPath = join(suiteDir(), "in-root.json");
    const record = recordMcpHeader(extractHeader(cleanParams()), { recordPath });
    expect(record.accepted).toBe(true);
    expect(existsSync(recordPath)).toBe(true);
  });

  test("an override outside the work root is refused and writes nothing", () => {
    // servers/afw (inside the repository, off the work root).
    const outside = join(import.meta.dir, "..", "escape-record.json");
    expect(() => recordMcpHeader(extractHeader(cleanParams()), { recordPath: outside })).toThrow(
      /work root/i,
    );
    expect(existsSync(outside)).toBe(false);
  });

  test("an override that escapes the work root through a junction/symlink is refused", () => {
    const dir = suiteDir();
    const link = join(dir, "link");
    const outsideTarget = join(import.meta.dir, ".."); // servers/afw, off the work root
    let linked = false;
    try {
      symlinkSync(outsideTarget, link, "junction");
      linked = true;
    } catch {
      linked = false;
    }
    if (linked) {
      // The physical destination follows the junction out of the work root.
      const through = join(link, "rec.json");
      expect(() => recordMcpHeader(extractHeader(cleanParams()), { recordPath: through })).toThrow(
        /work root/i,
      );
    }
    // Always assert the plain out-of-root containment too, so this test proves the
    // boundary even where junction creation is unavailable.
    const plainOutside = join(import.meta.dir, "..", "escape-through.json");
    expect(() => recordMcpHeader(extractHeader(cleanParams()), { recordPath: plainOutside })).toThrow(
      /work root/i,
    );
    expect(existsSync(plainOutside)).toBe(false);
  });
});

describe("the supervisor handlers mount exactly and route scoped caller evidence", () => {
  test("an authorized call reaches invoke with scoped caller evidence; a credentialless call is refused", async () => {
    const { registration, calls, receivedEvidence } = fakeRegistration();
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    app.mountPoint().mount(registration);

    // A connection with no authenticated control-channel context presents no
    // evidence; the handler refuses fail-closed.
    const anonymous = await connect(app);
    const { tools } = await anonymous.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "proof_catalog",
      "proof_fail",
      "proof_ping",
      "workflow_run",
      "workflow_status",
    ]);
    const refused = await callOutcome(anonymous, "workflow_run", { playbook: "proof/line-count" });
    expect(refused.isError).toBe(true);
    assertOutcome(refused.outcome);
    expect((refused.outcome as { error: { code: string } }).error.code).toBe("afw_unauthorized");
    expect(receivedEvidence).toContain("<none>");

    // A connection bound to the control channel's scoped caller evidence reaches
    // invoke WITH it (evidence travels in no header, argument or record).
    const EVIDENCE = "run-cap-placeholder-abc123";
    const authorized = await connect(app, { name: "afw-authorized-host", version: "1.0.0" }, {
      callerEvidence: EVIDENCE,
    });
    const ok = await callOutcome(authorized, "workflow_run", { playbook: "proof/line-count" });
    expect(ok.isError).toBe(false);
    assertOutcome(ok.outcome);
    expect((ok.outcome as { kind: string }).kind).toBe("evidence");
    expect(receivedEvidence).toContain(EVIDENCE);
    expect(calls).toContain("workflow_run:proof/line-count");

    // The mount boundary validates arguments against the input schema.
    const bad = await callOutcome(authorized, "workflow_run", {});
    expect(bad.isError).toBe(true);
    assertOutcome(bad.outcome);
    expect((bad.outcome as { error: { code: string } }).error.code).toBe("afw_invalid_arguments");
  });

  test("a rejected incomplete mount leaves the prior tool list and dispatch intact", async () => {
    const { registration } = fakeRegistration();
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    const partial = {
      handlers: { workflow_run: registration.handlers.workflow_run },
    } as unknown as LegacySupervisorMcpRegistration;
    expect(() => app.mount(partial)).toThrow(/workflow_status/);
    // No half-mount: the handler is not installed and is not callable.
    expect(app.hasHandler("workflow_run")).toBe(false);
    const client = await connect(app);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["proof_catalog", "proof_fail", "proof_ping"]);
    const bad = await callOutcome(client, "workflow_run", { playbook: "proof/line-count" });
    expect(bad.isError).toBe(true);
    expect((bad.outcome as { error: { code: string } }).error.code).toBe("afw_unknown_tool");
  });

  test("a mount with an unexpected extra handler key is rejected whole", () => {
    const { registration } = fakeRegistration();
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    const extra = {
      handlers: { ...registration.handlers, workflow_extra: registration.handlers.workflow_run },
    } as unknown as LegacySupervisorMcpRegistration;
    expect(() => app.mount(extra)).toThrow(/exactly/);
    expect(app.hasHandler("workflow_run")).toBe(false);
  });

  test("a mount whose handler omits its input schema is rejected (no unvalidated handler)", () => {
    const { registration } = fakeRegistration();
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    const broken = {
      handlers: {
        workflow_run: { ...registration.handlers.workflow_run, inputSchema: undefined },
        workflow_status: registration.handlers.workflow_status,
      },
    } as unknown as LegacySupervisorMcpRegistration;
    expect(() => app.mount(broken)).toThrow(/input schema/);
    expect(app.hasHandler("workflow_run")).toBe(false);
  });

  test("a mounted handler's invalid outcome or exception becomes a value-free internal failure", async () => {
    const trivialSchema = { type: "object", properties: {}, additionalProperties: false };
    const riskyRegistration = (
      runInvoke: () => Promise<{ outcome: Outcome }>,
    ): LegacySupervisorMcpRegistration =>
      ({
        handlers: {
          workflow_run: {
            name: "workflow_run",
            title: "Run a workflow",
            description: "risky run",
            inputSchema: trivialSchema,
            invoke: runInvoke,
          },
          workflow_status: {
            name: "workflow_status",
            title: "Status",
            description: "status",
            inputSchema: trivialSchema,
            async invoke() {
              return {
                outcome: { kind: "evidence", evidenceLevel: "unverified", hashes: [] } as Outcome,
              };
            },
          },
        },
      }) as unknown as LegacySupervisorMcpRegistration;

    // A handler that returns a failure with a blank remediation (bypassing the kit
    // builders) must not be serialized as-is.
    const blankRemediation = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    blankRemediation.mount(
      riskyRegistration(async () => ({
        outcome: {
          kind: "failure",
          error: { code: "x", message: "y", remediation: "   ", retriable: false },
        } as unknown as Outcome,
      })),
    );
    const c1 = await connect(blankRemediation);
    const r1 = await callOutcome(c1, "workflow_run", {});
    expect(r1.isError).toBe(true);
    assertOutcome(r1.outcome);
    expect((r1.outcome as { error: { code: string } }).error.code).toBe("afw_handler_internal_error");

    // A handler that throws is caught and converted, not leaked as a protocol error.
    const thrower = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    thrower.mount(
      riskyRegistration(async () => {
        throw new Error("boom with a secret-looking detail");
      }),
    );
    const c2 = await connect(thrower);
    const r2 = await callOutcome(c2, "workflow_run", {});
    expect(r2.isError).toBe(true);
    assertOutcome(r2.outcome);
    expect((r2.outcome as { error: { code: string } }).error.code).toBe("afw_handler_internal_error");
    expect(JSON.stringify(r2.outcome)).not.toContain("boom with a secret-looking detail");
  });

  test("the instructions grow to describe mounted supervisor handlers", async () => {
    const { registration } = fakeRegistration();
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    app.mount(registration);
    const client = await connect(app);
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("workflow_run");
    expect(instructions).toContain("workflow_status");
  });
});

describe("the tool surface and the catalog fixtures validate against @afw/schemas", () => {
  test("the proof tool surface is a valid mcp manifest under a single-token launch", () => {
    const registry = new ContractRegistry();
    registry.registerAll(PROOF_CONTRACTS);
    expect(() =>
      registry.assertManifestToolSurface({
        id: "afw-server",
        command: "afw-server",
        args: [],
        env: {},
        cwd: ".",
      }),
    ).not.toThrow();
  });

  test("the failing catalog fixture fails for the duplicate id/revision reason, and correcting it validates", () => {
    const failing = JSON.parse(readFileSync(FAILING_CATALOG, "utf8"));
    const result = validate("catalog", failing);
    expect(result.ok).toBe(false);
    // It fails for the INTENDED reason: a duplicate id/revision pair.
    expect(result.errors.some((e) => e.keyword === "uniqueEntryKey")).toBe(true);
    expect(
      result.errors.some((e) => (e.message ?? "").includes("duplicate catalog entry for id/revision pair")),
    ).toBe(true);
    // Correcting ONLY the duplicate (bumping the second entry's revision) makes it valid,
    // proving the fixture is otherwise well-formed and fails solely on the duplicate.
    const corrected = JSON.parse(readFileSync(FAILING_CATALOG, "utf8"));
    corrected.entries[1].revision = 2;
    expect(validate("catalog", corrected).ok).toBe(true);
  });
});
