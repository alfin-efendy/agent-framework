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
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolveCatalog, serializeCatalog } from "@afw/build";
import { assertOutcome, isErrorEnvelope, sha256 } from "@afw/mcp-kit";
import { PROOF_PING_SENTINEL } from "@afw/server";
import {
  COMMITTED_TARGETS,
  MCP_REQUEST_MS,
  catalogPathOf,
  childStopped,
  connectStdioServer,
  launchDeclarationOf,
} from "./helpers.ts";

// The default-budget sweep: a test or hook whose slowest plain duration (three runs on Windows, one on WSL2)
// was 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit
// budget of at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

/** The own timeout of the bundled resolver script run with node. */
const RESOLVER_CHILD_MS = 10_000;
const REQUEST = { timeout: MCP_REQUEST_MS };
// Budgets: at least three times the slowest duration measured (three runs alone, three
// beside a second full `bun test packages`, three beside it plus 16 CPU-bound processes,
// on Windows and on WSL2 ext4) AND above every wait the test can incur in turn, so the
// inner timeout fires first and names itself.
// The parity test (portable, opencode): Windows 470 / 500 / 468 and 734 / 748 / 758 ms
// alone, 436 / 603 / 774 and 665 / 845 / 1 207 ms under load, 1 331 / 1 385 / 2 192 and
// 1 975 / 2 122 / 2 363 ms heavy; WSL2 446 / 323 / 352 and 389 / 354 / 375, 337 / 539 /
// 417 and 387 / 552 / 499, 1 556 / 1 377 / 1 244 and 1 570 / 1 759 / 1 330 ms. Above the
// resolver run and two requests (launch-and-handshake, one tool call).
const PARITY_TEST_MS = RESOLVER_CHILD_MS + 2 * MCP_REQUEST_MS + 20_000;
// The reachability test: Windows 436 / 450 / 435 and 435 / 449 / 425 ms alone, 346 / 509 /
// 635 and 394 / 533 / 723 ms under load, 1 317 / 1 216 / 1 499 and 1 283 / 1 218 / 1 842 ms
// heavy; WSL2 350 / 304 / 324 and 385 / 313 / 349, 338 / 449 / 378 and 337 / 528 / 396,
// 1 434 / 1 368 / 1 256 and 1 360 / 1 431 / 1 378 ms. Above five requests
// (launch-and-handshake, the listing, three calls).
const REACH_TEST_MS = 5 * MCP_REQUEST_MS + 15_000;

const open: Array<() => Promise<void>> = [];
// Hook budget: it closes every MCP client and server process the test opened; the file's setup and hooks together took at most 164 ms plain on Windows and 55 ms on WSL2.
afterEach(async () => {
  while (open.length > 0) {
    try {
      await open.pop()?.();
    } catch {
      // ignore teardown errors
    }
  }
}, BUDGET_30_S);

/** The structured evidence shape proof_catalog returns for an in-budget catalog. */
interface CatalogEvidence {
  readonly untrusted?: boolean;
  readonly value: { bytes?: string; digest: string; byteLength: number; truncated: boolean };
  readonly hashes: { algo: string; value: string }[];
}

describe("all four catalog readers return byte-identical data on the committed targets", () => {
  for (const target of COMMITTED_TARGETS) {
    // Plain (slowest of 2 cases: "opencode: runtime, bundled script, direct read and the MCP reader agree..."): 542 / 608 / 571 ms on Windows, 354 ms on WSL2; spawns processes, waits on a timer.
    test(
      `${target.id}: runtime, bundled script, direct read and the MCP reader agree byte for byte`,
      async () => {
        const catalogPath = catalogPathOf(target);

        // 3. Direct file read: the raw committed bytes.
        const directBytes = readFileSync(catalogPath);

        // 2. Bundled script: run the emitted resolver with node; capture stdout bytes.
        const resolver = spawnSync("node", [`${target.root}/resolve-catalog.mjs`], { timeout: RESOLVER_CHILD_MS });
        const stopped = childStopped("the bundled resolver script", resolver, RESOLVER_CHILD_MS);
        if (stopped) throw new Error(stopped);
        if (resolver.status !== 0) throw new Error(`the bundled resolver script exited ${String(resolver.status)}: ${String(resolver.stderr)}`);
        const scriptBytes = resolver.stdout;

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
          requestOptions: REQUEST,
        });
        open.push(close);
        const result = await client.callTool({ name: "proof_catalog", arguments: {} }, undefined, REQUEST);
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
      PARITY_TEST_MS,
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
    // Plain (slowest of 2 cases: "portable: proof_ping, proof_fail and proof_catalog answer over a real ..."): 293 / 330 / 305 ms on Windows, 331 ms on WSL2; spawns processes, waits on a timer.
    test(
      `${target.id}: proof_ping, proof_fail and proof_catalog answer over a real stdio child`,
      async () => {
        const catalogPath = catalogPathOf(target);
        const { client, recordPath, close } = await connectStdioServer({
          catalogPath,
          launch: await launchDeclarationOf(target),
          clientInfo: { name: "afw-reach-host", version: "3.1.0" },
          requestOptions: REQUEST,
        });
        open.push(close);

        // The declared tool surface is reachable (the three proof tools at least).
        const { tools } = await client.listTools(undefined, REQUEST);
        const names = tools.map((t) => t.name);
        expect(names).toContain("proof_ping");
        expect(names).toContain("proof_fail");
        expect(names).toContain("proof_catalog");

        // The initialization handshake recorded the non-secret header to the work root.
        const record = JSON.parse(readFileSync(recordPath, "utf8"));
        expect(record.accepted).toBe(true);
        expect(record.header.client.name).toBe("afw-reach-host");

        // proof_ping: the evidence path (the sentinel and its SHA-256).
        const ping = await client.callTool({ name: "proof_ping", arguments: {} }, undefined, REQUEST);
        assertOutcome(ping.structuredContent);
        const pingEv = ping.structuredContent as unknown as {
          value: { token: string };
          hashes: { value: string }[];
        };
        expect(pingEv.value.token).toBe(PROOF_PING_SENTINEL);
        expect(pingEv.hashes[0]?.value).toBe(sha256(PROOF_PING_SENTINEL).value);

        // proof_fail: the failure path and a non-empty remediation over the wire.
        const fail = await client.callTool({ name: "proof_fail", arguments: {} }, undefined, REQUEST);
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
        const cat = await client.callTool({ name: "proof_catalog", arguments: {} }, undefined, REQUEST);
        assertOutcome(cat.structuredContent);
        const catEv = cat.structuredContent as unknown as CatalogEvidence;
        const rawDigest = createHash("sha256").update(readFileSync(catalogPath)).digest("hex");
        expect(catEv.value.digest).toBe(rawDigest);
      },
      REACH_TEST_MS,
    );
  }
});
