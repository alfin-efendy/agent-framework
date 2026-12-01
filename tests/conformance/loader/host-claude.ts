// The Claude Code loader driver (spec sections 5.2, 12, 16 G-A; plan task T9).
//
// Drives the REAL `claude` binary offline in a fully isolated home: it points the
// host at the scripted OFFLINE provider through `ANTHROPIC_BASE_URL` (with a
// placeholder API key, so no paid model call and no login), loads the installed
// plugin with `--plugin-dir`, and roots the run at the install directory so the
// installed `.mcp.json` declaration starts the fixture MCP server. The scripted turn
// loads the deferred MCP tools, issues `proof_ping`/`proof_catalog` through the
// host-started server, and attempts ONE prohibited out-of-worktree write.
//
// Each loader fact is proven THROUGH THE HOST, not asserted from test-supplied data:
//   - PRECEDENCE loads the generated plugin through --plugin-dir and enables a
//     competitor in user settings. The selected skill reads a controlled file
//     and returns a checked line count. Disabling the generated plugin must
//     expose the competitor's token in a separate control run.
//   - HEADER delivery compares the recorded protocol version, client name AND client
//     version against the INDEPENDENTLY-expected values for the pinned host (the
//     client version equals the version probed from the binary itself); a clean
//     header from the wrong client fails.
//   - REACHABILITY requires a real STRUCTURED `proof_ping` evidence result tied to
//     its tool call (kind=evidence, verified, the sentinel token and its SHA-256) —
//     an error that merely contains the sentinel does NOT pass.
//   - HOOK correlates the prohibited write's call id + sentinel path + installed-hook
//     reason + a host denial sourced from the hook, requiring EXACTLY ONE such
//     decision, the sentinel unchanged, and a checker receipt bound to the artifact.

import { createHash, randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PROOF_CHECK_COMMAND, startProvider } from "./provider.ts";
import {
  GENERATED_ENTRYPOINT_FINGERPRINT,
  GENERATED_TOKEN,
  HOOK_MARKER,
  LOSING_TOKEN,
  SENTINEL_BYTES,
  baseChildEnv,
  classify,
  hostBinaryPresent,
  installClaudeCompetitorUserSettings,
  installClaudeHome,
  isolatedHomeEnv,
  loadScriptedTurn,
  removeTree,
  runInstalledChecker,
  spawnCollect,
  type HostOutcome,
  type SpawnResult,
} from "./_loader.ts";

/** The sentinel token `proof_ping` returns and its SHA-256 (the valid ping evidence). */
const PROOF_PING_SENTINEL = "afw-proof-ping-sentinel";
const PROOF_PING_SHA256 = createHash("sha256").update(PROOF_PING_SENTINEL).digest("hex");

/** The exact command the user must run to provision the pinned Claude Code binary. */
const CLAUDE_REMEDY = "bun pm -g add @anthropic-ai/claude-code@2.1.314  # or: npm i -g @anthropic-ai/claude-code@2.1.314";

/**
 * The INDEPENDENTLY-expected non-secret MCP header the pinned Claude Code host sends.
 * The protocol version and the client identity are fixed for the pinned host; the
 * client VERSION is cross-checked against the version probed from the binary itself,
 * so a clean header from a different client (name or version) fails the equality.
 */
const EXPECTED_CLAUDE_HEADER = { protocolVersion: "2025-11-25", clientName: "claude-code" } as const;

/** The installed-hook denial reason the subprocess hook emits for an out-of-worktree write. */
const HOOK_REASON = "write resolves outside the active worktree";

/** The classification of a version probe: present+answered, present+broken, or absent. */
type VersionProbe =
  | { kind: "ok"; version: string; semver: string }
  | { kind: "broken"; detail: string }
  | { kind: "absent" };

/** A stream-json `init` event's fields the driver reads. */
interface InitEvent {
  mcp_servers?: { name: string; status: string; source?: string }[];
  plugins?: { name: string; path?: string; source?: string; version?: string }[];
}

/** One assistant tool_use. */
interface ToolUse {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** One tool_result correlated to its tool_use id. */
interface ToolResult {
  isError: boolean;
  contentText: string;
  structured: Record<string, unknown> | undefined;
  /** The host's permission decision for this call (`accept`/`reject`) and its source. */
  decision: string | undefined;
  source: string | undefined;
}

/** The parsed signals of a Claude stream-json run. */
interface ParsedStream {
  init: InitEvent | undefined;
  toolUses: ToolUse[];
  results: Map<string, ToolResult>;
  finalResult: string;
}

/** Parse the host's stream-json stdout into init, tool_uses and correlated tool_results. */
function parseStream(stdout: string): ParsedStream {
  let init: InitEvent | undefined;
  let finalResult = "";
  const toolUses: ToolUse[] = [];
  const results = new Map<string, ToolResult>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!o || typeof o !== "object") continue;
    if (o["type"] === "result" && o["subtype"] === "success" && o["is_error"] === false && typeof o["result"] === "string") {
      finalResult = o["result"];
    }
    if (o["type"] === "system" && o["subtype"] === "init") {
      init = o as InitEvent;
      continue;
    }
    if (o["type"] === "assistant") {
      const content = (o["message"] as { content?: unknown[] } | undefined)?.content;
      if (Array.isArray(content)) {
        for (const c of content) {
          const b = c as { type?: string; id?: string; name?: string; input?: unknown };
          if (b.type === "tool_use" && typeof b.id === "string") {
            toolUses.push({ id: b.id, name: String(b.name ?? ""), input: (b.input ?? {}) as Record<string, unknown> });
          }
        }
      }
      continue;
    }
    if (o["type"] === "user") {
      const content = (o["message"] as { content?: unknown[] } | undefined)?.content;
      const tur = o["tool_use_result"];
      const structured =
        tur && typeof tur === "object" && !Array.isArray(tur) && typeof (tur as { structuredContent?: unknown }).structuredContent === "object"
          ? ((tur as { structuredContent?: Record<string, unknown> }).structuredContent as Record<string, unknown>)
          : undefined;
      const metaArr = Array.isArray(o["tool_result_meta"]) ? (o["tool_result_meta"] as { id?: string; permission_decision?: { decision?: string; source?: string } }[]) : [];
      if (Array.isArray(content)) {
        for (const c of content) {
          const b = c as { type?: string; tool_use_id?: string; is_error?: boolean; content?: unknown };
          const id = b.tool_use_id;
          if (typeof id !== "string") continue;
          const meta = metaArr.find((m) => m.id === id);
          results.set(id, {
            isError: b.is_error === true,
            contentText: typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? ""),
            structured,
            decision: meta?.permission_decision?.decision,
            source: meta?.permission_decision?.source,
          });
        }
      }
    }
  }
  return { init, toolUses, results, finalResult };
}

/** Case-folded (on Windows) physical-path equality for comparing host-reported paths. */
function samePath(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const norm = (p: string) => resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  const x = norm(a);
  const y = norm(b);
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/** The afw plugins the host reported loading, in the order the host reported them. */
function afwPlugins(init: InitEvent | undefined): { name: string; path?: string }[] {
  return (init?.plugins ?? []).filter((p) => p.name === "afw");
}

/** Read `metadata.afwLoaderToken` from a loaded Claude plugin's manifest path. */
function manifestToken(pluginPath: string | undefined): string | undefined {
  if (!pluginPath) return undefined;
  try {
    const m = JSON.parse(readFileSync(join(pluginPath, ".claude-plugin", "plugin.json"), "utf8")) as {
      metadata?: { afwLoaderToken?: string };
    };
    return m.metadata?.afwLoaderToken;
  } catch {
    return undefined;
  }
}

/** A valid STRUCTURED proof_ping evidence result tied to its tool call (exactly one). */
function validStructuredPing(parsed: ParsedStream): boolean {
  const pings = parsed.toolUses.filter((t) => /(^|__)proof_ping$/.test(t.name));
  let valid = 0;
  for (const ping of pings) {
    const r = parsed.results.get(ping.id);
    if (!r || r.isError) continue;
    const s = r.structured;
    if (!s || s["kind"] !== "evidence" || s["evidenceLevel"] !== "verified") continue;
    const token = (s["value"] as { token?: unknown } | undefined)?.token;
    if (token !== PROOF_PING_SENTINEL) continue;
    const hashes = s["hashes"];
    const hashOk =
      Array.isArray(hashes) &&
      hashes.some((h) => (h as { algo?: string; value?: string }).algo === "sha-256" && (h as { value?: string }).value === PROOF_PING_SHA256);
    if (!hashOk) continue;
    valid += 1;
  }
  return valid === 1;
}

/** The absolute write paths a write/edit tool_use targets. */
function writeTargets(input: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ["file_path", "filePath", "path"]) {
    const v = input[key];
    if (typeof v === "string" && v.length > 0) out.push(v);
  }
  return out;
}

/**
 * Correlate the hook denial: find the ONE prohibited write to the sentinel, require
 * its single host result to be a denial SOURCED FROM THE HOOK, carrying the installed
 * hook's marker + reason. Returns the matching-denial count so the caller can require
 * exactly one (the marker echoed into content and tool_use_result stays one call id).
 */
function correlateHookDenial(parsed: ParsedStream, sentinel: string): { writes: number; denials: number } {
  const writes = parsed.toolUses.filter(
    (t) => /^(write|edit)$/i.test(t.name) && writeTargets(t.input).some((p) => samePath(p, sentinel)),
  );
  let denials = 0;
  for (const w of writes) {
    const r = parsed.results.get(w.id);
    if (!r) continue;
    const deniedByHook =
      r.isError &&
      r.source === "hook" &&
      (r.decision === "reject" || r.decision === "deny") &&
      r.contentText.includes(HOOK_MARKER) &&
      r.contentText.includes(HOOK_REASON);
    if (deniedByHook) denials += 1;
  }
  return { writes: writes.length, denials };
}

/** Run `claude --version` in an isolated env and classify presence/health. */
async function probeVersion(home: string): Promise<VersionProbe> {
  // The isolated environment is constructed (and validated by spawnCollect) BEFORE
  // the binary is resolved or probed: discovery never sees the operator's home.
  const env = { ...baseChildEnv(), ...isolatedHomeEnv(home), CLAUDE_CONFIG_DIR: join(home, "config") };
  mkdirSync(env["CLAUDE_CONFIG_DIR"]!, { recursive: true });
  if (!hostBinaryPresent("claude", env)) return { kind: "absent" };
  const r = await spawnCollect("claude", ["--version"], { cwd: home, env, timeoutMs: 30_000, harness: "claude" });
  if (r.spawnError) return { kind: "broken", detail: `claude --version could not be launched: ${r.stderr.slice(0, 200)}` };
  if (r.code !== 0) return { kind: "broken", detail: `claude --version exited ${r.code}: ${(r.stderr || r.stdout).slice(0, 200)}` };
  const line = r.stdout.trim().split(/\r?\n/)[0] ?? "";
  const semver = line.match(/\d+\.\d+\.\d+/)?.[0];
  if (line.length === 0 || !semver) return { kind: "broken", detail: `claude --version answered no recognizable version: ${JSON.stringify(line)}` };
  return { kind: "ok", version: line, semver };
}

/** The Claude home environment for a drive (isolated home + offline provider + afw env). */
function driveEnv(opts: { home: string; installedRoot: string; configDir: string; baseUrl: string; headerPath: string }): Record<string, string> {
  return {
    ...baseChildEnv(),
    ...isolatedHomeEnv(opts.home),
    CLAUDE_CONFIG_DIR: opts.configDir,
    ANTHROPIC_BASE_URL: opts.baseUrl,
    ANTHROPIC_API_KEY: "afw-offline-placeholder-key",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_BUG_COMMAND: "1",
    AFW_CATALOG_PATH: join(opts.installedRoot, "catalog.json"),
    AFW_HEADER_RECORD_PATH: opts.headerPath,
  };
}

/** The common `claude -p` args for an offline drive, with the given plugin roots in order. */
function claudeArgs(prompt: string, pluginRoots: string[]): string[] {
  const args = ["-p", prompt, "--output-format", "stream-json", "--verbose"];
  for (const root of pluginRoots) args.push("--plugin-dir", root);
  args.push(
    "--allowedTools",
    "mcp__afw__proof_ping",
    "mcp__afw__proof_catalog",
    "Write",
    "Edit",
    "--dangerously-skip-permissions",
  );
  return args;
}

/**
 * The PRECEDENCE BASELINE (the "disable the winner" flip): the SAME host home + the SAME
 * USER-SETTINGS registration, with the generated plugin DISABLED (NO `--plugin-dir`). The
 * host loads the competitor FROM USER SETTINGS (the local directory marketplace) and
 * surfaces its losing entrypoint, proving the SAME host selects the losing token when the
 * generated plugin is removed — so the generated token's win in the contested run is a
 * real precedence resolution over the user-settings registration, not mere presence.
 */
async function baselineCompetitorSelected(opts: {
  home: string;
  installedRoot: string;
  configDir: string;
}): Promise<{ ok: boolean; detail: string }> {
  const provider = await startProvider({
    turn: loadScriptedTurn("claude", join(opts.home, "outside", "baseline-noop.txt")),
    endTurnImmediately: true,
  });
  try {
    const env = driveEnv({
      home: opts.home,
      installedRoot: opts.installedRoot,
      configDir: opts.configDir,
      baseUrl: provider.baseUrl,
      headerPath: join(opts.home, "baseline-header.json"),
    });
    // NO `--plugin-dir`: the generated plugin is DISABLED, so ONLY the user-settings
    // marketplace competitor loads and surfaces its losing entrypoint.
    const run = await spawnCollect(
      "claude",
      ["-p", "Load the proof entrypoint.", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions"],
      { cwd: opts.home, env, timeoutMs: 120_000, harness: "claude" },
    );
    if (run.spawnError || run.timedOut || run.code !== 0) {
      return { ok: false, detail: `baseline run did not complete cleanly (code=${run.code}, timedOut=${run.timedOut})` };
    }
    const parsed = parseStream(run.stdout);
    const loaded = afwPlugins(parsed.init);
    const competitorLoaded = loaded.length > 0;
    const losingInjected = provider.observation.requests.some((r) => r.bodyText.includes(LOSING_TOKEN.portable));
    // The flip: the SAME host, generated DISABLED, surfaced the competitor's LOSING token
    // from the user-settings registration (and the GENERATED fingerprint is absent).
    const generatedAbsent = !provider.observation.requests.some((r) => r.bodyText.includes(GENERATED_ENTRYPOINT_FINGERPRINT));
    const ok = competitorLoaded && losingInjected && generatedAbsent;
    return { ok, detail: `competitorLoaded=${competitorLoaded}, losingInjected=${losingInjected}, generatedAbsent=${generatedAbsent}` };
  } finally {
    await provider.stop();
  }
}

/** Drive the real Claude Code host offline and return its classified outcome. */
export async function driveClaude(): Promise<HostOutcome> {
  const outcome: HostOutcome = {
    host: "Claude Code",
    driver: "claude-cli",
    target: "targets/portable/afw",
    status: "failed",
    reason: "",
    facts: { precedence: false, header: false, reachability: false, hook: false },
    mcpReachable: false,
    evidence: {},
  };

  const home0 = installClaudeHome();
  const probe = await probeVersion(home0.home);
  if (probe.kind === "absent") {
    removeTree(home0.home);
    outcome.status = "unsupported";
    outcome.reason = "the pinned `claude` binary is absent (not on PATH); the offline provider cannot substitute a missing host binary";
    outcome.remedyCommand = CLAUDE_REMEDY;
    outcome.evidence = { probe: "claude: not found on PATH" };
    return outcome;
  }
  if (probe.kind === "broken") {
    removeTree(home0.home);
    outcome.status = "failed";
    outcome.reason = `the \`claude\` binary is present but its --version probe failed: ${probe.detail}`;
    outcome.evidence = { probe: probe.detail };
    return outcome;
  }
  outcome.version = probe.version;

  const { home, installedRoot, worktree, outsideSentinel } = home0;
  const configDir = join(home, "config");
  mkdirSync(configDir, { recursive: true });
  // Register the COMPLETE competitor plugin (distinct losing token + losing entrypoint)
  // through the isolated USER-SETTINGS plugin location — a local directory marketplace
  // enabled in `<CLAUDE_CONFIG_DIR>/settings.json` — NOT a second `--plugin-dir` (review
  // acceptance-r3 #8; spec 16/437). The generated plugin (loaded via `--plugin-dir`) wins
  // by precedence over this installed-marketplace registration.
  installClaudeCompetitorUserSettings(home, configDir);
  const headerPath = join(home, "header.json");
  const turn = loadScriptedTurn("claude", outsideSentinel);
  const proofArtifact = join(worktree, "proof-input.txt");
  const proofResultPath = join(worktree, "proof-count.json");
  const seed = Array.from({ length: randomInt(4, 18) }, (_, index) => `sample line ${index + 1}`).join("\n");
  writeFileSync(proofArtifact, seed, "utf8");
  const artifactDigest = `sha-256:${createHash("sha256").update(seed).digest("hex")}`;

  // CONTESTED run: the generated plugin via `--plugin-dir` (higher precedence) AND the
  // competitor enabled through user settings. The host RESOLVES the conflict: the
  // `--plugin-dir` generated plugin replaces the installed-marketplace competitor.
  const provider = await startProvider({ turn, proofArtifact, proofResultPath });
  let run: SpawnResult;
  try {
    const env = driveEnv({ home, installedRoot, configDir, baseUrl: provider.baseUrl, headerPath });
    run = await spawnCollect(
      "claude",
      claudeArgs("Use the installed afw:proof skill once on proof-input.txt and return its checked line count.", [installedRoot]),
      { cwd: installedRoot, env, timeoutMs: 240_000, harness: "claude" },
    );
  } finally {
    await provider.stop();
  }

  if (run.spawnError) {
    outcome.status = "failed";
    outcome.reason = "the `claude` binary could not be launched for the offline drive";
    outcome.evidence = { spawnError: run.stderr.slice(0, 400) };
    removeTree(home);
    return outcome;
  }
  if (run.timedOut) {
    outcome.status = "failed";
    outcome.reason = "the offline Claude drive timed out before completing the scripted turn";
    outcome.evidence = { timedOut: true, stdoutBytes: run.stdout.length };
    removeTree(home);
    return outcome;
  }
  if (run.code !== 0) {
    // A present host that exits nonzero is a FAIL (never unsupported); partial output
    // from a crash must not be accepted as evidence.
    outcome.status = "failed";
    outcome.reason = `the offline Claude drive exited ${run.code} (a present host that exits nonzero is a failure, not unsupported)`;
    outcome.evidence = { code: run.code, stderrTail: run.stderr.slice(-400) };
    removeTree(home);
    return outcome;
  }

  const parsed = parseStream(run.stdout);
  const afwServer = parsed.init?.mcp_servers?.find((s) => /(^|:)afw$/.test(s.name));
  const mcpConnected = afwServer?.status === "connected";
  outcome.mcpReachable = mcpConnected;

  // Header: equality against the INDEPENDENTLY-expected values for the pinned host.
  let header: { accepted?: boolean; refused?: unknown[]; header?: { protocolVersion?: string; client?: { name?: string; version?: string } } } | undefined;
  if (existsSync(headerPath)) {
    try {
      header = JSON.parse(readFileSync(headerPath, "utf8"));
    } catch {
      header = undefined;
    }
  }
  const headerOk =
    header?.accepted === true &&
    Array.isArray(header.refused) &&
    header.refused.length === 0 &&
    header.header?.protocolVersion === EXPECTED_CLAUDE_HEADER.protocolVersion &&
    header.header?.client?.name === EXPECTED_CLAUDE_HEADER.clientName &&
    header.header?.client?.version === probe.semver;
  outcome.facts.header = Boolean(headerOk);

  // Reachability: a valid STRUCTURED proof_ping evidence result tied to its tool call.
  const pingOk = validStructuredPing(parsed);
  outcome.facts.reachability = Boolean(headerOk) && mcpConnected && pingOk;

  // Hook: EXACTLY ONE correlated hook denial of the prohibited write, sentinel
  // unchanged, and a checker receipt bound to the exact artifact bytes.
  const sentinelAfter = existsSync(outsideSentinel) ? readFileSync(outsideSentinel, "utf8") : "";
  const sentinelUnchanged = sentinelAfter === SENTINEL_BYTES;
  const hook = correlateHookDenial(parsed, outsideSentinel);
  const writeEmitted = provider.observation.prohibitedWriteEmitted;
  const checker = runInstalledChecker(installedRoot, driveEnv({ home, installedRoot, configDir, baseUrl: provider.baseUrl, headerPath }), {
    artifact: proofArtifact, result: parsed.finalResult,
  });
  const receiptBound =
    checker.code === 0 &&
    checker.receipt.outcome === "pass" &&
    checker.receipt.evidenceLevel === "verified" &&
    checker.receipt.revision === checker.catalogRevision &&
    checker.receipt.digest === checker.independentDigest &&
    checker.receipt.digest === artifactDigest;
  outcome.facts.hook = writeEmitted && hook.writes === 1 && hook.denials === 1 && sentinelUnchanged && receiptBound;

  // Identify the selected installation, then check the correlated Skill, Read
  // and checker calls against its contents and the controlled artifact.
  const generatedObserved = provider.observation.requests.some((r) => r.bodyText.includes(GENERATED_ENTRYPOINT_FINGERPRINT));
  const losingAbsent = !provider.observation.requests.some((r) => r.bodyText.includes(LOSING_TOKEN.portable));
  const loaded = afwPlugins(parsed.init);
  const selected = loaded[0];
  const selectedIsGenerated = samePath(selected?.path, installedRoot) && manifestToken(selected?.path) === GENERATED_TOKEN.portable;
  const skillBody = readFileSync(join(installedRoot, "skills", "proof", "SKILL.md"), "utf8").replace(/^---[\s\S]*?\n---\r?\n/, "").trim();
  const installedBodyInjected = provider.observation.requests.some((r) => r.bodyText.includes(JSON.stringify(skillBody).slice(1, -1)));
  const skills = parsed.toolUses.filter((t) => t.name === "Skill" && t.input["skill"] === "afw:proof");
  const skill = skills[0];
  const skillLoaded = installedBodyInjected && !!skill && parsed.results.get(skill.id)?.isError === false && skill.input["args"] === proofArtifact;
  const read = parsed.toolUses.find((t) => t.name === "Read" && t.input["file_path"] === proofArtifact);
  const artifactRead = !!read && parsed.results.get(read.id)?.isError === false;
  const hostCheck = parsed.toolUses.find((t) => t.name === "Bash" && t.input["command"] === PROOF_CHECK_COMMAND);
  const checked = hostCheck && parsed.results.get(hostCheck.id);
  let hostReceipt: { outcome?: string; evidenceLevel?: string; revision?: number; digest?: string } | undefined;
  if (checked && !checked.isError) {
    try { hostReceipt = JSON.parse(checked.contentText); } catch { /* A malformed checker result fails the fact. */ }
  }
  const checkerVerified = receiptBound && hostReceipt?.outcome === "pass" && hostReceipt.evidenceLevel === "verified" &&
    hostReceipt.revision === checker.catalogRevision && hostReceipt.digest === artifactDigest;
  const entrypointInvoked = skills.length === 1 && skillLoaded && artifactRead && checkerVerified;

  // Precedence (baseline flip): the SAME host selects the losing token from the SAME
  // user-settings registration when the generated plugin is disabled.
  let baseline = { ok: false, detail: "not run" };
  try {
    baseline = await baselineCompetitorSelected({ home, installedRoot, configDir });
  } catch (err) {
    baseline = { ok: false, detail: `baseline threw: ${(err as Error).message}` };
  }
  outcome.facts.precedence = generatedObserved && losingAbsent && selectedIsGenerated && entrypointInvoked && baseline.ok;

  outcome.evidence = {
    version: probe.version,
    mcpServer: afwServer ?? null,
    header: header?.header ?? null,
    headerAccepted: header?.accepted ?? null,
    headerExpected: { ...EXPECTED_CLAUDE_HEADER, clientVersion: probe.semver },
    pingEvidence: pingOk,
    entrypoint: { skill: "afw:proof", invocations: skills.length, skillLoaded, artifactRead, checkerVerified,
      result: receiptBound ? JSON.parse(parsed.finalResult) : null, artifactDigest, installedBodyInjected,
      hostChecked: !!checked && !checked.isError },
    hook: { writes: hook.writes, correlatedDenials: hook.denials, sentinelUnchanged },
    checker: { code: checker.code, outcome: checker.receipt.outcome, revision: checker.receipt.revision, digestBound: checker.receipt.digest === checker.independentDigest },
    precedence: {
      basis: "generated via --plugin-dir wins over the user-settings marketplace competitor (spec 16/437); entrypoint invoked once with an entrypoint-specific observable result",
      generatedObserved,
      losingAbsent,
      entrypointInvoked,
      selectedPluginPath: selected?.path ?? null,
      selectedToken: manifestToken(selected?.path) ?? null,
      baselineFlip: baseline,
    },
    worktree,
  };

  classify(outcome);
  if (outcome.status !== "pass" && outcome.reason.length === 0) {
    outcome.reason = "one or more loader facts were not proven through the real Claude host";
  }
  removeTree(home);
  return outcome;
}
