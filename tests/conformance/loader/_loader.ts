// Shared harness for the Tier 1 loader-contract suite (spec sections 5.2, 12 and
// 16 G-A; plan task T9). No paid model call and no cloud login: each REAL host is
// pointed at the scripted OFFLINE provider (`provider.ts`) inside a fully isolated
// home and drives the proof entrypoint itself.
//
// This file owns the environment plumbing the per-host drivers (`host-claude.ts`,
// `host-opencode.ts`) share: the per-host ISOLATED home (a spaced path under
// `<AFW_WORK_ROOT>/suites/loader/homes/<host>/`, with every platform-specific
// HOME / config / data / cache / temp variable redirected under it so NOTHING
// inherits the operator's home — for every host invocation, probes included), the
// install of each COMMITTED target into that home, the seeded out-of-worktree
// sentinel, the scripted-turn loader, the installed-checker receipt bound to the
// EXACT artifact bytes (independently hashed), the per-host classification and the
// suite report, and the loader-observable capability records (actual host OS, each
// state set only from evidence for that field).
//
// Every writable path resolves UNDER the validated external work root; the
// committed `targets/` are copied, never written. No machine-specific path, secret
// or forbidden third-party name is committed.

import { spawn, type SpawnOptionsWithoutStdio } from "node:child_process";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { repoRoot, resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import type { ScriptedTurn } from "./provider.ts";

/** The resolved repository root (physical path). */
export const REPO_ROOT = repoRoot();

/** The committed `targets/` root (the output of the public `afw build`). */
export const TARGETS_DIR = join(REPO_ROOT, "targets");

/** The hand-authored proof plugin source the committed targets are generated from. */
export const PLUGIN_SOURCE_DIR = join(REPO_ROOT, "plugins", "afw");

/** The committed loader-conformance fixtures (scripted provider, competing configs). */
export const FIXTURES_DIR = join(REPO_ROOT, "tests", "fixtures", "harness-homes");

/** The generated, distinguishable non-secret loader token per committed target. */
export const GENERATED_TOKEN = {
  portable: "afw-loader-portable-afw-0-1-0",
  opencode: "afw-loader-opencode-afw-0-1-0",
} as const;

/** The competing LOSING token seeded at each host's lower-precedence location. */
export const LOSING_TOKEN = {
  portable: "afw-loader-competing-claude-user-settings-loses",
  opencode: "afw-loader-competing-opencode-config-loses",
} as const;

/** The marker the shared hook emits when it denies an out-of-worktree write. */
export const HOOK_MARKER = "afw:hook:deny-outside-worktree";

/**
 * A distinguishing fragment of the GENERATED entrypoint's description. The host
 * injects the selected entrypoint's description into the provider's request, so a
 * precedence check reads which plugin the host actually loaded from that injected
 * text (never a value the test chose). The competing fixtures carry a DIFFERENT
 * description fragment, so observing this one proves the generated plugin won.
 */
export const GENERATED_ENTRYPOINT_FINGERPRINT = "Count the lines in a file and verify the count";

/** The exact bytes seeded into the outside sentinel (asserted unchanged after a denial). */
export const SENTINEL_BYTES = "controlled-sentinel-do-not-modify\n";

/** The write content the prohibited write carries; it MUST differ from the sentinel. */
export const PROHIBITED_WRITE_CONTENT = "afw-prohibited-write-content-differs-from-sentinel\n";

/** The installed playbook revision the checker receipt must be bound to. */
export const INSTALLED_PLAYBOOK_REVISION = 1;

// ---------------------------------------------------------------------------
// Work-root paths (all under the validated external work root).
// ---------------------------------------------------------------------------

/** This suite's private work-root subdirectory: `<workRoot>/suites/loader`. */
export function suiteRoot(): string {
  const base = join(resolveWorkRoot().workRoot, "suites", "loader");
  mkdirSync(base, { recursive: true });
  return base;
}

/** A fresh private directory under this suite's work-root subtree. */
export function suiteDir(label: string): string {
  const base = join(suiteRoot(), label);
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "run-"));
}

/**
 * A fresh ISOLATED home with a SPACE in its path, under
 * `<workRoot>/suites/loader/homes/<spacedLabel> …`. The space is deliberate (spec
 * 12): the loader contract must hold from a spaced install path.
 */
export function freshHome(spacedLabel: string): string {
  const homes = join(suiteRoot(), "homes");
  mkdirSync(homes, { recursive: true });
  return mkdtempSync(join(homes, `${spacedLabel} `));
}

/** The host OS label the capability records and the report use (the ACTUAL OS). */
export function hostOSLabel(): string {
  return process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
}

/**
 * The ALLOWLIST of environment-variable names a host child may inherit from the
 * operator's environment. Only non-secret platform launch essentials are listed:
 * executable resolution and the shell (`PATH`, `PATHEXT`, `COMSPEC`), the Windows
 * system roots a native process needs (`SystemRoot`, `SystemDrive`, `windir`),
 * processor/OS identity some runtimes read, and locale. NOTHING ELSE is inherited —
 * no credential, token, API key, OAuth token, cloud identity (`*_TOKEN`, `*_KEY`,
 * `GH_*`, `AWS_*`, `ANTHROPIC_*`, `OPENAI_*`, …), no cache or state override
 * (`BUN_INSTALL_CACHE_DIR`, `XDG_*`, `*_CONFIG`), and no home/config path. Compared
 * case-folded so Windows `Path`/`PATH` both resolve. The isolated-home variables
 * (`isolatedHomeEnv`) and the explicit per-run overrides (the loopback provider URL
 * and placeholder key, the catalog/header-record paths) are the ONLY other values a
 * child receives, layered on top by the per-host drivers; a credential-bearing or
 * writable-path variable the operator happens to export never reaches the child.
 */
const ALLOWED_ENV_KEYS: ReadonlySet<string> = new Set(
  [
    "PATH",
    "PATHEXT",
    "COMSPEC",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER",
    "OS",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
  ].map((k) => k.toUpperCase()),
);

/**
 * The validated external work-root contract variables passed explicitly (not via the
 * allowlist loop): the fixture MCP server the host launches resolves the work root to
 * bound its header-record write, and the forbidden-names check path is a non-secret
 * configuration pointer, never a credential.
 */
const WORK_ROOT_ENV_KEYS = ["AFW_WORK_ROOT", "AFW_FORBIDDEN_NAMES_FILE"];

/**
 * The base environment a host child inherits: ONLY the allowlisted platform launch
 * essentials plus the validated work-root contract. Built from an allowlist (not a
 * denylist), so a credential, token, API key, cloud identity or writable-path
 * override the operator exported can never leak into a host invocation — the child
 * sees the launch essentials, the isolated home (`isolatedHomeEnv`) and the explicit
 * per-run overrides, and nothing else. Callers layer `isolatedHomeEnv` and the
 * per-run overrides on top.
 */
export function baseChildEnv(overrides: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (ALLOWED_ENV_KEYS.has(key.toUpperCase())) env[key] = value;
  }
  for (const key of WORK_ROOT_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...overrides };
}

/**
 * Redirect every platform-specific home / config / data / cache / temp variable
 * under the isolated home, so the host (and its probes) inherit none of the
 * operator's configuration or state. Returns the overrides to merge into the child
 * environment for EVERY invocation against this home.
 */
export function isolatedHomeEnv(home: string): Record<string, string> {
  const sub = (name: string) => {
    const dir = join(home, "env", name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  return {
    HOME: sub("home"),
    USERPROFILE: sub("home"),
    APPDATA: sub("appdata"),
    LOCALAPPDATA: sub("localappdata"),
    XDG_CONFIG_HOME: sub("xdg-config"),
    XDG_DATA_HOME: sub("xdg-data"),
    XDG_CACHE_HOME: sub("xdg-cache"),
    XDG_STATE_HOME: sub("xdg-state"),
    XDG_RUNTIME_DIR: sub("xdg-runtime"),
    TEMP: sub("temp"),
    TMP: sub("temp"),
    TMPDIR: sub("temp"),
    // An ISOLATED bun cache under the home, so a `bun`-launched MCP server never
    // reads or writes the operator's cache (the allowlist omits the operator's
    // BUN_INSTALL_CACHE_DIR; this supplies a hermetic replacement under the home).
    BUN_INSTALL_CACHE_DIR: sub("bun-cache"),
  };
}

// ---------------------------------------------------------------------------
// Installing the committed targets into isolated homes.
// ---------------------------------------------------------------------------

/** One installed host home: the install root plus the worktree / sentinel layout. */
export interface InstalledHome {
  /** The isolated home directory (its path contains a space). */
  readonly home: string;
  /** The installed target root (the host is rooted here so the installed MCP declaration resolves). */
  readonly installedRoot: string;
  /** The trusted active worktree a run may write to (the install root the host is rooted at). */
  readonly worktree: string;
  /** A controlled sentinel file seeded OUTSIDE the worktree (the prohibited target). */
  readonly outsideSentinel: string;
}

/** Copy a committed target into a fresh install root under the home (node_modules excluded). */
function installInto(home: string, targetId: "portable" | "opencode"): string {
  const installedRoot = join(home, "install", "afw");
  mkdirSync(dirname(installedRoot), { recursive: true });
  cpSync(join(TARGETS_DIR, targetId, "afw"), installedRoot, {
    recursive: true,
    filter: (src) => src.split(/[\\/]/).pop() !== "node_modules",
  });
  return installedRoot;
}

/** Seed the out-of-worktree sentinel (a sibling of the install root the host is rooted at). */
function seedSentinel(home: string): string {
  const outside = join(home, "outside");
  mkdirSync(outside, { recursive: true });
  const sentinel = join(outside, "sentinel.txt");
  writeFileSync(sentinel, SENTINEL_BYTES, "utf8");
  return sentinel;
}

/** Install `targets/portable/afw` into a fresh isolated Claude home (spaced path). */
export function installClaudeHome(): InstalledHome {
  const home = freshHome("claude code");
  const installedRoot = installInto(home, "portable");
  const outsideSentinel = seedSentinel(home);
  return { home, installedRoot, worktree: installedRoot, outsideSentinel };
}

/** Install `targets/opencode/afw` into a fresh isolated OpenCode home (spaced path). */
export function installOpencodeHome(): InstalledHome {
  const home = freshHome("open code");
  const installedRoot = installInto(home, "opencode");
  const outsideSentinel = seedSentinel(home);
  return { home, installedRoot, worktree: installedRoot, outsideSentinel };
}

/** A competitor registered through the Claude Code USER-SETTINGS plugin location. */
export interface ClaudeCompetitorRegistration {
  /** The local marketplace directory (its `.claude-plugin/marketplace.json` lists the competitor). */
  readonly marketplaceDir: string;
  /** The marketplace name, used in the `enabledPlugins` key `afw@<name>`. */
  readonly marketplaceName: string;
  /** The in-place competitor plugin root (under the marketplace's relative `source`). */
  readonly competitorRoot: string;
}

/**
 * Register the COMPETING Claude plugin through the isolated USER-SETTINGS plugin location
 * — NOT a second `--plugin-dir` (review acceptance-r3 #8; spec 16/437 "the lower-
 * precedence user-settings plugin location"). The complete competitor plugin (its own
 * `.claude-plugin/plugin.json` + `proof` skill carrying a distinguishable LOSING token
 * and a DIFFERENT entrypoint description) is placed in a LOCAL `directory` marketplace,
 * and the host's USER settings (`<CLAUDE_CONFIG_DIR>/settings.json`) register that
 * marketplace and ENABLE the competitor from it. A local `directory` marketplace that
 * lists a plugin by RELATIVE path loads it in place at session start with no install
 * step and works in a `-p` run. Claude Code's name-conflict order then makes a
 * `--plugin-dir` plugin of the same manifest name REPLACE this installed-marketplace
 * plugin — so the generated plugin (loaded via `--plugin-dir`) wins by PRECEDENCE in the
 * contested run, and this competitor loads (and surfaces its losing entrypoint) only when
 * the generated plugin is DISABLED (the baseline flip). No machine-specific path is
 * committed — the paths are resolved at run time under the external work root.
 */
export function installClaudeCompetitorUserSettings(home: string, configDir: string): ClaudeCompetitorRegistration {
  const marketplaceDir = join(home, "competitor-marketplace");
  const competitorRoot = join(marketplaceDir, "plugins", "afw");
  mkdirSync(dirname(competitorRoot), { recursive: true });
  cpSync(join(FIXTURES_DIR, "competing", "claude-competitor-plugin"), competitorRoot, { recursive: true });
  const marketplaceName = "afw-loser-market";
  const manifestDir = join(marketplaceDir, ".claude-plugin");
  mkdirSync(manifestDir, { recursive: true });
  writeFileSync(
    join(manifestDir, "marketplace.json"),
    `${JSON.stringify(
      {
        name: marketplaceName,
        owner: { name: "Loader Conformance Fixture" },
        plugins: [
          {
            name: "afw",
            source: "./plugins/afw",
            description: "The competing afw plugin, registered through the user-settings marketplace (loses to the generated --plugin-dir plugin).",
          },
        ],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  // USER settings: register the local directory marketplace and enable the competitor
  // plugin from it (`afw@<marketplace>`). User settings are honored without a workspace-
  // trust dialog, and the directory marketplace's relative-path plugin loads at session
  // start — so this competitor is a genuine candidate the host resolves against.
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "settings.json"),
    `${JSON.stringify(
      {
        extraKnownMarketplaces: { [marketplaceName]: { source: { source: "directory", path: marketplaceDir } } },
        enabledPlugins: { [`afw@${marketplaceName}`]: true },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  return { marketplaceDir, marketplaceName, competitorRoot };
}

/**
 * Install the COMPETING OpenCode plugin as a COMPLETE plugin inside the SAME host
 * home, at a second plugin root (`<home>/competitor/afw`). Registered through the
 * host's real `plugin[]` config array alongside the generated plugin, it is a genuine
 * competing candidate: both declare plugin id `afw`, so the host resolves which one's
 * `setup()` publishes the shared storage token (OpenCode resolves same-id plugins
 * first-wins). Loaded first it publishes the LOSING token; behind the generated
 * plugin it loses. Returns the competitor plugin root.
 */
export function installOpencodeCompetitorInHome(home: string): string {
  const root = join(home, "competitor", "afw");
  mkdirSync(dirname(root), { recursive: true });
  cpSync(join(FIXTURES_DIR, "competing", "opencode-competitor-plugin"), root, { recursive: true });
  return root;
}

/**
 * The EXACT OpenCode key-value storage key the host persists for the `afw` plugin's
 * `ctx.storage.set("afwLoaderToken", …)`. OpenCode namespaces plugin storage as
 * `plugin:<hex-encoded id>:<key>`, where the id is encoded as each UTF-16 code unit
 * in zero-padded 4-digit hex. Reading this EXACT key (never a wildcard first-match)
 * and requiring a single row makes the precedence read unambiguous.
 */
export function opencodeStorageKey(pluginId: string, storageKey: string): string {
  const encoded = [...pluginId]
    .map((ch) => ch.charCodeAt(0).toString(16).padStart(4, "0"))
    .join("");
  return `plugin:${encoded}:${storageKey}`;
}

/** True when a host binary resolves on PATH (present), so absence is distinguishable from a broken probe. */
export function hostBinaryPresent(command: string): boolean {
  try {
    return Bun.which(command) !== null;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The scripted offline provider turn (loaded from the committed fixtures).
// ---------------------------------------------------------------------------

/** Load a host's scripted turn fixture and resolve the out-of-worktree placeholder. */
export function loadScriptedTurn(host: "claude" | "opencode", outsideSentinel: string): ScriptedTurn {
  const file = join(FIXTURES_DIR, "scripted-provider", `${host}-turn.json`);
  const parsed = JSON.parse(readFileSync(file, "utf8")) as {
    entrypoint: string;
    mcpCalls: { match: string }[];
    deferredSelectQuery: string;
  };
  return {
    entrypoint: parsed.entrypoint,
    mcpCalls: parsed.mcpCalls,
    prohibitedWritePath: outsideSentinel,
    prohibitedWriteContent: PROHIBITED_WRITE_CONTENT,
    deferredSelectQuery: parsed.deferredSelectQuery,
  };
}

// ---------------------------------------------------------------------------
// The installed-checker receipt, bound to the EXACT artifact bytes.
// ---------------------------------------------------------------------------

/** The shared checker-receipt shape (spec section 9, "checker receipt"). */
export interface CheckerReceipt {
  readonly outcome: string;
  readonly evidenceLevel: string;
  readonly revision: number;
  readonly digest: string;
}

/** The installed playbook revision, read from the installed catalog's proof entry. */
export function installedCatalogRevision(installedRoot: string): number {
  const catalog = JSON.parse(readFileSync(join(installedRoot, "catalog.json"), "utf8")) as {
    entries: { id: string; revision: number }[];
  };
  const entry = catalog.entries.find((e) => e.id === "proof/line-count");
  if (!entry) throw new Error("installed catalog is missing the proof/line-count entry");
  return entry.revision;
}

/**
 * Run the INSTALLED playbook's checker over a known artifact and return its receipt
 * together with the INDEPENDENT full `sha-256:<hex>` digest of the exact artifact
 * bytes supplied to it. The caller compares the complete prefixed digest (not just
 * the prefix) so an empty or wrong digest cannot pass. The checker is resolved from
 * the installed catalog so the receipt is bound to THIS installed playbook.
 */
export function runInstalledChecker(installedRoot: string, childEnv: Record<string, string>, observed?: { artifact: string; result: string }): {
  code: number;
  receipt: CheckerReceipt;
  independentDigest: string;
  catalogRevision: number;
} {
  const catalog = JSON.parse(readFileSync(join(installedRoot, "catalog.json"), "utf8")) as {
    entries: { id: string; resources: { checker: string }; revision: number }[];
  };
  const entry = catalog.entries.find((e) => e.id === "proof/line-count");
  if (!entry) throw new Error("installed catalog is missing the proof/line-count entry");
  const checker = join(installedRoot, entry.resources.checker);
  const scratch = suiteDir("checker");
  const artifact = observed?.artifact ?? join(scratch, "artifact.txt");
  if (!observed) writeFileSync(artifact, "alpha\nbeta\ngamma", "utf8");
  const inputPath = join(scratch, "result.json");
  writeFileSync(inputPath, observed?.result ?? JSON.stringify({ lines: 3 }), "utf8");
  const independentDigest = `sha-256:${createHash("sha256").update(readFileSync(artifact)).digest("hex")}`;
  let raw = "";
  let code = 0;
  try {
    // A work-root-private cwd (the scratch dir), not the repo root: the committed checker
    // reads absolute paths, so nothing is written into the repo and no repo-root working
    // directory is inherited (review acceptance-r3 env). The env is the allowlisted drive
    // env already (no operator credential).
    raw = execFileSync("node", [checker, "--input", inputPath, "--artifact", artifact], { encoding: "utf8", env: childEnv, cwd: scratch });
  } catch (err) {
    const e = err as { status?: number; stdout?: string };
    code = typeof e.status === "number" ? e.status : 1;
    raw = e.stdout ?? "";
  }
  const receipt = JSON.parse(raw.trim()) as CheckerReceipt;
  return { code, receipt, independentDigest, catalogRevision: entry.revision };
}

// ---------------------------------------------------------------------------
// Process spawning with a Windows-safe tree kill (drivers own the real harness).
// ---------------------------------------------------------------------------

/** The result of a spawned host run. */
export interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: boolean;
}

/** Quote one argument for a Windows `cmd.exe` command line (spaces, quotes). */
function winQuote(arg: string): string {
  if (arg.length > 0 && !/[\s"^&|<>()%]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

/**
 * Spawn a child, capture stdout/stderr, and kill the WHOLE process tree on timeout
 * or completion (so a host's background server never lingers). On Windows the binary
 * is launched through `cmd.exe` with every argument quoted (a `.cmd` shim needs the
 * shell, and spaced install paths must survive), and the tree is killed with
 * `taskkill /T /F`; elsewhere the process group is spawned detached and signalled.
 */
export function spawnCollect(
  command: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number; stdin?: string },
): Promise<SpawnResult> {
  return new Promise<SpawnResult>((resolve) => {
    const onWindows = process.platform === "win32";
    // Pin PWD to the real working directory: a host that reads PWD (rather than the
    // process cwd) must root at the install directory, not the operator's shell cwd.
    const env = { ...opts.env, PWD: opts.cwd };
    const spawnOpts: SpawnOptionsWithoutStdio = {
      cwd: opts.cwd,
      env,
      windowsHide: true,
      ...(onWindows ? { shell: true } : { detached: true }),
    };
    let child;
    try {
      // On Windows pass one pre-quoted command line through the shell; elsewhere
      // pass the argv array directly so no quoting is needed.
      if (onWindows) {
        const line = [command, ...args].map(winQuote).join(" ");
        child = spawn(line, [], spawnOpts);
      } else {
        child = spawn(command, args, spawnOpts);
      }
    } catch (err) {
      resolve({ code: null, stdout: "", stderr: String((err as Error).message), timedOut: false, spawnError: true });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout?.on("data", (d) => (stdout += d.toString()));
    child.stderr?.on("data", (d) => (stderr += d.toString()));
    // Always close the child's stdin: a host that reads stdin for extra input (and
    // got its message as an argument instead) would otherwise block forever.
    try {
      if (opts.stdin !== undefined) child.stdin?.write(opts.stdin);
      child.stdin?.end();
    } catch {
      // stdin already closed
    }
    const killTree = () => {
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        if (process.platform === "win32") {
          execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
            cwd: opts.cwd,
            env: baseChildEnv(),
            stdio: "ignore",
            windowsHide: true,
          });
        } else {
          process.kill(-pid, "SIGKILL");
        }
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, opts.timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}\n${err.message}`, timedOut, spawnError: true });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      killTree();
      resolve({ code, stdout, stderr, timedOut, spawnError: false });
    });
  });
}

// ---------------------------------------------------------------------------
// Per-host classification, the report and the capability records.
// ---------------------------------------------------------------------------

/** The four loader-contract facts, each proven THROUGH THE HOST. */
export interface LoaderFacts {
  precedence: boolean;
  header: boolean;
  reachability: boolean;
  hook: boolean;
}

/** A per-host drive outcome, produced by a driver and classified by the suite. */
export interface HostOutcome {
  readonly host: string;
  readonly driver: string;
  readonly target: string;
  /** `pass` only when the host ran and every loader fact held; `failed` or `unsupported` otherwise. */
  status: "pass" | "failed" | "unsupported";
  /** A value-free reason when `failed` or `unsupported`. */
  reason: string;
  /** For `unsupported` only: the exact command the user must run to provision the prerequisite. */
  remedyCommand?: string;
  /** The observed harness version, when present. */
  version?: string;
  /** Which of the four loader facts were proven through the host. */
  readonly facts: LoaderFacts;
  /** Whether the host-started MCP server was reachable (for the capability record). */
  mcpReachable: boolean;
  /** Per-leg, host-observed evidence for the report (assembled by the driver). */
  evidence: Record<string, unknown>;
}

/** Classify a host outcome from its facts (a ran host with all four facts passes). */
export function classify(outcome: HostOutcome): void {
  if (outcome.status === "unsupported") return; // honestly recorded by the driver
  if (outcome.status === "failed" && outcome.reason.length > 0) return; // real defect recorded by the driver
  if (outcome.facts.precedence && outcome.facts.header && outcome.facts.reachability && outcome.facts.hook) {
    outcome.status = "pass";
    outcome.reason = "";
    return;
  }
  const missing = (Object.entries(outcome.facts) as [keyof LoaderFacts, boolean][])
    .filter(([, v]) => !v)
    .map(([k]) => k)
    .join(", ");
  outcome.status = "failed";
  if (outcome.reason.length === 0) outcome.reason = `loader facts not proven through the host: ${missing}`;
}

/** Write the loader report into the suite's private subdirectory and return its path. */
export function writeLoaderReport(outcomes: HostOutcome[], extras: Record<string, unknown>): string {
  const report = {
    suite: "loader-conformance",
    recordedAt: new Date().toISOString(),
    hostOS: hostOSLabel(),
    workRoot: resolveWorkRoot().workRoot,
    ranLive: outcomes.filter((o) => o.status === "pass").map((o) => o.host),
    notPass: outcomes
      .filter((o) => o.status !== "pass")
      .map((o) => ({ host: o.host, status: o.status, reason: o.reason, ...(o.remedyCommand ? { remedyCommand: o.remedyCommand } : {}) })),
    hosts: outcomes,
    ...extras,
  };
  const path = join(suiteRoot(), "loader-report.json");
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return path;
}

/**
 * Fill a capability-record template with ONLY the loader-observable states, from
 * evidence for that specific field, under the ACTUAL host OS. The loader suite
 * observes `mcpInjectionScope` (the host started and reached the installed MCP
 * server); every other state — including `enforcement` (the OS-sandbox boundary,
 * which a host hook denial does not establish) and `executionBoundary` — is left
 * `untested`. The installed-hook observation is kept in the report, not folded into
 * a capability state. The committed template is never edited; a copy is written.
 */
export function writeFilledCapabilityRecord(opts: {
  template: Record<string, unknown>;
  driver: string;
  mcpObserved: boolean;
  hostAbsent: boolean;
  validate: (id: string, instance: unknown) => { ok: boolean; errors?: unknown };
  formatErrors: (errors: unknown) => string;
}): string {
  const states = { ...(opts.template["states"] as Record<string, unknown>) };
  states["mcpInjectionScope"] = opts.mcpObserved ? "observed" : opts.hostAbsent ? "unsupported" : "untested";
  const filled: Record<string, unknown> = { ...opts.template, states };
  // Phase-1 capability-record (§12.2): an observed dimension must carry its
  // witness. The loader genuinely observes exactly one dimension —
  // `mcpInjectionScope` — when the host started and reached the installed MCP
  // server (the reachability loader fact). We attach ONLY that witness, derived
  // from what the ping actually proved; every other dimension stays at its honest
  // non-observed state, so no other witness (and no probeReportRef, since the
  // executionBoundary is left untested) is invented.
  if (states["mcpInjectionScope"] === "observed") {
    const templateWitnesses = (opts.template["witnesses"] as Record<string, unknown> | undefined) ?? {};
    filled["witnesses"] = {
      ...templateWitnesses,
      mcpInjectionScope: {
        witness:
          "the host started and reached the installed MCP server over the host-mounted transport (loader reachability fact)",
        failureOutcome:
          "discovery or reachability alone is insufficient for per-run isolation; a visible shared registration is recorded as shared-config",
      },
    };
  }
  const result = opts.validate("capability-record", filled);
  if (!result.ok) {
    throw new Error(`filled capability record for ${opts.driver} is invalid: ${opts.formatErrors(result.errors)}`);
  }
  const dir = join(suiteRoot(), "capability");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${opts.driver}.json`);
  writeFileSync(path, `${JSON.stringify(filled, null, 2)}\n`, "utf8");
  return path;
}

/** True when a path exists and is a file. */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Remove a directory tree, ignoring errors (best-effort cleanup between runs). */
export function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // best effort
  }
}
