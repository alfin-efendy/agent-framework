// The offline validator for the native Pi install root (`targets/pi/<plugin>`).
//
// Checks the Pi package manifest (`package.json` with a `pi` key and the
// `pi-package` keyword; no host package as a runtime dependency), the extension's
// registration surface (the token command, the stdio MCP server, the tool_call
// handler and the shared-module import), token agreement between the manifest and
// the extension, and the shared root checks.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PI_TOKEN_COMMAND } from "../emitters/pi.ts";
import { PORTABLE_HOOK_MODULE } from "../emitters/shared.ts";
import { Findings, checkCommonRoot, checkRelativeRef, readJson, tokenPattern, unknownKeys, type TargetValidation } from "./common.ts";

const MANIFEST = "package.json";
const PI_KEYS = ["extensions", "skills", "prompts", "themes", "image", "video", "changelogPath"];

/** Validate a native Pi install root. */
export function validatePiRoot(root: string): TargetValidation {
  const f = new Findings();
  const pkg = readJson(root, MANIFEST, f);
  let token: string | undefined;
  const extensions: string[] = [];
  if (pkg) {
    f.check(typeof pkg["name"] === "string" && /^[a-z0-9][a-z0-9._-]*$/.test(pkg["name"] as string), MANIFEST, "name must be a valid package name");
    f.check(typeof pkg["version"] === "string" && /^\d+\.\d+\.\d+/.test(pkg["version"] as string), MANIFEST, "version must be a semantic version");
    f.check(pkg["type"] === "module", MANIFEST, "the package must be an ES module package");
    f.check(Array.isArray(pkg["keywords"]) && (pkg["keywords"] as unknown[]).includes("pi-package"), MANIFEST, "keywords must include pi-package");
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
      f.check(pkg[field] === undefined, MANIFEST, `${field} must be absent (the extension needs no installed package)`);
    }
    const pi = pkg["pi"];
    if (f.check(pi && typeof pi === "object" && !Array.isArray(pi), MANIFEST, "the pi key is required")) {
      const piObj = pi as Record<string, unknown>;
      for (const key of unknownKeys(piObj, PI_KEYS)) f.error(MANIFEST, `unknown pi field "${key}"`);
      const ext = piObj["extensions"];
      if (f.check(Array.isArray(ext) && ext.length > 0, MANIFEST, "pi.extensions must list the extension")) {
        for (const entry of ext as unknown[]) {
          if (checkRelativeRef(root, entry, MANIFEST, "pi.extensions entry", f, "file")) extensions.push((entry as string).slice(2));
        }
      }
      const skills = piObj["skills"];
      if (f.check(Array.isArray(skills) && skills.length > 0, MANIFEST, "pi.skills must list the skills directory")) {
        for (const entry of skills as unknown[]) checkRelativeRef(root, entry, MANIFEST, "pi.skills entry", f, "dir");
      }
    }
    const afw = pkg["afw"] as Record<string, unknown> | undefined;
    token = typeof afw?.["loaderToken"] === "string" && tokenPattern("pi").test(afw["loaderToken"] as string) ? (afw["loaderToken"] as string) : undefined;
    f.check(token, MANIFEST, "afw.loaderToken must carry the distinguishable pi loader token");
  }

  for (const rel of extensions) {
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, "utf8");
    f.check(/^export default function \w*\(pi\)/m.test(text), rel, "the extension must default-export a factory taking the extension API");
    f.check(text.includes(`as evaluateHook } from "../${PORTABLE_HOOK_MODULE}"`), rel, "the extension must import the one shared hook export");
    f.check(existsSync(join(root, PORTABLE_HOOK_MODULE)), PORTABLE_HOOK_MODULE, "the shared hook module is missing");
    f.check(text.includes(`const TOKEN_COMMAND = ${JSON.stringify(PI_TOKEN_COMMAND)};`) && text.includes("pi.registerCommand(TOKEN_COMMAND"), rel, "the extension must publish the token through a registered command");
    f.check(text.includes("pi.registerMcpServer("), rel, "the extension must register the MCP server");
    f.check(text.includes(`pi.on("tool_call"`) && text.includes("block: true"), rel, "the extension must block a denied tool_call");
    const registration = /export const registration = (\{[\s\S]*?\n\});/.exec(text)?.[1];
    let parsed: { loaderToken?: string; mcp?: Record<string, { command?: string; args?: string[]; cwd?: string }> } | undefined;
    try {
      parsed = registration ? (JSON.parse(registration) as typeof parsed) : undefined;
    } catch {
      parsed = undefined;
    }
    if (f.check(parsed, rel, "the extension must export its registration as a JSON literal")) {
      f.check(token !== undefined && parsed!.loaderToken === token, rel, "the extension's token must equal the manifest token");
      for (const [id, server] of Object.entries(parsed!.mcp ?? {})) {
        f.check(typeof server.command === "string" && !/\s/.test(server.command), `${rel} (${id})`, "the launch command must be a single token");
        for (const arg of server.args ?? []) {
          if (!arg.startsWith("-")) f.check(existsSync(join(root, arg)), `${rel} (${id})`, `launch argument names a missing file: ${arg}`);
        }
        f.check(server.cwd === ".", `${rel} (${id})`, "cwd must be the install root (\".\"), resolved at load time");
      }
      f.check(Object.keys(parsed!.mcp ?? {}).length > 0, rel, "the registration declares no MCP server");
    }
  }

  checkCommonRoot(root, f);
  return f.result("pi");
}
