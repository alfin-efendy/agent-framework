// The offline validator for the native Codex install root (`targets/codex/<plugin>`).
//
// Checks the documented `.codex-plugin/plugin.json` shape, that no other host's
// manifest (an Agent-Plugins root `plugin.json`, a Claude or Cursor manifest) sits
// beside it to win selection, the stdio MCP declaration with its by-name
// environment forwarding, the PreToolUse registration and its adapter, and the
// shared root checks.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { PORTABLE_HOOK_MODULE } from "../emitters/shared.ts";
import {
  Findings,
  checkAdapter,
  checkCommonRoot,
  checkRelativeRef,
  checkStdioServer,
  readJson,
  tokenPattern,
  unknownKeys,
  type TargetValidation,
} from "./common.ts";

const MANIFEST = ".codex-plugin/plugin.json";
const ALLOWED_MANIFEST_KEYS = [
  "name", "version", "description", "author", "homepage", "repository", "license",
  "keywords", "skills", "mcpServers", "apps", "hooks", "interface",
] as const;
const ALLOWED_INTERFACE_KEYS = [
  "displayName", "shortDescription", "longDescription", "developerName", "category", "capabilities",
  "defaultPrompt", "websiteURL", "privacyPolicyURL", "termsOfServiceURL", "brandColor", "composerIcon",
  "logo", "logoDark", "screenshots", "supportURL",
] as const;
/** Manifests another host selects ahead of, or instead of, the native one. */
const COMPETING_MANIFESTS = ["plugin.json", ".claude-plugin/plugin.json", ".cursor-plugin/plugin.json"] as const;

/** Validate a native Codex install root. */
export function validateCodexRoot(root: string): TargetValidation {
  const f = new Findings();
  const manifest = readJson(root, MANIFEST, f);
  if (manifest) {
    for (const key of unknownKeys(manifest, ALLOWED_MANIFEST_KEYS)) f.error(MANIFEST, `unknown manifest field "${key}"`);
    f.check(typeof manifest["name"] === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(manifest["name"] as string), MANIFEST, "name must be kebab-case");
    f.check(typeof manifest["version"] === "string" && /^\d+\.\d+\.\d+/.test(manifest["version"] as string), MANIFEST, "version must be a semantic version");
    f.check(typeof manifest["description"] === "string" && (manifest["description"] as string).length > 0, MANIFEST, "description is required");
    const keywords = manifest["keywords"];
    f.check(Array.isArray(keywords) && keywords.some((k) => typeof k === "string" && tokenPattern("codex").test(k)), MANIFEST,
      "keywords must carry the distinguishable codex loader token");
    checkRelativeRef(root, manifest["skills"], MANIFEST, "skills", f, "dir");
    checkRelativeRef(root, manifest["mcpServers"], MANIFEST, "mcpServers", f, "file");
    checkRelativeRef(root, manifest["hooks"], MANIFEST, "hooks", f, "file");
    const iface = manifest["interface"];
    if (iface !== undefined && f.check(iface && typeof iface === "object" && !Array.isArray(iface), MANIFEST, "interface must be an object")) {
      for (const key of unknownKeys(iface as Record<string, unknown>, ALLOWED_INTERFACE_KEYS)) f.error(MANIFEST, `unknown interface field "${key}"`);
    }
  }
  for (const competitor of COMPETING_MANIFESTS) {
    f.check(!existsSync(join(root, competitor)), competitor, "another host's manifest would compete with the native Codex manifest");
  }

  const mcpRel = typeof manifest?.["mcpServers"] === "string" ? (manifest["mcpServers"] as string).slice(2) : ".mcp.json";
  const mcp = readJson(root, mcpRel, f);
  const servers = mcp?.["mcpServers"];
  if (mcp && f.check(servers && typeof servers === "object" && Object.keys(servers as object).length > 0, mcpRel, "declares no MCP server")) {
    for (const [id, raw] of Object.entries(servers as Record<string, Record<string, unknown>>)) {
      f.check(raw["type"] === "stdio", `${mcpRel} (${id})`, "the server must be stdio");
      checkStdioServer(root, mcpRel, id, raw, f, { cwdForm: "dot" });
      const forwarded = raw["env_vars"];
      if (f.check(Array.isArray(forwarded) && forwarded.length > 0, `${mcpRel} (${id})`, "env_vars must forward the work-root contract by name")) {
        for (const name of forwarded as unknown[]) {
          f.check(typeof name === "string" && /^AFW_[A-Z0-9_]+$/.test(name), `${mcpRel} (${id})`, `env_vars entry must be an AFW_ variable name, got ${JSON.stringify(name)}`);
        }
        f.check((forwarded as unknown[]).includes("AFW_WORK_ROOT"), `${mcpRel} (${id})`, "env_vars must forward AFW_WORK_ROOT");
      }
    }
  }

  const hooksRel = typeof manifest?.["hooks"] === "string" ? (manifest["hooks"] as string).slice(2) : "hooks/hooks.json";
  const hooks = readJson(root, hooksRel, f);
  const pre = (hooks?.["hooks"] as Record<string, unknown> | undefined)?.["PreToolUse"];
  if (hooks && f.check(Array.isArray(pre) && pre.length === 1, hooksRel, "exactly one PreToolUse group is registered")) {
    const group = (pre as Record<string, unknown>[])[0]!;
    f.check(typeof group["matcher"] === "string" && /apply_patch/.test(group["matcher"] as string), hooksRel, "the PreToolUse matcher must cover apply_patch");
    const entries = group["hooks"];
    if (f.check(Array.isArray(entries) && entries.length === 1, hooksRel, "exactly one hook command is registered")) {
      const entry = (entries as Record<string, unknown>[])[0]!;
      f.check(entry["type"] === "command", hooksRel, "the hook is a command hook");
      const command = String(entry["command"] ?? "");
      const match = /^node "\$\{PLUGIN_ROOT\}\/([^"]+)"$/.exec(command);
      if (f.check(match, hooksRel, "the hook command must be node on a plugin-root adapter path in quotes")) {
        checkAdapter(root, match![1]!, PORTABLE_HOOK_MODULE, f);
      }
    }
  }

  checkCommonRoot(root, f);
  return f.result("codex");
}
