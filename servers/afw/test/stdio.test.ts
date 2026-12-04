// The server launches over stdio via the declared manifest and records the exact
// protocol version, refusing a credential (spec section 7).
//
// This exercises the launch declared in `plugins/afw/mcp.afw.yaml` — a relative
// `mcp/server.mjs` resolved under the declared cwd, spoken to over stdio — against
// a packaged fixture, asserts that the server records the EXACT protocolVersion the
// client sent, and then, in a separate child session, asserts that a
// credential-shaped header is refused (the client cannot proceed) and the disk
// record is redacted.
//
// Deferred to T11: the exact `node mcp/server.mjs` command against the fully
// bundled, node-runnable packaged target (a build artifact). The shape proven here
// — relative-arg resolution under the declared cwd, exact protocol-version
// recording, and credential refusal with a redacted record over a real child
// stdio session — is the real contract.

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { assertOutcome, sha256 } from "@afw/mcp-kit";
import { CLEAN_CATALOG, packagedServerFixture, suiteDir } from "./fixtures.ts";
import { PROOF_PING_SENTINEL } from "../src/index.ts";

const MANIFEST = join(import.meta.dir, "..", "..", "..", "plugins", "afw", "mcp.afw.yaml");

/** The environment a child launch inherits (work root, cache, PATH), plus overrides. */
function childEnv(overrides: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["AFW_WORK_ROOT", "BUN_INSTALL_CACHE_DIR", "PATH", "SystemDrive"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return { ...env, ...overrides };
}

describe("the server launches per the declared manifest and records the exact protocol version", () => {
  test("the manifest declares a relative mcp/server.mjs launch under cwd '.'", () => {
    const manifest = readFileSync(MANIFEST, "utf8");
    // The launch this suite exercises is bound to the declaration: a node command,
    // the relative mcp/server.mjs arg, and the installed-root cwd.
    expect(manifest).toContain("command: node");
    expect(manifest).toContain("- mcp/server.mjs");
    expect(manifest).toContain("cwd: .");
  });

  // Plain: 251 / 265 / 286 ms on Windows, 291 ms on WSL2; spawns processes.
  test(
    "a stdio host's exact protocolVersion is recorded and proof_ping answers",
    async () => {
      const recordPath = join(suiteDir(), "stdio-header.json");
      const pkg = packagedServerFixture();
      const transport = new StdioClientTransport({
        command: pkg.command,
        args: pkg.args, // the declared relative arg: ["mcp/server.mjs"]
        cwd: pkg.cwd, // the packaged install root (the declared cwd)
        env: childEnv({ AFW_HEADER_RECORD_PATH: recordPath, AFW_CATALOG_PATH: CLEAN_CATALOG }),
        stderr: "pipe",
      });
      const client = new Client({ name: "afw-stdio-host", version: "2.0.0" });
      try {
        await client.connect(transport);

        // The header record is written during the initialization handshake.
        expect(existsSync(recordPath)).toBe(true);
        const record = JSON.parse(readFileSync(recordPath, "utf8"));
        expect(record.accepted).toBe(true);
        expect(record.header.client.name).toBe("afw-stdio-host");
        expect(record.header.client.version).toBe("2.0.0");
        // The EXACT protocol version the client sent is recorded.
        expect(record.header.protocolVersion).toBe(LATEST_PROTOCOL_VERSION);

        // proof_ping answers with the sentinel and its SHA-256 over the wire.
        const result = await client.callTool({ name: "proof_ping", arguments: {} });
        const outcome = result.structuredContent;
        assertOutcome(outcome);
        const evidence = outcome as unknown as {
          value: { token: string };
          hashes: { value: string }[];
        };
        expect(evidence.value.token).toBe(PROOF_PING_SENTINEL);
        expect(evidence.hashes[0]?.value).toBe(sha256(PROOF_PING_SENTINEL).value);
      } finally {
        await client.close();
      }
    },
    30_000,
  );

  // Plain: 184 / 207 / 193 ms on Windows, 123 ms on WSL2; spawns processes.
  test(
    "a separate child session refuses a credential-shaped header and redacts the record",
    async () => {
      const recordPath = join(suiteDir(), "stdio-credential.json");
      const pkg = packagedServerFixture();
      const credential = "Bearer afw-placeholder-value-000000000000aa";
      const transport = new StdioClientTransport({
        command: pkg.command,
        args: pkg.args,
        cwd: pkg.cwd,
        env: childEnv({ AFW_HEADER_RECORD_PATH: recordPath, AFW_CATALOG_PATH: CLEAN_CATALOG }),
        stderr: "pipe",
      });
      const client = new Client({ name: "afw-stdio-host", version: credential });
      let connected = false;
      try {
        await client.connect(transport);
        connected = true;
      } catch {
        connected = false;
      } finally {
        await client.close();
      }

      // The client cannot proceed: the handshake was refused.
      expect(connected).toBe(false);
      // The record was still written, refused and redacted — the credential never
      // reaches disk.
      expect(existsSync(recordPath)).toBe(true);
      const onDisk = readFileSync(recordPath, "utf8");
      const record = JSON.parse(onDisk);
      expect(record.accepted).toBe(false);
      expect(record.refused.map((r: { field: string }) => r.field)).toContain("client.version");
      expect(onDisk).not.toContain(credential);
    },
    30_000,
  );
});
