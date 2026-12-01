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
import type { ProbeReport } from "./generated/probe-report.ts";

type Subject = ProbeReport["subject"];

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
 * The seven harness ids that carry pins and per-harness provisioning items (the keys
 * of `scripts/pins.json` `harnesses` and `models`). `acp-generic` serves named peers of
 * these harnesses (or other ACP agents) and has no harness of its own.
 */
export const HARNESS_IDS = ["claude", "codex", "agy", "opencode", "pi", "hermes", "copilot"] as const;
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
] as const;

/** The per-harness item suffixes, in canonical order. `auth` maps to `auth-required`. */
export const HARNESS_ITEM_SUFFIXES = ["installed", "version-pinned", "model-pinned", "auth"] as const;
export type HarnessItemSuffix = typeof HARNESS_ITEM_SUFFIXES[number];
export type HarnessProvisioningItem = `harness.${HarnessId}.${HarnessItemSuffix}`;

/** The route-level items. */
export const ROUTE_PROVISIONING_ITEMS = [
  "route.pi-acp.peer",
  "route.acp-generic.peer",
  "route.opencode-free-model.reachable",
] as const;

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
 * The CLOSED provisioning vocabulary, in canonical order (runner, per-harness in
 * harness order, route, operator). An `unsupported` reason outside this set is
 * reclassified as a failure, so "honest unsupported" can never hide a code gap.
 */
export const PROVISIONING_ITEM_IDS = Object.freeze([
  ...RUNNER_PROVISIONING_ITEMS,
  ...HARNESS_IDS.flatMap((harness) => harnessItems(harness)),
  ...ROUTE_PROVISIONING_ITEMS,
  ...OPERATOR_PROVISIONING_ITEMS,
]) as readonly ProvisioningItemId[];

export type ProvisioningItemId =
  | typeof RUNNER_PROVISIONING_ITEMS[number]
  | HarnessProvisioningItem
  | typeof ROUTE_PROVISIONING_ITEMS[number]
  | typeof OPERATOR_PROVISIONING_ITEMS[number];

const PROVISIONING_ORDER = new Map<string, number>(PROVISIONING_ITEM_IDS.map((id, index) => [id, index]));

/** True only for an id in the closed provisioning vocabulary. */
export function isProvisioningItemId(value: unknown): value is ProvisioningItemId {
  return typeof value === "string" && PROVISIONING_ORDER.has(value);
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
    if (key !== "items" && key !== "harnesses") throw new Error(`unknown provisioning declaration key: ${key}`);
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
  const harnesses = list("harnesses");
  for (const harness of harnesses) {
    if (!(HARNESS_IDS as readonly string[]).includes(harness)) throw new Error(`unknown harness in provisioning declaration: ${harness}`);
  }
  return Object.freeze({
    items: Object.freeze(canonicalPrerequisites(items)),
    harnesses: Object.freeze(HARNESS_IDS.filter((harness) => harnesses.includes(harness))),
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

/**
 * The subject fields a driver's shipped route table owns. The rest of the probe
 * subject comes from the runner (plan section 5): the model from the harness model
 * pin, the harness version from the harness pin, the host OS from the runner and the
 * policy from the probe policy label (see `routeSubject`).
 */
export type RouteSubjectBase = Pick<Subject, "driver" | "harness" | "mode" | "adapterVersion">;

/** One row of a driver's shipped route table: the primary or one named fallback. */
export interface RouteEntry {
  /** The shipped route-table name (`ROUTE_NAME_PATTERN`). */
  readonly route: string;
  /** True for exactly one entry per driver: the primary, listed first. */
  readonly primary: boolean;
  readonly subject: RouteSubjectBase;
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
}

/**
 * The harness whose declaration governs a route: the dedicated driver's harness, or
 * for an `acp-generic` named peer its subject harness when that is a harness id
 * (otherwise none — the peer is never a declared harness).
 */
export function routeHarness(driver: string, subjectHarness: string): HarnessId | undefined {
  const dedicated = (DRIVER_HARNESS as Readonly<Record<string, HarnessId | undefined>>)[driver];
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
 * THE probe-leg rule: the one real `probe:<driver>/<route>` leg of a probed route,
 * shared by the GATE-2 engine (building legs), the gate runner (re-deriving them with
 * the declaration and the verification results) and the report check (which cannot
 * see the declaration, so it admits only legs this rule yields under SOME
 * declaration — `probeLegAdmissible`).
 *   - evidence that did not verify (pair, report or registry) → fail;
 *   - exercised → pass;
 *   - failed (a failed control, or a declared item found missing) → fail;
 *   - unavailable with no, or out-of-vocabulary, prerequisites → fail;
 *   - unavailable naming a DECLARED item → fail (regression);
 *   - unavailable naming any `os.*` item, or on a DECLARED harness → unsupported, with
 *     exactly the route's prerequisites and the reason `formatPrerequisiteReason`;
 *   - unavailable on an undeclared harness with no `os.*` item → pass (an honest
 *     unavailable that does not block GATE-2).
 */
export function probeLegOf(route: ProbeLegRoute, declaration: ProvisioningDeclaration, evidenceOk: boolean): LegRecord {
  const driver = route.subject.driver;
  if (!isPhase1DriverId(driver)) throw new TypeError(`not a Phase-1 driver: ${driver}`);
  if (!ROUTE_NAME_PATTERN.test(route.route)) throw new TypeError(`not a shipped route-table name: ${route.route}`);
  const name = probeLeg(driver, route.route);
  const fail = (reason: string, prerequisites?: readonly ProvisioningItemId[]): LegRecord =>
    ({ name, kind: "real", outcome: "fail", reason, ...(prerequisites && prerequisites.length > 0 ? { prerequisites } : {}) });
  const raw = route.prerequisites ?? [];
  const inVocabulary = raw.every(isProvisioningItemId);
  const ids = inVocabulary ? canonicalPrerequisites(raw) : [];
  if (!evidenceOk) return fail(`the ${route.outcome} route's probe evidence did not verify`);
  if (route.outcome === "exercised") return { name, kind: "real", outcome: "pass" };
  if (route.outcome === "failed") return fail("the route failed a control (a failed probe report is a failure)", ids);
  if (raw.length === 0 || !inVocabulary) return fail("an unavailable route must name prerequisites from the provisioning vocabulary");
  const regressions = declaredRegressions(ids, declaration);
  if (regressions.length > 0) return fail(`declared item(s) missing (regression): ${regressions.join(", ")}`, ids);
  const harness = routeHarness(driver, route.subject.harness);
  const harnessDeclared = harness !== undefined && declaration.harnesses.includes(harness);
  if (ids.some((id) => id.startsWith("os.")) || harnessDeclared) {
    return { name, kind: "real", outcome: "unsupported", reason: formatPrerequisiteReason(ids), prerequisites: ids };
  }
  return { name, kind: "real", outcome: "pass" };
}

/**
 * Whether a recorded probe leg is one the probe-leg rule yields for this route under
 * some declaration (none; the route's harness declared; the route's own items
 * declared) and either evidence result. A failing leg is always admissible (a
 * failure never launders); a pass must carry no prerequisites; an unsupported leg must
 * carry exactly the rule's prerequisites and reason.
 */
export function probeLegAdmissible(route: ProbeLegRoute, leg: LegRecord): boolean {
  if (!isPhase1DriverId(route.subject.driver) || !ROUTE_NAME_PATTERN.test(route.route)) return false;
  const harness = routeHarness(route.subject.driver, route.subject.harness);
  const ownItems = (route.prerequisites ?? []).filter(isProvisioningItemId);
  const declarations: ProvisioningDeclaration[] = [
    EMPTY_PROVISIONING_DECLARATION,
    { items: [], harnesses: harness ? [harness] : [] },
    { items: canonicalPrerequisites(ownItems), harnesses: [] },
  ];
  for (const declaration of declarations) {
    for (const evidenceOk of [true, false]) {
      const expected = probeLegOf(route, declaration, evidenceOk);
      if (expected.name !== leg.name || expected.kind !== leg.kind || expected.outcome !== leg.outcome) continue;
      if (leg.outcome === "fail") return true;
      if (leg.outcome === "pass") return (leg.prerequisites ?? []).length === 0;
      const a = expected.prerequisites ?? [];
      const b = leg.prerequisites ?? [];
      if (a.length === b.length && a.every((id, i) => id === b[i]) && expected.reason === leg.reason) return true;
    }
  }
  return false;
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
