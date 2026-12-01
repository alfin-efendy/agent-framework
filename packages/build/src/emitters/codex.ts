// The native Codex emitter: a dedicated install root loaded through Codex's own
// `.codex-plugin/plugin.json` manifest (spec 16.3, the conditional native Codex
// emitter).
//
// Why a native root exists: with the Codex version available to this project, the
// portable Agent-Plugins root installs and its skill and MCP server load, but the
// host registers NO hook from it (the Agent-Plugins 1.0.0 root manifest wins and
// carries no hook declaration; a `.codex-plugin` overlay next to it is ignored).
// The portable route stays a candidate: the portable-route conformance decides per
// PINNED Codex version (`codex-portable.ts`), and this root is what installs when
// that route is rejected. This root carries no Agent-Plugins root manifest and no
// other host's manifest, so the native manifest is the only one the host selects.
//
// Loader-contract pieces (spec 5.2):
//   - selected manifest: `.codex-plugin/plugin.json`; the distinguishable token
//     rides in `keywords`, which the host reports back through its own plugin
//     read surface, so a precedence check observes it through the host,
//   - MCP declaration: `.mcp.json`, the fixture server as a stdio server with a
//     single-token launch, rooted at the install root. Codex forwards only a fixed
//     environment to an MCP child, so the work-root contract variables the server
//     needs are forwarded BY NAME (`env_vars`); no value is ever written here,
//   - hook: `hooks/hooks.json` registers one PreToolUse command running the
//     generated subprocess adapter, which maps a Codex tool event (including an
//     apply-patch envelope) onto the shared hook event and answers in Codex's
//     decision shape. Codex runs a non-managed hook only after it is trusted by
//     hash: `installs/codex.ts` performs that trust and enablement step,
//   - catalog: `catalog.json`.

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

const TARGET_ID = "codex";

/** Generic, project-scoped author information (never a person). */
const PROJECT_AUTHOR = { name: "Agent Framework" } as const;

/** The work-root contract variables the packaged MCP server reads (names only). */
export const CODEX_MCP_FORWARDED_ENV = [
  "AFW_WORK_ROOT",
  "AFW_CATALOG_PATH",
  "AFW_HEADER_RECORD_PATH",
  "AFW_HEADER_RECORD_NAME",
] as const;

/** The tool names the Codex PreToolUse hook is bound to (file writes and patches). */
export const CODEX_HOOK_MATCHER = "apply_patch|Write|Edit";

/** The hook config path inside the root (the native manifest references it). */
export const CODEX_HOOKS_CONFIG = "hooks/hooks.json";

/** The Codex subprocess adapter: Codex event in, Codex decision out. */
function codexHookFile(ctx: EmitterContext, path: string): GeneratedFile {
  const contents = renderSubprocessAdapter({
    emitter: TARGET_ID,
    description: [
      "Codex PreToolUse adapter: plain node; reads the Codex hook event on stdin",
      "(hook_event_name, tool_name, tool_input, cwd). An apply-patch envelope is",
      "reduced to the file targets it names, so every affected path reaches the",
      "shared module. The trusted worktree comes from the supervisor's environment,",
      "else from the session cwd the host reports (never from shell text). One",
      "decision object is written synchronously; the exit code is always 0.",
    ],
    moduleSpecifier: `../${PORTABLE_HOOK_MODULE}`,
    exportName: ctx.src.hook.exportName,
    normalizeBody: `const name = String(raw.tool_name || raw.toolName || "");
const input = parseJsonMaybe(raw.tool_input !== undefined ? raw.tool_input : raw.toolInput);
const patchText = typeof input === "string" ? input
  : input && typeof input === "object" ? (input.command ?? input.input ?? input.patch) : undefined;
const targets = patchTargets(Array.isArray(patchText) ? patchText.join("\\n") : patchText);
const event = targets.length > 0
  ? { tool_name: "apply_patch", tool_input: { paths: targets } }
  : { tool_name: name, tool_input: input && typeof input === "object" ? input : {} };
if (!trustedWorktree(env) && typeof raw.cwd === "string" && raw.cwd.length > 0) event.worktree = raw.cwd;
return event;`,
    // Codex parses hook output strictly (unknown fields make it invalid, and an
    // invalid answer lets the tool run), and a bare allow is not a valid decision:
    // a denial is exactly the PreToolUse deny object with a non-empty reason, and
    // an allowed call writes nothing.
    decisionBody: `if (!result || result.decision !== "deny") return undefined;
const reason = (${DENIAL_REASON_EXPRESSION}) || "denied by the afw hook";
return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };`,
  });
  return { path, contents };
}

export const codexEmitter: Emitter = {
  id: TARGET_ID,
  emit(ctx: EmitterContext): EmitResult {
    const { manifest } = ctx.src;
    const token = loaderToken(TARGET_ID, manifest.id, manifest.version);
    const server = ctx.src.mcp.servers[0]!;
    const hookPath = `hooks/${ctx.src.hook.handler}.mjs`;
    const selectedManifestPath = ".codex-plugin/plugin.json";
    const mcpDeclarationPath = ".mcp.json";
    const description = manifest.entrypoints[0]?.description ?? "";

    // The native Codex manifest. Paths are relative to the plugin root; the token
    // rides in `keywords`, which the host echoes in its plugin read surface.
    const codexManifest = {
      name: manifest.id,
      version: manifest.version,
      description,
      author: PROJECT_AUTHOR,
      license: manifest.license,
      keywords: [token],
      skills: "./skills/",
      mcpServers: `./${mcpDeclarationPath}`,
      hooks: `./${CODEX_HOOKS_CONFIG}`,
      interface: {
        displayName: manifest.id,
        shortDescription: description,
        developerName: PROJECT_AUTHOR.name,
        category: "Productivity",
      },
    };

    // A stdio server rooted at the install root, forwarding the work-root contract
    // variables by name only (Codex starts an MCP child with a fixed environment).
    const codexMcp = {
      mcpServers: {
        [server.id]: {
          type: "stdio",
          command: server.command,
          args: [...server.args],
          env: { ...server.env },
          env_vars: [...CODEX_MCP_FORWARDED_ENV],
          cwd: server.cwd && server.cwd.length > 0 ? server.cwd : ".",
        },
      },
    };

    // One PreToolUse command. The plugin root is substituted by the host; the
    // adapter reads the worktree from the event or the environment, never this text.
    const hooksConfig = {
      hooks: {
        PreToolUse: [
          {
            matcher: CODEX_HOOK_MATCHER,
            hooks: [
              {
                type: "command",
                command: `node "\${PLUGIN_ROOT}/${hookPath}"`,
                timeout: 30,
              },
            ],
          },
        ],
      },
    };

    const files: GeneratedFile[] = [
      jsonFile(selectedManifestPath, codexManifest),
      jsonFile(mcpDeclarationPath, codexMcp),
      jsonFile(CODEX_HOOKS_CONFIG, hooksConfig),
      codexHookFile(ctx, hookPath),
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
        selectedManifest: { path: selectedManifestPath, token },
        mcpDeclaration: {
          path: mcpDeclarationPath,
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
