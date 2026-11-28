// The generation driver: load and validate the source once, build the catalog
// once, then run each registered emitter, writing its target under
// `<outDir>/<emitter id>/<plugin id>/`. Returns a manifest of every target, its
// files (path + sha256) and its loader-contract declaration.

import { join } from "node:path";
import type { Catalog } from "@afw/schemas";
import { buildCatalog, serializeCatalog } from "./catalog.ts";
import type { EmitterContext, LoaderContract } from "./emitter.ts";
import { EmitterRegistry } from "./emitter.ts";
import { BuildError } from "./errors.ts";
import { sha256, toPosix, writeTextFile } from "./fs-util.ts";
import { loadPluginSource } from "./source.ts";
import { defaultRegistry } from "./registry.ts";
import { assertSinglePathComponent, resolveWithinRoot } from "./paths.ts";

export interface GenerateOptions {
  /** Absolute path to the plugin source root. */
  sourceDir: string;
  /** Directory under which each target root is written. */
  outDir: string;
  /** The emitter registry; the default (portable + opencode) when omitted. */
  registry?: EmitterRegistry;
  /** Restrict generation to these target ids; all registered when omitted. */
  only?: string[];
}

export interface WrittenFile {
  /** POSIX-relative path within the target root. */
  path: string;
  /** SHA-256 of the file contents, hex. */
  sha256: string;
}

export interface GeneratedTarget {
  /** The emitter (target) id. */
  id: string;
  /** Absolute path to the written target root. */
  root: string;
  /** Every file written, sorted by path. */
  files: WrittenFile[];
  /** The declared loader-contract pieces. */
  contract: LoaderContract;
}

export interface GenerateResult {
  pluginId: string;
  catalog: Catalog;
  targets: GeneratedTarget[];
}

/** Run the generator: validate, build the catalog, emit and write every target. */
export function generate(opts: GenerateOptions): GenerateResult {
  const registry = opts.registry ?? defaultRegistry();
  const src = loadPluginSource(opts.sourceDir);
  const catalog = buildCatalog(src);
  const catalogBytes = serializeCatalog(catalog);
  const ctx: EmitterContext = { src, catalog, catalogBytes };

  const ids = opts.only ?? registry.ids();
  const targets: GeneratedTarget[] = [];

  // The target root is `<outDir>/<emitter id>/<plugin id>/`; both id segments
  // name directories, so confine them to single path components before joining.
  assertSinglePathComponent(src.manifest.id, "plugin id");

  for (const id of ids) {
    const emitter = registry.get(id);
    assertSinglePathComponent(emitter.id, "emitter id");
    const result = emitter.emit(ctx);

    const root = join(opts.outDir, emitter.id, src.manifest.id);
    const seen = new Set<string>();
    const files: WrittenFile[] = [];

    for (const file of result.files) {
      const rel = toPosix(file.path);
      if (seen.has(rel)) {
        throw new BuildError(
          "emitter-duplicate-file",
          `emitter "${id}" emitted "${rel}" more than once`,
        );
      }
      seen.add(rel);
      // Every emitted path is derived from authored input; confirm its
      // normalized destination stays inside this target root before writing.
      const dest = resolveWithinRoot(root, file.path, `emitter "${id}" output path`);
      writeTextFile(dest, file.contents);
      files.push({ path: rel, sha256: sha256(file.contents) });
    }

    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    targets.push({ id: emitter.id, root, files, contract: result.contract });
  }

  return { pluginId: src.manifest.id, catalog, targets };
}
