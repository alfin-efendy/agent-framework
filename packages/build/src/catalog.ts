// The generated catalog: the single resolution surface emitted into every
// target so a playbook resolves identically through the runtime, an MCP tool, a
// bundled script and a direct file read (spec sections 5.1, 15.7).
//
// One canonical serializer (`serializeCatalog`) produces the bytes written to
// `catalog.json` and is the form every reader reconstructs, so the four
// resolution paths are byte-identical by construction. `resolveCatalog` is the
// runtime-path reader (the library function the runtime calls); the bundled
// script carries the same algorithm, inlined, in each target.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { validate } from "@afw/schemas";
import type { Catalog } from "@afw/schemas";
import { BuildError } from "./errors.ts";
import type { PluginSource } from "./source.ts";

/** The catalog file name emitted into each target root. */
export const CATALOG_FILENAME = "catalog.json";

/**
 * Deterministically order a JSON value: object keys sorted ascending, arrays
 * preserved. Shared by `serializeCatalog` and (inlined) by the bundled resolver
 * script so every reader produces identical bytes.
 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/**
 * Serialize a catalog to its canonical bytes: sorted keys, two-space indent, a
 * single trailing newline (LF). This is the one form `catalog.json` is written
 * in and the one every reader reconstructs.
 */
export function serializeCatalog(catalog: Catalog): string {
  return JSON.stringify(canonicalize(catalog), null, 2) + "\n";
}

/** The host-legal catalog entry name for a `pack/playbook` logical id. */
export function entryName(packId: string, playbookSegment: string): string {
  return `${packId}-${playbookSegment}`;
}

/** The in-target resource path for a playbook's files. */
export function playbookResourceDir(packId: string, playbookSegment: string): string {
  return `packs/${packId}/${playbookSegment}`;
}

/**
 * Build the catalog for a loaded plugin source. Entries are sorted by logical id
 * so the output is deterministic regardless of source iteration order.
 */
export function buildCatalog(src: PluginSource): Catalog {
  const entries = src.packs
    .flatMap((pack) =>
      pack.playbooks.map((pb) => {
        const segment = pb.playbookId.split("/")[1] ?? pb.playbookId;
        const dir = playbookResourceDir(pack.id, segment);
        return {
          id: pb.playbookId,
          revision: pb.manifest.revision,
          name: entryName(pack.id, segment),
          resources: {
            playbook: `${dir}/PLAYBOOK.md`,
            checker: `${dir}/check.mjs`,
            workflow: null,
            variants: pb.variants.map((v) => ({ when: { ...v.when }, path: v.targetPath })),
          },
          requires: [...pack.manifest.requires],
          invocationPolicy: { ...pb.manifest.invocationPolicy },
        };
      }),
    )
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.revision - b.revision));

  const catalog: Catalog = {
    pluginId: src.manifest.id,
    pluginVersion: src.manifest.version,
    entries,
  };

  const result = validate("catalog", catalog);
  if (!result.ok) {
    throw new BuildError(
      "catalog-invalid",
      "generated catalog failed catalog.schema.json validation",
      result.errors.map((e) => ({
        where: e.instancePath || "/",
        message: e.message ?? "is invalid",
      })),
    );
  }
  return catalog;
}

/**
 * The runtime-path reader: resolve the catalog from an installed target root by
 * reading and parsing `catalog.json`. This is the library function the runtime
 * (and the MCP server, over the same bytes) uses; it reads, it never regenerates.
 */
export function resolveCatalog(targetRoot: string): Catalog {
  const path = join(targetRoot, CATALOG_FILENAME);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new BuildError(
      "catalog-missing",
      `no catalog at ${path}: ${(err as Error).message}`,
    );
  }
  return JSON.parse(text) as Catalog;
}
