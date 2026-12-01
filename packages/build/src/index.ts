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

export { defaultRegistry, PHASE0_TARGET_IDS, PHASE1_NATIVE_TARGET_IDS, SHIPPED_TARGET_IDS } from "./registry.ts";
export {
  portableEmitter,
  COPILOT_VENDOR_DIR,
  COPILOT_HOOKS_CONFIG,
  COPILOT_HOOK_ADAPTER,
  CURSOR_MANIFEST,
  CURSOR_HOOKS_CONFIG,
  CURSOR_HOOK_ADAPTER,
} from "./emitters/portable.ts";
export { opencodeEmitter } from "./emitters/opencode.ts";
export { codexEmitter, CODEX_MCP_FORWARDED_ENV, CODEX_HOOK_MATCHER, CODEX_HOOKS_CONFIG } from "./emitters/codex.ts";
export { hermesEmitter, HERMES_MCP_DECLARATION, HERMES_MCP_FORWARDED_ENV, HERMES_HOOK_NAME } from "./emitters/hermes.ts";
export { piEmitter, PI_EXTENSION, PI_TOKEN_COMMAND, PI_MCP_FORWARDED_ENV } from "./emitters/pi.ts";
export {
  antigravityEmitter,
  ANTIGRAVITY_PLUGIN_SCHEMA,
  ANTIGRAVITY_HOOK_GROUP,
  ANTIGRAVITY_HOOK_MATCHER,
  ANTIGRAVITY_MCP_DECLARATION,
} from "./emitters/antigravity.ts";
export { renderSubprocessAdapter } from "./emitters/hook-adapter.ts";
export type { SubprocessAdapterSpec } from "./emitters/hook-adapter.ts";
export {
  loaderToken,
  PORTABLE_HOOK_MODULE,
  OPENCODE_HOOK_MODULE,
} from "./emitters/shared.ts";

export {
  TARGET_VALIDATORS,
  validateTarget,
  formatValidation,
  validateAntigravityRoot,
  validateCodexRoot,
  validateHermesRoot,
  validateOpencodeRoot,
  validatePiRoot,
  validatePortableRoot,
} from "./validators/index.ts";
export type { TargetValidation, TargetValidator, ValidationFinding } from "./validators/index.ts";

export {
  CODEX_LOCAL_MARKETPLACE,
  stageCodexMarketplace,
  codexMarketplaceDocument,
  installIntoCodex,
  pluginHooksOf,
  hookTrustKeyPath,
  trustCodexPluginHooks,
} from "./installs/codex.ts";
export type { StagedCodexMarketplace, CodexInstallOutcome, CodexInstallStep, CodexHookTrustReceipt } from "./installs/codex.ts";
export {
  installIntoHermes,
  interpretHermesValidate,
  runHermesInstallScanner,
  runHermesDoctor,
} from "./installs/hermes.ts";
export type { HermesInstallReceipt, HermesScanOutcome, HermesValidateCheck } from "./installs/hermes.ts";
export {
  CURSOR_GENERIC_ACP_PATH,
  cursorGenericAcpWithheldOn,
  cursorLocalPluginDir,
  installIntoCursor,
  installIntoCopilot,
  installIntoAntigravity,
  installIntoPi,
  interpretAntigravityValidate,
  runAntigravityValidate,
} from "./installs/portable-hosts.ts";
export type { InstallOutcome, InstallStep, AntigravityValidateOutcome } from "./installs/portable-hosts.ts";

export {
  CODEX_PORTABLE_SUITE,
  CODEX_INSTALL_RUN_FORMAT,
  CODEX_RUNNER_RECEIPT_FORMAT,
  CODEX_PORTABLE_TESTS,
  codexPortableTestOutcomes,
  conformanceFromRun,
  decisionFromConformance,
  parseCodexInstallRun,
  codexPortableDir,
  codexInstallRunDir,
  codexRunnerReceiptPath,
  codexTreeDigestOfDir,
  codexPortableRootTreeAt,
  readCodexInstallRuns,
  codexInstallRunReader,
  readCodexPortableDecision,
  codexPortableExpectationsAt,
  codexDecisionPrerequisites,
  runCodexPortableConformance,
} from "./codex-portable.ts";
export type {
  CodexPortableExpectations,
  CodexInstallObservations,
  CodexInstallRunRecord,
  CodexRunnerReceipt,
  CodexInstallRunReaderOptions,
  CodexCommittedRoot,
  CodexDecisionUnsupported,
  CodexDecisionBroken,
  CodexDecisionMade,
  CodexPortableRunOptions,
} from "./codex-portable.ts";

export { codexLoaderLeg, codexHookEnforced, CODEX_LOADER_FACTS, CODEX_HOOK_MARKER } from "./hosts/codex.ts";
export type { CodexLegOptions } from "./hosts/codex.ts";
export {
  PHASE1_LIVE_LEGS,
  hermesLoaderLeg,
  hermesScannerLeg,
  antigravityLoaderLeg,
  piLoaderLeg,
  cursorInstallLeg,
  copilotInstallLeg,
  cursorHarnessId,
} from "./hosts/legs.ts";
export type { LegOptions, PhaseOneLiveLeg } from "./hosts/legs.ts";
export { applyDeclaration, classifyRan, detectHost, absentItem, unsupportedLeg, brokenLeg, notPresentLeg } from "./hosts/types.ts";
export type { HostLegResult, HostDetection, DetectOptions } from "./hosts/types.ts";
export { startScriptedResponses } from "./hosts/scripted-responses.ts";
export type { ScriptedResponsesProvider, ScriptedTurnObservation } from "./hosts/scripted-responses.ts";

export { CodexAppServer, CodexRpcError } from "./harness/codex-app-server.ts";
export type { CodexHook, CodexPluginView } from "./harness/codex-app-server.ts";
export { runProcess, resolveCommand, parseVersion, quoteForCmd } from "./harness/process.ts";
export type { ProcessResult, ProcessOptions } from "./harness/process.ts";
export { harnessBaseEnv, isolatedHarnessHome, isolatedUserHome } from "./harness/env.ts";
export {
  HARNESS_KINDS,
  HARNESS_CONFIG_HOMES,
  HARNESS_COMMANDS,
  ISOLATED_HOME_KEYS,
  HarnessIsolationError,
  assertHarnessIsolation,
  harnessIsolationProblems,
  harnessOfCommand,
  harnessPathOf,
  isolatedPathProblems,
  isWindowsDriveMount,
  scratchHarnessEnv,
  wslInteropActive,
} from "./harness/scratch-env.ts";
export type { HarnessKind, HarnessSpawnCheck, ScratchEnvOptions } from "./harness/scratch-env.ts";
export { PHASE1_STEPS, stepOf } from "./steps.ts";
export type { Phase1Steps, StepItem, StepRegistry } from "./steps.ts";
export { PHASE1_DECISION_ROUTES, decisionRouteOf } from "./routes.ts";
export type { DecisionRouteRegistry } from "./routes.ts";

export { inventoryRegistrations, implementedInventory, shippedInventorySources, registrationPresent, withoutRegistration } from "./inventory.ts";
export type { InventoryRegistration, InventoryRegistrationRef, InventoryPieceKind, InventorySources } from "./inventory.ts";

export { generate } from "./generate.ts";
export type {
  GenerateOptions,
  GenerateResult,
  GeneratedTarget,
  WrittenFile,
} from "./generate.ts";

export { build, buildCheck, formatDrift, validateGenerated } from "./build.ts";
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
