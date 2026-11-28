// Pieces shared by every emitter: the distinguishable loader token, the common
// resource files (entrypoint skills, playbook wrappers and checkers), the
// catalog file and the bundled resolver script. Keeping these here means each
// emitter only renders its host-specific manifest, MCP declaration and hook.

import type { EmitterContext, GeneratedFile } from "../emitter.ts";
import { CATALOG_FILENAME, playbookResourceDir } from "../catalog.ts";
import { RESOLVER_SCRIPT_FILENAME, resolverScriptSource } from "../resolver-script.ts";

/**
 * The distinguishable, non-secret token the selected manifest carries so a
 * precedence test can observe which manifest won. Deterministic from the target
 * id and the plugin identity; distinct per target; contains no secret.
 */
export function loaderToken(targetId: string, pluginId: string, version: string): string {
  return `afw-loader-${targetId}-${pluginId}-${version.replace(/[^a-z0-9]+/gi, "-")}`;
}

/** The entrypoint skills, one `skills/<name>/SKILL.md` per entrypoint. */
export function skillFiles(ctx: EmitterContext): GeneratedFile[] {
  return ctx.src.entrypoints.map((ep) => ({
    path: `skills/${ep.name}/SKILL.md`,
    contents: ep.skillText,
  }));
}

/**
 * The playbook wrapper, checker and every declared variant, under
 * `packs/<pack>/<playbook>/`. Each variant is copied to the in-target path the
 * catalog records for it, so the catalog and the on-disk resource agree.
 */
export function packFiles(ctx: EmitterContext): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  for (const pack of ctx.src.packs) {
    for (const pb of pack.playbooks) {
      const segment = pb.playbookId.split("/")[1] ?? pb.playbookId;
      const dir = playbookResourceDir(pack.id, segment);
      files.push({ path: `${dir}/PLAYBOOK.md`, contents: pb.playbookMd });
      files.push({ path: `${dir}/check.mjs`, contents: pb.checkerText });
      for (const variant of pb.variants) {
        files.push({ path: variant.targetPath, contents: variant.text });
      }
    }
  }
  return files;
}

/**
 * The files an MCP server launch command runs, bundled into the target root so
 * the generated single-token launch command resolves inside a bare install root.
 */
export function serverFiles(ctx: EmitterContext): GeneratedFile[] {
  return ctx.src.serverAssets.map((asset) => ({ path: asset.path, contents: asset.text }));
}

/** File name for the preserved shared hook module in the portable (node) root. */
export const PORTABLE_HOOK_MODULE = "afw-hook.mjs";
/** File name for the preserved shared hook module in the OpenCode (TS) root. */
export const OPENCODE_HOOK_MODULE = "afw-hook.ts";

/**
 * The authored hook module, emitted verbatim at `path`. Both adapters import the
 * one exported symbol from this preserved module rather than inlining a rewritten
 * copy, so no exported declaration is ever broken.
 */
export function sharedHookModule(ctx: EmitterContext, path: string): GeneratedFile {
  return { path, contents: ctx.src.hook.moduleText };
}

/** The catalog file (`catalog.json`), written in the one canonical form. */
export function catalogFile(ctx: EmitterContext): GeneratedFile {
  return { path: CATALOG_FILENAME, contents: ctx.catalogBytes };
}

/** The bundled resolver script (`resolve-catalog.mjs`), identical in every target. */
export function resolverFile(): GeneratedFile {
  return { path: RESOLVER_SCRIPT_FILENAME, contents: resolverScriptSource() };
}

/** Pretty-print a JSON value as canonical target bytes (two-space indent, LF). */
export function jsonFile(path: string, value: unknown): GeneratedFile {
  return { path, contents: JSON.stringify(value, null, 2) + "\n" };
}
