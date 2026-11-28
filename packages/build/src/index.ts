// @afw/build public surface: the per-target generator framework.
//
// The generator loads one validated plugin model (`loadPluginSource`), builds
// the catalog (`buildCatalog` / `serializeCatalog` / `resolveCatalog`), and runs
// a registry of emitters (`defaultRegistry` ships the Phase 0 `portable` and
// `opencode` targets; new targets `register` without a framework change). `build`
// writes targets; `buildCheck` is the read-only drift check; `runBuild` is the
// `afw build` delegate the CLI calls.

export { BuildError } from "./errors.ts";
export type { BuildIssue } from "./errors.ts";

export {
  loadPluginSource,
  listDir,
} from "./source.ts";
export type {
  PluginSource,
  PackSource,
  PlaybookSource,
  EntrypointSource,
  HookSource,
  VariantSource,
  ServerAsset,
} from "./source.ts";

export {
  isSinglePathComponent,
  isConfinedRelative,
  assertSinglePathComponent,
  assertConfinedRelative,
  resolveWithinRoot,
} from "./paths.ts";

export {
  CATALOG_FILENAME,
  buildCatalog,
  serializeCatalog,
  resolveCatalog,
  entryName,
  playbookResourceDir,
} from "./catalog.ts";

export {
  RESOLVER_SCRIPT_FILENAME,
  resolverScriptSource,
} from "./resolver-script.ts";

export { EmitterRegistry } from "./emitter.ts";
export type {
  Emitter,
  EmitResult,
  EmitterContext,
  GeneratedFile,
  LoaderContract,
  SelectedManifestContract,
  McpDeclarationContract,
  HookContract,
} from "./emitter.ts";

export { defaultRegistry, PHASE0_TARGET_IDS } from "./registry.ts";
export { portableEmitter } from "./emitters/portable.ts";
export { opencodeEmitter } from "./emitters/opencode.ts";
export {
  loaderToken,
  PORTABLE_HOOK_MODULE,
  OPENCODE_HOOK_MODULE,
} from "./emitters/shared.ts";

export { generate } from "./generate.ts";
export type {
  GenerateOptions,
  GenerateResult,
  GeneratedTarget,
  WrittenFile,
} from "./generate.ts";

export { build, buildCheck, formatDrift } from "./build.ts";
export type {
  BuildOptions,
  CheckOptions,
  CheckResult,
  Drift,
  DriftKind,
} from "./build.ts";

export { runBuild } from "./cli.ts";
export type { BuildCliOptions, BuildCliResult } from "./cli.ts";

export { sha256, hashTree } from "./fs-util.ts";
