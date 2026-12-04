// The harness's own permission and sandbox layer for a CONFINED worker (decision D2, made a
// deliverable by decision D17 item 7; spec section 12.2).
//
// Phase 1 attests OPERATING-SYSTEM confinement: a worker runs inside the verified boundary (its own
// principal, its own job, default-deny egress), and that boundary is the enforcement layer the gates
// attest. A harness can also carry a permission and sandbox layer of its own: approval prompts that a
// non-interactive run refuses, or a sandbox it runs its shell tool in. For a confined launch that
// layer is configured to allow what the operating-system boundary allows, wherever the harness offers
// a documented setting for it, so an action the worker attempts is decided by the boundary instead of
// being refused earlier by the harness.
//
// This module is the ONE closed table of those settings: one entry per shipped launch route, keyed by
// the launch mode and the executable exactly as the launcher binds them (the production route
// launches of `daemon.ts`, built from the drivers' shipped route tables). Every entry is pinned to the
// harness version in `scripts/pins.json` and to the documentation read for that version, and is one of:
//   - `argv`: arguments added to the route's argv;
//   - `session`: fields set in the route's own session-opening frame or request;
//   - `config`: a configuration entry the harness reads from the worker's own fresh home;
//   - `none-available`: nothing is applied, with the reason (no pinned version, no launch setting at
//     the pinned version, or a documented setting that belongs to a component the pin does not fix).
// No entry adds a tool, a server or a network setting, changes the model or provider, or reads the
// user's configuration.
//
// A driver applies its route's entry if and only if the launch carries the verified operating-system
// confinement parameters (`DispatchRequest.confinement` with `osEnforced: true`, which the supervisor
// populates only inside a verified boundary). An in-process or unconfined launch never carries it. The
// witnessed harness turn builds its argv from the same table (`withConfinedArgv`), so the turn launches
// exactly the production descriptor.
//
// What this table does NOT establish: no harness is run here (no model, no spend, no harness home).
// The table is what a confined launch configures, as the harness's documentation describes the
// setting; whether the harness then lets an action reach the operating system is observed only on a
// provisioned runner. A route whose harness still refuses before the operating system keeps its route
// condition (`harness-sandbox-precedes-os`) from that observation.

import type { ConfinementSpawn } from "../execution-boundary.ts";

/** The four entry kinds (decision D17 item 7). */
export type ConfinedSettingKind = "argv" | "session" | "config" | "none-available";

/** What an applied setting changes in the harness. */
export type HarnessLayer = "approval-prompts" | "harness-sandbox";

/** Why a route carries no setting. */
export type NoSettingReason =
  /** `scripts/pins.json` pins no version of the harness, so no documentation can be tied to it. */
  | "no-pinned-version"
  /** The pinned version's command for this route accepts no permission or sandbox setting. */
  | "no-launch-setting"
  /** The documented setting belongs to a component whose version the pin does not fix. */
  | "setting-outside-pin";

export const NO_SETTING_REASONS: readonly NoSettingReason[] = Object.freeze(["no-pinned-version", "no-launch-setting", "setting-outside-pin"]);

/** One document read for an entry: what, which section, for which version, and when. */
export interface DocumentationBasis {
  readonly document: string;
  readonly section: string;
  /** The harness version the reading is tied to (`none pinned` when the harness has no pin). */
  readonly version: string;
  /** The calendar date the documentation was read. */
  readonly read: string;
}

/** A launch route as the launcher binds it: the launch mode (its route) and the executable base name. */
export interface ConfinedRouteKey {
  readonly launch: string;
  readonly executable: string;
}

interface SettingBase extends ConfinedRouteKey {
  /** The shipped driver and its route-table name. */
  readonly driver: string;
  readonly route: string;
  /** The pin-key harness (`scripts/pins.json` `harnesses`). */
  readonly harness: string;
  readonly basis: readonly DocumentationBasis[];
}

interface AppliedSettingBase extends SettingBase {
  readonly pinnedVersion: string;
  readonly changes: readonly HarnessLayer[];
  /** What the setting configures, as the documentation describes it. */
  readonly effect: string;
  /** What the documentation says of the harness's own sandbox, and whether this entry touches it. */
  readonly sandbox: string;
}

/** A configuration entry in the worker's own fresh home (never the user's harness home). */
export interface ConfinedConfigEntry {
  /** The launch profile's environment entry naming the harness home the file lives in. */
  readonly home: string;
  /** The file, relative to that home. */
  readonly file: string;
  readonly content: Readonly<Record<string, unknown>>;
}

export interface ArgvSetting extends AppliedSettingBase {
  readonly kind: "argv";
  readonly argv: readonly string[];
}
export interface SessionSetting extends AppliedSettingBase {
  readonly kind: "session";
  readonly fields: Readonly<Record<string, unknown>>;
}
export interface ConfigSetting extends AppliedSettingBase {
  readonly kind: "config";
  readonly entries: readonly ConfinedConfigEntry[];
}
export interface NoSetting extends SettingBase {
  readonly kind: "none-available";
  readonly pinnedVersion: string | null;
  readonly reason: { readonly code: NoSettingReason; readonly detail: string };
}
export type ConfinedSetting = ArgvSetting | SessionSetting | ConfigSetting | NoSetting;

/** What a launch adds for its route: argv, session-frame fields and home configuration entries. */
export interface ConfinedAdditions {
  readonly argv: readonly string[];
  readonly session: Readonly<Record<string, unknown>>;
  readonly config: readonly ConfinedConfigEntry[];
}

/** The launch's confinement, as a dispatch request (or the issued launch descriptor) carries it. */
export interface ConfinedLaunch {
  readonly confinement?: Pick<ConfinementSpawn, "osEnforced"> | undefined;
}

/** The stdin prompt marker a one-shot argv may end with; additions go before it. */
const STDIN_PROMPT_MARKER = "-";
const READ = "2026-12-04";
const NONE_PINNED = "none pinned";

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/**
 * A route of a harness that `scripts/pins.json` does not pin yet: nothing is applied. `current` records
 * what the current documentation names, for the reading that follows a pin; it is NOT applied.
 */
function unpinned(key: Omit<SettingBase, "basis">, current: string): NoSetting {
  return {
    ...key, kind: "none-available", pinnedVersion: null,
    reason: {
      code: "no-pinned-version",
      detail: `no version of ${key.harness} is pinned (scripts/pins.json harnesses.${key.harness}.version is null); a setting is applied ` +
        "only from the documentation of the pinned version, so none is applied until the harness is pinned and this entry is read again " +
        "from that version",
    },
    basis: [{ document: "current documentation, not tied to a version and not applied", section: current, version: NONE_PINNED, read: READ }],
  };
}

const CLAUDE_VERSION = "2.1.314";
const OPENCODE_VERSION = "2.2.5";

const CLAUDE_BASIS: readonly DocumentationBasis[] = [
  { document: "Claude Code documentation, Permission modes (code.claude.com/docs/en/permission-modes)",
    section: "Which mode a session starts in; Tool calls denied in claude -p and Agent SDK runs (a -p run with no mode set starts in " +
      "Manual mode and calls needing approval are denied, v2.1.302 or later); Skip all checks with bypassPermissions mode; " +
      "Actions no mode auto-approves",
    version: CLAUDE_VERSION, read: READ },
  { document: "Claude Code documentation, CLI reference (code.claude.com/docs/en/cli-reference)",
    section: "--permission-mode (accepts bypassPermissions); --disallowedTools (deny rules; a bare tool name removes the tool from the " +
      "context, and deny rules block in every mode, including bypassPermissions)",
    version: CLAUDE_VERSION, read: READ },
  { document: "Claude Code documentation, Settings reference and Sandboxing (code.claude.com/docs/en/settings-reference, /sandboxing)",
    section: "sandbox.enabled (default false); the sandbox runs on macOS, Linux and WSL2, and on native Windows commands run " +
      "unsandboxed; permissions.blockWritesOutsideWorkingDirectories (default unset, v2.1.314 or later)",
    version: CLAUDE_VERSION, read: READ },
  { document: "Claude Code documentation, Tools reference (code.claude.com/docs/en/tools-reference)",
    section: "WebSearch behavior: the query runs against the provider's web search backend", version: CLAUDE_VERSION, read: READ },
];

const OPENCODE_BASIS: readonly DocumentationBasis[] = [
  { document: "OpenCode documentation, CLI commands (opencode.ai/docs/cli/commands)",
    section: "run --auto: auto-approve permissions that are not explicitly denied; acp and serve: no permission flag",
    version: OPENCODE_VERSION, read: READ },
  { document: "OpenCode documentation, Permissions (opencode.ai/docs/permissions)",
    section: "the base policy allows every action except reading .env files (ask); configured deny rules always remain enforced; " +
      "shell runs with the host user's filesystem, process and network authority",
    version: OPENCODE_VERSION, read: READ },
  { document: "OpenCode CLI source at tag v2.2.5",
    section: "packages/cli/src/commands/commands.ts (run takes --auto; acp takes only --login; serve takes no permission flag); " +
      "packages/cli/src/run/noninteractive.ts (a non-interactive run answers each permission request: once with --auto, reject without)",
    version: OPENCODE_VERSION, read: READ },
];

const OPENCODE_AUTO = (route: string): ArgvSetting => ({
  kind: "argv", driver: "opencode", route, launch: route, executable: "opencode", harness: "opencode", pinnedVersion: OPENCODE_VERSION,
  argv: ["--auto"],
  changes: ["approval-prompts"],
  effect: "the non-interactive run approves each permission request once instead of rejecting it (the documented behaviour without " +
    "--auto is to reject and tell the model to continue without the action); rules the configuration explicitly denies stay denied",
  sandbox: "OpenCode documents no sandbox of its own (its shell runs with the authority of the account the process runs as); " +
    "this entry does not touch one",
  basis: OPENCODE_BASIS,
});

const OPENCODE_WIRE = (route: string, wire: string): NoSetting => ({
  kind: "none-available", driver: "opencode", route, launch: route, executable: "opencode", harness: "opencode", pinnedVersion: OPENCODE_VERSION,
  reason: {
    code: "no-launch-setting",
    detail: `OpenCode ${OPENCODE_VERSION}'s ${wire}; the documented base policy allows every action except reading .env files, and ` +
      "OpenCode documents no sandbox of its own",
  },
  basis: OPENCODE_BASIS,
});

const CODEX_DOCS = "Codex CLI documentation and source: exec and the app server use the configured sandbox_mode, read-only by default " +
  "(workspace-write for a trusted project); --sandbox danger-full-access, --dangerously-bypass-approvals-and-sandbox, approval_policy";
const AGY_DOCS = "Antigravity CLI documentation, headless mode: agy -p soft-denies an action that needs an approval it cannot obtain; " +
  "--dangerously-skip-permissions; permissions.allow rules; enableTerminalSandbox";
const PI_DOCS = "Pi documentation, security: no built-in permission system and no sandbox; tools run with the permissions of the process";
const HERMES_DOCS = "Hermes documentation, security: approvals.mode smart by default, single_query_mode deny for -q sessions; " +
  "--yolo or approvals.mode off";
const COPILOT_DOCS = "Copilot CLI documentation, startup flags: --allow-all-tools, --allow-all-paths, --yolo; --sandbox and " +
  "--no-sandbox (its operating-system shell sandbox)";
const CURSOR_DOCS = "Cursor CLI documentation: ACP tool approvals are session/request_permission requests; --force or --yolo; " +
  "--sandbox enabled|disabled";

const TABLE: readonly ConfinedSetting[] = deepFreeze<ConfinedSetting[]>([
  {
    kind: "argv", driver: "claude-cli", route: "stream", launch: "stream-json", executable: "claude", harness: "claude",
    pinnedVersion: CLAUDE_VERSION,
    // The variadic deny list first, so the option after it ends the list whatever follows.
    argv: ["--disallowedTools", "WebSearch", "--permission-mode", "bypassPermissions"],
    changes: ["approval-prompts"],
    effect: "Claude Code starts in its documented bypassPermissions mode, which the documentation describes as skipping permission " +
      "prompts (a -p run with no mode starts in Manual mode, where a call needing approval is denied); the actions the documentation " +
      "lists as approved in no mode, and deny and ask rules, still apply. WebSearch, which the documentation describes as running on " +
      "the provider's backend rather than in the worker's process, is removed from the session, so the mode does not pre-approve a " +
      "tool whose action the operating-system boundary never sees",
    sandbox: "Claude Code's own Bash sandbox is off by default (sandbox.enabled, default false) and does not run on native Windows; " +
      "this entry does not touch it",
    basis: CLAUDE_BASIS,
  },
  unpinned({ driver: "codex-exec", route: "exec", launch: "exec", executable: "codex", harness: "codex" }, CODEX_DOCS),
  unpinned({ driver: "codex-exec", route: "app-server", launch: "app-server", executable: "codex", harness: "codex" }, CODEX_DOCS),
  unpinned({ driver: "agy-cli", route: "stream", launch: "stream-json", executable: "agy", harness: "agy" }, AGY_DOCS),
  OPENCODE_WIRE("opencode-acp", "acp command accepts no permission or sandbox setting (only --login); its approvals arrive as " +
    "session/request_permission requests on the route's own ACP wire and are answered there"),
  OPENCODE_AUTO("opencode-standalone"),
  OPENCODE_WIRE("opencode-http", "serve command accepts no permission or sandbox setting; its approvals are permission requests the " +
    "server's client answers through the server's own API on the route's HTTP wire"),
  OPENCODE_AUTO("opencode-free-model"),
  unpinned({ driver: "pi-rpc", route: "rpc", launch: "pi --mode rpc", executable: "pi", harness: "pi" }, PI_DOCS),
  unpinned({ driver: "pi-rpc", route: "json", launch: "pi --mode json", executable: "pi", harness: "pi" }, PI_DOCS),
  unpinned({ driver: "pi-rpc", route: "acp", launch: "pi acp", executable: "pi", harness: "pi" }, PI_DOCS),
  unpinned({ driver: "hermes", route: "hermes-acp", launch: "hermes-acp", executable: "hermes", harness: "hermes" }, HERMES_DOCS),
  unpinned({ driver: "hermes", route: "hermes-oneshot", launch: "hermes-oneshot", executable: "hermes", harness: "hermes" }, HERMES_DOCS),
  unpinned({ driver: "copilot", route: "json", launch: "copilot -p --output-format json", executable: "copilot", harness: "copilot" }, COPILOT_DOCS),
  {
    kind: "none-available", driver: "acp-generic", route: "claude-agent-acp", launch: "claude-agent-acp", executable: "claude-agent-acp",
    harness: "claude", pinnedVersion: CLAUDE_VERSION,
    reason: {
      code: "setting-outside-pin",
      detail: "the route's documented permission mode (bypassPermissions, selected per session) belongs to the Claude Code ACP adapter " +
        "program, whose version scripts/pins.json does not fix (the claude pin fixes the Claude Code CLI); its approvals arrive as " +
        "session/request_permission requests on the route's own ACP wire and are answered there",
    },
    basis: [{ document: "Claude Code ACP adapter documentation, permission modes",
      section: "the session offers the modes default, acceptEdits, plan, auto and bypassPermissions; a tool permission is requested from " +
        "the client with session/request_permission", version: NONE_PINNED, read: READ }],
  },
  unpinned({ driver: "acp-generic", route: "codex-acp", launch: "codex-acp", executable: "codex-acp", harness: "codex" }, CODEX_DOCS),
  unpinned({ driver: "acp-generic", route: "agy-acp", launch: "agy-acp", executable: "agy", harness: "agy" }, AGY_DOCS),
  unpinned({ driver: "acp-generic", route: "copilot-acp", launch: "copilot-acp", executable: "copilot", harness: "copilot" }, COPILOT_DOCS),
  unpinned({ driver: "acp-generic", route: "cursor-agent-acp", launch: "cursor-agent-acp", executable: "cursor-agent", harness: "cursor" }, CURSOR_DOCS),
]);

const keyOf = (route: ConfinedRouteKey) => JSON.stringify([route.launch, route.executable]);
const byKey = new Map<string, ConfinedSetting>(TABLE.map((setting) => [keyOf(setting), setting]));
if (byKey.size !== TABLE.length) throw new Error("two confined-launch settings share one launch route and executable");

const NO_ADDITIONS: ConfinedAdditions = deepFreeze({ argv: [], session: {}, config: [] });

/** Every tabled setting, one per shipped launch route (deeply frozen). */
export function confinedSettings(): readonly ConfinedSetting[] {
  return TABLE;
}

/** The setting of one launch route, or undefined when the table has none (a defect for a shipped route). */
export function confinedSettingOf(route: ConfinedRouteKey): ConfinedSetting | undefined {
  return byKey.get(keyOf(route));
}

/** Whether a launch carries the verified operating-system confinement parameters. */
export function hasVerifiedConfinement(launch: ConfinedLaunch): boolean {
  return launch.confinement?.osEnforced === true;
}

/**
 * The additions a launch of `route` carries: the route's tabled entry when the launch carries the
 * verified operating-system confinement parameters, nothing otherwise. A route with no tabled entry
 * is refused (it throws), confined or not, so a new route cannot launch without one.
 */
export function confinedLaunchAdditions(route: ConfinedRouteKey, launch: ConfinedLaunch): ConfinedAdditions {
  const setting = confinedSettingOf(route);
  if (!setting) throw new Error(`no confined-launch setting is tabled for the launch route ${route.launch} via ${route.executable}`);
  if (!hasVerifiedConfinement(launch)) return NO_ADDITIONS;
  switch (setting.kind) {
    case "argv": return deepFreeze({ argv: [...setting.argv], session: {}, config: [] });
    case "session": return deepFreeze({ argv: [], session: { ...setting.fields }, config: [] });
    case "config": return deepFreeze({ argv: [], session: {}, config: setting.entries.map((entry) => ({ ...entry })) });
    case "none-available": return NO_ADDITIONS;
  }
}

/**
 * The route's argv as a launch carries it: the driver's own `argv` followed by the confined argv
 * additions (`confinedLaunchAdditions`). An argv that ends with the stdin prompt marker `-` keeps it
 * last, with the additions just before it. Returns a new array; `argv` is not changed.
 */
export function withConfinedArgv(route: ConfinedRouteKey, argv: readonly string[], launch: ConfinedLaunch): string[] {
  const added = confinedLaunchAdditions(route, launch).argv;
  if (added.length === 0) return [...argv];
  return argv.at(-1) === STDIN_PROMPT_MARKER
    ? [...argv.slice(0, -1), ...added, STDIN_PROMPT_MARKER]
    : [...argv, ...added];
}
