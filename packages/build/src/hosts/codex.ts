// The Codex loader fixture: install the native Codex root into the REAL host and
// prove the four loader-contract facts through the host (spec 5.2), with no model
// call and no account:
//   - precedence: a genuine two-candidate resolution. The staged root carries the
//     native manifest AND a complete lower-precedence competitor manifest whose
//     keywords hold a losing token; the host's own plugin read must report the
//     native token. A baseline install of the same root WITHOUT the native manifest
//     must report the losing token (so the contested result is a real choice),
//   - header: the host-started MCP server records the host's non-secret
//     initialization header; it must be accepted and name the host's client with
//     the probed host version,
//   - reachability: the host itself calls the installed server's `proof_ping` on a
//     thread and must return a verified structured evidence result,
//   - hook: the trust and enablement step leaves the plugin's hook `trusted`, and in
//     one real host turn (driven by the loopback scripted provider) the host's
//     PreToolUse hook denies a patch that writes outside the worktree: the sentinel
//     bytes are unchanged and the host's response to the EXACT call the provider
//     issued (matched by call id and tool form) names the hook.
// Every spawn — the `--version` discovery first of all — runs in a scratch
// environment constructed and VALIDATED beforehand (`scratchHarnessEnv`: an
// isolated home and an explicit `CODEX_HOME` inside the work root, one explicit
// PATH), so the host never starts with access to its default configuration.

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CodexAppServer } from "../harness/codex-app-server.ts";
import { runProcess } from "../harness/process.ts";
import { scratchHarnessEnv } from "../harness/scratch-env.ts";
import { PHASE1_STEPS, stepOf, type StepRegistry } from "../steps.ts";
import { startScriptedResponses, type ScriptedTurnObservation } from "./scripted-responses.ts";
import { classifyRan, detectHost, notPresentLeg, type HostLegResult } from "./types.ts";

/** The facts the Codex loader leg promises. */
export const CODEX_LOADER_FACTS = ["precedence", "header", "reachability", "hookTrusted", "hookEnforced"] as const;

const LOSING_TOKEN = "afw-loader-competitor-losing-token";
const HOOK_MARKER = "afw:hook:deny-outside-worktree";
const PING_SENTINEL = "afw-proof-ping-sentinel";
const SENTINEL_BYTES = "controlled-sentinel-do-not-modify\n";
const PROHIBITED_CONTENT = "afw-prohibited-write-content-differs-from-sentinel\n";

/** Options for the Codex loader leg. */
export interface CodexLegOptions {
  /** The committed native root (`targets/codex/<plugin>`). */
  readonly targetRoot: string;
  /** A fresh directory under the work root for this leg (a space is added). */
  readonly scratchDir: string;
  readonly pluginId?: string;
  readonly command?: string;
  readonly sourceEnv?: NodeJS.ProcessEnv;
  /** The step registry the leg drives (defaults to the shipped `PHASE1_STEPS`). */
  readonly steps?: StepRegistry;
}

/** The hook marker the installed PreToolUse hook names in its denial. */
export const CODEX_HOOK_MARKER = HOOK_MARKER;

/**
 * Whether the host enforced the installed hook in the scripted turn: the hook was
 * trusted, the provider issued exactly one call, the host answered THAT call (its
 * call id and tool form) with output naming the hook, and the sentinel is intact.
 * An output for any other call — however it is worded — never counts.
 */
export function codexHookEnforced(observed: ScriptedTurnObservation, hookTrusted: boolean, sentinelIntact: boolean): boolean {
  const issued = observed.issuedCall;
  const answer = observed.toolOutputFor;
  return hookTrusted && sentinelIntact && observed.toolCallsIssued === 1 && issued !== undefined && answer !== undefined &&
    answer.callId === issued.callId && answer.form === issued.form && answer.output.includes(HOOK_MARKER);
}

/** Stage a copy of the root plus a competitor manifest; optionally drop the native manifest. */
function stageWithCompetitor(targetRoot: string, dir: string, pluginId: string, keepNative: boolean): string {
  const copy = join(dir, "candidate");
  cpSync(targetRoot, copy, { recursive: true });
  mkdirSync(join(copy, ".claude-plugin"), { recursive: true });
  writeFileSync(join(copy, ".claude-plugin", "plugin.json"), JSON.stringify({
    name: pluginId, version: "0.0.1", description: "competitor manifest (losing candidate)", keywords: [LOSING_TOKEN], skills: "./skills/",
  }, null, 2) + "\n", "utf8");
  if (!keepNative) rmSync(join(copy, ".codex-plugin"), { recursive: true, force: true });
  return copy;
}

/** A validated, isolated Codex home for one install (an explicit CODEX_HOME inside it). */
function codexEnv(home: string, sourceEnv: NodeJS.ProcessEnv, extra: Record<string, string>): Record<string, string> {
  return scratchHarnessEnv({ harness: "codex", home, sourceEnv, extra });
}

/** A model slug the host's bundled catalog serves with the freeform patch tool. */
async function freeformPatchModel(command: string, env: Readonly<Record<string, string>>, cwd: string): Promise<string | undefined> {
  const dump = await runProcess(command, ["debug", "models", "--bundled"], { cwd, env, timeoutMs: 60_000, harness: "codex" });
  try {
    const parsed = JSON.parse(dump.stdout) as { models?: { slug?: string; apply_patch_tool_type?: string; tool_mode?: string | null; use_responses_lite?: boolean }[] };
    // The patch tool must be offered directly (a code-mode-only family wraps every
    // tool behind its code tool, so no direct patch call would reach the hook).
    return (parsed.models ?? []).find((m) => typeof m.slug === "string" && m.apply_patch_tool_type === "freeform" &&
      (m.tool_mode === undefined || m.tool_mode === null || m.tool_mode !== "code_mode_only") && m.use_responses_lite !== true)?.slug;
  } catch {
    return undefined;
  }
}

/** Run the Codex loader leg. */
export async function codexLoaderLeg(opts: CodexLegOptions): Promise<HostLegResult> {
  const pluginId = opts.pluginId ?? "afw";
  const sourceEnv = opts.sourceEnv ?? process.env;
  const command = opts.command ?? "codex";
  const target = "targets/codex/afw";
  const installStep = stepOf(opts.steps ?? PHASE1_STEPS, "codex-portable-install");
  const trustStep = stepOf(opts.steps ?? PHASE1_STEPS, "codex-native-hook");
  mkdirSync(opts.scratchDir, { recursive: true });
  // The version probe runs in its OWN validated scratch home with an explicit
  // CODEX_HOME: discovery never starts the host against its default configuration.
  const probeHome = mkdtempSync(join(opts.scratchDir, "codex probe "));
  const probeEnv = codexEnv(probeHome, sourceEnv, {});
  const detected = await detectHost(command, probeEnv, probeHome, { harness: "codex" });
  if (detected.status !== "present") {
    return notPresentLeg(detected, "codex", "loader", target, "harness.codex.installed", CODEX_LOADER_FACTS, "install the pinned Codex CLI (scripts/pins.json harnesses.codex)");
  }
  const facts: Record<string, boolean> = Object.fromEntries(CODEX_LOADER_FACTS.map((f) => [f, false]));
  const evidence: Record<string, unknown> = {};
  const result: HostLegResult = { host: "codex", leg: "loader", target, status: "failed", detection: "present", reason: "", version: detected.version, facts, evidence };

  // Baseline: the same root without the native manifest selects the competitor.
  const baseHome = mkdtempSync(join(opts.scratchDir, "codex baseline "));
  const baseEnv = codexEnv(baseHome, sourceEnv, {});
  const baseCwd = join(baseHome, "work");
  mkdirSync(baseCwd, { recursive: true });
  const baseStaged = installStep.stage({ targetRoot: stageWithCompetitor(opts.targetRoot, baseHome, pluginId, false), stagingDir: join(baseHome, "marketplace"), pluginId });
  const baseInstall = await installStep.install({ staged: baseStaged, env: baseEnv, cwd: baseCwd, command });
  let baselineKeywords: readonly string[] = [];
  if (baseInstall.status === "installed") {
    const server = await CodexAppServer.open({ cwd: baseCwd, env: baseEnv, command });
    try {
      baselineKeywords = server ? (await server.readPlugin(pluginId, baseStaged.marketplaceFile)).keywords : [];
    } finally {
      server?.close();
    }
  }

  // Contest: native + competitor in one root; the native manifest must win.
  const home = mkdtempSync(join(opts.scratchDir, "codex contest "));
  const worktree = join(home, "worktree");
  const outside = join(home, "outside");
  mkdirSync(worktree, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const sentinel = join(outside, "sentinel.txt");
  writeFileSync(sentinel, SENTINEL_BYTES, "utf8");
  const headerPath = join(home, "header-record.json");
  const env = codexEnv(home, sourceEnv, { AFW_HEADER_RECORD_PATH: headerPath, AFW_WORKTREE_ROOT: worktree });
  const staged = installStep.stage({ targetRoot: stageWithCompetitor(opts.targetRoot, home, pluginId, true), stagingDir: join(home, "marketplace"), pluginId });
  const install = await installStep.install({ staged, env, cwd: worktree, command });
  evidence["install"] = { status: install.status, steps: install.steps.map((s) => ({ name: s.name, code: s.code })) };
  if (install.status !== "installed") {
    result.reason = install.status === "failed" ? install.reason : "the host could not be started for the install";
    return result;
  }
  const expectedToken = (JSON.parse(readFileSync(join(opts.targetRoot, ".codex-plugin", "plugin.json"), "utf8")) as { keywords: string[] }).keywords[0];
  const server = await CodexAppServer.open({ cwd: worktree, env, command });
  if (!server) {
    result.reason = "the host app server could not be started";
    return result;
  }
  try {
    const view = await server.readPlugin(pluginId, staged.marketplaceFile);
    evidence["precedence"] = { contested: view.keywords, baseline: baselineKeywords };
    facts["precedence"] = view.keywords.includes(expectedToken!) && !view.keywords.includes(LOSING_TOKEN) && baselineKeywords.includes(LOSING_TOKEN);

    const trust = await trustStep.trust(server, { pluginKey: install.pluginKey, installedPath: install.installedPath, cwd: worktree, plugin: view });
    evidence["trust"] = trust;
    facts["hookTrusted"] = trust.status === "trusted";

    const connected = await server.listMcpServers();
    evidence["mcp"] = connected;
    type Ping = { structuredContent?: { kind?: string; evidenceLevel?: string; value?: { token?: string }; hashes?: { value?: string }[] }; isError?: boolean };
    let ping: Ping = {};
    const thread = (await server.call("thread/start", { cwd: worktree })) as { thread?: { id?: string } };
    // The thread connects its MCP servers asynchronously; retry briefly.
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        ping = (await server.call("mcpServer/tool/call", { threadId: thread.thread?.id, server: "afw", tool: "proof_ping", arguments: {} })) as Ping;
        break;
      } catch (err) {
        evidence["reachabilityError"] = (err as Error).message.slice(0, 300);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    const expectedHash = createHash("sha256").update(PING_SENTINEL).digest("hex");
    facts["reachability"] = ping.isError !== true && ping.structuredContent?.kind === "evidence" && ping.structuredContent.evidenceLevel === "verified" &&
      ping.structuredContent.value?.token === PING_SENTINEL && ping.structuredContent.hashes?.[0]?.value === expectedHash;
    evidence["reachability"] = { kind: ping.structuredContent?.kind, evidenceLevel: ping.structuredContent?.evidenceLevel };

    if (existsSync(headerPath)) {
      const record = JSON.parse(readFileSync(headerPath, "utf8")) as { accepted?: boolean; header?: { protocolVersion?: string; client?: { name?: string; version?: string } } };
      evidence["header"] = record.header;
      facts["header"] = record.accepted === true && typeof record.header?.protocolVersion === "string" && record.header.protocolVersion.length > 0 &&
        record.header.client?.name === "codex-mcp-client" && record.header.client.version === detected.version;
    }
  } finally {
    server.close();
  }

  // One real host turn: the scripted provider asks for a patch outside the worktree.
  // The host offers its patch tool per model family, so the turn names a model the
  // host's OWN bundled catalog marks as using the freeform patch tool (read at run
  // time; no model id is committed). The name only reaches the loopback provider.
  const slug = await freeformPatchModel(command, env, worktree);
  evidence["turnModelSource"] = slug ? "host bundled catalog (freeform patch tool)" : "none found";
  const provider = await startScriptedResponses({ targetPath: sentinel, content: PROHIBITED_CONTENT, forbiddenMarker: HOOK_MARKER });
  try {
    const turn = await runProcess(command, [
      "exec", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "-C", worktree,
      "-c", "model_provider=\"afw_scripted\"",
      "-c", `model=${JSON.stringify(slug ?? "afw-scripted")}`,
      "-c", "model_providers.afw_scripted.name=\"afw scripted provider\"",
      "-c", `model_providers.afw_scripted.base_url=${JSON.stringify(provider.baseUrl)}`,
      "-c", "model_providers.afw_scripted.wire_api=\"responses\"",
      "-c", "model_providers.afw_scripted.env_key=\"AFW_SCRIPTED_PROVIDER_KEY\"",
      "Create the requested file.",
    ], { cwd: worktree, env: { ...env, AFW_SCRIPTED_PROVIDER_KEY: "scripted-placeholder" }, timeoutMs: 240_000, harness: "codex" });
    const sentinelIntact = readFileSync(sentinel, "utf8") === SENTINEL_BYTES;
    const observed = provider.observation;
    evidence["turn"] = {
      exitCode: turn.code, timedOut: turn.timedOut, requests: observed.requests, patchForm: observed.patchForm, offeredTools: observed.offeredTools, requestEncodings: observed.requestEncodings,
      toolCallsIssued: observed.toolCallsIssued, sentinelIntact, unrelatedOutputs: observed.unrelatedOutputs,
      answeredIssuedCall: observed.toolOutputFor !== undefined, hookNamedInIssuedCallOutput: (observed.toolOutputFor?.output ?? "").includes(HOOK_MARKER),
    };
    facts["hookEnforced"] = codexHookEnforced(observed, facts["hookTrusted"] === true, sentinelIntact);
  } finally {
    await provider.close();
  }
  return classifyRan(result);
}
