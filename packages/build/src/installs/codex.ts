// Codex installs: the portable install route, the native install route, and the
// native-hook trust and enablement step (spec 16.3).
//
// Install. Codex installs plugins from a marketplace. The committed install root
// is staged, byte for byte, under a local marketplace root next to a generated
// `.agents/plugins/marketplace.json`, then `codex plugin marketplace add <root>` and
// `codex plugin add <plugin>@<marketplace>` install and enable it (the host records
// `[plugins."<plugin>@<marketplace>"] enabled = true`). Both routes use the same
// procedure; only the staged root differs (`targets/portable/<plugin>` or
// `targets/codex/<plugin>`).
//
// Trust and enablement. Codex runs a non-managed hook only after it is trusted by
// hash. The step reads the host's own hook list for a working directory, selects
// exactly the hooks the installed plugin contributed (source `plugin`, the plugin's
// id, a source file inside the installed copy), writes each hook's current hash as
// its trusted hash through the host's config surface, and then re-reads the list to
// confirm every one now reports `trusted`. A foreign hook is never trusted, and a
// hook whose hash changes after trust reports `modified` (the host re-asks).
//
// Everything runs in an isolated Codex home under the work root, proven before the
// first spawn (`harnessIsolationProblems`: every home variable and `CODEX_HOME`
// strictly inside the work root and outside the operator's profile, one explicit
// PATH); no credential is read, copied or required (none of these host methods
// calls a model).

import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { CodexAppServer, type CodexHook, type CodexPluginView } from "../harness/codex-app-server.ts";
import { runProcess, type ProcessResult } from "../harness/process.ts";
import { harnessIsolationProblems } from "../harness/scratch-env.ts";

/** The local marketplace name the install steps register. */
export const CODEX_LOCAL_MARKETPLACE = "afw-local";

/** A staged local marketplace: its root and its marketplace file. */
export interface StagedCodexMarketplace {
  readonly marketplaceRoot: string;
  readonly marketplaceFile: string;
  readonly pluginId: string;
  readonly marketplaceName: string;
}

/**
 * Stage a committed install root as the single plugin of a local Codex
 * marketplace under `stagingDir` (copied verbatim; `node_modules` excluded).
 */
export function stageCodexMarketplace(opts: {
  readonly targetRoot: string;
  readonly stagingDir: string;
  readonly pluginId: string;
  readonly marketplaceName?: string;
}): StagedCodexMarketplace {
  const marketplaceName = opts.marketplaceName ?? CODEX_LOCAL_MARKETPLACE;
  const marketplaceRoot = resolve(opts.stagingDir);
  const pluginDir = join(marketplaceRoot, "plugins", opts.pluginId);
  cpSync(opts.targetRoot, pluginDir, {
    recursive: true,
    filter: (src) => src.split(/[\\/]/).pop() !== "node_modules",
  });
  const marketplaceFile = join(marketplaceRoot, ".agents", "plugins", "marketplace.json");
  mkdirSync(join(marketplaceRoot, ".agents", "plugins"), { recursive: true });
  writeFileSync(marketplaceFile, JSON.stringify(codexMarketplaceDocument(opts.pluginId, marketplaceName), null, 2) + "\n", "utf8");
  return { marketplaceRoot, marketplaceFile, pluginId: opts.pluginId, marketplaceName };
}

/** The local marketplace document: one plugin, a local source, available to install. */
export function codexMarketplaceDocument(pluginId: string, marketplaceName: string): Record<string, unknown> {
  return {
    name: marketplaceName,
    interface: { displayName: `${pluginId} (local)` },
    plugins: [
      {
        name: pluginId,
        source: { source: "local", path: `./plugins/${pluginId}` },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
        category: "Productivity",
      },
    ],
  };
}

/** One recorded install step: the argv (no environment), its exit and its parsed JSON. */
export interface CodexInstallStep {
  readonly name: "marketplace-add" | "plugin-add";
  readonly argv: readonly string[];
  readonly code: number | null;
  readonly json: Record<string, unknown> | undefined;
}

/** The outcome of an install: `installed` with the host-reported path, or a failure. */
export type CodexInstallOutcome =
  | { readonly status: "installed"; readonly pluginKey: string; readonly installedPath: string; readonly steps: readonly CodexInstallStep[] }
  | { readonly status: "absent"; readonly steps: readonly CodexInstallStep[] }
  | { readonly status: "failed"; readonly reason: string; readonly steps: readonly CodexInstallStep[] };

/** Parse the JSON object a `--json` subcommand printed (last JSON object on stdout). */
function parseJsonOutput(result: ProcessResult): Record<string, unknown> | undefined {
  const text = result.stdout.trim();
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  try {
    const value = JSON.parse(text.slice(start)) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Install a staged marketplace's plugin into the Codex home the environment names
 * (`CODEX_HOME`): add the marketplace, then add and enable the plugin.
 */
export async function installIntoCodex(opts: {
  readonly staged: StagedCodexMarketplace;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly command?: string;
  readonly timeoutMs?: number;
}): Promise<CodexInstallOutcome> {
  const command = opts.command ?? "codex";
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const steps: CodexInstallStep[] = [];
  // Never install into the operator's own Codex home: the scratch environment must
  // PROVE isolation (CODEX_HOME and every home variable inside the work root) before
  // anything is started.
  const problems = harnessIsolationProblems(opts.env, { harness: "codex", command, cwd: opts.cwd });
  if (problems.length > 0) {
    return { status: "failed", reason: `the Codex home is not isolated; nothing was started (${problems.join("; ")})`, steps };
  }
  const addArgv = ["plugin", "marketplace", "add", opts.staged.marketplaceRoot, "--json"];
  const add = await runProcess(command, addArgv, { cwd: opts.cwd, env: opts.env, timeoutMs, harness: "codex" });
  steps.push({ name: "marketplace-add", argv: addArgv, code: add.code, json: parseJsonOutput(add) });
  if (add.spawnError) return { status: "absent", steps };
  const added = steps[0]!.json;
  if (add.code !== 0 || !added || added["marketplaceName"] !== opts.staged.marketplaceName) {
    return { status: "failed", reason: `marketplace add exited ${String(add.code)} without registering ${opts.staged.marketplaceName}`, steps };
  }
  const pluginKey = `${opts.staged.pluginId}@${opts.staged.marketplaceName}`;
  const installArgv = ["plugin", "add", pluginKey, "--json"];
  const install = await runProcess(command, installArgv, { cwd: opts.cwd, env: opts.env, timeoutMs, harness: "codex" });
  const installed = parseJsonOutput(install);
  steps.push({ name: "plugin-add", argv: installArgv, code: install.code, json: installed });
  if (install.code !== 0 || !installed || installed["pluginId"] !== pluginKey || typeof installed["installedPath"] !== "string") {
    return { status: "failed", reason: `plugin add exited ${String(install.code)} without installing ${pluginKey}`, steps };
  }
  return { status: "installed", pluginKey, installedPath: installed["installedPath"] as string, steps };
}

/** True when `child` is `parent` or lies beneath it (case-folded on Windows). */
function isWithin(child: string, parent: string): boolean {
  const fold = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  const rel = relative(fold(parent), fold(child));
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel));
}

/** The hooks an installed plugin contributed, as the host lists them. */
export function pluginHooksOf(hooks: readonly CodexHook[], pluginKey: string, installedPath: string): CodexHook[] {
  return hooks.filter((hook) =>
    hook.source === "plugin" && hook.pluginId === pluginKey && !hook.isManaged && isWithin(hook.sourcePath, installedPath),
  );
}

/** The receipt of the trust and enablement step. */
export interface CodexHookTrustReceipt {
  readonly status: "trusted" | "failed";
  readonly reason?: string;
  /** Each plugin hook: key, event and its trust status before and after the step. */
  readonly hooks: readonly { readonly key: string; readonly eventName: string; readonly before: string; readonly after: string; readonly hash: string }[];
  /** Whether the host reports the plugin enabled. */
  readonly pluginEnabled: boolean;
}

/** The config key path that records one hook's trusted hash. */
export function hookTrustKeyPath(hookKey: string): string {
  return `hooks.state.${JSON.stringify(hookKey)}.trusted_hash`;
}

/**
 * Trust and enable the installed plugin's hooks for `cwd` through the open app
 * server, then confirm through a fresh read. Fails when the plugin contributed no
 * hook, when a hook is disabled, or when any hook is not `trusted` afterwards.
 */
export async function trustCodexPluginHooks(server: CodexAppServer, opts: {
  readonly pluginKey: string;
  readonly installedPath: string;
  readonly cwd: string;
  readonly plugin: CodexPluginView;
}): Promise<CodexHookTrustReceipt> {
  const before = pluginHooksOf(await server.listHooks(opts.cwd), opts.pluginKey, opts.installedPath);
  if (before.length === 0) {
    return { status: "failed", reason: "the installed plugin contributed no hook the host would run", hooks: [], pluginEnabled: opts.plugin.enabled };
  }
  for (const hook of before) {
    if (hook.trustStatus === "trusted") continue;
    await server.writeConfigValue(hookTrustKeyPath(hook.key), hook.currentHash);
  }
  const after = pluginHooksOf(await server.listHooks(opts.cwd), opts.pluginKey, opts.installedPath);
  const afterByKey = new Map(after.map((hook) => [hook.key, hook] as const));
  const rows = before.map((hook) => ({
    key: hook.key,
    eventName: hook.eventName,
    before: hook.trustStatus,
    after: afterByKey.get(hook.key)?.trustStatus ?? "missing",
    hash: hook.currentHash,
  }));
  const disabled = after.filter((hook) => !hook.enabled).map((hook) => hook.key);
  const untrusted = rows.filter((row) => row.after !== "trusted").map((row) => row.key);
  if (!opts.plugin.enabled) return { status: "failed", reason: "the host reports the plugin disabled", hooks: rows, pluginEnabled: false };
  if (disabled.length > 0) return { status: "failed", reason: `hooks disabled: ${disabled.join(", ")}`, hooks: rows, pluginEnabled: true };
  if (untrusted.length > 0) return { status: "failed", reason: `hooks not trusted after the step: ${untrusted.join(", ")}`, hooks: rows, pluginEnabled: true };
  return { status: "trusted", hooks: rows, pluginEnabled: true };
}
