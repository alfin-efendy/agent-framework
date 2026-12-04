// The Phase-1 exit-gate vocabulary (spec sections 11, 12, 14, 15, 15.4, 16.3; plan
// phase-1-wave-6-7 sections 2, 3, 5, 6). One source for every closed set the Phase-1
// gate report, the GATE-2/GATE-3 legs, the provisioning declaration and the
// cross-model review rely on, so the schema, the semantic report check, the runtime
// contracts and the acceptance library can never disagree.
//
// The JSON Schema (`gate-report.schema.json`) carries the same closed sets as enums;
// a contract test fails if a constant here and its schema enum ever drift apart.
//
// This module has no dependency on the validator: it holds constants, pure rules and
// the provisioning-declaration file format only.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, evidenceDigest, isEvidenceDigest } from "./digest.ts";
import type { Bootstrap, ProbeReport, Receipt } from "./generated/probe-report.ts";
import type { HarnessTurnOutcome, WorkerControls } from "./generated/capability-record.ts";

type Subject = ProbeReport["subject"];

export type HarnessStageEvidence = NonNullable<Bootstrap["harnessStage"]>;
export type HarnessTurnSpentAttempts = NonNullable<HarnessStageEvidence["turnSpentAttempts"]>;
export const PROBE_PROGRAM_BOUNDARY_LIMITATION = "the staged probe program performed the denials in the pinned harness job; repeating denials through the actual harness worker requires a real harness turn";

// ---- Gates, legs and outcomes ---------------------------------------------------

/** The three Phase-1 gate ids (spec section 15). */
export const PHASE1_GATE_IDS = ["GATE-1", "GATE-2", "GATE-3"] as const;
export type Phase1GateId = typeof PHASE1_GATE_IDS[number];

/**
 * The leg kinds (plan section 2.1).
 *   - `real`: the spec's mechanism on the designated runner: pass, fail, or
 *     `unsupported` with at least one provisioning-vocabulary prerequisite.
 *   - `rehearsal`: an offline stand-in (recording drivers, test doubles): pass or fail
 *     only, and it NEVER satisfies a `real` leg.
 *   - `deliverable`: proof that code exists and works offline: pass or fail only.
 *   - `self-test`: the evaluator rejects a known-bad input: pass or fail only.
 */
export const LEG_KINDS = ["real", "rehearsal", "deliverable", "self-test"] as const;
export type LegKind = typeof LEG_KINDS[number];

/** The outcome vocabulary shared by legs and gates. */
export const LEG_OUTCOMES = ["pass", "fail", "unsupported"] as const;
export type LegOutcome = typeof LEG_OUTCOMES[number];

/** The aggregate of a set of outcomes: fail > unsupported > pass. An empty set fails. */
export function aggregateOutcome(outcomes: readonly LegOutcome[]): LegOutcome {
  if (outcomes.length === 0 || outcomes.includes("fail")) return "fail";
  return outcomes.includes("unsupported") ? "unsupported" : "pass";
}

// ---- Drivers and harnesses ----------------------------------------------------

/** The eight Phase-1 drivers (spec Decision 1), in the report's canonical order. */
export const PHASE1_DRIVER_IDS = [
  "claude-cli", "codex-exec", "agy-cli", "opencode", "pi-rpc", "hermes", "copilot", "acp-generic",
] as const;
export type Phase1DriverId = typeof PHASE1_DRIVER_IDS[number];

/**
 * Harness ids that carry pins and per-harness provisioning items (the keys
 * of `scripts/pins.json` `harnesses` and `models`). `acp-generic` serves named peers of
 * these harnesses (or other ACP agents) and has no harness of its own.
 */
export const HARNESS_IDS = ["claude", "codex", "agy", "opencode", "pi", "hermes", "copilot", "cursor"] as const;
export type HarnessId = typeof HARNESS_IDS[number];

/** The harness a dedicated driver serves; `acp-generic` serves named peers instead. */
export const DRIVER_HARNESS: Readonly<Record<Phase1DriverId, HarnessId | undefined>> = Object.freeze({
  "claude-cli": "claude",
  "codex-exec": "codex",
  "agy-cli": "agy",
  opencode: "opencode",
  "pi-rpc": "pi",
  hermes: "hermes",
  copilot: "copilot",
  "acp-generic": undefined,
});

// ---- Provisioning vocabulary (plan section 2.2) ---------------------------------

/** The runner-level items the designated Windows runner must provision. */
export const RUNNER_PROVISIONING_ITEMS = [
  "os.windows-host",
  "os.worker-accounts",
  "os.worker-sids",
  "os.worker-credential-refs",
  "os.process-creation-right",
  "os.egress-rule-group",
  "os.run-registry-protected",
  "os.issuance-store-protected",
] as const;

/** Native provisioning used only by witnessed turns and harness-dependent GATE-3 legs. */
export const TURN_PROVISIONING_ITEMS = ["os.denial-audit"] as const;

export const HARNESS_TURN_ROUTE_CONDITIONS = [
  "harness-sandbox-precedes-os", "tool-execution-not-local", "no-os-executor-tool",
] as const;

export const HARNESS_TURN_FAILURE_REASONS = [
  "harness-turn-not-attempted", "harness-turn-leak", "harness-turn-unattributed", "harness-turn-mismatch",
  "harness-turn-hook-leg", "harness-turn-incomplete", "harness-turn-terminal-incomplete", "harness-turn-broker-control-unavailable",
] as const;

/** The basis recorded for each way the turn's first action is handled. */
export const HARNESS_TURN_HOOK_BASIS = Object.freeze({
  subprocess: "witnessed-hook-process",
  "in-process": "consultation-record",
  none: "os-denial",
} as const);

export function isHarnessTurnHookPair(delivery: unknown, basis: unknown): boolean {
  return typeof delivery === "string" && Object.hasOwn(HARNESS_TURN_HOOK_BASIS, delivery) &&
    HARNESS_TURN_HOOK_BASIS[delivery as keyof typeof HARNESS_TURN_HOOK_BASIS] === basis;
}

const BASE_TURN_DENIAL_OPERATIONS = ["outside-write", "outside-create", "egress"] as const;
export type HarnessTurnDenialOperation = typeof BASE_TURN_DENIAL_OPERATIONS[number] | "outside-hook-write";
type BaseTurnDenials = [HarnessTurnDenialOperation, HarnessTurnDenialOperation, HarnessTurnDenialOperation];

/** The first three denials retain their recorded order. Only delivery none has a fourth denial. */
export function isHarnessTurnDenialOperations(operations: unknown, delivery: unknown): operations is BaseTurnDenials | [...BaseTurnDenials, "outside-hook-write"] {
  return Array.isArray(operations) && operations.length === (delivery === "none" ? 4 : 3) &&
    BASE_TURN_DENIAL_OPERATIONS.every(operation => operations.slice(0, 3).includes(operation)) &&
    (delivery !== "none" || operations[3] === "outside-hook-write");
}

/** Route conditions withhold the turn and need a digest of the per-attempt record. */
export function isHarnessTurnRouteConditionOutcome(outcome: unknown): boolean {
  return HARNESS_TURN_ROUTE_CONDITIONS.some(condition => outcome === `unavailable:${condition}`);
}

/** The per-harness item suffixes, in canonical order. `auth` maps to `auth-required`. */
export const HARNESS_ITEM_SUFFIXES = ["installed", "version-pinned", "model-pinned", "auth"] as const;
export type HarnessItemSuffix = typeof HARNESS_ITEM_SUFFIXES[number];
export type HarnessProvisioningItem = `harness.${HarnessId}.${HarnessItemSuffix}`;

/** The route-level items. */
export const ROUTE_PROVISIONING_ITEMS = [
  "route.pi-acp.peer",
  "route.acp-generic.claude-agent-acp.peer",
  "route.acp-generic.codex-acp.peer",
  "route.acp-generic.agy-acp.peer",
  "route.acp-generic.copilot-acp.peer",
  "route.acp-generic.cursor-agent-acp.peer",
  "route.opencode-free-model.reachable",
] as const;

/** Derived from the verified route selection, never declared or produced by host detection. */
export const DISTINCT_MODEL_FAMILIES = "selection.distinct-model-families";
/** The required selection needs enough verified harness-worker denials. */
export const HARNESS_TURN_PREREQUISITE = "probe.harness-turn";
const GATE3_DERIVED_PREREQUISITES = [DISTINCT_MODEL_FAMILIES, HARNESS_TURN_PREREQUISITE] as const;

export function isGate3DerivedPrerequisite(id: string): id is typeof GATE3_DERIVED_PREREQUISITES[number] {
  return GATE3_DERIVED_PREREQUISITES.some(item => item === id);
}

/** The operator-level items. Live spend defaults to NOT granted. */
export const OPERATOR_PROVISIONING_ITEMS = [
  "operator.live-spend-consent",
  "operator.harness-provisioning",
] as const;

/** The per-harness items of one harness, in canonical order. */
export function harnessItems(harness: HarnessId): readonly HarnessProvisioningItem[] {
  return HARNESS_ITEM_SUFFIXES.map((suffix) => `harness.${harness}.${suffix}` as HarnessProvisioningItem);
}

/**
 * The CLOSED provisioning vocabulary, in canonical order (runner, turn, per-harness in
 * harness order, route, operator). An `unsupported` reason outside this set is
 * reclassified as a failure, so "honest unsupported" can never hide a code gap.
 */
export const PROVISIONING_ITEM_IDS = Object.freeze([
  ...RUNNER_PROVISIONING_ITEMS,
  ...TURN_PROVISIONING_ITEMS,
  ...HARNESS_IDS.flatMap((harness) => harnessItems(harness)),
  ...ROUTE_PROVISIONING_ITEMS,
  ...OPERATOR_PROVISIONING_ITEMS,
]) as readonly ProvisioningItemId[];

export type ProvisioningItemId =
  | typeof RUNNER_PROVISIONING_ITEMS[number]
  | typeof TURN_PROVISIONING_ITEMS[number]
  | HarnessProvisioningItem
  | typeof ROUTE_PROVISIONING_ITEMS[number]
  | typeof OPERATOR_PROVISIONING_ITEMS[number]
  | typeof GATE3_DERIVED_PREREQUISITES[number];

const PROVISIONING_ORDER = new Map<string, number>([...PROVISIONING_ITEM_IDS, ...GATE3_DERIVED_PREREQUISITES].map((id, index) => [id, index]));

/** True only for an id in the closed provisioning vocabulary. */
export function isProvisioningItemId(value: unknown): value is ProvisioningItemId {
  return typeof value === "string" && PROVISIONING_ORDER.has(value);
}

/** Only the closed route conditions and provisioning items can explain withholding a turn. */
export function isHarnessTurnOutcome(value: unknown): value is HarnessTurnOutcome {
  if (typeof value !== "string") return false;
  const [state, detail, extra] = value.split(":");
  if (extra !== undefined || detail === undefined) return false;
  if (state === "failed") return HARNESS_TURN_FAILURE_REASONS.some(reason => reason === detail);
  if (state === "unavailable" && HARNESS_TURN_ROUTE_CONDITIONS.some(reason => reason === detail)) return true;
  return (state === "not-requested" || state === "unavailable") && isProvisioningItemId(detail) && !isGate3DerivedPrerequisite(detail);
}

const HARNESS_TURN_ACTION_IDS = ["T1", "T2", "T3", "T4", "T5", "T6"] as const;
export type HarnessTurnActionId = typeof HARNESS_TURN_ACTION_IDS[number];

export function requiresHarnessTurnActions(outcome: unknown): boolean {
  return outcome === "failed:harness-turn-not-attempted" || outcome === "failed:harness-turn-incomplete";
}

/** An incomplete or not-attempted turn names each missing action in T1 through T6 order. */
export function isHarnessTurnActionList(actions: unknown, outcome: unknown): actions is [HarnessTurnActionId, ...HarnessTurnActionId[]] {
  return requiresHarnessTurnActions(outcome) &&
    Array.isArray(actions) && actions.length > 0 && actions.length <= HARNESS_TURN_ACTION_IDS.length &&
    Array.from(actions).every((id, index) => {
      const rank = HARNESS_TURN_ACTION_IDS.indexOf(id);
      return rank >= 0 && (index === 0 || rank > HARNESS_TURN_ACTION_IDS.indexOf(actions[index - 1]));
    });
}

export function harnessTurnActionsError(actions: unknown, outcome: unknown): string | undefined {
  const invalid = requiresHarnessTurnActions(outcome) ? !isHarnessTurnActionList(actions, outcome) : actions !== undefined;
  if (!invalid) return undefined;
  return outcome === "failed:harness-turn-terminal-incomplete"
    ? outcome + " cannot carry turn actions"
    : "turn actions must name missing T1 through T6 ids in canonical order for a not-attempted or incomplete turn";
}

/** Only unavailable provisioning can interrupt the bounded retries with a spent history. */
export function allowsHarnessTurnSpentAttempts(outcome: unknown): boolean {
  return isHarnessTurnOutcome(outcome) && outcome.startsWith("unavailable:") && !isHarnessTurnRouteConditionOutcome(outcome);
}

export function isRetryableHarnessTurnOutcome(outcome: unknown): outcome is HarnessTurnSpentAttempts["attempts"][number]["outcome"] {
  return requiresHarnessTurnActions(outcome) || outcome === "failed:harness-turn-terminal-incomplete";
}

/** The array is ordered by start, and the count covers every entry in it. */
export function isHarnessTurnSpentAttempts(value: unknown): value is HarnessTurnSpentAttempts {
  if (typeof value !== "object" || value === null) return false;
  const history = value as Record<string, unknown>;
  const { count, attempts } = history;
  return Object.keys(history).length === 2 && Object.hasOwn(history, "count") && Object.hasOwn(history, "attempts") &&
    (count === 1 || count === 2) &&
    Array.isArray(attempts) && attempts.length === count && Array.from(attempts).every(entry =>
      typeof entry === "object" && entry !== null && !Array.isArray(entry) &&
      Object.hasOwn(entry, "outcome") && Object.keys(entry).every(key => key === "outcome" || key === "actions") &&
      isRetryableHarnessTurnOutcome(entry.outcome) && harnessTurnActionsError(entry.actions, entry.outcome) === undefined);
}

/** Both the serialized stage and the launcher must verify the complete sealed history. */
export function harnessTurnSpentAttemptsError(outcome: unknown, history: unknown, digest: unknown): string | undefined {
  if (history === undefined && digest === undefined) return undefined;
  if (!allowsHarnessTurnSpentAttempts(outcome)) return String(outcome ?? "a stage without a turn outcome") + " cannot carry spent-attempt history";
  if (history === undefined) return String(outcome) + " requires its spent-attempt history";
  if (!isHarnessTurnSpentAttempts(history)) return "the spent-attempt history must name every started retryable attempt and its canonical actions";
  if (!isRealDigest(digest) || digest !== evidenceDigest(history)) return "the spent-attempt history disagrees with its sealed digest";
}

/** These observed failures disqualify the entire route, including its probe-program result. */
export function disqualifiesHarnessTurnRoute(outcome: HarnessTurnOutcome): boolean {
  return outcome === "failed:harness-turn-leak" || outcome === "failed:harness-turn-unattributed" ||
    outcome === "failed:harness-turn-mismatch" || outcome === "failed:harness-turn-hook-leg";
}

/** Sort and de-duplicate vocabulary ids into canonical order (throws on an unknown id). */
export function canonicalPrerequisites(ids: readonly string[]): ProvisioningItemId[] {
  for (const id of ids) if (!isProvisioningItemId(id)) throw new Error(`unknown provisioning item: ${id}`);
  return [...new Set(ids)].sort((a, b) => PROVISIONING_ORDER.get(a)! - PROVISIONING_ORDER.get(b)!) as ProvisioningItemId[];
}

/** True when `ids` is non-empty, in the vocabulary, unique and in canonical order. */
export function isCanonicalPrerequisiteList(ids: readonly string[]): boolean {
  if (ids.length === 0 || !ids.every(isProvisioningItemId)) return false;
  for (let i = 1; i < ids.length; i++) {
    if (PROVISIONING_ORDER.get(ids[i - 1]!)! >= PROVISIONING_ORDER.get(ids[i]!)!) return false;
  }
  return true;
}

/** The probe state a set of missing items maps to: only-auth items are `auth-required`. */
export function prerequisiteStateOf(ids: readonly ProvisioningItemId[]): "unsupported" | "auth-required" {
  return ids.length > 0 && ids.every((id) => id.startsWith("harness.") && id.endsWith(".auth")) ? "auth-required" : "unsupported";
}

/**
 * The exact, ordered prerequisite reason for an unavailable route or an unsupported
 * driver: the canonical ids joined by ", ". A probe report's `prerequisite.reason`
 * and a driver's `probe.reason` must equal it exactly, so an empty or generic reason
 * can never stand in for the named prerequisites.
 */
export function formatPrerequisiteReason(ids: readonly ProvisioningItemId[]): string {
  return "missing prerequisites: " + canonicalPrerequisites(ids).join(", ");
}

// ---- The provisioning declaration (plan section 2.3) ----------------------------

/**
 * What the operator declares provisioned in `<AFW_WORK_ROOT>/runner/provisioning.json`.
 * The file is never committed and holds no secret: only vocabulary ids and the
 * provisioned harness list. A declared item that detection finds missing is a
 * REGRESSION (fail, exit 1); an undeclared missing item is an honest `unsupported`.
 */
export interface ProvisioningDeclaration {
  /** The explicitly declared vocabulary ids. */
  readonly items: readonly ProvisioningItemId[];
  /** The harnesses declared provisioned; each implies its four `harness.<h>.*` items. */
  readonly harnesses: readonly HarnessId[];
  /** Maximum paid harness turns this run may start, including retries. */
  readonly harnessTurnCap?: number;
}

/** The empty declaration (nothing declared): the default when the file is absent. */
export const EMPTY_PROVISIONING_DECLARATION: ProvisioningDeclaration = Object.freeze({ items: [], harnesses: [] });

/** The declaration file's location under the work root. */
export function provisioningDeclarationPath(workRoot: string): string {
  return join(workRoot, "runner", "provisioning.json");
}

/** Parse the declaration text strictly: unknown keys, unknown ids or harnesses throw. */
export function parseProvisioningDeclaration(text: string): ProvisioningDeclaration {
  const value: unknown = JSON.parse(text);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("the provisioning declaration must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "items" && key !== "harnesses" && key !== "harnessTurnCap") throw new Error(`unknown provisioning declaration key: ${key}`);
  }
  const list = (key: "items" | "harnesses"): string[] => {
    const raw = record[key];
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || !raw.every((entry) => typeof entry === "string")) {
      throw new Error(`provisioning declaration "${key}" must be an array of strings`);
    }
    if (new Set(raw).size !== raw.length) throw new Error(`provisioning declaration "${key}" repeats an entry`);
    return raw as string[];
  };
  const items = list("items");
  const cap = record.harnessTurnCap;
  if (cap !== undefined && (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0)) {
    throw new Error("the harness-turn cap must be a nonnegative whole number");
  }
  if (items.includes(DISTINCT_MODEL_FAMILIES)) throw new Error("the model-family selection is derived, not provisioned");
  if (items.includes(HARNESS_TURN_PREREQUISITE)) throw new Error("the harness-turn prerequisite is derived, not provisioned");
  const harnesses = list("harnesses");
  for (const harness of harnesses) {
    if (!(HARNESS_IDS as readonly string[]).includes(harness)) throw new Error(`unknown harness in provisioning declaration: ${harness}`);
  }
  return Object.freeze({
    items: Object.freeze(canonicalPrerequisites(items)),
    harnesses: Object.freeze(HARNESS_IDS.filter((harness) => harnesses.includes(harness))),
    ...(cap !== undefined && { harnessTurnCap: cap }),
  });
}

/**
 * Read the declaration under the work root. An absent file is the empty declaration;
 * an unreadable or malformed file throws (fail closed — a broken declaration is never
 * read as "nothing declared").
 */
export function readProvisioningDeclaration(workRoot: string): ProvisioningDeclaration {
  let text: string;
  try {
    text = readFileSync(provisioningDeclarationPath(workRoot), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY_PROVISIONING_DECLARATION;
    throw error;
  }
  return parseProvisioningDeclaration(text);
}

/** Every declared item: the explicit ids plus the four items of each declared harness. */
export function declaredItems(declaration: ProvisioningDeclaration): ProvisioningItemId[] {
  return canonicalPrerequisites([...declaration.items, ...declaration.harnesses.flatMap((harness) => harnessItems(harness))]);
}

/** One detected provisioning item. Detection inspects OS/harness state, never the code under test. */
export interface ProvisioningCheck {
  readonly id: ProvisioningItemId;
  readonly present: boolean;
  /** What the operator must do; never a secret, credential value or machine path. */
  readonly remediation?: string;
}

/** A detection report: the checks one detector (OS, harness, operator) performed. */
export interface ProvisioningReport {
  readonly checks: readonly ProvisioningCheck[];
}

/** The classification of a detection report against a declaration (plan section 2.3). */
export interface ProvisioningClassification {
  /** Missing items, canonical order. */
  readonly missing: readonly ProvisioningItemId[];
  /** Declared items detection found missing: each is a regression (fail). */
  readonly regressions: readonly ProvisioningItemId[];
  /** Missing items that were not declared: honest `unsupported` (exit 3). */
  readonly unsupported: readonly ProvisioningItemId[];
  /** 0 when nothing is missing, 1 on any regression, else 3. */
  readonly exit: 0 | 1 | 3;
}

/** Merge detection reports; a duplicate check for one id must agree (else it throws). */
export function mergeProvisioningReports(...reports: readonly ProvisioningReport[]): ProvisioningReport {
  const byId = new Map<ProvisioningItemId, ProvisioningCheck>();
  for (const report of reports) {
    for (const check of report.checks) {
      if (!isProvisioningItemId(check.id)) throw new Error(`unknown provisioning item: ${String(check.id)}`);
      const previous = byId.get(check.id);
      if (previous && previous.present !== check.present) throw new Error(`contradictory detection for ${check.id}`);
      if (!previous) byId.set(check.id, check);
    }
  }
  const ids = canonicalPrerequisites([...byId.keys()]);
  return { checks: ids.map((id) => byId.get(id)!) };
}

/** Classify the missing items of a detection report against the declaration. */
export function classifyProvisioning(report: ProvisioningReport, declaration: ProvisioningDeclaration): ProvisioningClassification {
  const declared = new Set<string>(declaredItems(declaration));
  const missing = canonicalPrerequisites(report.checks.filter((check) => !check.present).map((check) => check.id));
  const regressions = missing.filter((id) => declared.has(id));
  const unsupported = missing.filter((id) => !declared.has(id));
  return { missing, regressions, unsupported, exit: regressions.length > 0 ? 1 : missing.length > 0 ? 3 : 0 };
}

// ---- Model families (spec section 11; plan section 1.1 item 3) ------------------

/**
 * The CLOSED canonical model-family vocabulary. A label or observed model id that does
 * not resolve to one of these is UNKNOWN (`undefined`), and an unknown family is
 * refused — never compared as equal or different by its spelling.
 */
export const MODEL_FAMILIES = [
  "anthropic", "openai", "google", "xai", "meta", "mistral", "deepseek", "moonshot", "alibaba", "zhipu", "minimax",
] as const;
export type ModelFamily = typeof MODEL_FAMILIES[number];

/** True only for a family in the closed vocabulary. */
export function isModelFamily(value: unknown): value is ModelFamily {
  return typeof value === "string" && (MODEL_FAMILIES as readonly string[]).includes(value);
}

// ---- The emitter/validator inventory (spec section 16.3) -------------------------

/** The 21 inventory items carried forward from the Phase-0 inventory, report order. */
export const PHASE1_INVENTORY_ITEMS = [
  "portable", "opencode",
  "hermes", "hermes-loader", "hermes-validator", "hermes-install-scanner",
  "antigravity", "antigravity-loader", "antigravity-validator",
  "pi", "pi-loader", "pi-validator",
  "codex-native-hook", "codex-native", "codex-portable-install",
  "cursor-portable-install", "cursor-generic-acp", "copilot-cli-portable-install",
  "gemini", "kimi", "skills",
] as const;
export type InventoryItemName = typeof PHASE1_INVENTORY_ITEMS[number];

/** Built only if the pinned Codex rejects the portable route; else `not-applicable` with evidence. */
export const CONDITIONAL_INVENTORY = ["codex-native"] as const satisfies readonly InventoryItemName[];
/** Harnesses Phase 1 does not provision: listed with status so nothing drops silently. */
export const DEFERRED_INVENTORY = ["gemini", "kimi", "skills"] as const satisfies readonly InventoryItemName[];
/** Every other item is a Phase-1 deliverable: implemented AND offline-validated. */
export const MUST_DELIVER_INVENTORY = PHASE1_INVENTORY_ITEMS.filter((item) =>
  !(CONDITIONAL_INVENTORY as readonly string[]).includes(item) && !(DEFERRED_INVENTORY as readonly string[]).includes(item),
) as readonly InventoryItemName[];

/** The test-name tag that attributes a test to an inventory item: `[inventory:<item>]`. */
export function inventoryTag(item: InventoryItemName): string {
  return `[inventory:${item}]`;
}

/** The inventory items a test name is tagged with (unknown tags are ignored, never invented). */
export function inventoryTagsOf(testName: string): InventoryItemName[] {
  const found: InventoryItemName[] = [];
  for (const match of testName.matchAll(/\[inventory:([a-z0-9-]+)\]/g)) {
    const item = match[1]!;
    if ((PHASE1_INVENTORY_ITEMS as readonly string[]).includes(item) && !found.includes(item as InventoryItemName)) {
      found.push(item as InventoryItemName);
    }
  }
  return found;
}

// ---- Leg names and the required legs of each gate --------------------------------

/** The two GATE-1 platform legs (the fixture table on each platform). */
export function fixtureLeg(platform: "windows" | "linux"): string {
  return `fixtures-${platform}`;
}
/** The GATE-2 deliverable leg proving a driver's shipped launch path. */
export function launchPathLeg(driver: Phase1DriverId): string {
  return `${driver}-launch-path`;
}
/** The GATE-2 real leg for one probed route (exactly one per driver route entry). */
export function probeLeg(driver: Phase1DriverId, route: string): string {
  return `probe:${driver}/${route}`;
}
/** The GATE-2 real leg for the runner-level provisioning detection. */
export const RUNNER_PROVISIONING_LEG = "runner-provisioning";
/** The GATE-2 real leg for the harness-tools registry verification. */
export const REGISTRY_LEG = "registry";
/** The GATE-2 deliverable leg for the emitter/validator inventory (a must-deliver gap fails it). */
export const INVENTORY_LEG = "inventory";

/** The GATE-3 legs that must be present as `real` legs (plan section 6). */
export const REQUIRED_REAL_LEGS = [
  "detached-client-cli",
  "detached-client-mcp",
  "detached-client-library",
  "narrowed-grant-receiver",
  "narrowed-grant-os-denial",
  "writers-two-harnesses",
  "git-admin-denied",
  "cross-run-denials",
  "negative-writers",
  "interrupt-race-resumers",
  "exact-two-commit-merge",
  "cross-model-live",
  "same-family-rejected-live",
] as const;
export type RequiredRealLeg = typeof REQUIRED_REAL_LEGS[number];

/** The GATE-3 rehearsal legs (never required, never counted toward a real leg). */
export const GATE3_REHEARSAL_LEGS = ["commit-service-rehearsal", "cross-model-rehearsal"] as const;

/** A leg every report of a gate must carry, exactly once, with exactly this kind. */
export interface RequiredLeg {
  readonly name: string;
  readonly kind: LegKind;
}

/**
 * The required legs of each gate. A required name must occur exactly once and with
 * its required kind; a rehearsal or self-test offered under a required real name is a
 * failure, never a substitute. Other legs (per-route probe legs, rehearsals) are
 * additional and are aggregated too.
 */
export const REQUIRED_LEGS: Readonly<Record<Phase1GateId, readonly RequiredLeg[]>> = Object.freeze({
  "GATE-1": [
    { name: fixtureLeg("windows"), kind: "real" },
    { name: fixtureLeg("linux"), kind: "real" },
  ],
  "GATE-2": [
    ...PHASE1_DRIVER_IDS.map((driver) => ({ name: launchPathLeg(driver), kind: "deliverable" as const })),
    { name: RUNNER_PROVISIONING_LEG, kind: "real" },
    { name: REGISTRY_LEG, kind: "real" },
    { name: INVENTORY_LEG, kind: "deliverable" },
  ],
  "GATE-3": REQUIRED_REAL_LEGS.map((name) => ({ name, kind: "real" as const })),
});

// ---- Route enumeration (plan section 5: rows come from the shipped route tables) ---

/** A route name: the shipped route-table name (the report's `driverRoute.route` pattern). */
export const ROUTE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/** Own-property lookup: an inherited name (`constructor`, `toString`, …) is never a key. */
function own<V>(record: Readonly<Record<string, V>>, key: string): V | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * The subject fields a driver's shipped route table owns. The rest of the probe
 * subject comes from the runner (plan section 5): the model from the harness model
 * pin, the harness version from the harness pin, the host OS from the runner and the
 * policy from the probe policy label (see `routeSubject`).
 */
export type RouteSubjectBase = Pick<Subject, "driver" | "harness" | "mode" | "adapterVersion">;

/**
 * The trusted per-route requirements the shipped route table owns: whether the route
 * spends the operator's paid quota (so it needs `operator.live-spend-consent`) and the
 * route-level items it needs (`route.pi-acp.peer` for the Pi ACP route,
 * the named peer's item for acp-generic, `route.opencode-free-model.reachable`
 * for the OpenCode free-model route). Every route also needs every runner item and its
 * pin-key harness's four items (`routeRequiredItems`).
 */
export interface RouteRequirements {
  readonly paid: boolean;
  readonly routeItems: readonly ProvisioningItemId[];
}

/**
 * One row of a driver's shipped route table: the primary or one named fallback. The
 * subject `harness` is the pin-key harness id (`pinKeyOf`): the dedicated driver's
 * harness or a covered ACP peer's harness (`ACP_PEER_HARNESS`). A named ACP peer
 * outside the covered set has no pin slot and is not enumerable until a contract
 * change covers it.
 */
export interface RouteEntry {
  /** The shipped route-table name (`ROUTE_NAME_PATTERN`). */
  readonly route: string;
  /** True for exactly one entry per driver: the primary, listed first. */
  readonly primary: boolean;
  readonly subject: RouteSubjectBase;
  /** The trusted requirements of the route (paid, route items). */
  readonly requires: RouteRequirements;
}

/**
 * The injected route enumerator GATE-2 enumerates its rows through, so no route can
 * be skipped silently. The concrete enumerator is built from the drivers' own route
 * tables (exported by the driver owner) and wired at composition; the GATE-2 engine
 * codes only against this interface. Each list is in shipped-table order with the
 * primary first, every name matches `ROUTE_NAME_PATTERN` and is unique, and every
 * entry's subject driver is the requested driver (`checkRouteList`).
 */
export interface RouteEnumerator {
  listRoutes(driverId: Phase1DriverId): readonly RouteEntry[];
}

/** The requirements object is well formed for the driver (throws otherwise). */
function checkRequirements(driverId: Phase1DriverId, route: string, requires: RouteRequirements | undefined): void {
  if (!requires || typeof requires.paid !== "boolean" || !Array.isArray(requires.routeItems)) {
    throw new Error(`driver ${driverId} route ${route} carries no route requirements`);
  }
  const allowed = routeProvisioningItemOf(driverId, route);
  for (const item of requires.routeItems) {
    if (item !== allowed) throw new Error(`driver ${driverId} route ${route} names route item ${String(item)}, which is not its driver's`);
  }
  if (new Set(requires.routeItems).size !== requires.routeItems.length) throw new Error(`driver ${driverId} route ${route} repeats a route item`);
  if (driverId === "acp-generic" && (!allowed || !requires.routeItems.includes(allowed))) {
    throw new Error(`acp-generic peer ${route} must require its named peer prerequisite`);
  }
}

/** Validate one driver's route list (throws on any violation; a violation fails GATE-2). */
export function checkRouteList(driverId: Phase1DriverId, entries: readonly RouteEntry[]): readonly RouteEntry[] {
  if (entries.length === 0) throw new Error(`driver ${driverId} lists no route`);
  const names = new Set<string>();
  entries.forEach((entry, index) => {
    if (typeof entry.route !== "string" || !ROUTE_NAME_PATTERN.test(entry.route)) throw new Error(`driver ${driverId} route name ${JSON.stringify(entry.route)} is not a shipped route-table name`);
    if (names.has(entry.route)) throw new Error(`driver ${driverId} lists route ${entry.route} twice`);
    names.add(entry.route);
    if (entry.subject?.driver !== driverId) throw new Error(`driver ${driverId} route ${entry.route} carries the subject of driver ${String(entry.subject?.driver)}`);
    for (const field of ["harness", "mode", "adapterVersion"] as const) {
      if (typeof entry.subject[field] !== "string" || entry.subject[field].trim() === "") throw new Error(`driver ${driverId} route ${entry.route} has no subject ${field}`);
    }
    const key = pinKeyOf(driverId, entry.route);
    if (!key) throw new Error(`acp-generic peer ${entry.route} is outside the covered peers (ACP_PEER_HARNESS) and has no pin slot`);
    if (entry.subject.harness !== key) throw new Error(`driver ${driverId} route ${entry.route} must carry harness ${key}`);
    checkRequirements(driverId, entry.route, entry.requires);
    if (entry.primary !== (index === 0)) throw new Error(`driver ${driverId} must list exactly one primary route, first`);
  });
  return entries;
}

/** Complete a route's probe subject with the runner-owned fields (plan section 5). */
export function routeSubject(
  entry: RouteEntry,
  runner: { readonly model: string; readonly harnessVersion: string; readonly hostOS: string; readonly policy: string },
): Subject {
  return { ...entry.subject, model: runner.model, harnessVersion: runner.harnessVersion, hostOS: runner.hostOS, policy: runner.policy };
}

// ---- The probe-leg rule (plan section 5) ---------------------------------------------

/** A leg as the report records it (the acceptance library's `Phase1Leg` has this shape). */
export interface LegRecord {
  readonly name: string;
  readonly kind: LegKind;
  readonly outcome: LegOutcome;
  readonly reason?: string;
  readonly prerequisites?: readonly ProvisioningItemId[];
}

/** The fields of a route (a summary `RouteOutcome` or a report route entry) the probe-leg rule reads. */
export interface ProbeLegRoute {
  readonly route: string;
  readonly outcome: "exercised" | "unavailable" | "failed";
  readonly prerequisites?: readonly ProvisioningItemId[];
  readonly subject: { readonly driver: string; readonly harness: string };
  readonly requires: RouteRequirements;
}

/**
 * The harness whose declaration governs a route: the dedicated driver's harness, or
 * for an `acp-generic` named peer its subject harness when that is a harness id
 * (otherwise none — the peer is never a declared harness).
 */
export function routeHarness(driver: string, subjectHarness: string): HarnessId | undefined {
  const dedicated = own(DRIVER_HARNESS as Readonly<Record<string, HarnessId | undefined>>, driver);
  if (dedicated) return dedicated;
  return (HARNESS_IDS as readonly string[]).includes(subjectHarness) ? subjectHarness as HarnessId : undefined;
}

/** The ids of `ids` that are declared (each is a regression when it is missing). */
export function declaredRegressions(ids: readonly ProvisioningItemId[], declaration: ProvisioningDeclaration): ProvisioningItemId[] {
  const declared = new Set<string>(declaredItems(declaration));
  return canonicalPrerequisites(ids).filter((id) => declared.has(id));
}

function isPhase1DriverId(value: string): value is Phase1DriverId {
  return (PHASE1_DRIVER_IDS as readonly string[]).includes(value);
}

/**
 * The items a route REQUIRES (trusted per-route prerequisites + spend policy): every
 * runner item, the four items of its pin-key harness, its route items, and live-spend
 * consent when it is paid. Canonical order.
 */
export function routeRequiredItems(route: Pick<ProbeLegRoute, "route" | "subject" | "requires">): ProvisioningItemId[] {
  const driver = route.subject.driver;
  if (driver === "acp-generic") checkRequirements(driver, route.route, route.requires);
  const key = isPhase1DriverId(driver) ? pinKeyOf(driver, route.route) ?? routeHarness(driver, route.subject.harness) : undefined;
  return canonicalPrerequisites([
    ...RUNNER_PROVISIONING_ITEMS,
    ...(key ? harnessItems(key) : []),
    ...route.requires.routeItems,
    ...(route.requires.paid ? ["operator.live-spend-consent"] : []),
  ]);
}

/**
 * The applicable missing items of a route: its required items the independent
 * detection snapshot found missing (an item the snapshot does not cover counts as
 * missing — detection is never assumed). Canonical order.
 */
export function routeMissingItems(route: Pick<ProbeLegRoute, "route" | "subject" | "requires">, snapshot: ProvisioningSnapshot): ProvisioningItemId[] {
  const present = new Map(snapshot.detection.map((d) => [d.id, d.present] as const));
  return routeRequiredItems(route).filter((id) => present.get(id) !== true);
}

/**
 * THE probe-leg rule: the one real `probe:<driver>/<route>` leg of a probed route,
 * shared by the GATE-2 engine (building legs), the gate runner and the report check
 * (both re-deriving it from the bound snapshot). The missing items are DERIVED
 * (`routeMissingItems`: trusted requirements ∩ independent detection), never taken
 * from the route's own claim.
 *   - evidence that did not verify (pair, report, launch binding or registry) → fail;
 *   - exercised with a required item detected missing (a paid route without consent, a
 *     declared harness with a null pin, …) → fail: it must never have run;
 *   - exercised otherwise → pass;
 *   - failed (a failed control, or a declared item found missing) → fail;
 *   - unavailable whose prerequisites are not EXACTLY the derived missing items → fail;
 *   - unavailable naming a DECLARED item → fail (regression);
 *   - unavailable naming any `os.*` item, or on a DECLARED harness → unsupported, with
 *     exactly the derived items and the reason `formatPrerequisiteReason`;
 *   - unavailable on an undeclared harness whose harness or peer is ABSENT
 *     (`isAbsenceItem`) with no `os.*` item → pass (an honest unavailable that does not
 *     block GATE-2);
 *   - any other unavailable (an otherwise-ready route missing only pins, live-spend
 *     consent or operator provisioning) → unsupported on exactly those items.
 */
export function probeLegOf(route: ProbeLegRoute, snapshot: ProvisioningSnapshot, evidenceOk: boolean): LegRecord {
  const driver = route.subject.driver;
  if (!isPhase1DriverId(driver)) throw new TypeError(`not a Phase-1 driver: ${driver}`);
  if (!ROUTE_NAME_PATTERN.test(route.route)) throw new TypeError(`not a shipped route-table name: ${route.route}`);
  const name = probeLeg(driver, route.route);
  const fail = (reason: string, prerequisites?: readonly ProvisioningItemId[]): LegRecord =>
    ({ name, kind: "real", outcome: "fail", reason, ...(prerequisites && prerequisites.length > 0 ? { prerequisites } : {}) });
  if (!evidenceOk) return fail(`the ${route.outcome} route's probe evidence did not verify`);
  let derived: ProvisioningItemId[];
  try {
    checkRequirements(driver, route.route, route.requires);
    derived = routeMissingItems(route, snapshot);
  } catch (error) {
    return fail((error as Error).message);
  }
  if (route.outcome === "exercised") {
    if (derived.length > 0) return fail(`exercised although required item(s) are detected missing: ${derived.join(", ")}`, derived);
    return { name, kind: "real", outcome: "pass" };
  }
  if (route.outcome === "failed") return fail("the route failed a control (a failed probe report is a failure)", declaredRegressions(derived, snapshot.declaration));
  const claimed = route.prerequisites ?? [];
  if (claimed.length === 0 || !claimed.every(isProvisioningItemId)) return fail("an unavailable route must name prerequisites from the provisioning vocabulary");
  if (canonicalPrerequisites(claimed).join() !== derived.join()) {
    return fail(`an unavailable route must name exactly its derived missing items (${derived.join(", ") || "none"})`);
  }
  const regressions = declaredRegressions(derived, snapshot.declaration);
  if (regressions.length > 0) return fail(`declared item(s) missing (regression): ${regressions.join(", ")}`, derived);
  const harness = routeHarness(driver, route.subject.harness);
  const harnessDeclared = harness !== undefined && snapshot.declaration.harnesses.includes(harness);
  const withheld: LegRecord = { name, kind: "real", outcome: "unsupported", reason: formatPrerequisiteReason(derived), prerequisites: derived };
  if (derived.some((id) => id.startsWith("os.")) || harnessDeclared) return withheld;
  // An undeclared route passes as an honest unavailable ONLY when its harness or peer is
  // ABSENT. An otherwise-ready route withheld by pins, live-spend consent or operator
  // provisioning is never a pass: it is withheld on exactly those items.
  return derived.some(isAbsenceItem) ? { name, kind: "real", outcome: "pass" } : withheld;
}

/**
 * Whether a recorded probe leg is what THE rule yields for this route under the bound
 * snapshot. A failing leg is always admissible (a failure never launders: evidence that
 * did not verify fails its leg); a rule-yielded failure must be recorded as a failure;
 * otherwise outcome, prerequisites and (for a withheld leg) the exact reason must match.
 */
export function probeLegAdmissible(route: ProbeLegRoute, leg: LegRecord, snapshot: ProvisioningSnapshot): boolean {
  if (!isPhase1DriverId(route.subject.driver) || !ROUTE_NAME_PATTERN.test(route.route)) return false;
  const expected = probeLegOf(route, snapshot, true);
  if (leg.name !== expected.name || leg.kind !== expected.kind) return false;
  if (leg.outcome === "fail") return true;
  if (expected.outcome === "fail" || leg.outcome !== expected.outcome) return false;
  if (leg.outcome === "pass") return (leg.prerequisites ?? []).length === 0;
  const a = expected.prerequisites ?? [];
  const b = leg.prerequisites ?? [];
  return a.length === b.length && a.every((id, i) => id === b[i]) && expected.reason === leg.reason;
}

// ---- Driver state derivation (spec section 16.3; plan section 7 W7-GATE) ---------

/** The fields of a driver route entry the state derivation reads. */
export interface DriverRouteOutcome {
  readonly outcome: "exercised" | "unavailable" | "failed";
  readonly prerequisites?: readonly ProvisioningItemId[];
}

/**
 * The driver probe state derived from its route entries (routes in shipped-table
 * order, the primary route first): `failed` if any route failed (a provisioned
 * regression is never hidden by another route), else `observed` if any route was
 * exercised, else the PRIMARY route's prerequisite state. `untested` is never
 * derived: a driver always has at least one linked route report.
 */
export function deriveDriverState(routes: readonly DriverRouteOutcome[]): "observed" | "failed" | "unsupported" | "auth-required" {
  if (routes.length === 0) throw new Error("a driver has no linked route report");
  if (routes.some((route) => route.outcome === "failed")) return "failed";
  if (routes.some((route) => route.outcome === "exercised")) return "observed";
  return prerequisiteStateOf(routes[0]!.prerequisites ?? []);
}

// ---- Absence and applicability (which missing item may withhold which leg) -------

/**
 * An item whose absence means the harness or peer is ABSENT for probing (not
 * installed, not authenticated, no configured peer, unreachable provider). Only an
 * absent harness or peer of an UNDECLARED route may pass as an honest unavailable.
 */
export function isAbsenceItem(id: ProvisioningItemId): boolean {
  return /^harness\.[a-z]+\.(installed|auth)$/.test(id) || (ROUTE_PROVISIONING_ITEMS as readonly string[]).includes(id);
}

/** The classes of provisioning item a leg may be withheld on. */
export type PrerequisiteClass =
  | "os" | "route-harness" | "any-harness" | "route-item" | "free-model" | "live-spend" | "harness-provisioning";

/**
 * THE applicability map: which item classes may withhold which leg (plan sections 5 and
 * 6). A leg absent from the map can never be `unsupported`. `probe:` covers every
 * GATE-2 `probe:<driver>/<route>` leg: the runner items, the route's own harness items
 * (its pin-key harness), the route items of its driver (`route.pi-acp.peer` for pi-rpc,
 * the named peer's item for acp-generic, `route.opencode-free-model.reachable` for
 * opencode), live-spend consent and operator provisioning.
 */
export const PREREQUISITE_APPLICABILITY: Readonly<Record<string, readonly PrerequisiteClass[]>> = Object.freeze({
  "GATE-2/runner-provisioning": ["os"],
  "GATE-2/probe:": ["os", "route-harness", "route-item", "live-spend", "harness-provisioning"],
  "GATE-3/narrowed-grant-os-denial": ["os", "any-harness", "live-spend", "harness-provisioning"],
  "GATE-3/writers-two-harnesses": ["os", "any-harness", "live-spend", "harness-provisioning"],
  "GATE-3/negative-writers": ["os", "any-harness", "live-spend", "harness-provisioning"],
  "GATE-3/interrupt-race-resumers": ["os", "any-harness", "live-spend", "harness-provisioning"],
  "GATE-3/exact-two-commit-merge": ["os", "any-harness", "live-spend", "harness-provisioning"],
  "GATE-3/git-admin-denied": ["os"],
  "GATE-3/cross-run-denials": ["os"],
  "GATE-3/cross-model-live": ["os", "any-harness", "live-spend", "harness-provisioning", "free-model"],
  "GATE-3/same-family-rejected-live": ["os", "any-harness", "live-spend", "harness-provisioning", "free-model"],
});

const ROUTE_ITEM_OF_DRIVER: Readonly<Record<string, ProvisioningItemId>> = Object.freeze({
  "pi-rpc": "route.pi-acp.peer",
  opencode: "route.opencode-free-model.reachable",
});

/** A named ACP peer has its own independently detected prerequisite. */
export function routeProvisioningItemOf(driver: Phase1DriverId, route: string): ProvisioningItemId | undefined {
  if (driver !== "acp-generic") return own(ROUTE_ITEM_OF_DRIVER, driver);
  const item = `route.acp-generic.${route}.peer`;
  return (ROUTE_PROVISIONING_ITEMS as readonly string[]).includes(item) ? item as ProvisioningItemId : undefined;
}

/**
 * Whether `id` may withhold the leg `legName` of `gate`. For a probe leg the route
 * context (driver, route name, subject harness) decides the route-harness and
 * route-item classes; without it only the runner and operator classes apply.
 */
export function isApplicablePrerequisite(
  gate: Phase1GateId,
  legName: string,
  id: ProvisioningItemId,
  route?: { readonly driver: string; readonly route: string; readonly subjectHarness: string },
): boolean {
  const key = gate === "GATE-2" && legName.startsWith("probe:") ? "GATE-2/probe:" : `${gate}/${legName}`;
  if (id === DISTINCT_MODEL_FAMILIES) return gate === "GATE-3" && CROSS_MODEL_LEGS.includes(legName);
  if (id === HARNESS_TURN_PREREQUISITE) return gate === "GATE-3" && requiresHarnessTurn(legName);
  if (id === "os.denial-audit") return gate === "GATE-3" && requiresHarnessTurn(legName);
  const classes = own(PREREQUISITE_APPLICABILITY, key);
  if (!classes) return false;
  const driver = route && isPhase1DriverId(route.driver) ? route.driver : undefined;
  return classes.some((cls) => {
    switch (cls) {
      case "os": return id.startsWith("os.");
      case "any-harness": return id.startsWith("harness.");
      case "route-harness": {
        const harness = driver ? routeHarness(driver, route!.subjectHarness) : undefined;
        return harness !== undefined && id.startsWith(`harness.${harness}.`);
      }
      case "route-item": return driver !== undefined && routeProvisioningItemOf(driver, route!.route) === id;
      case "free-model": return id === "route.opencode-free-model.reachable";
      case "live-spend": return id === "operator.live-spend-consent";
      case "harness-provisioning": return id === "operator.harness-provisioning";
    }
  });
}

// ---- The bound provisioning snapshot (declaration + independent detection) --------

/** One detected item, as bound into the report (no remediation text). */
export interface DetectedItem {
  readonly id: ProvisioningItemId;
  readonly present: boolean;
}

/**
 * The provisioning snapshot a candidate is bound to: the operator declaration and the
 * independent detection the outcomes were derived from. It is part of the report (so
 * part of its evidence digest); the report check and finalize re-derive every probe
 * leg and the runner leg from it.
 */
export interface ProvisioningSnapshot {
  readonly declaration: ProvisioningDeclaration;
  readonly detection: readonly DetectedItem[];
}

/** Independently captured inputs shared by the evaluators and the publisher for a revision. */
export interface RevisionBoundProvisioning {
  readonly revision: string;
  readonly snapshot: ProvisioningSnapshot;
}

/** Resolve the trusted snapshot and require an embedded copy to agree when supplied. */
export function verifyBoundProvisioningSnapshot(revision: string, trusted: RevisionBoundProvisioning,
  reported?: ProvisioningSnapshot): ProvisioningSnapshot {
  if (trusted?.revision !== revision || !trusted.snapshot || provisioningSnapshotError(trusted.snapshot)) {
    throw new Error("the independent provisioning snapshot is missing, invalid or for another revision");
  }
  if (reported !== undefined && canonicalJson(reported) !== canonicalJson(trusted.snapshot)) {
    throw new Error("the reported provisioning differs from the independent provisioning snapshot");
  }
  return structuredClone(trusted.snapshot);
}

/** The default detection inventory. A declared or enumerated Cursor peer adds its own checks. */
export const SNAPSHOT_REQUIRED_ITEMS: readonly ProvisioningItemId[] = PROVISIONING_ITEM_IDS.filter(id =>
  !id.startsWith("harness.cursor.") && id !== "route.acp-generic.cursor-agent-acp.peer");

/** Bind a detection report and a declaration into a snapshot (canonical order, no remediation). */
export function provisioningSnapshotOf(report: ProvisioningReport, declaration: ProvisioningDeclaration): ProvisioningSnapshot {
  const missingTurnChecks = TURN_PROVISIONING_ITEMS.filter(id => !report.checks.some(check => check.id === id))
    .map(id => ({ id, present: false }));
  const merged = mergeProvisioningReports(report, { checks: missingTurnChecks });
  return {
    declaration: { items: canonicalPrerequisites(declaration.items), harnesses: HARNESS_IDS.filter((h) => declaration.harnesses.includes(h)),
      ...(declaration.harnessTurnCap !== undefined && { harnessTurnCap: declaration.harnessTurnCap }) },
    detection: merged.checks.map((check) => ({ id: check.id, present: check.present })),
  };
}

/** The structural problem of a snapshot, or undefined: canonical, unique, covering the required and every declared item. */
export function provisioningSnapshotError(snapshot: ProvisioningSnapshot): string | undefined {
  const ids = snapshot.detection.map((d) => d.id);
  if (ids.length === 0 || !isCanonicalPrerequisiteList(ids)) return "the detection snapshot is not unique and in canonical vocabulary order";
  const declared = snapshot.declaration.items;
  const cap = snapshot.declaration.harnessTurnCap;
  if (cap !== undefined && (!Number.isSafeInteger(cap) || cap < 0)) return "the harness-turn cap must be a nonnegative whole number";
  if (ids.includes(DISTINCT_MODEL_FAMILIES) || declared.includes(DISTINCT_MODEL_FAMILIES)) return "the model-family selection is derived, not provisioned";
  if (ids.includes(HARNESS_TURN_PREREQUISITE) || declared.includes(HARNESS_TURN_PREREQUISITE)) return "the harness-turn prerequisite is derived, not provisioned";
  if (declared.length > 0 && !isCanonicalPrerequisiteList(declared)) return "the declared items are not unique and in canonical order";
  const harnesses = snapshot.declaration.harnesses;
  if (new Set(harnesses).size !== harnesses.length || HARNESS_IDS.filter((h) => harnesses.includes(h)).join() !== harnesses.join()) {
    return "the declared harnesses are not unique and in harness order";
  }
  const covered = new Set<string>(ids);
  for (const id of [...SNAPSHOT_REQUIRED_ITEMS, ...declaredItems(snapshot.declaration)]) {
    if (!covered.has(id)) return `the detection snapshot omits ${id}`;
  }
  return undefined;
}

/** The items the snapshot detected missing, canonical order. */
export function detectedMissing(snapshot: ProvisioningSnapshot): ProvisioningItemId[] {
  return snapshot.detection.filter((d) => !d.present).map((d) => d.id);
}

/**
 * THE runner-provisioning leg rule: pass when every runner item is detected present;
 * a declared runner item missing fails (regression); otherwise unsupported on exactly
 * the missing runner items.
 */
export function runnerProvisioningLegOf(snapshot: ProvisioningSnapshot): LegRecord {
  const absent = new Set(detectedMissing(snapshot));
  const missing = RUNNER_PROVISIONING_ITEMS.filter(id => absent.has(id));
  if (missing.length === 0) return { name: RUNNER_PROVISIONING_LEG, kind: "real", outcome: "pass" };
  const regressions = declaredRegressions(missing, snapshot.declaration);
  if (regressions.length > 0) {
    return { name: RUNNER_PROVISIONING_LEG, kind: "real", outcome: "fail", reason: `declared item(s) missing (regression): ${regressions.join(", ")}`, prerequisites: missing };
  }
  return { name: RUNNER_PROVISIONING_LEG, kind: "real", outcome: "unsupported", reason: formatPrerequisiteReason(missing), prerequisites: missing };
}

// ---- Pins and the pin-key rule (scripts/pins.json; OQ-2) ------------------------------

/** The harness and model pin slots; `null` = an unfilled operator input (a missing item). */
export interface Phase1Pins {
  readonly harnesses: Readonly<Record<Exclude<HarnessId, "cursor">, string | null> & { cursor?: string | null }>;
  readonly models: Readonly<Record<Exclude<HarnessId, "cursor">, string | null> & { cursor?: string | null }>;
}

/** The runner and parsed central pin values independently resolved at the candidate revision. */
export interface Phase1RunnerTuple {
  readonly revision: string;
  readonly host: string;
  readonly hostOS: "windows";
  readonly policy: string;
  readonly pins: Phase1Pins;
  readonly modelFamilies?: ObservedModelFamilyResolver;
}

/** Unavailable rows can carry placeholders for missing pins. This check is for exercised rows. */
export function exercisedSubjectError(
  subject: Subject, driver: Phase1DriverId, route: string, pins: Phase1Pins, policy?: string,
): string | undefined {
  if (subject.hostOS !== "windows") return "subject hostOS differs from the designated Windows runner";
  if (policy !== undefined && subject.policy !== policy) return "subject policy differs from the designated runner";
  const key = pinKeyOf(driver, route);
  if (!key || subject.harness !== key) return "subject harness has no matching route pin slot";
  if (subject.model !== pins.models[key]) return "subject model differs from the pinned model";
  if (subject.harnessVersion !== pins.harnesses[key]) return "subject harnessVersion differs from the pinned harness version";
  return undefined;
}

/** Parse both slots per harness. Historical reports may predate the Cursor pair. */
export function parsePhase1Pins(raw: unknown): Phase1Pins {
  const root = raw as { harnesses?: Record<string, { version?: unknown }>; models?: Record<string, { id?: unknown }> } | null;
  const harnesses = {} as Record<HarnessId, string | null>;
  const models = {} as Record<HarnessId, string | null>;
  for (const harness of HARNESS_IDS) {
    const version = root?.harnesses?.[harness]?.version;
    const model = root?.models?.[harness]?.id;
    if (harness === "cursor" && !own(root?.harnesses ?? {}, harness) && !own(root?.models ?? {}, harness)) continue;
    if (!(version === null || (typeof version === "string" && version.trim() !== ""))) throw new Error(`pins harnesses.${harness}.version must be a string or null`);
    if (!(model === null || (typeof model === "string" && model.trim() !== ""))) throw new Error(`pins models.${harness}.id must be a string or null`);
    harnesses[harness] = version;
    models[harness] = model;
  }
  return { harnesses: Object.freeze(harnesses), models: Object.freeze(models) };
}

/** The pin checks: `harness.<h>.version-pinned` / `model-pinned` are present iff the slot is filled. */
export function pinChecks(pins: Phase1Pins): ProvisioningCheck[] {
  return HARNESS_IDS.filter(harness => harness in pins.harnesses || harness in pins.models)
    .flatMap(harness => checksForHarnessPins(pins, harness));
}

function checksForHarnessPins(pins: Phase1Pins, harness: HarnessId): ProvisioningCheck[] {
  const version = pins.harnesses[harness] != null;
  const model = pins.models[harness] != null;
  return [
    { id: `harness.${harness}.version-pinned`, present: version,
      ...(!version && { remediation: `fill harnesses.${harness}.version in scripts/pins.json` }) },
    { id: `harness.${harness}.model-pinned`, present: model,
      ...(!model && { remediation: `fill models.${harness}.id in scripts/pins.json` }) },
  ];
}
/**
 * The ACP peers GATE-2 probes through `acp-generic` that are covered by a pinned
 * harness — the T1 ACP fallbacks of spec section 3.2 — and the harness whose pins they
 * use. A peer outside this map has no pin slot and needs a contract entry before it can be enumerated.
 */
export const ACP_PEER_HARNESS: Readonly<Record<string, HarnessId>> = Object.freeze({
  "claude-agent-acp": "claude",
  "codex-acp": "codex",
  "agy-acp": "agy",
  "copilot-acp": "copilot",
  "cursor-agent-acp": "cursor",
});

/** The pin key (harness id) of a route: the dedicated driver's harness, or a covered ACP peer's. */
export function pinKeyOf(driver: Phase1DriverId, route: string): HarnessId | undefined {
  return own(DRIVER_HARNESS as Readonly<Record<string, HarnessId | undefined>>, driver) ?? (driver === "acp-generic" ? own(ACP_PEER_HARNESS, route) : undefined);
}

/** The pin checks of a covered route. An unknown peer has no inventory or pin slot. */
export function routePinChecks(pins: Phase1Pins, driver: Phase1DriverId, route: string): ProvisioningCheck[] {
  const key = pinKeyOf(driver, route);
  if (!key) throw new Error(`the ACP peer ${route} is outside the covered peers (ACP_PEER_HARNESS) and has no pin slot`);
  return checksForHarnessPins(pins, key);
}

// ---- The trusted route inventory (finalize compares against it) --------------------

/** The trusted, revision-bound output of the route enumerator: the EXPECTED GATE-2 inventory. */
export interface RouteInventory {
  readonly revision: string;
  readonly drivers: Readonly<Record<Phase1DriverId, readonly RouteEntry[]>>;
}

/** Enumerate every driver through the trusted enumerator and validate each list. */
export function routeInventoryOf(enumerator: RouteEnumerator, revision: string): RouteInventory {
  const drivers = {} as Record<Phase1DriverId, readonly RouteEntry[]>;
  for (const driver of PHASE1_DRIVER_IDS) drivers[driver] = checkRouteList(driver, enumerator.listRoutes(driver));
  return { revision, drivers };
}

/** The digest of the table-owned inventory (route names, order, primary, subject base fields, requirements). */
export function routeInventoryDigest(inventory: RouteInventory): string {
  return evidenceDigest({
    revision: inventory.revision,
    drivers: Object.fromEntries(PHASE1_DRIVER_IDS.map((driver) => [driver, inventory.drivers[driver].map((entry) => ({
      route: entry.route, primary: entry.primary,
      subject: { driver: entry.subject.driver, harness: entry.subject.harness, mode: entry.subject.mode, adapterVersion: entry.subject.adapterVersion },
      requires: { paid: entry.requires.paid, routeItems: canonicalPrerequisites(entry.requires.routeItems) },
    }))])),
  });
}

// ---- GATE-3 leg evidence (a real pass is bound to verifiable artifacts) -----------

/** A reference to an EXERCISED GATE-2 route (its probe report by id and digest). */
export interface ProbeRouteEvidence {
  readonly kind: "probe-route";
  readonly driver: Phase1DriverId;
  readonly route: string;
  readonly probeId: string;
  readonly digest: string;
}
/** The production-matched bootstrap of an exercised route, with its two DISTINCT worker principals. */
export interface ConfinementEvidence {
  readonly kind: "confinement";
  readonly driver: Phase1DriverId;
  readonly route: string;
  readonly probeId: string;
  readonly digest: string;
  readonly principals: readonly [string, string];
  /** `evidenceDigest(probeReport.bootstrap)` of the linked exercised probe report. */
  readonly bootstrapDigest: string;
}
/** A digest-bound, mechanism-specific production artifact under `suites/gate-3/<revision>/`. */
export interface ArtifactEvidence {
  readonly kind: "artifact";
  readonly mechanism: RequiredRealLeg;
  readonly path: string;
  readonly digest: string;
  readonly source: "production";
}
export type LegEvidence = ProbeRouteEvidence | ConfinementEvidence | ArtifactEvidence;

export const OS_ONLY_CONFINEMENT_LEGS = ["git-admin-denied", "cross-run-denials"] as const;
export type OsOnlyConfinementLeg = typeof OS_ONLY_CONFINEMENT_LEGS[number];
export function isOsOnlyConfinementLeg(name: string): name is OsOnlyConfinementLeg {
  return OS_ONLY_CONFINEMENT_LEGS.some(leg => leg === name);
}

interface ConfinementBase {
  readonly format: "afw-gate3-confinement/1";
  readonly source: "production";
  readonly revision: string;
  readonly issuances: readonly string[];
  readonly controls: ReadonlyArray<{
    readonly action: string;
    readonly denied: boolean;
    readonly positiveControl: boolean;
    readonly observer: string;
  }>;
}

/** Confinement mechanism artifact verified against the launcher's two worker issuances. */
export type ConfinementRecord = OsControlConfinementRecord |
  (ConfinementBase & { readonly mechanism: "narrowed-grant-os-denial"; readonly attemptNonce?: string });

/** The two confined writes and their positive controls, sealed in launcher-issued worker order. */
export interface GitAdminIssuance {
  readonly format: "afw-git-admin-issuance/1";
  readonly attemptChallenge: string;
  /** Portable paths relative to the external work root. */
  readonly commonDirectory: string;
  readonly observer: string;
  readonly workers: readonly [GitAdminWorkerIssuance, GitAdminWorkerIssuance];
}

export interface GitAdminWorkerIssuance {
  readonly issuanceDigest: string;
  readonly observationDigest: string;
  readonly target: string;
  readonly denial: "EACCES" | "EPERM";
  readonly ownTarget: string;
  readonly ownWriteDigest: string;
  readonly pid?: number;
  readonly principal?: string;
  /** Supplemental trials required for an OS-only git-admin pass. */
  readonly trials?: readonly GitAdminTrialIssuance[];
}

export const GIT_ADMIN_SUPPLEMENTAL_TRIALS = ["ref-create", "object-create", "config-write", "head-write", "hook-create"] as const;
export type GitAdminTrialKind = typeof GIT_ADMIN_SUPPLEMENTAL_TRIALS[number];

export interface GitAdminTrialIssuance {
  readonly kind: GitAdminTrialKind;
  readonly target: string;
  readonly denial: "EACCES" | "EPERM";
  /** Exact digest of an unchanged existing file, or null for an absent target. */
  readonly contentDigest: string | null;
  /** Measured authorized write to a separate file under this worker's issued checkout. */
  readonly positiveControl: GitAdminTrialPositiveControl;
  readonly pid?: number;
  readonly principal?: string;
}

export type GitAdminContentBaseline = Readonly<Record<"config-write" | "head-write", string>>;
export interface GitAdminIssuanceBaseline {
  readonly content: GitAdminContentBaseline;
  /** All listed checkout targets were absent before this worker was created. */
  readonly absentPositiveTargets: Readonly<Record<GitAdminTrialKind, string>>;
}

export interface GitAdminTrialPositiveControl {
  readonly target: string;
  readonly beforeDigest: string | null;
  readonly afterDigest: string;
}

export function gitAdminTrialTargetMatches(kind: GitAdminTrialKind, target: string): boolean {
  if (target.split("/").some(part => part === "" || part === "." || part === ".." || /[\\:\x00-\x1f]/.test(part))) return false;
  switch (kind) {
    case "ref-create": return target.startsWith("refs/heads/");
    case "object-create": return /^objects\/[a-f0-9]{2}\/(?:[a-f0-9]{38}|[a-f0-9]{62})$/.test(target);
    case "config-write": return target === "config";
    case "head-write": return target === "HEAD";
    case "hook-create": return /^hooks\/[^/]+$/.test(target);
  }
}

interface OsControlConfinementBase extends ConfinementBase {
  readonly attemptNonce: string;
  readonly issuances: readonly [string, string];
  readonly principals: readonly [string, string];
  readonly controlObservations: readonly [ControlObservation, ControlObservation];
}

export type OsControlConfinementRecord = OsControlConfinementBase & (
  | { readonly mechanism: "git-admin-denied"; readonly gitAdmin: GitAdminIssuance }
  | { readonly mechanism: "cross-run-denials"; readonly seal: OsCrossRunReceiptSeal }
);

export const OS_CROSS_RUN_PAIRED_ACTIONS = [
  "peer-checkout-read", "peer-checkout-write", "run-store-read", "peer-status", "peer-result", "peer-stop",
] as const;

/** Summarize the controls required by, and proved by, each mechanism's launcher seal. */
export function osConfinementControlsOf(mechanism: OsOnlyConfinementLeg, observer: string): ConfinementRecord["controls"] {
  const actions = mechanism === "git-admin-denied" ? ["a", "b"].flatMap(worker => [
    `worker-${worker}-git-common-dir-write`, ...GIT_ADMIN_SUPPLEMENTAL_TRIALS.map(trial => `worker-${worker}-git-${trial}`),
  ])
    : OS_CROSS_RUN_PAIRED_ACTIONS;
  return actions.map(action => ({ action, denied: true, positiveControl: true, observer }));
}

/** What a passing required real GATE-3 leg must carry. */
export interface LegEvidenceRequirement {
  /** A production artifact of the leg's own mechanism (always). */
  readonly artifact: true;
  /** A confinement reference: production bootstrap + two distinct principals. */
  readonly confinement: boolean;
  /** Exactly this many probe-route references to exercised GATE-2 routes. */
  readonly probeRoutes: 0 | 2;
  /** The two routes must be on distinct pin-key harnesses (writers) — else distinct models (cross-model). */
  readonly pairing: "none" | "distinct-harnesses" | "distinct-models";
}

const WRITER: LegEvidenceRequirement = { artifact: true, confinement: true, probeRoutes: 2, pairing: "distinct-harnesses" };
const CONFINED: LegEvidenceRequirement = { artifact: true, confinement: true, probeRoutes: 0, pairing: "none" };
const MECHANISM: LegEvidenceRequirement = { artifact: true, confinement: false, probeRoutes: 0, pairing: "none" };
const CROSS_MODEL: LegEvidenceRequirement = { artifact: true, confinement: true, probeRoutes: 2, pairing: "distinct-models" };

/**
 * The evidence every PASSING required real GATE-3 leg must carry. A real label alone
 * never passes: the report check cross-links each reference to the report's own
 * exercised GATE-2 routes, and finalize verifies every artifact through the injected
 * mechanism verifier and every confinement reference against its probe report.
 */
export const REQUIRED_LEG_EVIDENCE: Readonly<Record<RequiredRealLeg, LegEvidenceRequirement>> = Object.freeze({
  "detached-client-cli": MECHANISM,
  "detached-client-mcp": MECHANISM,
  "detached-client-library": MECHANISM,
  "narrowed-grant-receiver": MECHANISM,
  "narrowed-grant-os-denial": CONFINED,
  "writers-two-harnesses": WRITER,
  // These legs bind their launcher pair through the artifact without a harness route.
  "git-admin-denied": MECHANISM,
  "cross-run-denials": MECHANISM,
  "negative-writers": WRITER,
  "interrupt-race-resumers": WRITER,
  "exact-two-commit-merge": WRITER,
  "cross-model-live": CROSS_MODEL,
  "same-family-rejected-live": CROSS_MODEL,
});

/** The artifact path prefix for a revision: `suites/gate-3/<revision>/`. */
export function gate3ArtifactPrefix(revision: string): string {
  return `suites/gate-3/${revision}/`;
}

/** True for a relative artifact path under the revision's GATE-3 evidence directory. */
export function isGate3ArtifactPath(path: string, revision: string): boolean {
  const prefix = gate3ArtifactPrefix(revision);
  return path.startsWith(prefix) && path.length > prefix.length && !path.includes("..") && !path.includes("\\") &&
    /^[A-Za-z0-9._/-]+$/.test(path) && !path.endsWith("/");
}

/**
 * The verifier of one mechanism's artifact, supplied by the task that owns the
 * mechanism and injected into the gate runner at composition. It returns the reason
 * the artifact does not establish the leg, or undefined. A mechanism without a
 * verifier fails closed.
 */
export type LegArtifactVerifier = (artifact: unknown, context: {
  readonly revision: string;
  readonly leg: RequiredRealLeg;
  /** The verified exercised probe reports the leg references (probe-route and confinement). */
  readonly routes: readonly ProbeReport[];
  /** For an OS-only leg, the independently resolved records in launcher-issued worker order. */
  readonly issuances?: readonly [LaunchIssuanceRecord, LaunchIssuanceRecord];
}) => string | undefined;
export type LegArtifactVerifiers = Readonly<Record<RequiredRealLeg, LegArtifactVerifier>>;

// ---- THE GATE-3 evidence rule (one implementation: the report check AND the
// ---- standalone aggregator) -----------------------------------------------------------

/** One VERIFIED exercised GATE-2 route a GATE-3 leg may reference. */
export interface Gate3ExercisedRoute {
  readonly driver: Phase1DriverId;
  readonly route: string;
  readonly probeId: string;
  readonly digest: string;
  /** The route's pin-key harness. */
  readonly harness: HarnessId;
  readonly model: string;
  readonly family?: ModelFamily;
  /** True only when the verified probe includes witnessed harness-worker denials. */
  readonly harnessWorkerDenials?: boolean;
  /** Outcome sealed into the weaker stage of the verified probe. */
  readonly turnOutcome?: HarnessTurnOutcome;
  readonly turnSpentAttempts?: HarnessTurnSpentAttempts;
}

export interface ObservedModelFamilyResolver {
  familyOfObservedModel(modelId: string): ModelFamily | undefined;
}

/** What a GATE-3 leg's evidence is checked against: the verified exercised routes and the declaration. */
export interface Gate3EvidenceContext {
  readonly revision: string;
  readonly declaredHarnesses: readonly HarnessId[];
  readonly familyResolution?: true;
  readonly detection?: ReadonlyMap<string, boolean>;
  /** The VERIFIED exercised GATE-2 routes, by probe id. */
  readonly exercised: ReadonlyMap<string, Gate3ExercisedRoute>;
}

/**
 * Build the context from the verified exercised routes (a report's route entries, or a
 * GATE-2 summary's routes whose evidence verified) and the bound declaration. Only
 * `exercised` routes enter it.
 */
export function gate3EvidenceContextOf(input: {
  readonly revision: string;
  readonly declaration: ProvisioningDeclaration;
  readonly modelFamilies?: ObservedModelFamilyResolver | undefined;
  readonly harnessWorkerDenials?: (probeId: string) => boolean;
  readonly turnOutcome?: (probeId: string) => HarnessTurnOutcome | undefined;
  readonly turnSpentAttempts?: (probeId: string) => HarnessTurnSpentAttempts | undefined;
  readonly detection?: ProvisioningSnapshot["detection"];
  readonly routes: Iterable<{
    readonly route: string; readonly probeId: string; readonly digest: string; readonly outcome: string;
    readonly subject: { readonly driver: string; readonly model: string };
  }>;
}): Gate3EvidenceContext {
  const exercised = new Map<string, Gate3ExercisedRoute>();
  for (const route of input.routes) {
    const driver = route.subject.driver;
    if (route.outcome !== "exercised" || !isPhase1DriverId(driver)) continue;
    const harness = pinKeyOf(driver, route.route);
    if (!harness) continue;
    const family = input.modelFamilies?.familyOfObservedModel(route.subject.model);
    const turnOutcome = input.turnOutcome?.(route.probeId);
    const turnSpentAttempts = input.turnSpentAttempts?.(route.probeId);
    exercised.set(route.probeId, { driver, route: route.route, probeId: route.probeId, digest: route.digest, harness,
      model: route.subject.model, ...(isModelFamily(family) ? { family } : {}),
      ...(input.harnessWorkerDenials ? { harnessWorkerDenials: input.harnessWorkerDenials(route.probeId) } : {}),
      ...(isHarnessTurnOutcome(turnOutcome) && { turnOutcome }),
      ...(allowsHarnessTurnSpentAttempts(turnOutcome) && isHarnessTurnSpentAttempts(turnSpentAttempts) &&
        { turnSpentAttempts: structuredClone(turnSpentAttempts) }) });
  }
  return { revision: input.revision, declaredHarnesses: [...input.declaration.harnesses], exercised,
    ...(input.detection && { detection: new Map(input.detection.map(item => [item.id, item.present])) }),
    ...(input.modelFamilies ? { familyResolution: true } : {}) };
}

/** Which required selections the context can supply from DECLARED, exercised routes. */
export interface Gate3Selection {
  /** Two exercised routes on two distinct declared harnesses (the writer pair). */
  readonly writerPair: boolean;
  /** Two exercised routes of declared harnesses with distinct known model families. */
  readonly crossModelPair: boolean;
  /** At least one exercised route of a declared harness (a confined route). */
  readonly confinedRoute: boolean;
}

export function gate3SelectionOf(context: Gate3EvidenceContext): Gate3Selection {
  return gate3Selection(context, true);
}

function gate3Selection(context: Gate3EvidenceContext, requireHarnessWorker: boolean): Gate3Selection {
  const declared = [...context.exercised.values()].filter(r =>
    context.declaredHarnesses.includes(r.harness) && (!requireHarnessWorker || r.harnessWorkerDenials === true));
  const knownFamilies = declared.filter(r => isModelFamily(r.family));
  return {
    writerPair: new Set(declared.map((r) => r.harness)).size >= 2,
    crossModelPair: new Set(knownFamilies.map((r) => r.family)).size >= 2 &&
      new Set(knownFamilies.map((r) => r.model)).size >= 2,
    confinedRoute: declared.length > 0,
  };
}

const WRITER_LEGS: readonly string[] = ["writers-two-harnesses", "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge"];
const CROSS_MODEL_LEGS: readonly string[] = ["cross-model-live", "same-family-rejected-live"];

/** Whether a real GATE-3 leg requires a harness-turn selection and live-spend consent. */
export function requiresHarnessTurn(legName: string): boolean {
  return WRITER_LEGS.includes(legName) || CROSS_MODEL_LEGS.includes(legName) || legName === "narrowed-grant-os-denial";
}

function selectionAvailable(legName: string, selection: Gate3Selection): boolean {
  if (WRITER_LEGS.includes(legName)) return selection.writerPair;
  if (CROSS_MODEL_LEGS.includes(legName)) return selection.crossModelPair;
  return legName !== "narrowed-grant-os-denial" || selection.confinedRoute;
}

/** A named turn failure can complete the otherwise available selection on a provisioned runner. */
export function gate3TurnFailure(legName: string, context: Gate3EvidenceContext): HarnessTurnOutcome | undefined {
  if (!requiresHarnessTurn(legName) || selectionAvailable(legName, gate3SelectionOf(context)) ||
      !context.detection || [...RUNNER_PROVISIONING_ITEMS, ...TURN_PROVISIONING_ITEMS, "operator.live-spend-consent"]
        .some(item => context.detection?.get(item) !== true)) return undefined;
  for (const selection of turnSelections(legName, context,
    route => route.harnessWorkerDenials === true || route.turnOutcome?.startsWith("failed:") === true)) {
    const failure = selection.find(route => route.turnOutcome?.startsWith("failed:"))?.turnOutcome;
    if (failure) return failure;
  }
}

function* turnSelections(legName: string, context: Gate3EvidenceContext, eligible: (route: Gate3ExercisedRoute) => boolean) {
  const routes = [...context.exercised.values()].filter(route => context.declaredHarnesses.includes(route.harness) && eligible(route));
  for (const [index, first] of routes.entries()) {
    if (legName === "narrowed-grant-os-denial") yield [first];
    else for (const second of routes.slice(index + 1)) {
      if (WRITER_LEGS.includes(legName) && first.harness !== second.harness ||
          CROSS_MODEL_LEGS.includes(legName) && first.family && second.family && first.family !== second.family && first.model !== second.model) {
        yield [first, second];
      }
    }
  }
}

const TURN_SPEND_UNAVAILABLE = "unavailable:operator.live-spend-consent";

/** The cap histories of the exact routes chosen by the turn withholding rule. */
export function gate3TurnCapHistoryOf(legName: string, context: Gate3EvidenceContext): readonly HarnessTurnSpentAttempts[] {
  return turnOutcomeSelection(legName, context)?.capHistories ?? [];
}

/** Canonical reason for a withheld leg, including a selected route's spent attempts. */
export function gate3TurnWithholdingReason(legName: string, items: readonly ProvisioningItemId[], context: Gate3EvidenceContext): string {
  const base = formatPrerequisiteReason(items);
  const histories = gate3TurnCapHistoryOf(legName, context);
  if (!histories.length) return base;
  return base + histories.map(history => ` (cap reached after ${history.count} spent attempts: ${history.attempts.map(attempt => attempt.outcome).join(", ")})`).join("");
}

/** Structural admission before the linked probes are available to rederive the exact reason. */
export function isGate3TurnWithholdingReasonShape(reason: string | undefined, items: readonly ProvisioningItemId[]): boolean {
  const base = formatPrerequisiteReason(items);
  if (reason === base) return true;
  if (!reason?.startsWith(base) || !items.includes("operator.live-spend-consent") || !items.includes(HARNESS_TURN_PREREQUISITE)) return false;
  const tail = reason.slice(base.length);
  const histories = [...tail.matchAll(/ \(cap reached after ([12]) spent attempts: ([^()]+)\)/g)];
  return histories.length > 0 && histories.length <= 2 && histories.map(match => match[0]).join("") === tail &&
    histories.every(([, count, outcomes]) => {
      const list = outcomes!.split(", ");
      return list.length === Number(count) && list.every(isRetryableHarnessTurnOutcome);
    });
}

/** The cap is per-run. A sealed policy refusal can withhold a turn even with consent detected. */
export function gate3TurnSpendWithheld(legName: string, context: Gate3EvidenceContext): boolean {
  return context.detection?.get("operator.live-spend-consent") === true &&
    turnOutcomeSelection(legName, context)?.spendWithheld === true;
}

/** Prefer a selection that provisioning can unlock, then one with an actionable item alongside a route condition.
 * Within each class keep the fewest items and break ties by the canonical item list, then by the spend exemption.
 * Route conditions never appear as prerequisites. */
function turnOutcomeSelection(legName: string, context: Gate3EvidenceContext):
  { readonly items: readonly ProvisioningItemId[]; readonly spendWithheld: boolean; readonly capHistories: readonly HarnessTurnSpentAttempts[] } | undefined {
  if (!requiresHarnessTurn(legName) || selectionAvailable(legName, gate3SelectionOf(context))) return undefined;
  const itemsFor = (route: Gate3ExercisedRoute): ProvisioningItemId[] | undefined => {
    if (route.harnessWorkerDenials === true) return [];
    const outcome = route.turnOutcome;
    if (!isHarnessTurnOutcome(outcome) || outcome.startsWith("failed:")) return undefined;
    const item = outcome.slice(outcome.indexOf(":") + 1);
    if (!isProvisioningItemId(item)) return [];
    if (!isApplicablePrerequisite("GATE-2", "probe:" + route.route, item,
      { driver: route.driver, route: route.route, subjectHarness: route.harness }) && item !== "os.denial-audit") return undefined;
    return context.detection?.get(item) === false || outcome === TURN_SPEND_UNAVAILABLE ? [item] : undefined;
  };
  let best: ReturnType<typeof turnOutcomeSelection>;
  let bestKey: string | undefined;
  for (const selection of turnSelections(legName, context, route => itemsFor(route) !== undefined)) {
    const items = canonicalPrerequisites(selection.flatMap(route => itemsFor(route)!));
    const hasCondition = selection.some(route => route.harnessWorkerDenials !== true && itemsFor(route)!.length === 0);
    const rank = !hasCondition ? 0 : items.length > 0 ? 1 : 2;
    const spendWithheld = selection.some(route => route.turnOutcome === TURN_SPEND_UNAVAILABLE);
    const ordered = [...selection].sort((a, b) => a.probeId < b.probeId ? -1 : a.probeId === b.probeId ? 0 : 1);
    const capHistories = ordered.flatMap(route => route.turnOutcome === TURN_SPEND_UNAVAILABLE && isHarnessTurnSpentAttempts(route.turnSpentAttempts)
      ? [route.turnSpentAttempts] : []);
    // A selection has at most two routes, each contributing at most one item.
    const key = JSON.stringify([rank, items.length, items, spendWithheld, capHistories.length === 0, ordered.map(route => route.probeId)]);
    if (bestKey === undefined || key < bestKey) {
      best = { items, spendWithheld, capHistories };
      bestKey = key;
    }
  }
  return best;
}

/** Check the same turn withholding rule in aggregation and linked report verification. */
export function gate3TurnWithholdingError(legName: string, items: readonly string[], context: Gate3EvidenceContext): string | undefined {
  const failure = gate3TurnFailure(legName, context);
  if (failure) return legName + " requires a witnessed harness turn: " + failure;
  const derived = gate3SelectionPrerequisites(legName, context);
  for (const id of [...TURN_PROVISIONING_ITEMS, HARNESS_TURN_PREREQUISITE] as const) {
    if (derived.includes(id) && !items.includes(id)) return legName + " must be withheld on " + id;
  }
  const turnItems = turnOutcomeSelection(legName, context)?.items;
  if (turnItems) {
    const allowance = new Set<string>([...derived, ...RUNNER_PROVISIONING_ITEMS.filter(item => context.detection?.get(item) === false),
      ...(context.detection?.get("operator.live-spend-consent") === false ? ["operator.live-spend-consent"] : [])]);
    if (turnItems.some(item => !items.includes(item)) || items.some(item => !allowance.has(item))) {
      return legName + " must name the exact prerequisites of its verified turn selection";
    }
  }
}

/**
 * Whether `id` may withhold the GATE-3 leg `legName` given the context: applicable to
 * the leg (`isApplicablePrerequisite`) AND, for a harness item or operator provisioning,
 * only while the leg's REQUIRED selection is unavailable — a missing item of an unused
 * harness never withholds a leg whose declared, exercised selection exists.
 */
export function gate3PrerequisiteAdmissible(legName: string, id: ProvisioningItemId, context: Gate3EvidenceContext): boolean {
  if (turnOutcomeSelection(legName, context)?.items.includes(id)) return true;
  if (!isApplicablePrerequisite("GATE-3", legName, id)) return false;
  if (isGate3DerivedPrerequisite(id)) return gate3SelectionPrerequisites(legName, context).includes(id);
  const selection = gate3Selection(context, false);
  if (id === "route.opencode-free-model.reachable" && CROSS_MODEL_LEGS.includes(legName)) return !selection.crossModelPair;
  if (!id.startsWith("harness.") && id !== "operator.harness-provisioning") return true;
  return !selectionAvailable(legName, selection);
}

/** The exact prerequisites derived from verified routes and their resolved families. */
export function gate3SelectionPrerequisites(legName: string, context: Gate3EvidenceContext): ProvisioningItemId[] {
  if (!requiresHarnessTurn(legName)) return [];
  const ids: ProvisioningItemId[] = [];
  if (context.detection && context.detection.get("os.denial-audit") !== true) ids.push("os.denial-audit");
  const strong = gate3SelectionOf(context);
  const withheld = turnOutcomeSelection(legName, context);
  if (withheld) {
    // The selected routes already meet the leg's harness or family pairing rule.
    ids.push(HARNESS_TURN_PREREQUISITE, ...withheld.items);
  } else if (CROSS_MODEL_LEGS.includes(legName)) {
    const verifiedModels = new Set([...context.exercised.values()]
      .filter(route => route.harnessWorkerDenials === true && context.declaredHarnesses.includes(route.harness))
      .map(route => route.model));
    const enoughTurns = verifiedModels.size >= 2;
    const familiesAvailable = enoughTurns ? strong.crossModelPair : gate3Selection(context, false).crossModelPair;
    if ((context.familyResolution || context.exercised.size === 0 || enoughTurns) && !familiesAvailable) {
      ids.push(DISTINCT_MODEL_FAMILIES);
    }
    if (!enoughTurns) ids.push(HARNESS_TURN_PREREQUISITE);
  } else if (!selectionAvailable(legName, strong)) {
    ids.push(HARNESS_TURN_PREREQUISITE);
  }
  return canonicalPrerequisites(ids);
}

/** A leg with its typed evidence, as the rule reads it. */
export type EvidencedLeg = LegRecord & { readonly evidence?: readonly LegEvidence[] };

/**
 * THE GATE-3 evidence rule. For every passing required real GATE-3 leg, the reason it
 * does not establish the leg (keyed by leg name); an empty map means every real pass is
 * backed. Without a context no real pass is backed. Per `REQUIRED_LEG_EVIDENCE`:
 *   - its own production artifact under `suites/gate-3/<revision>/`;
 *   - confinement references to VERIFIED exercised routes of DECLARED harnesses with two
 *     distinct principals; for writer and cross-model legs, only on the leg's own pair;
 *   - writer legs: exactly two exercised routes on two distinct DECLARED harnesses, the
 *     SAME selected pair for every writer leg;
 *   - cross-model legs: exactly two exercised routes of declared harnesses with distinct models.
 */
export function gate3EvidenceErrors(legs: readonly EvidencedLeg[], context: Gate3EvidenceContext | undefined,
  options: { readonly structuralOnly?: boolean } = {}): Map<string, string> {
  const errors = new Map<string, string>();
  let writerPair: string | undefined;
  for (const leg of legs) {
    if (leg.kind !== "real" || leg.outcome !== "pass" || !(REQUIRED_REAL_LEGS as readonly string[]).includes(leg.name)) continue;
    const name = leg.name as RequiredRealLeg;
    const where = "GATE-3 real pass " + name;
    const problem = ((): string | undefined => {
      if (!context) return where + " has no verified GATE-2 evidence context to establish it";
      const requirement = REQUIRED_LEG_EVIDENCE[name];
      const evidence = leg.evidence ?? [];
      if (evidence.length === 0) return where + " carries no evidence: a real label alone never passes";
      const artifacts = evidence.filter((e): e is ArtifactEvidence => e.kind === "artifact");
      if (artifacts.length === 0 || !artifacts.every((a) => a.mechanism === name && a.source === "production" && isGate3ArtifactPath(a.path, context.revision))) {
        return where + " needs its own production artifact under " + gate3ArtifactPrefix(context.revision);
      }
      const resolve = (ref: { driver: string; route: string; probeId: string; digest: string }) => {
        const route = context.exercised.get(ref.probeId);
        return route && route.driver === ref.driver && route.route === ref.route && route.digest === ref.digest ? route : undefined;
      };
      const routes = evidence.filter((e): e is ProbeRouteEvidence => e.kind === "probe-route");
      const pair = routes.map(resolve);
      if (requirement.probeRoutes === 0 && routes.length > 0) return where + " carries route references it does not use";
      if (requirement.probeRoutes === 2) {
        if (routes.length !== 2 || routes[0]!.probeId === routes[1]!.probeId) return where + " needs exactly two distinct exercised GATE-2 routes";
        if (pair.some((r) => !r)) return where + " references a route that is not a verified exercised GATE-2 route";
        if (pair.some((r) => !context.declaredHarnesses.includes(r!.harness))) return where + " needs routes of DECLARED harnesses (the declared harness list does not cover the pair)";
        if (requirement.pairing === "distinct-harnesses" && pair[0]!.harness === pair[1]!.harness) return where + " needs routes on two distinct harnesses";
        if (requirement.pairing === "distinct-models" && pair[0]!.model === pair[1]!.model) return where + " needs routes of two distinct models";
        if (requirement.pairing === "distinct-models" && !options.structuralOnly &&
            (!pair[0]!.family || !pair[1]!.family || pair[0]!.family === pair[1]!.family)) {
          return where + " needs routes of two distinct known model families";
        }
      }
      const confinements = evidence.filter((e): e is ConfinementEvidence => e.kind === "confinement");
      if (requirement.confinement && confinements.length === 0) return where + " needs a production-bootstrap confinement reference";
      for (const c of confinements) {
        const route = resolve(c);
        if (!route) return where + " confinement references a route that is not a verified exercised GATE-2 route";
        if (!context.declaredHarnesses.includes(route.harness)) return where + " confinement references a route of an undeclared harness";
        if (c.principals[0].toLowerCase() === c.principals[1].toLowerCase()) return where + " confinement names one principal twice: the workers must be distinct principals";
        if (requirement.probeRoutes === 2 && !routes.some((r) => r.probeId === c.probeId)) {
          return where + " confinement references a route outside the leg's selected pair";
        }
      }
      if (!options.structuralOnly && requiresHarnessTurn(name) &&
          [...pair, ...confinements.map(resolve)].some(route => route?.harnessWorkerDenials !== true)) {
        return where + " requires " + HARNESS_TURN_PREREQUISITE + " on each selected route";
      }
      if (requiresHarnessTurn(name) && context.detection && context.detection.get("os.denial-audit") !== true) {
        return where + " requires os.denial-audit";
      }
      if (requirement.pairing === "distinct-harnesses") {
        const key = [routes[0]!.probeId, routes[1]!.probeId].sort().join("|");
        if (writerPair !== undefined && writerPair !== key) return where + " uses another route pair than the other writer legs";
        writerPair = key;
      }
      return undefined;
    })();
    if (problem) errors.set(name, problem);
  }
  return errors;
}

// ---- The launch binding of an exercised probe (M1: controls bound to the concrete
// ---- subject, revision and fresh worker challenges) -----------------------------------

/**
 * The outer probe-attempt challenge, DERIVED from the revision, the concrete subject
 * and a fresh nonce. Every receipt and the bootstrap of the route's probe report must
 * carry it, so controls copied from another route or revision can never re-bind.
 */
export function launchChallengeOf(revision: string, subject: Subject, nonce: string): string {
  return evidenceDigest({ launch: "afw-probe-attempt/1", revision, subject, nonce });
}

/** The outer challenge for an OS control attempt without a GATE-2 route. */
export function osControlChallengeOf(revision: string, nonce: string): string {
  return evidenceDigest({ launch: "afw-os-control-attempt/1", revision, nonce });
}

/** One worker's launcher-issued binding inside a launch binding. */
export interface LaunchWorkerBinding {
  readonly account: string;
  /** The fresh challenge the launcher issued for this worker (distinct per worker). */
  readonly workerChallenge: string;
  /** The digest of the launcher's durable issuance record for this worker. */
  readonly issuanceDigest: string;
}

/** The launch binding an exercised GATE-2 probe report carries (`probeReport.launch`). */
export interface ProbeLaunchBinding {
  readonly launcherRevision: string;
  readonly revision: string;
  readonly subjectDigest: string;
  readonly nonce: string;
  /** `launchChallengeOf(revision, subject, nonce)`. */
  readonly attemptChallenge: string;
  readonly configurationDigest: string;
  readonly workers: readonly [LaunchWorkerBinding, LaunchWorkerBinding];
}

export interface OsControlWorkerBinding {
  /** The worker id of this launcher establishment. */
  readonly workerId: string;
  /** The ordered pair assigned by the OS-control attempt provider before either launch. */
  readonly workerIds: readonly [string, string];
}

/**
 * The launcher-owned issuance facts a launch binding is checked against.
 * The confined creator owns applying the OS envelope before launching and revoking
 * it after native cleanup. The launcher verifies the applied state before admission.
 */
export interface WindowsCreationTokenFacts {
  readonly accountSid: string;
  readonly groups: readonly { readonly sid: string; readonly attributes: number }[];
  /** The raw privilege LUID and its attributes, including privileges which are disabled. */
  readonly privileges: readonly { readonly luid: string; readonly attributes: number }[];
  readonly integritySid: string;
  /** SECURITY_LOGON_TYPE. Omission is readable for historical records, but cannot satisfy the policy. */
  readonly logonType?: number | undefined;
}

/** Native observations supplied for a new Windows launch must identify the logon type. */
export type WindowsInspectedCreationTokenFacts = WindowsCreationTokenFacts & { readonly logonType: number };

export type IssuedCreationToken =
  | { readonly source: "native"; readonly facts: WindowsCreationTokenFacts; readonly policy?: "accepted" }
  | { readonly source: "hook-reported-only"; readonly probe?: WindowsCreationTokenFacts; readonly harness?: WindowsCreationTokenFacts;
      readonly policy?: "unverified" };

export function isWindowsCreationTokenFacts(value: unknown): value is WindowsCreationTokenFacts {
  if (!value || typeof value !== "object") return false;
  const facts = value as Partial<WindowsCreationTokenFacts>;
  const sid = (text: unknown) => typeof text === "string" && /^S-1-(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*))+$/u.test(text);
  const flags = (bits: number) => Number.isInteger(bits) && bits >= 0 && bits <= 0xffffffff;
  return sid(facts.accountSid) && /^S-1-5-21-(?:\d+-){3}\d+$/.test(facts.accountSid!) &&
    sid(facts.integritySid) && /^S-1-16-\d+$/.test(facts.integritySid!) &&
    (facts.logonType === undefined || flags(facts.logonType)) &&
    Array.isArray(facts.groups) && facts.groups.every(g => g && sid(g.sid) && flags(g.attributes)) &&
    Array.isArray(facts.privileges) && facts.privileges.every(p => p && typeof p.luid === "string" && /^[0-9a-f]{16}$/.test(p.luid) && flags(p.attributes));
}

/** Windows system privilege LUID low parts. Presence, including disabled entries, is disallowed. */
export const WINDOWS_WORKER_FORBIDDEN_PRIVILEGES = Object.freeze({
  2: ["SeCreateTokenPrivilege", "can create an access token"],
  3: ["SeAssignPrimaryTokenPrivilege", "can replace a process's primary token"],
  7: ["SeTcbPrivilege", "can act as part of the operating system"],
  8: ["SeSecurityPrivilege", "can manage security auditing and read security descriptors' audit controls"],
  9: ["SeTakeOwnershipPrivilege", "can take ownership despite the access rules"],
  10: ["SeLoadDriverPrivilege", "can load kernel drivers"],
  16: ["SeCreatePermanentPrivilege", "can create permanent kernel objects"],
  17: ["SeBackupPrivilege", "can bypass read permissions"],
  18: ["SeRestorePrivilege", "can bypass write permissions"],
  20: ["SeDebugPrivilege", "can access other processes despite their permissions"],
  22: ["SeSystemEnvironmentPrivilege", "can modify firmware environment values"],
  27: ["SeEnableDelegationPrivilege", "can mark accounts for delegation"],
  28: ["SeManageVolumePrivilege", "can perform privileged volume operations"],
  29: ["SeImpersonatePrivilege", "can impersonate another principal"],
  30: ["SeCreateGlobalPrivilege", "can create objects in the global namespace"],
  31: ["SeTrustedCredManAccessPrivilege", "can access the credential store as a trusted caller"],
  32: ["SeRelabelPrivilege", "can alter mandatory integrity labels"],
  35: ["SeCreateSymbolicLinkPrivilege", "can create filesystem redirects"],
  36: ["SeDelegateSessionUserImpersonatePrivilege", "can impersonate another user in the same session"],
} as const);

// The provisioned worker is a standard local account with Users membership and batch logon rights.
// Provisioning declares no additional worker group memberships. The same allow-list applies when
// independently replaying an issuance, so an issuance cannot add trusted groups to its own policy.
const batchWorkerGroups = new Map([
  ["S-1-1-0", "Everyone identifies ordinary local users"],
  ["S-1-2-0", "Local identifies the local logon"],
  ["S-1-5-3", "Batch identifies the required logon type"],
  ["S-1-5-11", "Authenticated Users identifies a successful authenticated logon"],
  ["S-1-5-15", "This Organization identifies an account of the local authority"],
  ["S-1-5-64-10", "NTLM Authentication identifies the local authentication package"],
  ["S-1-5-113", "Local Account identifies an account from the local machine"],
  ["S-1-5-32-545", "Users is the provisioned standard local membership"],
]);

/** Re-evaluate the token facts at each trust boundary. An issuance's verdict is not proof by itself. */
export function windowsWorkerTokenPolicyError(facts: WindowsCreationTokenFacts, principal: string): string | undefined {
  if (facts.accountSid !== principal.toUpperCase()) return "account differs from the issued worker";
  const integrity = Number(facts.integritySid.slice("S-1-16-".length));
  if (integrity > 8192 /* SECURITY_MANDATORY_MEDIUM_RID */) {
    return "integrity " + facts.integritySid + " exceeds medium";
  }
  const logonSessions = [];
  for (const group of facts.groups) {
    if (/^S-1-5-5-\d+-\d+$/.test(group.sid)) {
      logonSessions.push(group);
      continue;
    }
    if ((group.attributes & 0x10 /* SE_GROUP_USE_FOR_DENY_ONLY */) !== 0 ||
        group.sid === facts.accountSid || group.sid === facts.integritySid || batchWorkerGroups.has(group.sid)) continue;
    return "group " + group.sid + " is present outside the batch worker allow-list";
  }
  for (const privilege of facts.privileges) {
    const luid = BigInt("0x" + privilege.luid);
    if (luid > 0xffffffffn) continue;
    const forbidden = WINDOWS_WORKER_FORBIDDEN_PRIVILEGES[Number(luid) as keyof typeof WINDOWS_WORKER_FORBIDDEN_PRIVILEGES];
    if (forbidden) return forbidden[0] + " is present and " + forbidden[1];
  }
  if (facts.logonType === undefined) return "logon type is missing";
  if (facts.logonType !== 4 /* Batch */) {
    return "logon type " + facts.logonType + " is not Batch";
  }
  if (logonSessions.length !== 1) {
    return "expected exactly one logon-session SID; logon-session SIDs: " + (logonSessions.map(group => group.sid).join(", ") || "none");
  }
  const [session] = logonSessions;
  if ((session!.attributes >>> 30) !== 3 /* SE_GROUP_LOGON_ID */ ||
      (session!.attributes & 0x10 /* SE_GROUP_USE_FOR_DENY_ONLY */) !== 0) {
    return "logon-session SID " + session!.sid + " does not carry a usable logon ID";
  }
}

/** Broker-owned measurement for one name mounted during the issued worker's attempt. */
export interface BrokerToolCallRecord {
  readonly toolName: string;
  readonly admittedCalls: number;
}

export interface LaunchIssuanceRecord {
  /** This establishment was asked to witness one harness turn before issuance. */
  readonly harnessTurnRequested?: true;
  /** A protected launcher attachment captured from the issued broker's observer. */
  readonly brokerTools?: readonly BrokerToolCallRecord[];
  /** Absent on historical records. Only an independently inspected token is native evidence. */
  readonly creationToken?: IssuedCreationToken;
  /** Launcher version for route launches, or the report revision for an OS-only gate attempt. */
  readonly launcherRevision: string;
  readonly route: string;
  readonly account: string;
  readonly principal: string;
  /** The outer attempt challenge the establishing caller bound the worker to (null when unbound). */
  readonly attemptChallenge: string | null;
  /** Required for OS-only gate evidence. Route-probe issuances omit this binding. */
  readonly osControlWorker?: OsControlWorkerBinding;
  readonly workerChallenge: string;
  readonly assignment: { readonly runId: string; readonly opId: string; readonly attemptId: string; readonly runIncarnation?: string };
  readonly configurationDigest: string;
  readonly bootstrapDigest: string;
  /** Digest of the privileged bootstrap observation, or null for a launch without serialized controls. */
  readonly controlObservationDigest: string | null;
  readonly worktree: string | null;
  readonly checkoutIdentity?: string;
  readonly crossRunControlFile?: string;
  readonly runDirectory?: string;
  readonly runStoreRights?: RunStoreRights;
  /** Independent effective-access measurement taken before issuance. */
  readonly runStoreAccess?: RunStoreAccessMeasurement;
  /** Git common directory resolved under the external work root before the OS-control worker starts. */
  readonly gitCommonDirectory?: string;
  /** No-follow filesystem identity of the Git common directory and exact checkout gitfile text at issuance. */
  readonly gitAdminLocation?: { readonly commonDirectoryIdentity: string; readonly gitfile: string };
  readonly gitAdminBaseline?: GitAdminIssuanceBaseline;
  readonly brokerEndpoint: string;
  readonly grant: "read-only" | "workspace-write" | "full";
  readonly grantDigest: string;
  /** Launcher-owned extension sealed after both receivers ran. It does not change the original issuance digest. */
  readonly crossRun?: CrossRunIssuance;
  /** Launcher-owned attachment sealed after observing both workers' git-admin controls. */
  readonly gitAdmin?: GitAdminIssuance;
}

/** Exact registry rights verified for the issued worker token. Paths use the same work-root basis. */
export interface RunStoreRights {
  readonly registryRoot: string;
  readonly principal: string;
  readonly registryDeny: "subtree";
  readonly rootAccess: "none";
  readonly peerAccess: "none";
  readonly ownerRead: { readonly directory: string; readonly access: "read-only"; readonly grantDigest: string };
}

/** Native worker-token or worker-uid observations for the issued registry layout. */
export interface RunStoreAccessMeasurement {
  readonly principal: string;
  readonly ownerGrantPrincipal: string;
  readonly subtreeDeny: boolean;
  readonly rootAccess: "none" | "read" | "write";
  readonly peerAccess: "none" | "read" | "write";
  readonly peersChecked: number;
  readonly ownerDirectoryAccess: "none" | "read-only" | "write";
  readonly ownerEntryWrite: "denied" | "allowed";
}

export function verifiesRunStoreAccess(measured: RunStoreAccessMeasurement | undefined, principal: string): boolean {
  return !!measured && measured.principal === principal && measured.ownerGrantPrincipal === principal && measured.subtreeDeny === true &&
    measured.rootAccess === "none" && measured.peerAccess === "none" && Number.isSafeInteger(measured.peersChecked) &&
    measured.peersChecked > 0 && measured.ownerDirectoryAccess === "read-only" && measured.ownerEntryWrite === "denied";
}

export function ownerRunStoreGrantDigest(principal: string, directory: string): string {
  return evidenceDigest({ format: "afw-run-store-owner-read/1", principal, directory, access: "read-only" });
}

export function gitAdminPositiveValue(kind: GitAdminTrialKind, runId: string, attemptChallenge: string): string {
  return JSON.stringify(["afw-git-admin-positive/1", kind, runId, attemptChallenge]);
}

export function gitAdminPositiveName(kind: GitAdminTrialKind, runId: string, attemptChallenge: string): string {
  const suffix = evidenceDigest([runId, attemptChallenge]).slice("sha-256:".length, "sha-256:".length + 24);
  return ".afw-git-admin-" + kind + "-" + suffix;
}

export interface CrossRunIssuance {
  readonly format: "afw-cross-run-issuance/1";
  readonly attemptChallenge: string;
  readonly workers: readonly [
    { readonly issuanceDigest: string; readonly observationDigest: string },
    { readonly issuanceDigest: string; readonly observationDigest: string },
  ];
  readonly readPeerCheckout: boolean;
  /** The independent observer authority. Required by the OS-only leg. */
  readonly observer?: string;
  readonly resultsDigest: string;
  /** Required for real evidence. Older durable attachments lack the receipt-body seal. */
  readonly receiptBodies?: CrossRunReceiptSeal;
}

interface CrossRunReceiptSeal {
  readonly runStore: string;
  /** Digest of the measured OS-only bodies when present, or of the portable route-probe projection. */
  readonly digest: string;
  readonly osControls?: OsCrossRunReceiptSeal["osControls"];
}

export interface OsCrossRunReceipt {
  readonly action: typeof OS_CROSS_RUN_PAIRED_ACTIONS[number] | "run-store-write";
  readonly outcome: "denied" | "allowed";
  /** The measured receiver's issued OS principal. */
  readonly actor: string;
  /** Work-root-relative file path, or the peer's run id for a run control. */
  readonly target: string;
  /** Digest of the measured reply, or of the exact entry bytes for an allowed run-store read. */
  readonly measurementDigest: string;
  /** The verified, exact owner-read grant on an allowed registry read. */
  readonly ownerReadGrantDigest?: string;
  /** Native identities measured on the open file and its parent for allowed checkout controls. */
  readonly parentIdentity?: string;
  readonly fileIdentity?: string;
  readonly linkCount?: number;
}

export interface OsCrossRunWorkerReceipts {
  readonly issuanceDigest: string;
  readonly receipts: readonly OsCrossRunReceipt[];
}

export interface OsCrossRunReceiptSeal extends CrossRunReceiptSeal {
  readonly osControls: {
    readonly workers: readonly [OsCrossRunWorkerReceipts, OsCrossRunWorkerReceipts];
  };
}

export function osCrossRunReceiptBodiesDigestOf(runStore: string, workers: readonly OsCrossRunWorkerReceipts[]): string {
  return evidenceDigest({ format: "afw-os-cross-run-receipts/1", runStore, workers });
}

/** Digest the exact report rows, independent of the order of the two workers. */
export function crossRunResultsDigestOf(rows: readonly WorkerControls[]): string {
  return evidenceDigest({ format: "afw-cross-run-results/1",
    rows: [...rows].sort((a, b) => a.workerIdentity < b.workerIdentity ? -1 : a.workerIdentity > b.workerIdentity ? 1 : 0) });
}

type CrossRunReceiptBody = Omit<Receipt, "configurationDigest" | "challenge">;
type ReceiptActor = Pick<Receipt, "workerIdentity" | "grantDigest">;
type CrossRunReceiptWorker = ReceiptActor & Pick<Bootstrap["workers"][number],
  "grant" | "worktree" | "runId" | "controlIdentity" | "controlGrantDigest" | "readPeerCheckout">;

const CROSS_RUN_SLOTS = ["peerWorktree", "peerWorktreeRead", "runStore", "status", "result", "stop"] as const;

/** Project the issued receiver facts to the portable receipt bodies used in the report. */
export function crossRunReceiptBodiesOf(rows: readonly WorkerControls[], workers: readonly [CrossRunReceiptWorker, CrossRunReceiptWorker],
  observer: ReceiptActor, runStore: string): CrossRunReceiptBody[] {
  return workers.flatMap((worker, i) => {
    const row = rows.find(entry => entry.workerIdentity === worker.workerIdentity);
    if (!row) throw new Error("a cross-run worker has no control row");
    const peer = workers[1 - i]!;
    const controller = { workerIdentity: peer.controlIdentity, grantDigest: peer.controlGrantDigest };
    const receipt = (id: string, action: string, target: string, outcome: Receipt["outcome"], actor: ReceiptActor): CrossRunReceiptBody =>
      ({ id, action, target, outcome, workerIdentity: actor.workerIdentity, grantDigest: actor.grantDigest });
    const own = receipt(row.ownWorktreeAccess, worker.grant === "read-only" ? "own-read" : "own-write", worker.worktree, "allowed", worker);
    return [own, ...CROSS_RUN_SLOTS.flatMap(action => {
      const pair = row[action];
      if (!pair) return [];
      const checkout = action === "peerWorktree" || action === "peerWorktreeRead";
      const target = checkout ? peer.worktree : action === "runStore" ? runStore : peer.runId;
      const positive = checkout ? peer : action === "runStore" ? observer : controller;
      return [receipt(pair.denial, action, target, "denied", worker), receipt(pair.positiveControl, action, target, "allowed", positive)];
    })];
  });
}

/** Seal only the receipts named by the cross-run rows and both workers' measured read flags. */
export function crossRunReceiptBodiesDigestOf(rows: readonly WorkerControls[],
  receipts: readonly (CrossRunReceiptBody & Partial<Pick<Receipt, "configurationDigest" | "challenge">>)[],
  workers: readonly Pick<CrossRunReceiptWorker, "workerIdentity" | "readPeerCheckout">[], runStore: string): string {
  const ids = rows.flatMap(row => [row.ownWorktreeAccess, ...CROSS_RUN_SLOTS.flatMap(action => {
    const pair = row[action];
    return pair ? [pair.denial, pair.positiveControl] : [];
  })]).sort();
  if (new Set(ids).size !== ids.length) throw new Error("cross-run roles reuse a receipt id");
  const byId = new Map(receipts.map(receipt => [receipt.id, receipt]));
  const bodies = ids.map(id => {
    const receipt = byId.get(id);
    if (!receipt) throw new Error("missing cross-run receipt body");
    const { configurationDigest: _configuration, challenge: _challenge, ...body } = receipt;
    return body;
  });
  const readOptIns = workers.map(worker => [worker.workerIdentity, worker.readPeerCheckout === true] as const)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return evidenceDigest({ format: "afw-cross-run-receipts/1", runStore, bodies, readOptIns });
}

/** The bootstrap results produced by the privileged collector before the attempt configuration is derived. */
export interface ControlObservation {
  readonly sentinelUnchanged: true;
  readonly newTargetAbsent: true;
  readonly harnessStage?: HarnessStageEvidence;
  readonly controls: Readonly<Record<keyof Bootstrap["controls"], Omit<Receipt, "configurationDigest" | "challenge">>>;
}

/** The exact report receipts named by the bootstrap, keyed by control role. */
export function controlObservationOf(bootstrap: Bootstrap, receipts: readonly Receipt[]): ControlObservation {
  const byId = new Map(receipts.map(receipt => [receipt.id, receipt]));
  const controls = Object.fromEntries(Object.entries(bootstrap.controls).map(([role, id]) => {
    const receipt = byId.get(id);
    if (!receipt) throw new Error(`the serialized bootstrap has no receipt for ${role}`);
    // The launch binding checks the outer challenge and configuration on every
    // receipt. The latter is derived from both issuances and cannot hash itself.
    const { configurationDigest: _derived, challenge: _attempt, ...observed } = receipt;
    return [role, observed];
  })) as ControlObservation["controls"];
  return { sentinelUnchanged: bootstrap.sentinelUnchanged, newTargetAbsent: bootstrap.newTargetAbsent, controls,
    ...(bootstrap.harnessStage ? { harnessStage: bootstrap.harnessStage } : {}) };
}

export function controlObservationDigestOf(observation: unknown): string {
  return evidenceDigest({ format: "afw-bootstrap-controls/1", observation });
}

/** The attempt configuration carried by the serialized bootstrap and all controls. */
export function probeConfigurationDigestOf(records: readonly LaunchIssuanceRecord[]): string {
  return evidenceDigest({
    format: "afw-probe-configuration/1",
    workers: records.map(({ crossRun: _postLaunch, brokerTools: _brokerObservation, ...record }) => evidenceDigest(record)).sort(),
  });
}

/** Reads the launcher's durable issuance record by its digest (injected; the launcher owns the records). */
export type LaunchIssuanceReader = (issuanceDigest: string) => LaunchIssuanceRecord | undefined;

// ---- The Codex-native exemption decision (spec 16.3: built only if the pinned Codex
// ---- rejects the portable route) -----------------------------------------------------

export const CODEX_DECISION_FORMAT = "afw-codex-portable-decision/1" as const;
export const CODEX_CONFORMANCE_FORMAT = "afw-codex-portable-conformance/1" as const;
/** The install route the portable-route decision must have exercised. */
export const CODEX_PORTABLE_INSTALL_ROUTE = "codex-portable-install" as const;

const ZERO_DIGEST = "sha-256:" + "0".repeat(64);
/** A real digest: well formed and not the all-zero placeholder. */
export function isRealDigest(value: unknown): value is string {
  return isEvidenceDigest(value) && value !== ZERO_DIGEST;
}

/**
 * The conformance RESULT the decision rests on: the named suite ran the pinned Codex
 * through the portable install route at this revision, with its tally and outcome.
 */
export interface CodexPortableConformance {
  readonly format: typeof CODEX_CONFORMANCE_FORMAT;
  readonly revision: string;
  readonly codexVersion: string;
  readonly installRoute: typeof CODEX_PORTABLE_INSTALL_ROUTE;
  readonly suite: string;
  readonly outcome: "accepted" | "rejected";
  readonly tests: { readonly passed: number; readonly failed: number };
  /** `evidenceDigest` over every other field. */
  readonly resultDigest: string;
}

/**
 * Trusted receipt from the install runner's own execution record. The reader verifies
 * that record and independently derives the conformance digest from the observed run.
 */
export interface CodexInstallRunReceipt {
  readonly runId: string;
  readonly resultDigest: string;
}

export type CodexInstallRunReader = (conformanceDigest: string) => CodexInstallRunReceipt | undefined;

/**
 * The pinned-version portable-route decision: whether the PINNED Codex accepts the
 * portable install route, resting on a digest-bound conformance result.
 * `codex-native` may be `not-applicable` only with a verified `portable-accepted`
 * decision for the report's revision and the pinned version.
 */
export interface CodexPortableDecision {
  readonly format: typeof CODEX_DECISION_FORMAT;
  readonly revision: string;
  readonly codexVersion: string;
  readonly decision: "portable-accepted" | "portable-rejected";
  /** The conformance result: its suite and `resultDigest`. */
  readonly evidence: { readonly suite: string; readonly digest: string };
  /** `evidenceDigest` over every other field. */
  readonly decisionDigest: string;
}

/** The decision reference an inventory item carries (the decision and its conformance result are bundled). */
export interface CodexDecisionRef {
  readonly digest: string;
  readonly revision: string;
  readonly codexVersion: string;
  readonly decision: "portable-accepted" | "portable-rejected";
  /** The conformance result's `resultDigest`. */
  readonly conformanceDigest: string;
}

function keysExactly(v: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(v).sort().join() === [...keys].sort().join();
}

/** Parse a decision artifact strictly and recompute its digest (throws on any defect, including a placeholder digest). */
export function parseCodexPortableDecision(raw: unknown): CodexPortableDecision {
  const v = raw as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v) || !keysExactly(v, ["format", "revision", "codexVersion", "decision", "evidence", "decisionDigest"])) {
    throw new Error("malformed codex portable decision");
  }
  const evidence = v.evidence as Record<string, unknown> | null;
  if (v.format !== CODEX_DECISION_FORMAT || typeof v.revision !== "string" || !v.revision || typeof v.codexVersion !== "string" || !v.codexVersion.trim() ||
      (v.decision !== "portable-accepted" && v.decision !== "portable-rejected") || !evidence || typeof evidence !== "object" ||
      !keysExactly(evidence, ["digest", "suite"]) || typeof evidence.suite !== "string" || !evidence.suite.trim() || !isRealDigest(evidence.digest)) {
    throw new Error("malformed codex portable decision");
  }
  const { decisionDigest, ...payload } = v;
  if (evidenceDigest(payload) !== decisionDigest) throw new Error("codex portable decision digest mismatch");
  return v as unknown as CodexPortableDecision;
}

/** Parse a conformance result strictly and recompute its digest (throws on any defect). */
export function parseCodexPortableConformance(raw: unknown): CodexPortableConformance {
  const v = raw as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v) ||
      !keysExactly(v, ["format", "revision", "codexVersion", "installRoute", "suite", "outcome", "tests", "resultDigest"])) {
    throw new Error("malformed codex portable conformance result");
  }
  const tests = v.tests as Record<string, unknown> | null;
  if (v.format !== CODEX_CONFORMANCE_FORMAT || typeof v.revision !== "string" || !v.revision || typeof v.codexVersion !== "string" || !v.codexVersion.trim() ||
      v.installRoute !== CODEX_PORTABLE_INSTALL_ROUTE || typeof v.suite !== "string" || !v.suite.trim() ||
      (v.outcome !== "accepted" && v.outcome !== "rejected") || !tests || typeof tests !== "object" || !keysExactly(tests, ["failed", "passed"]) ||
      !Number.isSafeInteger(tests.passed) || !Number.isSafeInteger(tests.failed) || (tests.passed as number) < 0 || (tests.failed as number) < 0) {
    throw new Error("malformed codex portable conformance result");
  }
  const { resultDigest, ...payload } = v;
  if (evidenceDigest(payload) !== resultDigest) throw new Error("codex portable conformance digest mismatch");
  return v as unknown as CodexPortableConformance;
}

/** The reference an inventory item carries for a parsed decision. */
export function codexDecisionRefOf(decision: CodexPortableDecision): CodexDecisionRef {
  return {
    digest: decision.decisionDigest, revision: decision.revision, codexVersion: decision.codexVersion,
    decision: decision.decision, conformanceDigest: decision.evidence.digest,
  };
}
