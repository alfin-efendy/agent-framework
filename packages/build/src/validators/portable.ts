// The offline validators for the Phase-0 install roots, extended with the pieces
// Phase 1 adds to the portable root:
//   - portable (`targets/portable/<plugin>`): the Claude Code dotfiles, the
//     Agent-Plugins 1.0.0 root documents (closed field set), the Copilot CLI vendor
//     hook (`com.github.copilot/hooks/hooks.json`, Copilot's own format) and the
//     Cursor manifest with its own hook file (`.cursor-plugin/`), checking that no
//     host's hook file uses a name another host auto-loads,
//   - opencode (`targets/opencode/<plugin>`): the plugin definition, hook and
//     shared module.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  COPILOT_HOOK_ADAPTER,
  COPILOT_HOOKS_CONFIG,
  CURSOR_HOOK_ADAPTER,
  CURSOR_HOOKS_CONFIG,
  CURSOR_MANIFEST,
} from "../emitters/portable.ts";
import { OPENCODE_HOOK_MODULE, PORTABLE_HOOK_MODULE } from "../emitters/shared.ts";
import { Findings, checkAdapter, checkCommonRoot, checkRelativeRef, checkStdioServer, readJson, tokenPattern, unknownKeys, type TargetValidation } from "./common.ts";

const AGENT_PLUGINS_PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const AGENT_PLUGINS_MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
const AGENT_PLUGINS_KEYS = ["$schema", "name", "version", "description", "author", "homepage", "repository", "license", "keywords", "extensions"];
const CURSOR_KEYS = ["name", "displayName", "description", "version", "author", "homepage", "repository", "license", "keywords", "logo", "rules", "agents", "skills", "commands", "hooks", "mcpServers", "variables"];

/** Validate the portable install root. */
export function validatePortableRoot(root: string): TargetValidation {
  const f = new Findings();

  // Claude Code dotfiles.
  const claude = readJson(root, ".claude-plugin/plugin.json", f);
  if (claude) {
    const token = (claude["metadata"] as Record<string, unknown> | undefined)?.["afwLoaderToken"];
    f.check(typeof token === "string" && tokenPattern("portable").test(token), ".claude-plugin/plugin.json", "metadata.afwLoaderToken must carry the portable token");
    checkRelativeRef(root, claude["hooks"], ".claude-plugin/plugin.json", "hooks", f, "file");
  }
  const claudeMcp = readJson(root, ".mcp.json", f);
  for (const [id, raw] of Object.entries((claudeMcp?.["mcpServers"] ?? {}) as Record<string, Record<string, unknown>>)) {
    checkStdioServer(root, ".mcp.json", id, raw, f, { cwdForm: "dot" });
  }
  const claudeHooks = readJson(root, "hooks/hooks.json", f);
  const pre = (claudeHooks?.["hooks"] as Record<string, unknown[]> | undefined)?.["PreToolUse"];
  f.check(Array.isArray(pre) && pre.length === 1, "hooks/hooks.json", "exactly one Claude Code PreToolUse group is registered");

  // Agent-Plugins 1.0.0 root documents (selected by Copilot CLI and Codex).
  const agentPlugins = readJson(root, "plugin.json", f);
  if (agentPlugins) {
    f.check(agentPlugins["$schema"] === AGENT_PLUGINS_PLUGIN_SCHEMA, "plugin.json", "must declare the Agent-Plugins 1.0.0 plugin schema");
    for (const key of unknownKeys(agentPlugins, AGENT_PLUGINS_KEYS)) f.error("plugin.json", `field "${key}" is outside the Agent-Plugins 1.0.0 schema`);
  }
  const apMcp = readJson(root, "mcp.json", f);
  if (apMcp) {
    f.check(apMcp["$schema"] === AGENT_PLUGINS_MCP_SCHEMA, "mcp.json", "must declare the Agent-Plugins 1.0.0 MCP schema");
    for (const [id, raw] of Object.entries((apMcp["mcpServers"] ?? {}) as Record<string, Record<string, unknown>>)) {
      checkStdioServer(root, "mcp.json", id, raw, f, { cwdForm: "plugin-root-variable" });
    }
  }

  // Copilot CLI vendor hook (its own format, under its vendor directory).
  const copilot = readJson(root, COPILOT_HOOKS_CONFIG, f);
  if (copilot) {
    f.check(copilot["version"] === 1, COPILOT_HOOKS_CONFIG, "the Copilot hook file must be version 1");
    const entries = (copilot["hooks"] as Record<string, unknown> | undefined)?.["preToolUse"];
    if (f.check(Array.isArray(entries) && entries.length === 1, COPILOT_HOOKS_CONFIG, "exactly one preToolUse command is registered")) {
      const entry = (entries as Record<string, unknown>[])[0]!;
      f.check(entry["type"] === "command", COPILOT_HOOKS_CONFIG, "the hook is a command hook");
      for (const shell of ["bash", "powershell"]) {
        f.check(typeof entry[shell] === "string" && (entry[shell] as string).startsWith("node ") && (entry[shell] as string).includes(COPILOT_HOOK_ADAPTER),
          COPILOT_HOOKS_CONFIG, `the ${shell} form must start node on the vendor adapter`);
      }
    }
    checkAdapter(root, COPILOT_HOOK_ADAPTER, PORTABLE_HOOK_MODULE, f);
  }

  // Cursor manifest and its own hook file.
  const cursor = readJson(root, CURSOR_MANIFEST, f);
  if (cursor) {
    for (const key of unknownKeys(cursor, CURSOR_KEYS)) f.error(CURSOR_MANIFEST, `unknown manifest field "${key}"`);
    f.check(Array.isArray(cursor["keywords"]) && (cursor["keywords"] as unknown[]).some((k) => typeof k === "string" && tokenPattern("cursor").test(k)), CURSOR_MANIFEST,
      "keywords must carry the distinguishable cursor loader token");
    checkRelativeRef(root, cursor["skills"], CURSOR_MANIFEST, "skills", f, "dir");
    f.check(cursor["hooks"] === `./${CURSOR_HOOKS_CONFIG}`, CURSOR_MANIFEST, "hooks must name Cursor's own hook file explicitly (never the Claude hook file)");
    const servers = cursor["mcpServers"];
    if (f.check(servers && typeof servers === "object" && !Array.isArray(servers), CURSOR_MANIFEST, "mcpServers must be declared inline")) {
      for (const [id, raw] of Object.entries(servers as Record<string, Record<string, unknown>>)) {
        const text = JSON.stringify(raw);
        f.check(!text.includes("${PLUGIN_ROOT}") && !text.includes("${PLUGIN_DATA}"), `${CURSOR_MANIFEST} (${id})`, "Cursor does not expand the Agent-Plugins variables");
        f.check(raw["cwd"] === "${CURSOR_PLUGIN_ROOT}", `${CURSOR_MANIFEST} (${id})`, "the server must be rooted at Cursor's plugin-root variable");
        const args = (raw["args"] ?? []) as string[];
        for (const arg of args) {
          if (arg.startsWith("-")) continue;
          const rel = arg.replace(/^\$\{CURSOR_PLUGIN_ROOT\}\//, "");
          f.check(rel !== arg && existsSync(join(root, rel)), `${CURSOR_MANIFEST} (${id})`, `launch argument must be a rooted file in the root: ${arg}`);
        }
      }
    }
  }
  const cursorHooks = readJson(root, CURSOR_HOOKS_CONFIG, f);
  if (cursorHooks) {
    f.check(cursorHooks["version"] === 1, CURSOR_HOOKS_CONFIG, "the Cursor hook file must be version 1");
    const entries = (cursorHooks["hooks"] as Record<string, unknown> | undefined)?.["preToolUse"];
    if (f.check(Array.isArray(entries) && entries.length === 1, CURSOR_HOOKS_CONFIG, "exactly one preToolUse command is registered")) {
      const entry = (entries as Record<string, unknown>[])[0]!;
      f.check(entry["command"] === `node ./${CURSOR_HOOK_ADAPTER}`, CURSOR_HOOKS_CONFIG, "the command must start node on the plugin-root-relative adapter");
      f.check(entry["failClosed"] === true, CURSOR_HOOKS_CONFIG, "the permission hook must fail closed");
    }
    checkAdapter(root, CURSOR_HOOK_ADAPTER, PORTABLE_HOOK_MODULE, f);
  }

  // No host's hook file uses a name another host auto-loads: Claude Code owns
  // `hooks/hooks.json`, and no root-level `hooks.json` (another host's default) ships.
  const hookFiles: readonly string[] = [COPILOT_HOOKS_CONFIG, CURSOR_HOOKS_CONFIG];
  f.check(!hookFiles.includes("hooks/hooks.json") && !existsSync(join(root, "hooks.json")), "hooks",
    "a shared root carries one hook file per host, each under a name no other host auto-loads");

  checkCommonRoot(root, f);
  return f.result("portable");
}

/** Validate the OpenCode install root. */
export function validateOpencodeRoot(root: string): TargetValidation {
  const f = new Findings();
  for (const rel of ["index.ts", "hook.ts", OPENCODE_HOOK_MODULE]) {
    f.check(existsSync(join(root, rel)), rel, "missing");
  }
  if (existsSync(join(root, "index.ts"))) {
    const text = readFileSync(join(root, "index.ts"), "utf8");
    const reg = /export const registration = (\{[\s\S]*?\n\});/.exec(text)?.[1];
    let token: unknown;
    try {
      token = reg ? (JSON.parse(reg) as { loaderToken?: unknown }).loaderToken : undefined;
    } catch {
      token = undefined;
    }
    f.check(typeof token === "string" && tokenPattern("opencode").test(token), "index.ts", "the registration must carry the opencode loader token");
    f.check(/export async function setup\(ctx\)/.test(text), "index.ts", "the plugin definition must export setup(ctx)");
    f.check(text.includes(`ctx.tool.hook("execute.before"`), "index.ts", "setup must register the pre-execution hook");
  }
  if (existsSync(join(root, "hook.ts"))) {
    f.check(readFileSync(join(root, "hook.ts"), "utf8").includes(`from "./${OPENCODE_HOOK_MODULE}"`), "hook.ts", "the hook must import the shared module");
  }
  checkCommonRoot(root, f);
  return f.result("opencode");
}
