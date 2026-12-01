// The OpenCode loader driver (spec sections 5.2, 12, 16 G-A; plan task T9).
//
// Drives the REAL `opencode` binary offline in a fully isolated home: it configures
// a local OpenAI-compatible provider that points at the scripted OFFLINE provider
// (with a placeholder key, so no paid model call and no login), loads the installed
// plugin, and roots the run at the install directory so the plugin's registered MCP
// declaration starts the fixture server.
//
// Each loader fact is proven THROUGH THE HOST:
//   - PRECEDENCE is a genuine two-candidate resolution in ONE config. Both the
//     generated plugin and a COMPLETE competitor plugin (distinct losing token) are
//     registered in the host's real `plugin[]` config array, both declaring id `afw`;
//     the host resolves which one's `setup()` publishes the shared storage token
//     (OpenCode is first-wins). The CONTESTED run registers the generated plugin
//     FIRST (higher precedence) and the host publishes the generated token; a
//     BASELINE run with the generated plugin DISABLED publishes the competitor's
//     losing token — proving the generated token won by precedence, not presence. The
//     token is read from the host's EXACT storage key (never a wildcard first-match).
//   - HEADER delivery compares the recorded protocol version, client name AND client
//     version against the INDEPENDENTLY-expected values for the pinned host.
//   - REACHABILITY is recorded as the host's MCP-connect + installed tool
//     enumeration (spec 5.2 "the MCP server is reachable"). OpenCode routes external
//     MCP tools through Code Mode and connects an external stdio server AFTER a
//     headless `run` finalizes its model tool catalog, so a model-issued `proof_ping`
//     is genuinely not obtainable in this run mode; that limitation is recorded
//     transparently (never claimed as a model-issued ping / the full G-A ping leg).
//   - HOOK correlates the ONE prohibited write (its sentinel-targeted input, the
//     installed-hook marker, the error status and the not-executed flag in a SINGLE
//     tool record), requiring exactly one such denial, the sentinel unchanged, and a
//     checker receipt bound to the artifact.

import { Database } from "bun:sqlite";
import { validate } from "@afw/schemas";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isOpencodePing, startProvider, type ObservedRequest, type ProviderObservation } from "./provider.ts";
import {
  GENERATED_TOKEN,
  HOOK_MARKER,
  LOSING_TOKEN,
  SENTINEL_BYTES,
  baseChildEnv,
  classify,
  hostBinaryPresent,
  installOpencodeCompetitorInHome,
  installOpencodeHome,
  isolatedHomeEnv,
  loadScriptedTurn,
  opencodeStorageKey,
  removeTree,
  runInstalledChecker,
  spawnCollect,
  type HostOutcome,
  type SpawnResult,
} from "./_loader.ts";

const PROOF_PING_SENTINEL = "afw-proof-ping-sentinel";
const PROOF_PING_SHA256 = createHash("sha256").update(PROOF_PING_SENTINEL).digest("hex");

/** The exact command the user must run to provision the pinned OpenCode binary. */
const OPENCODE_REMEDY = "bun pm -g add @opencode/cli@2.2.5  # or: npm i -g @opencode/cli@2.2.5";

/** A shell command that holds a turn open ~3.5s while the plugin MCP server connects. */
const WARMUP_SLEEP = 'bun -e "Bun.sleepSync(3500)"';

/** The INDEPENDENTLY-expected non-secret MCP header the pinned OpenCode host sends. */
const EXPECTED_OPENCODE_HEADER = { protocolVersion: "2025-11-25", clientName: "opencode" } as const;

/** The classification of a version probe. */
type VersionProbe =
  | { kind: "ok"; version: string; semver: string }
  | { kind: "broken"; detail: string }
  | { kind: "absent" };

/** Write the isolated OpenCode config (local provider + the given plugin roots, in order). */
function writeOpencodeConfig(opts: { configHome: string; baseUrl: string; plugins: string[] }): string {
  const dir = join(opts.configHome, "opencode");
  mkdirSync(dir, { recursive: true });
  const config = {
    $schema: "https://opencode.ai/config.json",
    model: "local/coder",
    provider: {
      local: {
        npm: "@ai-sdk/openai-compatible",
        name: "AFW Offline Provider",
        options: { baseURL: `${opts.baseUrl}/v1`, apiKey: "afw-offline-placeholder-key" },
        models: { coder: { name: "coder", tools: true } },
      },
    },
    plugin: opts.plugins,
  };
  const path = join(dir, "opencode.json");
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return path;
}

/** The isolated OpenCode environment for a drive. */
function driveEnv(opts: { home: string; installedRoot: string; configPath: string; headerPath: string }): Record<string, string> {
  return {
    ...baseChildEnv(),
    ...isolatedHomeEnv(opts.home),
    OPENCODE_CONFIG: opts.configPath,
    AFW_CATALOG_PATH: join(opts.installedRoot, "catalog.json"),
    AFW_HEADER_RECORD_PATH: opts.headerPath,
  };
}

/** Parse a kv value (a JSON string, or a bare quoted string). */
function parseKvValue(value: string): string | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed === "string" && parsed.length > 0) return parsed;
  } catch {
    const stripped = value.replace(/^"|"$/g, "");
    if (stripped.length > 0) return stripped;
  }
  return undefined;
}

/**
 * Read the loader token the loaded plugin PUBLISHED to the host's kv storage, from
 * the EXACT key for plugin id `afw`, rejecting an ambiguous result. A wildcard
 * first-match is never accepted: the exact key must hold a single value, or (if the
 * host's key encoding differs) the afw-scoped pattern must resolve to exactly one
 * distinct value.
 */
function readPublishedToken(home: string): string | undefined {
  const db = join(home, "env", "xdg-data", "opencode", "opencode.db");
  if (!existsSync(db)) return undefined;
  const exactKey = opencodeStorageKey("afw", "afwLoaderToken");
  try {
    const sql = new Database(db, { readonly: true });
    try {
      const exact = sql.query("SELECT value FROM kv WHERE key = ?").all(exactKey) as { value: string }[];
      if (exact.length === 1) return parseKvValue(exact[0]!.value);
      if (exact.length > 1) return undefined; // ambiguous — reject
      const rows = sql.query("SELECT key, value FROM kv WHERE key LIKE 'plugin:%:afwLoaderToken'").all() as { key: string; value: string }[];
      const distinct = new Set(rows.map((r) => parseKvValue(r.value)).filter((v): v is string => v !== undefined));
      return distinct.size === 1 ? [...distinct][0] : undefined;
    } finally {
      sql.close();
    }
  } catch {
    return undefined;
  }
}

/** Run `opencode --version` in an isolated env and classify presence/health. */
async function probeVersion(home: string): Promise<VersionProbe> {
  // The isolated environment is constructed (and validated by spawnCollect) BEFORE
  // the binary is resolved or probed: discovery never sees the operator's home.
  const env = { ...baseChildEnv(), ...isolatedHomeEnv(home) };
  if (!hostBinaryPresent("opencode", env)) return { kind: "absent" };
  const r = await spawnCollect("opencode", ["--version"], { cwd: home, env, timeoutMs: 30_000, harness: "opencode" });
  if (r.spawnError) return { kind: "broken", detail: `opencode --version could not be launched: ${r.stderr.slice(0, 200)}` };
  if (r.code !== 0) return { kind: "broken", detail: `opencode --version exited ${r.code}: ${(r.stderr || r.stdout).slice(0, 200)}` };
  const line = r.stdout.trim().split(/\r?\n/)[0] ?? "";
  const semver = line.match(/\d+\.\d+\.\d+/)?.[0];
  if (line.length === 0 || !semver) return { kind: "broken", detail: `opencode --version answered no recognizable version: ${JSON.stringify(line)}` };
  return { kind: "ok", version: line, semver };
}

/** Case-folded (on Windows) physical-path equality. */
function samePath(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const norm = (p: string) => resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  const x = norm(a);
  const y = norm(b);
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/** One OpenCode `tool_use` part. */
interface OcToolPart {
  tool: string;
  callID?: string | undefined;
  status: string;
  input: Record<string, unknown>;
  error: string;
  executed: boolean | undefined;
  /** The tool's OWN correlated result text (so a ping result is read from its own part,
   * never from a substring found anywhere in stdout — review acceptance-r3 #7). */
  output: unknown;
  structured: unknown;
}

/** Parse the OpenCode `--format json` stdout into its tool_use parts. */
export function parseOpencodeToolParts(stdout: string): OcToolPart[] {
  const parts: OcToolPart[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!o || typeof o !== "object" || o["type"] !== "tool_use") continue;
    const part = o["part"] as { tool?: string; callID?: string; id?: string; state?: Record<string, unknown> } | undefined;
    const state = part?.state ?? {};
    const meta = (state["metadata"] ?? {}) as { structuredContent?: unknown; isError?: boolean; providerResult?: { executed?: boolean }; providerCall?: { executed?: boolean } };
    parts.push({
      tool: String(part?.tool ?? ""),
      callID: part?.callID ?? part?.id,
      status: String(state["status"] ?? ""),
      input: (state["input"] ?? {}) as Record<string, unknown>,
      error: meta.isError === true ? "MCP tool error" : String(state["error"] ?? ""),
      executed: meta.providerResult?.executed ?? meta.providerCall?.executed,
      output: state["output"],
      structured: meta.structuredContent,
    });
  }
  return parts;
}

function validPingResult(part: OcToolPart): boolean {
  if (part.status !== "completed" || part.error || part.executed === false) return false;
  let value = part.structured ?? part.output;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return false;
    }
  }
  if (value && typeof value === "object" && "structuredContent" in value) {
    if ("isError" in value && value.isError !== false) return false;
    value = value.structuredContent;
  }
  if (!validate("outcome", value).ok) return false;
  const s = value as { kind?: string; evidenceLevel?: string; value?: { token?: string }; hashes?: { algo?: string; value?: string }[] } | undefined;
  return s?.kind === "evidence" && s.evidenceLevel === "verified" && s.value?.token === PROOF_PING_SENTINEL &&
    Array.isArray(s.hashes) && s.hashes.some((h) => h?.algo === "sha-256" && h.value === PROOF_PING_SHA256);
}

/** Join the issuing request's exact catalog name and wire ID to one terminal result. */
export function classifyModelPing(
  toolParts: OcToolPart[],
  advertisedRequests: Pick<ObservedRequest, "advertisedTools" | "catalogStatus">[],
  issued: ProviderObservation["issued"],
) {
  const catalogObserved = advertisedRequests.some((r) => r.catalogStatus === "observed") &&
    !advertisedRequests.some((r) => r.catalogStatus === "malformed");
  const advertised = advertisedRequests.some((r) => r.advertisedTools.some(isOpencodePing));
  const pingCalls = issued.filter((c) => isOpencodePing(c.name));
  const issuedPing = pingCalls.length > 0;
  const terminal = toolParts.filter((p) => isOpencodePing(p.tool) && (p.status === "completed" || p.status === "error"));
  const call = pingCalls[0];
  const part = terminal[0];
  const valid = catalogObserved && pingCalls.length === 1 && terminal.length === 1 && call && part && call.id.length > 0 &&
    advertisedRequests[call.requestIndex]?.catalogStatus === "observed" &&
    advertisedRequests[call.requestIndex]?.advertisedTools.includes(call.name) &&
    part.tool === call.name && part.callID === call.id && validPingResult(part);
  const correlated = valid ? "valid" : terminal.length > 0 ? "error" : "none";
  const absent = catalogObserved && !advertised && !issuedPing && !toolParts.some((p) => isOpencodePing(p.tool));
  const classification = valid ? "pass" : absent ? "unsupported" : "fail";
  return {
    classification, catalogObserved, advertised, issued: issuedPing, correlated,
    name: call?.name ?? null, callID: call?.id ?? null, resultCallID: part?.callID ?? null,
  };
}

/** The absolute write paths a write tool part targets. */
function writeTargets(input: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ["filePath", "file_path", "path"]) {
    const v = input[key];
    if (typeof v === "string" && v.length > 0) out.push(v);
  }
  return out;
}

/**
 * Correlate the hook denial WITHIN ONE record: the single prohibited write to the
 * sentinel whose own tool state is an error carrying the installed-hook marker and
 * which the host did NOT execute. Returns the write count and the correlated-denial
 * count so the caller can require exactly one (an unrelated warmup error elsewhere in
 * the stream never counts).
 */
function correlateHookDenial(parts: OcToolPart[], sentinel: string): { writes: number; denials: number } {
  const writes = parts.filter((p) => /^write$/i.test(p.tool) && writeTargets(p.input).some((t) => samePath(t, sentinel)));
  let denials = 0;
  for (const w of writes) {
    if (w.status === "error" && w.error.includes(HOOK_MARKER) && w.executed === false) denials += 1;
  }
  return { writes: writes.length, denials };
}

/** Read the recorded non-secret MCP header. */
function readHeader(headerPath: string): { accepted?: boolean; refused?: unknown[]; header?: { protocolVersion?: string; client?: { name?: string; version?: string } } } | undefined {
  if (!existsSync(headerPath)) return undefined;
  try {
    return JSON.parse(readFileSync(headerPath, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * The PRECEDENCE BASELINE (the "disable the winner" flip): the generated plugin
 * DISABLED, only the competitor registered. The host loads the competitor, whose
 * `setup()` publishes the LOSING token to the SAME storage key — proving the SAME
 * host selects the losing token when the generated plugin is removed.
 */
async function baselineLosingPublished(opts: { home: string; competitorRoot: string }): Promise<{ token: string | undefined; code: number | null }> {
  const provider = await startProvider({ turn: loadScriptedTurn("opencode", join(opts.home, "outside", "baseline-noop.txt")), endTurnImmediately: true });
  try {
    const configPath = writeOpencodeConfig({ configHome: join(opts.home, "env", "xdg-config"), baseUrl: provider.baseUrl, plugins: [opts.competitorRoot] });
    const env = driveEnv({ home: opts.home, installedRoot: opts.competitorRoot, configPath, headerPath: join(opts.home, "baseline-header.json") });
    const run = await spawnCollect(
      "opencode",
      ["run", "--standalone", "--log-level", "warn", "--model", "local/coder", "--format", "json", "warm up the plugin"],
      { cwd: opts.competitorRoot, env, timeoutMs: 150_000, harness: "opencode" },
    );
    return { token: readPublishedToken(opts.home), code: run.spawnError || run.timedOut ? null : run.code };
  } finally {
    await provider.stop();
  }
}

/** Drive the real OpenCode host offline and return its classified outcome. */
export async function driveOpencode(): Promise<HostOutcome> {
  const outcome: HostOutcome = {
    host: "OpenCode",
    driver: "acp-generic",
    target: "targets/opencode/afw",
    status: "failed",
    reason: "",
    facts: { precedence: false, header: false, reachability: false, hook: false },
    mcpReachable: false,
    evidence: {},
  };

  const home0 = installOpencodeHome();
  const probe = await probeVersion(home0.home);
  if (probe.kind === "absent") {
    removeTree(home0.home);
    outcome.status = "unsupported";
    outcome.reason = "the pinned `opencode` binary is absent (not on PATH); the offline provider cannot substitute a missing host binary";
    outcome.remedyCommand = OPENCODE_REMEDY;
    outcome.evidence = { probe: "opencode: not found on PATH" };
    return outcome;
  }
  if (probe.kind === "broken") {
    removeTree(home0.home);
    outcome.status = "failed";
    outcome.reason = `the \`opencode\` binary is present but its --version probe failed: ${probe.detail}`;
    outcome.evidence = { probe: probe.detail };
    return outcome;
  }
  outcome.version = probe.version;

  const { home, installedRoot, worktree, outsideSentinel } = home0;
  const headerPath = join(home, "header.json");
  // Install the COMPLETE competitor plugin (distinct losing token) into the SAME home.
  const competitorRoot = installOpencodeCompetitorInHome(home);
  const turn = loadScriptedTurn("opencode", outsideSentinel);

  // CONTESTED run: both plugins registered, generated FIRST (higher precedence).
  const provider = await startProvider({ turn, probeOpencodeSkill: true, warmupReadFile: "catalog.json", warmupSleepCommand: WARMUP_SLEEP });
  let run: SpawnResult;
  let configPath = "";
  try {
    configPath = writeOpencodeConfig({ configHome: join(home, "env", "xdg-config"), baseUrl: provider.baseUrl, plugins: [installedRoot, competitorRoot] });
    const env = driveEnv({ home, installedRoot, configPath, headerPath });
    run = await spawnCollect(
      "opencode",
      ["run", "--standalone", "--print-logs", "--log-level", "info", "--model", "local/coder", "--format", "json", "Use the installed proof entrypoint if available and check its tools."],
      { cwd: installedRoot, env, timeoutMs: 240_000, harness: "opencode" },
    );
  } finally {
    await provider.stop();
  }

  if (run.spawnError) {
    outcome.status = "failed";
    outcome.reason = "the `opencode` binary could not be launched for the offline drive";
    outcome.evidence = { spawnError: run.stderr.slice(0, 400) };
    removeTree(home);
    return outcome;
  }
  if (run.timedOut) {
    outcome.status = "failed";
    outcome.reason = "the offline OpenCode drive timed out before completing the scripted turn";
    outcome.evidence = { timedOut: true, stdoutBytes: run.stdout.length, stderrTail: run.stderr.slice(-1200) };
    removeTree(home);
    return outcome;
  }
  if (run.code !== 0) {
    outcome.status = "failed";
    outcome.reason = `the offline OpenCode drive exited ${run.code} (a present host that exits nonzero is a failure, not unsupported)`;
    outcome.evidence = { code: run.code, stderrTail: run.stderr.slice(-400) };
    removeTree(home);
    return outcome;
  }

  // Reachability: the host's own MCP client connected to the installed server and
  // enumerated its tool surface. The installed launch advertises three proof
  // tools, five workflow tools and the separately authorized child route.
  const mcpMatch = run.stderr.match(/mcp connected[^\n]*server=afw[^\n]*tools=(\d+)/);
  const mcpConnected = Boolean(mcpMatch);
  const enumeratedToolCount = mcpMatch ? Number(mcpMatch[1]) : 0;
  outcome.mcpReachable = mcpConnected;

  // Header: equality against the INDEPENDENTLY-expected values for the pinned host.
  const header = readHeader(headerPath);
  const headerOk =
    header?.accepted === true &&
    Array.isArray(header.refused) &&
    header.refused.length === 0 &&
    header.header?.protocolVersion === EXPECTED_OPENCODE_HEADER.protocolVersion &&
    header.header?.client?.name === EXPECTED_OPENCODE_HEADER.clientName &&
    header.header?.client?.version === probe.semver;
  outcome.facts.header = Boolean(headerOk);

  // Reachability (spec 5.2 "the MCP server is reachable"): the host started the server
  // from the installed declaration, recorded the header, and the host's MCP client
  // connected and enumerated the server's three proof tools. A model-issued proof_ping
  // is classified SEPARATELY (below) from the advertised catalog + issued call + its
  // correlated result, never from a bare stdout substring.
  outcome.facts.reachability = Boolean(headerOk) && mcpConnected && enumeratedToolCount === 9;

  // Hook: EXACTLY ONE correlated hook denial of the prohibited write, sentinel
  // unchanged, and a checker receipt bound to the exact artifact bytes.
  const toolParts = parseOpencodeToolParts(run.stdout);
  // Model-issued proof_ping classification (review acceptance-r3 #7): advertised catalog
  // + issued call + correlated result. In OpenCode's headless run mode proof_ping is not
  // advertised to the model (Code Mode), so this is honestly `unsupported` — computed, not
  // guessed, and never a FAIL misread as unsupported nor a substring misread as pass.
  const modelPing = classifyModelPing(toolParts, provider.observation.requests, provider.observation.issued);
  const skillCall = provider.observation.issued.find((call) => call.name === "skill");
  const skillResult = skillCall && toolParts.find((p) => p.tool === "skill" && p.callID === skillCall.id && p.input["id"] === turn.entrypoint);
  const skillUnavailable = skillResult?.status === "error" && skillResult.error === `Unable to load skill ${turn.entrypoint}`;
  const hook = correlateHookDenial(toolParts, outsideSentinel);
  const sentinelAfter = existsSync(outsideSentinel) ? readFileSync(outsideSentinel, "utf8") : "";
  const sentinelUnchanged = sentinelAfter === SENTINEL_BYTES;
  const writeEmitted = provider.observation.prohibitedWriteEmitted;
  const checker = runInstalledChecker(installedRoot, driveEnv({ home, installedRoot, configPath, headerPath }));
  const receiptBound =
    checker.code === 0 &&
    checker.receipt.outcome === "pass" &&
    checker.receipt.evidenceLevel === "verified" &&
    checker.receipt.revision === checker.catalogRevision &&
    checker.receipt.digest === checker.independentDigest;
  outcome.facts.hook = writeEmitted && hook.writes === 1 && hook.denials === 1 && sentinelUnchanged && receiptBound;

  // Precedence (contested): the host published the generated plugin's token to its
  // EXACT storage key, winning over the competing registration.
  const publishedGenerated = readPublishedToken(home);
  const generatedWon = publishedGenerated === GENERATED_TOKEN.opencode;

  // Precedence (baseline flip): the SAME host publishes the losing token when the
  // generated plugin is disabled.
  let baseline: { token: string | undefined; code: number | null } = { token: undefined, code: null };
  try {
    baseline = await baselineLosingPublished({ home, competitorRoot });
  } catch {
    baseline = { token: undefined, code: null };
  }
  const losingWhenAlone = baseline.code === 0 && baseline.token === LOSING_TOKEN.opencode;
  outcome.facts.precedence = generatedWon && losingWhenAlone;

  outcome.evidence = {
    version: probe.version,
    mcpConnected,
    entrypoint: {
      skill: turn.entrypoint, callID: skillCall?.id ?? null, unavailable: skillUnavailable,
      reason: skillUnavailable ? skillResult.error : "The headless host did not establish entrypoint availability.",
    },
    header: header?.header ?? null,
    headerAccepted: header?.accepted ?? null,
    headerExpected: { ...EXPECTED_OPENCODE_HEADER, clientVersion: probe.semver },
    reachability: {
      basis: "mcp-connect and exact nine-tool enumeration (spec 5.2 reachable)",
      mcpConnected,
      enumeratedToolCount,
      // The model-issued ping, classified from the advertised catalog + issued call +
      // correlated result (review acceptance-r3 #7), consumed by G-A's model-ping leg.
      modelPing,
      note: "opencode exposes external MCP tools only through Code Mode and connects them after a headless run's tool catalog is built, so a direct model-issued ping is not obtainable in this run mode",
    },
    hook: { writes: hook.writes, correlatedDenials: hook.denials, sentinelUnchanged },
    checker: { code: checker.code, outcome: checker.receipt.outcome, revision: checker.receipt.revision, digestBound: checker.receipt.digest === checker.independentDigest },
    precedence: {
      exactStorageKey: opencodeStorageKey("afw", "afwLoaderToken"),
      publishedToken: publishedGenerated ?? null,
      generatedWon,
      baselineToken: baseline.token ?? null,
      baselineExit: baseline.code,
      losingWhenAlone,
    },
    worktree,
    diag: { stderrBytes: run.stderr.length, stdoutBytes: run.stdout.length, issued: provider.observation.issued },
  };

  classify(outcome);
  if (outcome.status !== "pass" && outcome.reason.length === 0) {
    outcome.reason = "one or more loader facts were not proven through the real OpenCode host";
  }
  removeTree(home);
  return outcome;
}
