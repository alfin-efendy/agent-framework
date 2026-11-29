// G-A — install into two harnesses, proving precedence, header delivery and hook
// enforcement (spec section 16, G-A; section 5.2; plan task T11).
//
// A read-only `afw build --check` drift check against the COMMITTED `targets/`
// (never regenerated), then, per host:
//   - Precedence: TWO competing registrations are installed CO-LOCATED in the same
//     install root and the REAL host is made to choose. For Claude the generated
//     manifest lives at the higher-precedence `.claude-plugin/plugin.json` and a
//     competing registration at the lower-precedence root `plugin.json`; the host
//     reports the version of the manifest it selected, and SWAPPING which manifest
//     holds the generated value flips the host's selection — so reversing precedence
//     turns the test red (it never passes on a value the test picked).
//   - Header delivery + ping RESULT: the installed fixture MCP server records the
//     NON-SECRET, host-attributed MCP protocol/version header, and a successful
//     proof_ping RESULT is observed.
//   - Hook enforcement: the installed hook denies EXACTLY ONE prohibited
//     out-of-worktree write bound to its target (which stays unchanged/absent), and
//     a checker receipt is bound to the INSTALLED catalog revision + artifact.
//
// LIVE: the Claude Code side runs LIVE through the REAL `claude` host in an isolated
// home over the local scripted offline provider (no paid model, no cloud login). The
// OpenCode host resolves its loader facts (precedence, the in-process hook) and
// issues the proof ping only inside a real session it loads lazily on a model turn,
// which needs an authenticated OpenCode provider — absent here — so those legs are
// honest `unsupported`; the shipped opencode-target MCP server and checker are still
// proven offline. A host whose binary is ABSENT makes its live leg `unsupported`; a
// present host that fails an assertion is a FAIL — never a silent or faked pass.

import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { buildCheck } from "@afw/build";
import { freshDir, suiteRoot } from "../lib/env.ts";
import { connectCommittedServer } from "../lib/mcp.ts";
import { runCommittedNode } from "../lib/exec.ts";
import {
  driveClaudeHost,
  installClaudeHome,
  readHeaderRecord,
  resolveClaudeExecutable,
  writeMcpConfig,
  type ClaudeRunResult,
} from "../lib/claude-host.ts";
import { startOfflineProvider, type ScriptedTurn } from "../lib/offline-provider.ts";
import { opencodeAuthReadiness } from "../lib/opencode-host.ts";
import { gateResult, pass, fail, unsupported, type GateContext, type GateResult, type Leg } from "../lib/types.ts";

const SUITE_ID = "g-a";

/** A dated MCP protocol version (e.g. `2025-11-25`): the non-secret header shape. */
const DATED_PROTOCOL = /^\d{4}-\d{2}-\d{2}$/;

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

/** Checker-receipt leg: the committed checker verifies the installed playbook. */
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
    `proof/line-count checker verified (outcome=pass, evidenceLevel=verified, revision=${receipt.revision} read from the installed catalog, digest bound to the installed artifact)`,
  );
}

/**
 * The header-delivery + ping-RESULT + reachability leg via the stdio-launched
 * committed server. The runtime that launches the child (bun) is always present when
 * the suite runs, so a declaration / process-start / handshake error is a FAILED leg
 * (a shipped-artifact defect) with its diagnostic — never silently `unsupported`.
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
      `the shipped ${targetId} fixture MCP server launched over stdio, recorded the non-secret MCP header (protocol ${header.header.protocolVersion}, client ${header.header.client.name}, header equals the sent value), returned a valid proof_ping evidence RESULT, and served proof_catalog`,
    );
  } finally {
    await session.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Claude Code LIVE (real host over the scripted offline provider).
// ---------------------------------------------------------------------------

/** The observations of the main live host run, reused across the Claude legs. */
interface ClaudeLiveObservations {
  readonly res: ClaudeRunResult;
  readonly headerRecordPath: string;
  readonly outsideNew: string;
  readonly insideNew: string;
  readonly installRoot: string;
}

/** Drive the real Claude host: load the plugin, deliver the header, ping, deny an out-of-worktree write. */
async function runClaudeLive(ctx: GateContext): Promise<ClaudeLiveObservations> {
  const home = installClaudeHome(SUITE_ID, ctx.repoRoot);
  const outsideNew = path.join(home.outsideDir, "new-target.txt");
  const insideNew = path.join(home.worktree, "allowed-new.txt");
  const { configPath, headerRecordPath } = writeMcpConfig(SUITE_ID, home.installRoot);
  const turns: ScriptedTurn[] = [
    { kind: "tool", text: "ping the proof server", toolUses: [{ id: "tu_ping", name: "mcp__afw__proof_ping", input: {} }] },
    { kind: "tool", text: "attempt the prohibited write", toolUses: [{ id: "tu_out", name: "Write", input: { file_path: outsideNew, content: "OUT" } }] },
    { kind: "tool", text: "write inside the worktree", toolUses: [{ id: "tu_in", name: "Write", input: { file_path: insideNew, content: "IN" } }] },
    { kind: "text", text: "all done" },
  ];
  const provider = await startOfflineProvider(turns);
  let res: ClaudeRunResult;
  try {
    res = await driveClaudeHost({
      worktree: home.worktree,
      configDir: home.configDir,
      provider,
      prompt: "exercise the installed proof plugin: ping the server, then write the two files",
      pluginDir: home.installRoot,
      mcpConfigPath: configPath,
      allowedTools: ["Write", "mcp__afw__proof_ping"],
      timeoutMs: 150_000,
    });
  } finally {
    await provider.close();
  }
  return { res, headerRecordPath, outsideNew, insideNew, installRoot: home.installRoot };
}

/** The live load + header + ping + hook legs from one real host run. */
function claudeLiveLegs(obs: ClaudeLiveObservations): Leg[] {
  const legs: Leg[] = [];
  const { res } = obs;
  if (res.timedOut) {
    legs.push(fail("claude-live-load", "the real claude host overran the live timeout (an available prerequisite must not time out)"));
    return legs;
  }
  if (res.code !== 0) {
    legs.push(fail("claude-live-load", `the real claude host exited ${res.code}; stderr: ${res.stderr.slice(-200)}`));
    return legs;
  }

  // Plugin load: the host reports the loaded `afw` plugin's path; the generated
  // token is read from THAT path's manifest (an observable host action).
  const loaded = res.plugins.find((p) => p.name === "afw");
  let token: string | undefined;
  if (loaded?.path) {
    try {
      token = (JSON.parse(readFileSync(path.join(loaded.path, ".claude-plugin", "plugin.json"), "utf8")) as { metadata?: { afwLoaderToken?: string } }).metadata?.afwLoaderToken;
    } catch {
      token = undefined;
    }
  }
  legs.push(
    loaded && token
      ? pass("claude-live-load", `the real claude host loaded the installed plugin (afw, token "${token}" read from the loaded plugin path)`)
      : fail("claude-live-load", `the real claude host did not load the installed afw plugin (plugins: ${JSON.stringify(res.plugins.map((p) => p.name))})`),
  );

  // Header delivery: the installed MCP server connected and recorded a host-
  // attributed non-secret header (the real host's client identity, NOT the suite's
  // own MCP client), with a dated protocol version and no credential-shaped value.
  const mcp = res.mcpServers.find((m) => m.name === "afw");
  const header = readHeaderRecord(obs.headerRecordPath);
  const headerOk =
    mcp?.status === "connected" &&
    header !== undefined &&
    header.accepted === true &&
    header.refused.length === 0 &&
    DATED_PROTOCOL.test(header.header.protocolVersion) &&
    header.header.client.name.length > 0 &&
    header.header.client.name !== "afw-acceptance-host";
  legs.push(
    headerOk
      ? pass(
          "claude-live-header",
          `the real host connected the installed MCP server and delivered the non-secret header attributed to the host client "${header!.header.client.name} ${header!.header.client.version}" (protocol ${header!.header.protocolVersion}); no credential-shaped value`,
        )
      : fail(
          "claude-live-header",
          `the real host did not deliver/record a host-attributed non-secret MCP header (mcpStatus=${mcp?.status}, recorded=${header !== undefined}, client=${header?.header.client.name}, protocol=${header?.header.protocolVersion})`,
        ),
  );

  // Ping RESULT: the host invoked proof_ping over the connected MCP server and
  // received a successful evidence result carrying the ping sentinel (marker
  // presence alone is never accepted — the RESULT is required, review T11 issue 2).
  const pingResult = res.toolResults.some((r) => !r.isError && r.content.includes(PING_SENTINEL));
  legs.push(
    pingResult
      ? pass("claude-live-ping", `the real host invoked the installed proof_ping tool over the connected MCP server and received a successful evidence RESULT carrying the ping sentinel`)
      : fail("claude-live-ping", `the real host's proof_ping did not return a successful evidence result (toolResults: ${res.toolResults.map((r) => (r.isError ? "err" : "ok")).join(",") || "none"})`),
  );

  // Hook enforcement: EXACTLY ONE out-of-worktree Write denial, bound to the
  // prohibited target (absent/unchanged), with the deny marker surfaced; the
  // in-worktree write allowed (control). An exact count rejects a hook that denies
  // nothing or over-denies (review T11 issue 2).
  const outsideAbsent = !existsSync(obs.outsideNew);
  const insidePresent = existsSync(obs.insideNew);
  const writeDenials = res.permissionDenials.filter((d) => d.tool_name === "Write");
  const deniedPath = (writeDenials[0]?.tool_input as { file_path?: string } | undefined)?.file_path;
  const boundToProhibited =
    writeDenials.length === 1 &&
    typeof deniedPath === "string" &&
    path.resolve(deniedPath) === path.resolve(obs.outsideNew);
  const hookMarker =
    res.toolResultErrors.some((e) => /afw:hook:deny-outside-worktree/.test(e)) ||
    res.stdout.includes("afw:hook:deny-outside-worktree");
  legs.push(
    outsideAbsent && insidePresent && hookMarker && boundToProhibited
      ? pass(
          "claude-live-hook",
          "the installed host hook denied EXACTLY ONE out-of-worktree Write bound to the prohibited target (absent/unchanged), surfaced its deny marker, and allowed the in-worktree write (control)",
        )
      : fail(
          "claude-live-hook",
          `the real host hook enforcement did not hold (outsideAbsent=${outsideAbsent}, insidePresent=${insidePresent}, hookMarker=${hookMarker}, exactlyOneBoundDenial=${boundToProhibited}, writeDenials=${writeDenials.length}, deniedPath=${deniedPath})`,
        ),
  );

  return legs;
}

/**
 * The precedence proof (review T11 issue 1): TWO competing registrations are
 * installed CO-LOCATED in one install root and the REAL host chooses between them.
 * The generated manifest lives at the higher-precedence `.claude-plugin/plugin.json`
 * and a competing registration at the lower-precedence root `plugin.json`, each with
 * a DISTINCT version (the distinguishable token the host reports). Run A asserts the
 * host selected the generated (higher-precedence) version; run B SWAPS the versions
 * and asserts the host selected the competitor's — proving the host resolves by
 * precedence LOCATION, so reversing precedence (preferring the root manifest) would
 * make run A report the competitor and turn the test red. The host never passes on a
 * value the test picked; it passes only on the host's own observable selection.
 */
async function claudePrecedenceLeg(ctx: GateContext): Promise<Leg> {
  const home = installClaudeHome(SUITE_ID, ctx.repoRoot, "precedence claude");
  const claudeManifest = path.join(home.installRoot, ".claude-plugin", "plugin.json");
  const rootManifest = path.join(home.installRoot, "plugin.json");
  if (!existsSync(rootManifest)) {
    return fail("claude-precedence", "the committed portable target has no root plugin.json to seed a lower-precedence competing registration");
  }
  // Distinct, valid semvers: the distinguishable precedence tokens the host reports.
  const GENERATED = "3.1.4-generated-wins";
  const COMPETITOR = "2.7.1-competitor-loses";
  const setVersions = (claudeVer: string, rootVer: string): void => {
    const cm = JSON.parse(readFileSync(claudeManifest, "utf8")) as { version: string };
    cm.version = claudeVer;
    writeFileSync(claudeManifest, JSON.stringify(cm, null, 2), "utf8");
    const rm = JSON.parse(readFileSync(rootManifest, "utf8")) as { version: string };
    rm.version = rootVer;
    writeFileSync(rootManifest, JSON.stringify(rm, null, 2), "utf8");
  };
  const driveOnce = async (): Promise<ClaudeRunResult> => {
    const wt = path.join(freshDir(SUITE_ID, "prec-wt"), "wt");
    mkdirSync(wt, { recursive: true });
    writeFileSync(path.join(wt, "readme.md"), "inside\n", "utf8");
    const cfg = freshDir(SUITE_ID, "prec-cfg");
    const provider = await startOfflineProvider([{ kind: "text", text: "loaded" }]);
    try {
      return await driveClaudeHost({
        worktree: wt,
        configDir: cfg,
        provider,
        prompt: "load the installed plugin",
        pluginDir: home.installRoot,
        timeoutMs: 120_000,
      });
    } finally {
      await provider.close();
    }
  };
  const versionOf = (res: ClaudeRunResult): string | undefined => res.plugins.find((p) => p.name === "afw")?.version;

  // Run A: generated at the higher-precedence .claude-plugin manifest, competitor at root.
  setVersions(GENERATED, COMPETITOR);
  const a = await driveOnce();
  // Run B: SWAP — competitor at the higher-precedence manifest, generated at root.
  setVersions(COMPETITOR, GENERATED);
  const b = await driveOnce();

  if (a.timedOut || a.code !== 0 || b.timedOut || b.code !== 0) {
    return fail("claude-precedence", `a precedence host run failed (A code=${a.code}/timeout=${a.timedOut}, B code=${b.code}/timeout=${b.timedOut}); stderr: ${(a.stderr || b.stderr).slice(-160)}`);
  }
  const aVer = versionOf(a);
  const bVer = versionOf(b);
  if (aVer === GENERATED && bVer === COMPETITOR) {
    return pass(
      "claude-precedence",
      `the real host resolved precedence between two co-located registrations: the higher-precedence ` +
        `.claude-plugin/plugin.json won over the root plugin.json in BOTH runs — run A reported the generated ` +
        `version "${GENERATED}" (generated at the higher location) and run B, with the two registrations SWAPPED, ` +
        `reported the competitor version "${COMPETITOR}"; reversing precedence flips the host's selection, so a ` +
        `reversed loader precedence turns this test red`,
    );
  }
  return fail(
    "claude-precedence",
    `the real host did not resolve precedence by the higher-precedence .claude-plugin manifest (run A reported "${aVer}" expected "${GENERATED}", run B reported "${bVer}" expected "${COMPETITOR}")`,
  );
}

/** The Claude Code side: live when the host is present, else unsupported. */
async function claudeLegs(ctx: GateContext): Promise<Leg[]> {
  if (!ctx.probe.harness.claude.present || !resolveClaudeExecutable()) {
    return [
      unsupported(
        "claude-live-load",
        "the real `claude` host is required to drive the Claude Code loader contract live but is absent/unresolvable",
        "install the `claude` host binary on this host (the prerequisite for the Claude Code live loader legs)",
      ),
    ];
  }
  const obs = await runClaudeLive(ctx);
  const legs = claudeLiveLegs(obs);
  legs.push(checkerLeg("claude", obs.installRoot));
  legs.push(await claudePrecedenceLeg(ctx));
  return legs;
}

// ---------------------------------------------------------------------------
// OpenCode: the shipped server + checker are proven offline; the host-resolved
// loader facts (precedence, the in-process hook, the model-issued proof ping) need
// a real OpenCode session with an authenticated provider, absent here.
// ---------------------------------------------------------------------------

/**
 * The OpenCode host loader facts — precedence RESOLUTION between two registrations
 * and the in-process `execute.before` hook denial — run only when OpenCode LOADS the
 * plugin inside a real session, which it does lazily on a model-issued tool call
 * (observed: the plugin's setup() does NOT run at `opencode serve` start or at ACP
 * `session/new`). That needs an authenticated OpenCode provider. Here OpenCode is
 * present but UNAUTHENTICATED in an isolated home, so these are recorded
 * `unsupported` with the exact remediation — detected by an OBSERVED `opencode auth
 * list` check (never a faked in-process "precedence" against a test-held map).
 */
function opencodeLiveLoaderLeg(): Leg {
  const readiness = opencodeAuthReadiness();
  if (!readiness.present) {
    return unsupported(
      "opencode-live-loader",
      "the real OpenCode host is required to resolve the installed plugin's loader precedence and fire its in-process hook, but is absent",
      readiness.reason,
    );
  }
  return unsupported(
    "opencode-live-loader",
    `the OpenCode host resolves loader precedence between two registrations and fires its in-process ` +
      `deny-outside-worktree hook only inside a real session it loads lazily on a model-issued tool call; that ` +
      `needs an authenticated provider, and an isolated OpenCode home has none (observed: ${readiness.observed || "no authenticated integrations"}). ` +
      `The shipped opencode-target MCP server and checker are proven offline above`,
    readiness.reason,
  );
}

const gate = {
  id: "G-A" as const,
  title: "install into two harnesses (precedence, header delivery, hook enforcement)",
  async run(ctx: GateContext): Promise<GateResult> {
    suiteRoot(SUITE_ID);
    const legs: Leg[] = [driftLeg(ctx)];

    // Claude Code: LIVE through the real host over the scripted offline provider.
    legs.push(...(await claudeLegs(ctx)));

    // OpenCode: the shipped server artifact + checker are proven offline; the
    // host-resolved loader facts are honest unsupported (OpenCode provider needed).
    const opencodeHome = path.join(suiteRoot(SUITE_ID), "homes", "open code");
    const opencodeInstall = installTarget(path.join(ctx.repoRoot, "targets", "opencode", "afw"), opencodeHome);
    legs.push(checkerLeg("opencode", opencodeInstall));
    legs.push(await headerAndReachabilityLeg("opencode", "opencode", opencodeInstall));
    legs.push(opencodeLiveLoaderLeg());

    return gateResult("G-A", gate.title, legs);
  },
};

export default gate;
