// Load a hand-written plugin source tree into a validated, in-memory model.
//
// Every authored file is validated against @afw/schemas before anything is
// generated; invalid source fails the build (spec 5.1). The loader resolves the
// entrypoint skill, the packs and their playbooks, the shared hook source and the
// MCP declaration so the emitters work from one typed model, never from disk.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, normalize, relative, resolve } from "node:path";
import { loadYaml, validate } from "@afw/schemas";
import type {
  HooksManifest,
  McpManifest,
  PackManifest,
  PlaybookManifest,
  PluginManifest,
} from "@afw/schemas";
import { BuildError } from "./errors.ts";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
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

/** The runtime that launches a packaged (bundled) fixture MCP server entry. */
const PACKAGED_SERVER_RUNTIME = "bun";

/**
 * Locate the Phase 0 fixture MCP server source to package when the declared
 * launch entry is not present in the plugin tree. Phase 0 ships one server
 * (`@afw/server`) that lives in the repository's `servers/` tree, a sibling of
 * the plugin source (`<repo>/plugins/<id>` -> `<repo>/servers/afw/src/server.ts`).
 * Returns the repository root and the server entry, or `undefined` when the
 * server source is absent (a stripped mini-repo), so nothing is packaged.
 */
function fixtureServerEntry(root: string): { repoRoot: string; entry: string } | undefined {
  const repoRoot = dirname(dirname(root));
  const composition = join(repoRoot, "scripts", "mcp-entry.ts");
  if (existsSync(composition) && statSync(composition).isFile()) return { repoRoot, entry: composition };
  const entry = join(repoRoot, "servers", "afw", "src", "server.ts");
  if (!existsSync(entry) || !statSync(entry).isFile()) return undefined;
  return { repoRoot, entry };
}

/**
 * The runtime files the bundled fixture MCP server reads from disk and the Bun
 * bundler does NOT inline: the `@afw/schemas` JSON Schema documents, which the
 * server loads at runtime from a directory resolved relative to the running
 * module (`<module dir>/../schemas`). They are emitted next to the bundle at the
 * matching in-target path (`<bundle dir>/../schemas/<name>`) so the self-contained
 * entry finds them from a bare install root. The documents are this repository's
 * own original schemas (Apache-2.0).
 */
function fixtureServerRuntimeFiles(repoRoot: string, bundleRel: string): ServerAsset[] {
  const schemaSrcDir = join(repoRoot, "packages", "schemas", "schemas");
  if (!existsSync(schemaSrcDir) || !statSync(schemaSrcDir).isDirectory()) return [];
  const schemaDir = toPosix(normalize(join(dirname(bundleRel), "..", "schemas")));
  if (!isConfinedRelative(schemaDir)) return [];
  const out: ServerAsset[] = [];
  for (const name of readdirSync(schemaSrcDir).sort()) {
    if (!name.endsWith(".json")) continue;
    const file = join(schemaSrcDir, name);
    if (!statSync(file).isFile()) continue;
    out.push({ path: `${schemaDir}/${name}`, text: readText(file) });
  }
  return out;
}

/**
 * The literal banner the env-bootstrap CLI writes to STDOUT. The resolver library
 * the fixture server inlines (`scripts/env-bootstrap.ts`) is pure and never writes
 * it; the banner lives only in the separate CLI entry (`scripts/env-bootstrap-cli.ts`),
 * which the server does not import. Its presence in a produced bundle therefore means
 * a CLI side effect has been pulled back into the resolver's import graph and could
 * write to the server's JSON-RPC stdout channel on launch, so a bundle that carries
 * it is refused (see `assertBundleBannerFree`).
 */
const ENV_BOOTSTRAP_BANNER = "afw environment contract resolved";

/**
 * Fail CLOSED when a produced fixture-server bundle carries the env-bootstrap CLI
 * banner.
 *
 * A bundle has exactly one real entry, gated by `import.meta.main` (correctly false
 * for every inlined module). The fixture server inlines only the PURE env-bootstrap
 * resolver, which parses no argv, never self-executes and never writes to stdout, so
 * a correct bundle writes nothing to stdout before the server connects and a
 * banner-free bundle is the precise, positive proof of that. If the banner ever
 * reappears — because the CLI and the resolver were merged back together, or the
 * server's import graph pulled the CLI entry in — a startup side effect could corrupt
 * the JSON-RPC channel, so the bundle is never shipped. This is a direct content
 * assertion over the produced bundle: it rewrites nothing, so it can never alter
 * unrelated server data, and it cannot be masked by an unrelated match.
 */
export function assertBundleBannerFree(text: string, relEntry: string): void {
  if (text.includes(ENV_BOOTSTRAP_BANNER)) {
    throw new BuildError(
      "server-bundle-unsafe",
      `the fixture MCP server bundle (${relEntry}) carries the env-bootstrap CLI ` +
        `banner, so a CLI side effect reached the pure resolver's import graph and ` +
        `could write to stdout on launch; refusing to ship a bundle that may corrupt ` +
        `the JSON-RPC channel`,
    );
  }
}

/**
 * The bundler's own bound, the same order as the version probe's 30 s. A real bundle of
 * the fixture server took at most 82 ms alone, 145 ms beside a second full test run and
 * 175 ms beside it plus 16 CPU-bound processes on Windows (27, 33 and 156 ms on WSL2
 * ext4): the bound is far above any of them, so only a bundler that does not finish
 * reaches it.
 */
export const BUNDLE_TIMEOUT_MS = 30_000;

/**
 * Bundle the fixture MCP server into one self-contained Bun entry (deps inlined),
 * so the installed root can launch it with `bun <entry>` from a bare directory
 * with no repository, package manager or `node_modules` present. The bundle is
 * produced by the Bun bundler the build already runs under (`process.execPath`),
 * from an empty directory under the external work root. Bun's whitespace
 * minifier omits cwd-relative module path comments, so relocating the repository
 * or the build directory does not change the shipped bytes. The
 * server inlines only the PURE env-bootstrap resolver, so no inlined module writes
 * to stdout on launch; the build fails closed if the env-bootstrap CLI banner ever
 * reappears in the produced bundle (see `assertBundleBannerFree`). The bundler is
 * bounded like the build's other spawns: a bundler that does not finish within
 * `timeoutMs` is stopped and the build fails naming that bound. Every production
 * caller passes no bound, so the build always uses `BUNDLE_TIMEOUT_MS`; only a test
 * passes a shorter one (this function is internal: `@afw/build` does not export it,
 * and `afw build` reaches it only through `loadPluginSource` → `packageServers`, which
 * passes none).
 */
export function bundleFixtureServer(repoRoot: string, entry: string, timeoutMs: number = BUNDLE_TIMEOUT_MS): string {
  const relEntry = toPosix(relative(repoRoot, entry));
  const tmp = join(resolveWorkRoot().workRoot, "tmp");
  mkdirSync(tmp, { recursive: true });
  const cwd = mkdtempSync(join(tmp, "afw-bundler-"));
  let out: Buffer;
  try {
    out = execFileSync(process.execPath, [
      "--no-env-file", "--no-install", "build", resolve(entry), "--target=bun", "--minify-whitespace",
    ], {
      cwd,
      env: {
        ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
        TMPDIR: cwd, TEMP: cwd, TMP: cwd,
      },
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      throw new BuildError(
        "server-bundle-failed",
        `the Bun bundler did not finish within ${timeoutMs} ms bundling the fixture MCP server (${relEntry})`,
      );
    }
    throw new BuildError(
      "server-bundle-failed",
      `could not bundle the fixture MCP server (${relEntry}): ${(err as Error).message}`,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  const text = out.toString("utf8");
  if (text.length === 0) {
    throw new BuildError("server-bundle-failed", `the fixture MCP server bundle (${relEntry}) was empty`);
  }
  // The bundle ships as a tracked text file; keep it LF so the line-ending check
  // and byte-for-byte drift check hold across platforms.
  if (text.includes("\r")) {
    throw new BuildError("server-bundle-failed", `the fixture MCP server bundle (${relEntry}) contained CR bytes`);
  }
  // A bundled module must never write to the server's stdout on launch: the stdout
  // channel carries only JSON-RPC. The fixture server inlines only the PURE
  // env-bootstrap resolver (no CLI side effect), so fail closed if the env-bootstrap
  // CLI banner ever reappears in the produced bundle (see `assertBundleBannerFree`).
  assertBundleBannerFree(text, relEntry);
  return text;
}

/**
 * Resolve the files an MCP server launch command runs and the effective launch
 * command per server. A server arg that names an existing file under the server's
 * working directory is bundled into each target verbatim (its declared command is
 * kept). When the declared entry is NOT present in the plugin tree, the Phase 0
 * fixture MCP server is packaged as a self-contained Bun entry at that path and the
 * server's effective command becomes `bun`, so a bare install root launches a
 * runnable server rather than an absent file. Option flags, absolute paths and
 * anything that would escape the root are skipped. When no server source can be
 * located (a stripped mini-repo), nothing is packaged and the command is unchanged.
 */
function packageServers(root: string, mcp: McpManifest): { assets: ServerAsset[]; mcp: McpManifest } {
  const assets: ServerAsset[] = [];
  const seen = new Set<string>();
  const servers = mcp.servers.map((server) => {
    const cwd = server.cwd && server.cwd.length > 0 ? server.cwd : ".";
    if (cwd !== "." && !isConfinedRelative(cwd)) return server;
    let command = server.command;
    for (const arg of server.args) {
      if (arg.startsWith("-")) continue;
      if (!isConfinedRelative(arg)) continue;
      const rel = toPosix(normalize(join(cwd, arg)));
      if (!isConfinedRelative(rel) || seen.has(rel)) continue;
      const sourceFile = join(root, cwd, arg);
      if (existsSync(sourceFile) && statSync(sourceFile).isFile()) {
        // Authored, self-contained server source present in the plugin tree.
        seen.add(rel);
        assets.push({ path: rel, text: readText(sourceFile) });
        continue;
      }
      const fixture = fixtureServerEntry(root);
      if (!fixture) continue;
      seen.add(rel);
      assets.push({ path: rel, text: bundleFixtureServer(fixture.repoRoot, fixture.entry) });
      // Ship the server's runtime schema files next to the bundle (the bundler
      // cannot inline files read via `readFileSync` at runtime).
      for (const extra of fixtureServerRuntimeFiles(fixture.repoRoot, rel)) {
        if (seen.has(extra.path)) continue;
        seen.add(extra.path);
        assets.push(extra);
      }
      command = PACKAGED_SERVER_RUNTIME;
    }
    return command === server.command ? server : { ...server, command };
  });
  const [first, ...rest] = servers;
  if (first === undefined) {
    throw new BuildError("source-invalid", "the MCP declaration requires at least one server");
  }
  return { assets, mcp: { ...mcp, servers: [first, ...rest] } };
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

  // Package the MCP server(s): bundle the declared launch entry (verbatim when it
  // is authored in the plugin tree, else the Phase 0 fixture server as a Bun
  // entry) and resolve the effective launch command per server.
  const packaged = packageServers(root, mcp);

  return {
    root,
    manifest,
    entrypoints: manifest.entrypoints.map((ep) => loadEntrypoint(root, ep)),
    packs: manifest.packs.map((p) => loadPack(root, p.id)),
    hooks,
    hook: loadHook(root, hooks),
    mcp: packaged.mcp,
    serverAssets: packaged.assets,
  };
}

/** List the file names directly under a directory (non-recursive), sorted. */
export function listDir(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort();
}
