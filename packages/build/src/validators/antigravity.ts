// The offline validator for the native Antigravity install root
// (`targets/antigravity/<plugin>`).
//
// Checks the closed v1 plugin manifest (only the documented fields; target metadata
// only under `extensions`), the `mcp_config.json` server (plugin-root variable in
// args and cwd, never in command; no install-time variables; environment by
// reference only), the named-group `hooks.json` (PreToolUse matcher objects,
// plugin-root-relative node command on an existing adapter), the absence of the
// components the host never loads (commands, workflows) and of other hosts'
// manifests, and the shared root checks.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { ANTIGRAVITY_MCP_DECLARATION, ANTIGRAVITY_PLUGIN_SCHEMA } from "../emitters/antigravity.ts";
import { PORTABLE_HOOK_MODULE } from "../emitters/shared.ts";
import { Findings, checkAdapter, checkCommonRoot, checkStdioServer, readJson, tokenPattern, unknownKeys, type TargetValidation } from "./common.ts";

const MANIFEST = "plugin.json";
const ALLOWED_KEYS = ["$schema", "name", "displayName", "description", "version", "logo", "suggestedPrompts", "skills", "disabled", "author", "homepage", "repository", "license", "keywords", "extensions"];
const HOOK_EVENTS_WITH_MATCHERS = ["PreToolUse", "PostToolUse"];
const FLAT_HOOK_EVENTS = ["SessionStart", "PreInvocation", "PostInvocation", "Stop"];

/** Validate a native Antigravity install root. */
export function validateAntigravityRoot(root: string): TargetValidation {
  const f = new Findings();
  const manifest = readJson(root, MANIFEST, f);
  if (manifest) {
    for (const key of unknownKeys(manifest, ALLOWED_KEYS)) f.error(MANIFEST, `field "${key}" is outside the closed v1 schema`);
    f.check(manifest["$schema"] === ANTIGRAVITY_PLUGIN_SCHEMA, MANIFEST, "must declare the Antigravity v1 plugin schema");
    f.check(typeof manifest["name"] === "string" && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(manifest["name"] as string), MANIFEST, "name must match ^[a-z0-9]+(-[a-z0-9]+)*$");
    const author = manifest["author"];
    f.check(author === undefined || typeof author === "string" || (author !== null && typeof author === "object" && unknownKeys(author as Record<string, unknown>, ["name", "email", "url"]).length === 0),
      MANIFEST, "author must be a string or {name, email, url}");
    const ext = (manifest["extensions"] as Record<string, Record<string, unknown>> | undefined)?.["dev.afw"];
    f.check(ext && typeof ext["afwLoaderToken"] === "string" && tokenPattern("antigravity").test(ext["afwLoaderToken"] as string), MANIFEST,
      "extensions[\"dev.afw\"].afwLoaderToken must carry the distinguishable antigravity loader token");
  }
  for (const absent of ["commands", "workflows", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json", ".antigravity-plugin/plugin.json", "mcp.json", ".mcp.json"]) {
    f.check(!existsSync(join(root, absent)), absent, "must not be shipped (never loaded, or a competing manifest)");
  }

  const mcp = readJson(root, ANTIGRAVITY_MCP_DECLARATION, f);
  const servers = mcp?.["mcpServers"];
  if (mcp && f.check(servers && typeof servers === "object" && Object.keys(servers as object).length > 0, ANTIGRAVITY_MCP_DECLARATION, "declares no MCP server")) {
    for (const [id, raw] of Object.entries(servers as Record<string, Record<string, unknown>>)) {
      const where = `${ANTIGRAVITY_MCP_DECLARATION} (${id})`;
      f.check(!String(raw["command"] ?? "").includes("${"), where, "the plugin-root variable is not expanded in command");
      f.check(raw["variables"] === undefined && (mcp as Record<string, unknown>)["variables"] === undefined, where, "install-time variables would install the plugin disabled");
      const env = (raw["env"] ?? {}) as Record<string, unknown>;
      for (const [key, value] of Object.entries(env)) f.check(value === `\${${key}}`, where, `env ${key} must forward by reference, never carry a value`);
      f.check("AFW_WORK_ROOT" in env, where, "env must forward AFW_WORK_ROOT");
      checkStdioServer(root, ANTIGRAVITY_MCP_DECLARATION, id, { ...raw, env: {} }, f, { cwdForm: "plugin-root-variable" });
    }
  }

  const hooks = readJson(root, "hooks.json", f);
  if (hooks) {
    const groups = Object.entries(hooks);
    f.check(groups.length === 1, "hooks.json", "exactly one named hook group is shipped");
    for (const [name, raw] of groups) {
      const group = raw as Record<string, unknown>;
      f.check(group["enabled"] === true, "hooks.json", `group ${name} must be enabled`);
      for (const key of unknownKeys(group, ["enabled", ...HOOK_EVENTS_WITH_MATCHERS, ...FLAT_HOOK_EVENTS])) f.error("hooks.json", `group ${name} has an unknown event "${key}"`);
      const pre = group["PreToolUse"];
      if (f.check(Array.isArray(pre) && pre.length === 1, "hooks.json", "exactly one PreToolUse matcher is registered")) {
        const matcher = (pre as Record<string, unknown>[])[0]!;
        f.check(typeof matcher["matcher"] === "string" && /write_file/.test(matcher["matcher"] as string), "hooks.json", "the PreToolUse matcher must cover write_file");
        const entries = matcher["hooks"];
        if (f.check(Array.isArray(entries) && entries.length === 1, "hooks.json", "exactly one hook command is registered")) {
          const entry = (entries as Record<string, unknown>[])[0]!;
          f.check(entry["type"] === "command", "hooks.json", "the hook is a command hook");
          const m = /^node \.\/(\S+)$/.exec(String(entry["command"] ?? ""));
          if (f.check(m, "hooks.json", "the hook command must be node on a plugin-root-relative adapter path")) checkAdapter(root, m![1]!, PORTABLE_HOOK_MODULE, f);
        }
      }
    }
  }

  checkCommonRoot(root, f);
  return f.result("antigravity");
}
