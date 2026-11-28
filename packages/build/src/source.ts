// Load a hand-written plugin source tree into a validated, in-memory model.
//
// Every authored file is validated against @afw/schemas before anything is
// generated; invalid source fails the build (spec 5.1). The loader resolves the
// entrypoint skill, the packs and their playbooks, the shared hook source and the
// MCP declaration so the emitters work from one typed model, never from disk.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, normalize } from "node:path";
import { loadYaml, validate } from "@afw/schemas";
import type {
  HooksManifest,
  McpManifest,
  PackManifest,
  PlaybookManifest,
  PluginManifest,
} from "@afw/schemas";
import { BuildError } from "./errors.ts";
import { playbookResourceDir } from "./catalog.ts";
import { toPosix } from "./fs-util.ts";
import { assertConfinedRelative, assertSinglePathComponent, isConfinedRelative } from "./paths.ts";

export interface EntrypointSource {
  /** Host-legal entrypoint name (equals its skill folder name). */
  name: string;
  /** The entrypoint description from the plugin manifest. */
  description: string;
  /** Absolute path to the entrypoint's SKILL.md. */
  skillFile: string;
  /** The SKILL.md contents (LF). */
  skillText: string;
}

/** A resolved playbook variant: its selector, in-target path and file bytes. */
export interface VariantSource {
  /** The closed variant selector (at least one of harness/os/shell/engine/surface). */
  when: { harness?: string; os?: string; shell?: string; engine?: string; surface?: string };
  /** POSIX in-target resource path the variant is copied to. */
  targetPath: string;
  /** The variant file contents (LF). */
  text: string;
}

export interface PlaybookSource {
  /** Logical id `pack/playbook`. */
  playbookId: string;
  /** The parsed playbook manifest. */
  manifest: PlaybookManifest;
  /** Absolute path to the playbook directory. */
  dir: string;
  /** The PLAYBOOK.md contents (LF). */
  playbookMd: string;
  /** The checker script contents (LF). */
  checkerText: string;
  /** The resolved variants declared by the playbook (empty when none). */
  variants: VariantSource[];
}

/** A file referenced by an MCP server's launch command, bundled into each target. */
export interface ServerAsset {
  /** POSIX in-target path (relative to the target root). */
  path: string;
  /** The program contents (LF). */
  text: string;
}

export interface PackSource {
  id: string;
  manifest: PackManifest;
  dir: string;
  playbooks: PlaybookSource[];
}

export interface HookSource {
  /** The handler id declared for the hook event (a single path component). */
  handler: string;
  /** The event the hook binds to. */
  event: string;
  /** The preserved authored hook module source (LF), emitted verbatim per target. */
  moduleText: string;
  /** The single exported symbol every generated adapter imports and calls. */
  exportName: string;
}

export interface PluginSource {
  /** Absolute source root. */
  root: string;
  manifest: PluginManifest;
  entrypoints: EntrypointSource[];
  packs: PackSource[];
  hooks: HooksManifest;
  /** The single shared hook (Phase 0 ships one). */
  hook: HookSource;
  mcp: McpManifest;
  /** Files referenced by an MCP server launch command, bundled into each target. */
  serverAssets: ServerAsset[];
}

function readText(path: string): string {
  return readFileSync(path, "utf8");
}

/** Validate one authored instance, raising a BuildError that names the file. */
function validateOrThrow(
  schema: Parameters<typeof validate>[0],
  instance: unknown,
  sourcePath: string,
): void {
  const result = validate(schema, instance);
  if (!result.ok) {
    throw new BuildError(
      "source-invalid",
      `invalid ${schema} source`,
      result.errors.map((e) => ({
        where: `${sourcePath}${e.instancePath || ""}`,
        message: e.message ?? "is invalid",
      })),
    );
  }
}

/**
 * Find the single shared export the hook module provides. The authored module is
 * preserved verbatim and emitted as a sibling in each target; both adapters
 * import this one symbol and call it, so no source is ever rewritten (which is
 * what broke exported function declarations before). Recognizes a named function,
 * const or re-export; raises a BuildError when no export is present.
 */
function detectHookExport(text: string, sourcePath: string): string {
  const patterns = [
    /export\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
    /export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/,
    /export\s*\{\s*([A-Za-z_$][\w$]*)/,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && match[1]) return match[1];
  }
  throw new BuildError(
    "source-invalid",
    `hook module declares no shared export: ${sourcePath}`,
  );
}

function loadEntrypoint(root: string, ep: PluginManifest["entrypoints"][number]): EntrypointSource {
  const dir = join(root, ep.path);
  const skillFile = join(dir, "SKILL.md");
  if (!existsSync(skillFile)) {
    throw new BuildError("source-missing", `entrypoint skill not found: ${skillFile}`);
  }
  return {
    name: ep.name,
    description: ep.description,
    skillFile,
    skillText: readText(skillFile),
  };
}

function loadPlaybook(root: string, packId: string, logicalId: string): PlaybookSource {
  const segment = logicalId.split("/")[1];
  if (!segment) {
    throw new BuildError("source-invalid", `playbook id "${logicalId}" is not pack/playbook`);
  }
  const dir = join(root, "packs", packId, "playbooks", segment);
  const manifestPath = join(dir, "playbook.afw.yaml");
  if (!existsSync(manifestPath)) {
    throw new BuildError("source-missing", `playbook manifest not found: ${manifestPath}`);
  }
  const manifest = loadYaml(manifestPath) as PlaybookManifest;
  validateOrThrow("playbook", manifest, manifestPath);
  if (manifest.id !== logicalId) {
    throw new BuildError(
      "source-invalid",
      `playbook id mismatch: pack lists "${logicalId}" but manifest declares "${manifest.id}"`,
    );
  }
  const playbookMdPath = join(dir, "PLAYBOOK.md");
  if (!existsSync(playbookMdPath)) {
    throw new BuildError("source-missing", `PLAYBOOK.md not found: ${playbookMdPath}`);
  }
  const checkerPath = join(dir, manifest.checker.script);
  if (!existsSync(checkerPath)) {
    throw new BuildError("source-missing", `checker script not found: ${checkerPath}`);
  }
  const resourceDir = playbookResourceDir(packId, segment);
  const variants: VariantSource[] = (manifest.variants ?? []).map((variant) => {
    assertConfinedRelative(variant.path, `playbook "${logicalId}" variant path`);
    const variantFile = join(dir, variant.path);
    if (!existsSync(variantFile) || !statSync(variantFile).isFile()) {
      throw new BuildError("source-missing", `playbook variant not found: ${variantFile}`);
    }
    return {
      when: { ...variant.when },
      targetPath: toPosix(join(resourceDir, variant.path)),
      text: readText(variantFile),
    };
  });
  return {
    playbookId: logicalId,
    manifest,
    dir,
    playbookMd: readText(playbookMdPath),
    checkerText: readText(checkerPath),
    variants,
  };
}

function loadPack(root: string, packId: string): PackSource {
  const dir = join(root, "packs", packId);
  const manifestPath = join(dir, "pack.afw.yaml");
  if (!existsSync(manifestPath)) {
    throw new BuildError("source-missing", `pack manifest not found: ${manifestPath}`);
  }
  const manifest = loadYaml(manifestPath) as PackManifest;
  validateOrThrow("pack", manifest, manifestPath);
  if (manifest.id !== packId) {
    throw new BuildError(
      "source-invalid",
      `pack id mismatch: plugin lists "${packId}" but manifest declares "${manifest.id}"`,
    );
  }
  return {
    id: packId,
    manifest,
    dir,
    playbooks: manifest.playbooks.map((pb) => loadPlaybook(root, packId, pb)),
  };
}

function loadHook(root: string, hooks: HooksManifest): HookSource {
  const first = hooks.events[0];
  if (!first) {
    throw new BuildError("source-invalid", "hooks.afw.yaml declares no events");
  }
  // The handler id names a generated file (`hooks/<handler>.mjs`); keep it a
  // single path component so authored input can never steer the write elsewhere.
  assertSinglePathComponent(first.handler, "hook handler id");
  const handlerFile = join(root, "hooks", `${first.handler}.mjs`);
  if (!existsSync(handlerFile)) {
    throw new BuildError("source-missing", `hook handler not found: ${handlerFile}`);
  }
  const moduleText = readText(handlerFile);
  return {
    handler: first.handler,
    event: first.event,
    moduleText,
    exportName: detectHookExport(moduleText, handlerFile),
  };
}

/**
 * Resolve the files an MCP server launch command runs. A server arg that names
 * an existing file under the server's working directory is bundled into each
 * target at the same relative path, so the generated single-token launch command
 * resolves inside a bare install root. Option flags, absolute paths and anything
 * that would escape the root are skipped.
 */
function loadServerAssets(root: string, mcp: McpManifest): ServerAsset[] {
  const assets: ServerAsset[] = [];
  const seen = new Set<string>();
  for (const server of mcp.servers) {
    const cwd = server.cwd && server.cwd.length > 0 ? server.cwd : ".";
    if (cwd !== "." && !isConfinedRelative(cwd)) continue;
    for (const arg of server.args) {
      if (arg.startsWith("-")) continue;
      if (!isConfinedRelative(arg)) continue;
      const sourceFile = join(root, cwd, arg);
      if (!existsSync(sourceFile) || !statSync(sourceFile).isFile()) continue;
      const rel = toPosix(normalize(join(cwd, arg)));
      if (!isConfinedRelative(rel) || seen.has(rel)) continue;
      seen.add(rel);
      assets.push({ path: rel, text: readText(sourceFile) });
    }
  }
  return assets;
}

/** Load and validate a plugin source tree rooted at `root`. */
export function loadPluginSource(root: string): PluginSource {
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new BuildError("source-missing", `plugin source root not found: ${root}`);
  }
  const manifestPath = join(root, "plugin.afw.yaml");
  if (!existsSync(manifestPath)) {
    throw new BuildError("source-missing", `plugin manifest not found: ${manifestPath}`);
  }
  const manifest = loadYaml(manifestPath) as PluginManifest;
  validateOrThrow("plugin", manifest, manifestPath);

  const mcpPath = join(root, manifest.mcp);
  if (!existsSync(mcpPath)) {
    throw new BuildError("source-missing", `mcp declaration not found: ${mcpPath}`);
  }
  const mcp = loadYaml(mcpPath) as McpManifest;
  validateOrThrow("mcp", mcp, mcpPath);

  const hooksPath = join(root, manifest.hooks);
  if (!existsSync(hooksPath)) {
    throw new BuildError("source-missing", `hooks declaration not found: ${hooksPath}`);
  }
  const hooks = loadYaml(hooksPath) as HooksManifest;
  validateOrThrow("hooks", hooks, hooksPath);

  return {
    root,
    manifest,
    entrypoints: manifest.entrypoints.map((ep) => loadEntrypoint(root, ep)),
    packs: manifest.packs.map((p) => loadPack(root, p.id)),
    hooks,
    hook: loadHook(root, hooks),
    mcp,
    serverAssets: loadServerAssets(root, mcp),
  };
}

/** List the file names directly under a directory (non-recursive), sorted. */
export function listDir(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort();
}
