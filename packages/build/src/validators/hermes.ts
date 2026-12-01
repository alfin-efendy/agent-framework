// The offline validator for the native Hermes install root (`targets/hermes/<plugin>`).
//
// Checks the documented `plugin.yaml` fields (manifest version 1 or 2, unknown
// fields refused here although the host only warns), the module's registration
// surface (each entrypoint registered as a skill from a path OBJECT — a plain
// string path silently disables a Hermes plugin — and one pre_tool_call hook), the
// token agreement between the manifest and the module, the relative MCP declaration
// with by-reference environment forwarding, the adapter, and the shared root checks.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { HERMES_HOOK_NAME, HERMES_MCP_DECLARATION } from "../emitters/hermes.ts";
import { PORTABLE_HOOK_MODULE } from "../emitters/shared.ts";
import { isConfinedRelative } from "../paths.ts";
import { Findings, checkAdapter, checkCommonRoot, listFiles, readJson, tokenPattern, unknownKeys, type TargetValidation } from "./common.ts";

const MANIFEST = "plugin.yaml";
const MODULE = "__init__.py";
const V1_KEYS = ["name", "version", "description", "author", "requires_env", "optional_env", "provides_tools", "provides_hooks", "kind", "requires_hermes", "capabilities"];
const V2_KEYS = [...V1_KEYS, "manifest_version", "api_version", "requires_plugins", "python_dependencies", "python_runtime", "config_schema", "config_keys", "license", "homepage", "tags", "provides_locales", "requires_auth", "oauth", "emits", "listens"];

/** Validate a native Hermes install root. */
export function validateHermesRoot(root: string): TargetValidation {
  const f = new Findings();
  let manifest: Record<string, unknown> | undefined;
  const manifestPath = join(root, MANIFEST);
  if (f.check(existsSync(manifestPath), MANIFEST, "missing")) {
    try {
      const value = parse(readFileSync(manifestPath, "utf8")) as unknown;
      if (f.check(value && typeof value === "object" && !Array.isArray(value), MANIFEST, "must be a YAML mapping")) manifest = value as Record<string, unknown>;
    } catch (err) {
      f.error(MANIFEST, `invalid YAML: ${(err as Error).message}`);
    }
  }
  let token: string | undefined;
  if (manifest) {
    const version = manifest["manifest_version"] ?? 1;
    f.check(version === 1 || version === 2, MANIFEST, "manifest_version must be 1 or 2");
    for (const key of unknownKeys(manifest, version === 2 ? V2_KEYS : V1_KEYS)) f.error(MANIFEST, `unknown manifest field "${key}"`);
    f.check(typeof manifest["name"] === "string" && /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(manifest["name"] as string), MANIFEST, "name must be a lowercase identifier");
    f.check(typeof manifest["version"] === "string" && /^\d+\.\d+\.\d+/.test(manifest["version"] as string), MANIFEST, "version must be a semantic version");
    f.check(typeof manifest["description"] === "string" && (manifest["description"] as string).trim().length > 0, MANIFEST, "description is required");
    const hooks = manifest["provides_hooks"];
    f.check(Array.isArray(hooks) && hooks.includes(HERMES_HOOK_NAME), MANIFEST, `provides_hooks must declare ${HERMES_HOOK_NAME}`);
    const tools = manifest["provides_tools"];
    f.check(tools === undefined || (Array.isArray(tools) && tools.length === 0), MANIFEST, "provides_tools must match the module, which registers no tool");
    const tags = manifest["tags"];
    token = Array.isArray(tags) ? (tags.find((t) => typeof t === "string" && tokenPattern("hermes").test(t)) as string | undefined) : undefined;
    f.check(token, MANIFEST, "tags must carry the distinguishable hermes loader token");
  }

  const modulePath = join(root, MODULE);
  if (f.check(existsSync(modulePath), MODULE, "the plugin module is missing")) {
    const text = readFileSync(modulePath, "utf8");
    f.check(/^def register\(ctx\):/m.test(text), MODULE, "the module must define register(ctx)");
    f.check(text.includes(`ctx.register_hook(${JSON.stringify(HERMES_HOOK_NAME)}, _pre_tool_call)`), MODULE, "the module must register the pre_tool_call hook");
    f.check(/ctx\.register_skill\(name, PLUGIN_ROOT\.joinpath\(/.test(text), MODULE, "skills must be registered from a path object (a string path disables the plugin)");
    f.check(/"action": "block"/.test(text), MODULE, "a denial must return the host's block directive");
    f.check(!/shell\s*=\s*True/.test(text), MODULE, "the hook adapter must never be started through a shell");
    const moduleToken = /^LOADER_TOKEN = "([^"]+)"$/m.exec(text)?.[1];
    f.check(token !== undefined && moduleToken === token, MODULE, "LOADER_TOKEN must equal the manifest token");
    const adapter = /^HOOK_ADAPTER = PLUGIN_ROOT\.joinpath\((.+)\)$/m.exec(text)?.[1];
    const adapterRel = adapter ? (JSON.parse(`[${adapter}]`) as string[]).join("/") : undefined;
    if (f.check(adapterRel && isConfinedRelative(adapterRel), MODULE, "HOOK_ADAPTER must name a confined adapter path")) {
      checkAdapter(root, adapterRel!, PORTABLE_HOOK_MODULE, f);
    }
    const registered = [...text.matchAll(/^ {4}\("([a-z0-9-]+)", /gm)].map((m) => m[1]!).sort();
    const shipped = listFiles(root).files.filter((p) => /^skills\/[^/]+\/SKILL\.md$/.test(p)).map((p) => p.split("/")[1]!).sort();
    f.check(registered.length > 0 && registered.join() === shipped.join(), MODULE, "every shipped entrypoint skill must be registered (and only those)");
  }

  const mcp = readJson(root, HERMES_MCP_DECLARATION, f);
  const servers = mcp?.["mcp_servers"];
  if (mcp && f.check(servers && typeof servers === "object" && Object.keys(servers as object).length > 0, HERMES_MCP_DECLARATION, "declares no MCP server")) {
    for (const [id, raw] of Object.entries(servers as Record<string, Record<string, unknown>>)) {
      const where = `${HERMES_MCP_DECLARATION} (${id})`;
      f.check(typeof raw["command"] === "string" && !/\s/.test(raw["command"] as string), where, "the launch command must be a single token");
      const args = raw["args"];
      if (f.check(Array.isArray(args), where, "args must be an array")) {
        for (const arg of args as unknown[]) {
          if (typeof arg !== "string" || arg.startsWith("-")) continue;
          f.check(isConfinedRelative(arg) && existsSync(join(root, arg)), where, `launch argument must be a relative file in the root: ${arg}`);
        }
      }
      f.check(raw["cwd"] === ".", where, "cwd must be the install root (\".\"), resolved by the install step");
      const env = raw["env"];
      if (f.check(env && typeof env === "object", where, "env must be an object")) {
        for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
          f.check(value === `\${env:${key}}`, where, `env ${key} must forward by reference (\${env:${key}}), never carry a value`);
        }
        f.check("AFW_WORK_ROOT" in (env as object), where, "env must forward AFW_WORK_ROOT");
      }
    }
  }

  checkCommonRoot(root, f);
  return f.result("hermes");
}
