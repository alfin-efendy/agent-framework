// The native Antigravity emitter: a standalone Antigravity plugin as its own
// install root (spec 16.3).
//
// Loader-contract pieces (spec 5.2):
//   - selected manifest: the root `plugin.json` rendered to Antigravity's closed v1
//     plugin schema (the standalone layout; this root carries no other host's
//     manifest). The distinguishable token rides in the schema's `extensions`
//     namespace,
//   - MCP declaration: `mcp_config.json` (the only MCP file the host loads), the
//     fixture server as a stdio server whose launch argument and working directory
//     are rooted at the host's plugin-root variable (expanded in `args` and `cwd`,
//     never in `command`). The work root is forwarded by reference (`${NAME}`), no
//     value is written, and no install-time `variables` are declared (a plugin that
//     declares them installs disabled until configured),
//   - hook: the root `hooks.json`, one named group with one PreToolUse matcher for
//     the file-write tools, running the generated adapter by a path RELATIVE to the
//     plugin root (hook commands run with the plugin root as their working
//     directory). The adapter maps Antigravity's camelCase event onto the shared
//     hook event and answers the documented `decision` object,
//   - catalog: `catalog.json`.
// Antigravity plugins carry no commands and no workflows, so none are emitted.

import type { Emitter, EmitResult, EmitterContext, GeneratedFile } from "../emitter.ts";
import { CATALOG_FILENAME } from "../catalog.ts";
import { DENIAL_REASON_EXPRESSION, renderSubprocessAdapter } from "./hook-adapter.ts";
import {
  PORTABLE_HOOK_MODULE,
  catalogFile,
  jsonFile,
  loaderToken,
  packFiles,
  resolverFile,
  serverFiles,
  sharedHookModule,
  skillFiles,
} from "./shared.ts";

const TARGET_ID = "antigravity";

/** Antigravity's published v1 plugin schema. */
export const ANTIGRAVITY_PLUGIN_SCHEMA = "https://antigravity.google/schemas/v1/plugin.json";
/** The reverse-domain extensions namespace carrying this framework's target metadata. */
const EXTENSION_NAMESPACE = "dev.afw";
/** The named hook group in `hooks.json`. */
export const ANTIGRAVITY_HOOK_GROUP = "afw";
/** The file-write tools the PreToolUse matcher covers. */
export const ANTIGRAVITY_HOOK_MATCHER = "write_file|edit_file";
/** The MCP declaration file the host loads. */
export const ANTIGRAVITY_MCP_DECLARATION = "mcp_config.json";

/** The Antigravity adapter: camelCase event in, `{decision, reason}` out. */
function antigravityHookFile(ctx: EmitterContext, path: string): GeneratedFile {
  const contents = renderSubprocessAdapter({
    emitter: TARGET_ID,
    description: [
      "Antigravity PreToolUse adapter: plain node, started by a plugin-root-relative",
      "command. Reads the camelCase event (toolCall {name, args}, workspacePaths, cwd)",
      "on stdin; the PascalCase write arguments (Path) are mapped onto the shared path",
      "keys. The trusted worktree comes from the supervisor's environment, else from",
      "the first workspace path, else from the agent's cwd. Answers one decision",
      "object; the exit code is always 0.",
    ],
    moduleSpecifier: `../${PORTABLE_HOOK_MODULE}`,
    exportName: ctx.src.hook.exportName,
    normalizeBody: `const call = raw.toolCall && typeof raw.toolCall === "object" ? raw.toolCall : {};
const parsed = parseJsonMaybe(call.args !== undefined ? call.args : call.parameters);
const args = parsed && typeof parsed === "object" ? { ...parsed } : {};
for (const key of ["Path", "TargetFile", "AbsolutePath", "FilePath"]) {
  if (typeof args[key] === "string" && typeof args.path !== "string") args.path = args[key];
}
const event = { tool_name: String(call.name || ""), tool_input: args };
const roots = Array.isArray(raw.workspacePaths) ? raw.workspacePaths.filter((p) => typeof p === "string" && p.length > 0) : [];
if (!trustedWorktree(env)) {
  if (roots.length > 0) event.worktree = roots[0];
  else if (typeof raw.cwd === "string" && raw.cwd.length > 0) event.worktree = raw.cwd;
}
return event;`,
    decisionBody: `const deny = !!result && result.decision === "deny";
return deny
  ? { decision: "deny", reason: (${DENIAL_REASON_EXPRESSION}) || "denied by the afw hook" }
  : { decision: "allow" };`,
  });
  return { path, contents };
}

export const antigravityEmitter: Emitter = {
  id: TARGET_ID,
  emit(ctx: EmitterContext): EmitResult {
    const { manifest } = ctx.src;
    const token = loaderToken(TARGET_ID, manifest.id, manifest.version);
    const server = ctx.src.mcp.servers[0]!;
    const hookPath = `hooks/${ctx.src.hook.handler}.mjs`;
    const description = manifest.entrypoints[0]?.description ?? "";

    // The closed v1 plugin manifest; target metadata rides in `extensions`.
    const pluginManifest = {
      $schema: ANTIGRAVITY_PLUGIN_SCHEMA,
      name: manifest.id,
      displayName: manifest.id,
      description,
      version: manifest.version,
      author: { name: "Agent Framework" },
      license: manifest.license,
      extensions: {
        [EXTENSION_NAMESPACE]: { afwLoaderToken: token, afwCatalog: CATALOG_FILENAME },
      },
    };

    // One local server: `${PLUGIN_ROOT}` expands in args and cwd (not command).
    const mcpConfig = {
      mcpServers: {
        [server.id]: {
          command: server.command,
          args: server.args.map((arg) => (arg.startsWith("-") ? arg : `\${PLUGIN_ROOT}/${arg}`)),
          cwd: "${PLUGIN_ROOT}",
          env: { ...server.env, AFW_WORK_ROOT: "${AFW_WORK_ROOT}" },
        },
      },
    };

    // One named group with one PreToolUse matcher; the command is relative to the
    // plugin root, the hook's working directory.
    const hooksConfig = {
      [ANTIGRAVITY_HOOK_GROUP]: {
        enabled: true,
        PreToolUse: [
          {
            matcher: ANTIGRAVITY_HOOK_MATCHER,
            hooks: [{ type: "command", command: `node ./${hookPath}`, timeout: 10 }],
          },
        ],
      },
    };

    const files: GeneratedFile[] = [
      jsonFile("plugin.json", pluginManifest),
      jsonFile(ANTIGRAVITY_MCP_DECLARATION, mcpConfig),
      jsonFile("hooks.json", hooksConfig),
      antigravityHookFile(ctx, hookPath),
      sharedHookModule(ctx, PORTABLE_HOOK_MODULE),
      ...skillFiles(ctx),
      ...packFiles(ctx),
      ...serverFiles(ctx),
      catalogFile(ctx),
      resolverFile(),
    ];

    return {
      files,
      contract: {
        selectedManifest: { path: "plugin.json", token },
        mcpDeclaration: {
          path: ANTIGRAVITY_MCP_DECLARATION,
          transport: "stdio",
          serverId: server.id,
          command: server.command,
          args: [...server.args],
        },
        hook: { path: hookPath, event: ctx.src.hook.event, handler: ctx.src.hook.handler },
        catalog: CATALOG_FILENAME,
      },
    };
  },
};
