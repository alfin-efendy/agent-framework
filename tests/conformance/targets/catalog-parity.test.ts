// Catalog byte-parity across ALL FOUR readers on the committed targets
// (spec sections 5.1, 12, 15.7), and reachability of the three proof tools
// through the committed per-target MCP declaration over stdio (spec section 7).
//
// The four readers of a target's generated catalog.json must return byte-identical
// data:
//   1. the runtime reader — resolveCatalog(), the production catalog reader the
//                           runtime consumes (via @afw/build), run over each
//                           committed install root and round-tripped to its bytes,
//   2. a bundled script   — the emitted resolve-catalog.mjs run with node,
//   3. a direct file read  — catalog.json's raw bytes,
//   4. the MCP reader      — proof_catalog (the fixture server, servers/afw), launched
//                            over stdio from the committed declaration's OWN command.
//
// Reader 4 is launched from the committed install root using the target's OWN
// declared command, arguments and working directory (the portable `.mcp.json`, the
// opencode registration), booting the self-contained `mcp/server.mjs` the public
// build packages. T11 exercises the identical launch through installed harnesses.

import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolveCatalog, serializeCatalog } from "@afw/build";
import { assertOutcome, isErrorEnvelope, sha256 } from "@afw/mcp-kit";
import { PROOF_PING_SENTINEL } from "@afw/server";
import {
  COMMITTED_TARGETS,
  catalogPathOf,
  connectStdioServer,
  launchDeclarationOf,
} from "./helpers.ts";

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (open.length > 0) {
    try {
      await open.pop()?.();
    } catch {
      // ignore teardown errors
    }
  }
});

/** The structured evidence shape proof_catalog returns for an in-budget catalog. */
interface CatalogEvidence {
  readonly untrusted?: boolean;
  readonly value: { bytes?: string; digest: string; byteLength: number; truncated: boolean };
  readonly hashes: { algo: string; value: string }[];
}

describe("all four catalog readers return byte-identical data on the committed targets", () => {
  for (const target of COMMITTED_TARGETS) {
    test(
      `${target.id}: runtime, bundled script, direct read and the MCP reader agree byte for byte`,
      async () => {
        const catalogPath = catalogPathOf(target);

        // 3. Direct file read: the raw committed bytes.
        const directBytes = readFileSync(catalogPath);

        // 2. Bundled script: run the emitted resolver with node; capture stdout bytes.
        const scriptBytes = execFileSync("node", [`${target.root}/resolve-catalog.mjs`]);

        // 1. Runtime reader: the production catalog reader the runtime consumes,
        // resolving the committed install root to a Catalog object (a no-op reader
        // fails the round-trip), then re-serialized in the one canonical form.
        const resolved = resolveCatalog(target.root);
        const runtimeBytes = Buffer.from(serializeCatalog(resolved), "utf8");
        expect(resolved).toEqual(JSON.parse(directBytes.toString("utf8")));

        // 4. MCP reader: proof_catalog over a real stdio child, launched with the
        // target's OWN declared command/args/cwd, bound to this target's catalog.
        const { client, close } = await connectStdioServer({
          catalogPath,
          launch: await launchDeclarationOf(target),
          clientInfo: { name: "afw-catalog-host", version: "1.0.0" },
        });
        open.push(close);
        const result = await client.callTool({ name: "proof_catalog", arguments: {} });
        const outcome = result.structuredContent;
        assertOutcome(outcome);
        const ev = outcome as unknown as CatalogEvidence;
        expect(ev.untrusted).toBe(true);
        expect(ev.value.truncated).toBe(false);
        expect(typeof ev.value.bytes).toBe("string");
        const mcpBytes = Buffer.from(ev.value.bytes as string, "utf8");

        // The four readers agree with the committed file, byte for byte.
        expect(scriptBytes.equals(directBytes)).toBe(true);
        expect(runtimeBytes.equals(directBytes)).toBe(true);
        expect(mcpBytes.equals(directBytes)).toBe(true);

        // The MCP reader's byte-parity digest is a SHA-256 over the RAW file bytes.
        const rawDigest = createHash("sha256").update(directBytes).digest("hex");
        expect(ev.value.byteLength).toBe(directBytes.byteLength);
        expect(ev.value.digest).toBe(rawDigest);
        expect(ev.hashes[0]).toEqual({ algo: "sha-256", value: rawDigest });
      },
      30_000,
    );
  }

  test("the two committed targets carry byte-identical catalog data", () => {
    const [a, b] = COMMITTED_TARGETS.map((t) => readFileSync(catalogPathOf(t)));
    // One plugin source, one catalog: both targets ship the same canonical bytes.
    expect(a!.equals(b!)).toBe(true);
  });
});

describe("the three proof tools are reachable over each committed stdio declaration", () => {
  for (const target of COMMITTED_TARGETS) {
    test(
      `${target.id}: proof_ping, proof_fail and proof_catalog answer over a real stdio child`,
      async () => {
        const catalogPath = catalogPathOf(target);
        const { client, recordPath, close } = await connectStdioServer({
          catalogPath,
          launch: await launchDeclarationOf(target),
          clientInfo: { name: "afw-reach-host", version: "3.1.0" },
        });
        open.push(close);

        // The declared tool surface is reachable (the three proof tools at least).
        const { tools } = await client.listTools();
        const names = tools.map((t) => t.name);
        expect(names).toContain("proof_ping");
        expect(names).toContain("proof_fail");
        expect(names).toContain("proof_catalog");

        // The initialization handshake recorded the non-secret header to the work root.
        const record = JSON.parse(readFileSync(recordPath, "utf8"));
        expect(record.accepted).toBe(true);
        expect(record.header.client.name).toBe("afw-reach-host");

        // proof_ping: the evidence path (the sentinel and its SHA-256).
        const ping = await client.callTool({ name: "proof_ping", arguments: {} });
        assertOutcome(ping.structuredContent);
        const pingEv = ping.structuredContent as unknown as {
          value: { token: string };
          hashes: { value: string }[];
        };
        expect(pingEv.value.token).toBe(PROOF_PING_SENTINEL);
        expect(pingEv.hashes[0]?.value).toBe(sha256(PROOF_PING_SENTINEL).value);

        // proof_fail: the failure path and a non-empty remediation over the wire.
        const fail = await client.callTool({ name: "proof_fail", arguments: {} });
        expect(fail.isError).toBe(true);
        assertOutcome(fail.structuredContent);
        const failure = fail.structuredContent as unknown as {
          kind: string;
          error: { remediation: string };
        };
        expect(failure.kind).toBe("failure");
        expect(isErrorEnvelope(failure.error)).toBe(true);
        expect(failure.error.remediation.trim().length).toBeGreaterThan(0);

        // proof_catalog: bound to the committed target's catalog bytes.
        const cat = await client.callTool({ name: "proof_catalog", arguments: {} });
        assertOutcome(cat.structuredContent);
        const catEv = cat.structuredContent as unknown as CatalogEvidence;
        const rawDigest = createHash("sha256").update(readFileSync(catalogPath)).digest("hex");
        expect(catEv.value.digest).toBe(rawDigest);
      },
      30_000,
    );
  }
});
