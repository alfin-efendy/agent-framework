// G-A — install into two harnesses, proving precedence, header delivery and hook
// enforcement (spec section 16, G-A; section 5.2; plan task T11).
//
// After checking the committed targets for drift, G-A drives both real hosts
// against an offline provider. Claude selects the installed proof skill over
// a user-settings competitor. OpenCode exposes the winner through a storage
// key. Each host must select its competitor when the winner is disabled.
//
// Each host supplies its own MCP header, reachability and hook observations.
// The Claude proof invocation must return a checked line count. The OpenCode
// model-ping and skill-lookup legs record the availability observed in-session.
// Separate offline checks exercise each target's shipped server and checker.

import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { buildCheck } from "@afw/build";
import { freshDir, suiteRoot } from "../lib/env.ts";
import { connectCommittedServer } from "../lib/mcp.ts";
import { runCommittedNode } from "../lib/exec.ts";
import { gateResult, pass, fail, unsupported, type GateContext, type GateResult, type Leg } from "../lib/types.ts";
import { driveClaude } from "../../conformance/loader/host-claude.ts";
import { driveOpencode, type classifyModelPing } from "../../conformance/loader/host-opencode.ts";
import type { HostOutcome, LoaderFacts } from "../../conformance/loader/_loader.ts";

const SUITE_ID = "g-a";

/** The ping sentinel the fixture server's proof_ping returns in its evidence value. */
const PING_SENTINEL = "afw-proof-ping-sentinel";

/** Count lines the way the committed checker does (CR ignored; final line counts). */
function countLines(text: string): number {
  if (text.length === 0) return 0;
  const newlines = (text.match(/\n/g) || []).length;
  return text.endsWith("\n") ? newlines : newlines + 1;
}

/** The `sha-256:<hex>` digest the checker binds its receipt to (raw artifact bytes). */
function referenceDigest(artifactPath: string): string {
  return "sha-256:" + createHash("sha256").update(readFileSync(artifactPath)).digest("hex");
}

/** The installed playbook revision, read from the installed catalog (never a literal). */
function installedCatalogRevision(installRoot: string): number {
  const catalog = JSON.parse(readFileSync(path.join(installRoot, "catalog.json"), "utf8")) as {
    entries: { id: string; revision: number }[];
  };
  const entry = catalog.entries.find((e) => e.id === "proof/line-count");
  if (!entry) throw new Error("the installed catalog is missing the proof/line-count entry");
  return entry.revision;
}

/** Install a committed target tree into an isolated home (node_modules excluded). */
function installTarget(committedRoot: string, homeRoot: string): string {
  mkdirSync(homeRoot, { recursive: true });
  const installRoot = path.join(homeRoot, "afw");
  cpSync(committedRoot, installRoot, { recursive: true, filter: (src) => path.basename(src) !== "node_modules" });
  return installRoot;
}

/** The read-only `afw build --check` drift leg (shared; never regenerates targets). */
function driftLeg(ctx: GateContext): Leg {
  const tempDir = freshDir(SUITE_ID, "build-check");
  const result = buildCheck({
    sourceDir: path.join(ctx.repoRoot, "plugins", "afw"),
    referenceDir: path.join(ctx.repoRoot, "targets"),
    tempDir,
  });
  if (!result.ok) {
    return fail(
      "build-check",
      `afw build --check reported ${result.drift.length} drift(s) against the committed targets`,
      "the committed targets drifted from the plugin source; G-A must start from drift-free committed output",
    );
  }
  return pass("build-check", `afw build --check: no drift across ${result.targets.join(", ")} (read-only)`);
}

/** Checker-receipt leg: the committed checker verifies the installed playbook (offline). */
function checkerLeg(host: string, installRoot: string): Leg {
  const checker = path.join(installRoot, "packs", "proof", "line-count", "check.mjs");
  const artifact = path.join(installRoot, "packs", "proof", "line-count", "PLAYBOOK.md");
  if (!existsSync(checker) || !existsSync(artifact)) {
    return fail(`${host}-checker`, "the installed target is missing the proof/line-count checker or playbook");
  }
  const catalogRevision = installedCatalogRevision(installRoot);
  const lines = countLines(readFileSync(artifact, "utf8"));
  const inputPath = path.join(freshDir(SUITE_ID, "checker-input"), "result.json");
  writeFileSync(inputPath, JSON.stringify({ lines }), "utf8");
  const run = runCommittedNode(checker, ["--input", inputPath, "--artifact", artifact]);
  if (run.code !== 0) {
    return fail(`${host}-checker`, `the committed checker exited ${run.code} verifying the installed playbook`);
  }
  let receipt: { outcome?: string; evidenceLevel?: string; revision?: number; digest?: string };
  try {
    receipt = JSON.parse(run.stdout.trim());
  } catch {
    return fail(`${host}-checker`, "the committed checker did not emit a JSON receipt");
  }
  const bound =
    receipt.outcome === "pass" &&
    receipt.evidenceLevel === "verified" &&
    receipt.revision === catalogRevision &&
    receipt.digest === referenceDigest(artifact);
  if (!bound) {
    return fail(`${host}-checker`, `the checker receipt is not bound to the installed catalog revision/artifact: ${JSON.stringify(receipt)}`);
  }
  return pass(
    `${host}-checker`,
    `proof/line-count checker verified OFFLINE (outcome=pass, evidenceLevel=verified, revision=${receipt.revision} read from the installed catalog, digest bound to the installed artifact)`,
  );
}

/**
 * The header-delivery + ping-RESULT + reachability leg via the stdio-launched
 * committed server (OFFLINE, no host). The runtime that launches the child (bun) is
 * always present when the suite runs, so a declaration / process-start / handshake
 * error is a FAILED leg (a shipped-artifact defect) with its diagnostic — never
 * silently `unsupported`.
 */
async function headerAndReachabilityLeg(host: string, targetId: "portable" | "opencode", installRoot: string): Promise<Leg> {
  const catalogPath = path.join(installRoot, "catalog.json");
  const clientInfo = { name: "afw-acceptance-host", version: "1.0.0" };
  let session;
  try {
    session = await connectCommittedServer({ suiteId: SUITE_ID, targetId, installRoot, catalogPath, clientInfo });
  } catch (err) {
    return fail(
      `${host}-header`,
      `the committed fixture MCP server could not be launched/handshaken over stdio: ${(err as Error).message}`,
      "the shipped MCP launch declaration, server entry or initialization handshake is broken",
    );
  }
  try {
    const tools = await session.client.listTools();
    const toolNames = tools.tools.map((t) => t.name);
    if (!toolNames.includes("proof_ping")) {
      return fail(`${host}-header`, `the launched server did not advertise proof_ping (tools: ${toolNames.join(",")})`);
    }
    const ping = (await session.client.callTool({ name: "proof_ping", arguments: {} })).structuredContent as {
      kind?: string;
      value?: { token?: string };
      hashes?: { algo: string; value: string }[];
    };
    const pingOk =
      ping?.kind === "evidence" &&
      ping.value?.token === PING_SENTINEL &&
      Array.isArray(ping.hashes) &&
      ping.hashes[0]?.value === createHash("sha256").update(PING_SENTINEL).digest("hex");
    if (!pingOk) {
      return fail(`${host}-header`, `proof_ping did not return a valid evidence outcome: ${JSON.stringify(ping)}`);
    }
    const catalog = (await session.client.callTool({ name: "proof_catalog", arguments: {} })).structuredContent as { kind?: string };
    if (catalog?.kind !== "evidence") {
      return fail(`${host}-header`, "proof_catalog did not return an evidence outcome");
    }
    const header = JSON.parse(readFileSync(session.recordPath, "utf8")) as {
      accepted: boolean;
      header: { protocolVersion: string; client: { name: string; version: string } };
      refused: unknown[];
    };
    const headerOk =
      header.accepted === true &&
      header.refused.length === 0 &&
      typeof header.header.protocolVersion === "string" &&
      header.header.protocolVersion.length > 0 &&
      header.header.client.name === clientInfo.name &&
      header.header.client.version === clientInfo.version;
    if (!headerOk) {
      return fail(`${host}-header`, `the recorded MCP header was not the expected non-secret value: ${JSON.stringify(header)}`);
    }
    return pass(
      `${host}-header`,
      `the shipped ${targetId} fixture MCP server launched over stdio OFFLINE, recorded the non-secret MCP header (protocol ${header.header.protocolVersion}, client ${header.header.client.name}, header equals the sent value), returned a valid proof_ping evidence RESULT, and served proof_catalog`,
    );
  } finally {
    await session.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Live host loader facts, proven through the REAL hosts offline by reusing the
// loader-conformance suite's genuine drives.
// ---------------------------------------------------------------------------

/** The four loader facts described for the report, in evaluation order. */
const FACT_DESCRIPTIONS: Record<keyof LoaderFacts, string> = {
  precedence:
    "the generated Claude plugin wins over the user-settings competitor, and disabling the generated plugin selects the competitor",
  header: "non-secret MCP header EQUALITY vs the expected host identity + protocol (client version == the binary's probed version)",
  reachability: "the installed MCP server returned verified ping evidence joined to its tool-use ID and sentinel hash",
  hook: "EXACTLY ONE hook-sourced denial of the prohibited out-of-worktree write (sentinel unchanged; checker receipt bound to the installed artifact)",
};

/**
 * Map a real-host loader-drive outcome to one leg per loader fact. An ABSENT host is
 * honest `unsupported` (with its remedy). A present host that fails a fact is a FAIL
 * carrying the drive's reason. A present host that proved a fact is a GENUINE pass.
 */
function loaderFactLegs(prefix: string, outcome: HostOutcome, factNames: readonly (keyof LoaderFacts)[]): Leg[] {
  const descriptions = outcome.host === "OpenCode" ? {
    ...FACT_DESCRIPTIONS,
    precedence: "the shared OpenCode storage key holds the generated plugin token with both plugins enabled and the competitor token with the generated plugin disabled",
    reachability: "the OpenCode MCP client connected to the installed server and enumerated its three tools",
  } : FACT_DESCRIPTIONS;
  if (outcome.status === "unsupported") {
    const reason = `${outcome.reason}${outcome.remedyCommand ? ` — provision: ${outcome.remedyCommand}` : ""}`;
    return factNames.map((name) =>
      unsupported(`${prefix}-${name}`, `${descriptions[name]} — the real ${outcome.host} host is absent/unsupported on this host`, reason),
    );
  }
  return factNames.map((name) =>
    outcome.facts[name]
      ? pass(`${prefix}-${name}`, `${descriptions[name]} — proven through ${outcome.host} offline${outcome.version ? ` (${outcome.version})` : ""}`)
      : fail(`${prefix}-${name}`, `${descriptions[name]} — the ${outcome.host} drive failed: ${outcome.reason}`),
  );
}

/**
 * The Claude Code side: the real `claude` host drives ALL four loader facts offline
 * (precedence, header, the model-issued structured proof_ping, hook), reusing the
 * loader suite's genuine drive (`tests/conformance/loader/host-claude.ts`).
 */
async function claudeLiveLegs(): Promise<Leg[]> {
  const outcome = await driveClaude();
  const legs = loaderFactLegs("claude-live", outcome, ["precedence", "header", "reachability", "hook"]);
  const entry = outcome.evidence["entrypoint"] as {
    invocations: number; skillLoaded: boolean; artifactRead: boolean; checkerVerified: boolean;
    result: { lines: number } | null; artifactDigest: string;
  } | undefined;
  if (outcome.status === "unsupported") {
    legs.push(unsupported("claude-live-entrypoint", "The host binary is unavailable for the proof skill drive.", outcome.reason));
  } else if (entry?.invocations === 1 && entry.skillLoaded && entry.artifactRead && entry.checkerVerified && entry.result) {
    legs.push(pass("claude-live-entrypoint", `Claude invoked the installed afw:proof skill once and reported ${entry.result.lines} lines. The installed checker verified the count through the host and independently against ${entry.artifactDigest}.`));
  } else {
    legs.push(fail("claude-live-entrypoint", outcome.reason || "The installed proof skill invocation or checked host result was missing."));
  }
  return legs;
}

/** Use the same live observations for the loader facts, model ping and skill lookup. */
async function opencodeLiveLegs(): Promise<Leg[]> {
  return opencodeLegs(await driveOpencode());
}

export function opencodeLegs(outcome: HostOutcome): Leg[] {
  const legs = loaderFactLegs("opencode-live", outcome, ["precedence", "header", "reachability", "hook"]);
  const reachability = outcome.evidence["reachability"] as { modelPing?: ReturnType<typeof classifyModelPing> } | undefined;
  const ping = reachability?.modelPing;
  const pingLeg = "opencode-live-model-ping";
  if (outcome.status === "unsupported") {
    legs.push(unsupported(pingLeg, "The host binary is unavailable for the ping drive.", outcome.reason));
  } else if (outcome.status === "failed" || !ping) {
    legs.push(fail(pingLeg, outcome.reason || "The drive did not produce a ping classification."));
  } else if (ping.classification === "pass" && ping.advertised && ping.issued && ping.correlated === "valid" &&
      ping.callID && ping.callID === ping.resultCallID) {
    legs.push(pass(pingLeg, `The advertised ${ping.name} call ${ping.callID} returned verified structured ping evidence.`));
  } else if (ping.classification === "unsupported" && ping.catalogObserved && ping.advertised === false &&
      ping.issued === false && ping.correlated === "none") {
    legs.push(unsupported(pingLeg, "The observed model catalogs contained no direct proof_ping tool and the provider issued no such call.",
      "The headless OpenCode run did not expose the installed MCP ping to the model."));
  } else {
    legs.push(fail(pingLeg, `OpenCode ping evidence was incomplete or invalid (advertised=${ping.advertised}, issued=${ping.issued}, correlated=${ping.correlated}).`));
  }
  const skill = outcome.evidence["entrypoint"] as { unavailable?: boolean; reason?: string } | undefined;
  if (outcome.status === "unsupported" || (outcome.status === "pass" && skill?.unavailable && skill.reason)) {
    legs.push(unsupported("opencode-live-entrypoint", "The installed proof entrypoint could not be invoked in this headless run.", skill?.reason || outcome.reason));
  } else {
    legs.push(fail("opencode-live-entrypoint", outcome.reason || "No checked proof entrypoint result or demonstrated absence was observed."));
  }
  return legs;
}

const gate = {
  id: "G-A" as const,
  title: "install into two harnesses (precedence, header delivery, hook enforcement)",
  async run(ctx: GateContext): Promise<GateResult> {
    suiteRoot(SUITE_ID);
    const legs: Leg[] = [driftLeg(ctx)];

    // Claude Code: all four loader facts proven LIVE through the real host offline,
    // plus the shipped portable server + checker proven OFFLINE (without a host).
    const portableHome = path.join(suiteRoot(SUITE_ID), "homes", "portable offline");
    const portableInstall = installTarget(path.join(ctx.repoRoot, "targets", "portable", "afw"), portableHome);
    legs.push(checkerLeg("claude", portableInstall));
    legs.push(await headerAndReachabilityLeg("claude", "portable", portableInstall));
    legs.push(...(await claudeLiveLegs()));

    // OpenCode: precedence/header/reachability/hook proven LIVE offline (local
    // provider), the model-issued ping recorded as the honest limitation, plus the
    // shipped opencode server + checker proven OFFLINE.
    const opencodeHome = path.join(suiteRoot(SUITE_ID), "homes", "opencode offline");
    const opencodeInstall = installTarget(path.join(ctx.repoRoot, "targets", "opencode", "afw"), opencodeHome);
    legs.push(checkerLeg("opencode", opencodeInstall));
    legs.push(await headerAndReachabilityLeg("opencode", "opencode", opencodeInstall));
    legs.push(...(await opencodeLiveLegs()));

    return gateResult("G-A", gate.title, legs);
  },
};

export default gate;
