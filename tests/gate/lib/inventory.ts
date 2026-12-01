// The Phase-1 emitter/validator inventory derivation (spec 16.3; plan phase-1-wave-6-7
// section 7, W7-GATE deliverable 2).
//
// Each of the 21 inventory items carries three SEPARATE facts, each derived from its
// own source and never written as a literal:
//   - `implemented`: the `@afw/build` registry (`implementedInventory()`: the emitter
//     and validator registries, the install steps and the live legs the build ships),
//     injected so this package needs no build dependency;
//   - `offlineValidated`: the tagged conformance run (`runInventoryConformance`): at
//     least one passing and zero failing tests tagged `[inventory:<item>]` over
//     `packages/build`, `tests/conformance/targets` and `tests/conformance/loader`;
//   - `liveProvisioning`: the bound provisioning snapshot (`deferred` for the deferred
//     class; `not-applicable` for codex-native ONLY with a verified pinned-version
//     `portable-accepted` decision, checked by the contract's
//     `verifyCodexPortableDecision` against the trusted install-run reader; otherwise
//     `provisioned` when the item's live host is detected installed and pinned, else
//     `unprovisioned`).
// A must-deliver item that is not implemented AND offline-validated is a gap, and any
// gap fails the GATE-2 `inventory` deliverable leg (`INVENTORY_LEG`).

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import * as path from "node:path";
import {
  CODEX_PORTABLE_INSTALL_ROUTE,
  CONDITIONAL_INVENTORY,
  DEFERRED_INVENTORY,
  HARNESS_IDS,
  INVENTORY_LEG,
  MUST_DELIVER_INVENTORY,
  PHASE1_INVENTORY_ITEMS,
  codexDecisionRefOf,
  evidenceDigest,
  harnessItems,
  inventoryTagsOf,
  parseCodexPortableDecision,
  verifyCodexPortableDecision,
  type CodexDecisionRef,
  type CodexInstallRunReader,
  type HarnessId,
  type InventoryItemName,
  type Phase1InventoryItem,
  type ProvisioningItemId,
  type ProvisioningSnapshot,
} from "@afw/schemas";
import type { InventoryTally, LegProvider, Phase1Leg } from "../../acceptance/lib/phase1.ts";

// ---- The live host of each item ------------------------------------------------------

/** A harness's live host: installed at a pinned version (its two `harness.<h>.*` items). */
function liveHostOf(harness: HarnessId): readonly ProvisioningItemId[] {
  return harnessItems(harness).filter((id) => id.endsWith(".installed") || id.endsWith(".version-pinned"));
}

/**
 * Cursor's live host, derived from the vocabulary exactly as the build's live legs
 * derive it (`cursorHarnessId`): its harness items once the vocabulary carries the
 * `cursor` harness, else the operator item.
 */
const CURSOR_LIVE_HOST: readonly ProvisioningItemId[] = (HARNESS_IDS as readonly string[]).includes("cursor")
  ? liveHostOf("cursor" as HarnessId)
  : ["operator.harness-provisioning"];

/**
 * The provisioning items whose detected presence makes an item's live host
 * `provisioned`: the host harness installed at a pinned version (its loader, install
 * and validator legs need no paid turn, so neither the model pin nor the login is part
 * of it). Both Cursor items (the portable install and the generic-ACP path through the
 * covered `cursor-agent-acp` peer) take Cursor's harness items. An item the bound
 * snapshot does not cover is never provisioned. The deferred class has no live host in
 * Phase 1.
 */
export const INVENTORY_LIVE_HOST: Readonly<Record<InventoryItemName, readonly ProvisioningItemId[] | "deferred">> = Object.freeze<Record<InventoryItemName, readonly ProvisioningItemId[] | "deferred">>({
  portable: liveHostOf("claude"),
  opencode: liveHostOf("opencode"),
  hermes: liveHostOf("hermes"),
  "hermes-loader": liveHostOf("hermes"),
  "hermes-validator": liveHostOf("hermes"),
  "hermes-install-scanner": liveHostOf("hermes"),
  antigravity: liveHostOf("agy"),
  "antigravity-loader": liveHostOf("agy"),
  "antigravity-validator": liveHostOf("agy"),
  pi: liveHostOf("pi"),
  "pi-loader": liveHostOf("pi"),
  "pi-validator": liveHostOf("pi"),
  "codex-native-hook": liveHostOf("codex"),
  "codex-native": liveHostOf("codex"),
  "codex-portable-install": liveHostOf("codex"),
  "cursor-portable-install": CURSOR_LIVE_HOST,
  "cursor-generic-acp": CURSOR_LIVE_HOST,
  "copilot-cli-portable-install": liveHostOf("copilot"),
  gemini: "deferred",
  kimi: "deferred",
  skills: "deferred",
});

// ---- The tagged conformance tally ------------------------------------------------------

/** The tally of one conformance run, or why it produced none (every item then counts as unvalidated). */
export type InventoryConformance =
  | { readonly ok: true; readonly tally: Readonly<Record<InventoryItemName, InventoryTally>> }
  | { readonly ok: false; readonly error: string };

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * Normalize a tally from the injected runner: every one of the 21 items must be
 * present with non-negative integer counts. A malformed tally is an error (never
 * read as "zero failures").
 */
export function inventoryConformanceOf(raw: unknown): InventoryConformance {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "the inventory conformance tally is not an object" };
  const record = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter((key) => !(PHASE1_INVENTORY_ITEMS as readonly string[]).includes(key));
  if (unknownKeys.length > 0) return { ok: false, error: `the inventory conformance tally names unknown item(s): ${unknownKeys.join(", ")}` };
  const tally = {} as Record<InventoryItemName, InventoryTally>;
  for (const item of PHASE1_INVENTORY_ITEMS) {
    const entry = record[item] as Record<string, unknown> | undefined;
    if (!entry || typeof entry !== "object" || !isCount(entry.passed) || !isCount(entry.failed) || Object.keys(entry).length !== 2) {
      return { ok: false, error: `the inventory conformance tally has no well-formed count for ${item}` };
    }
    tally[item] = { passed: entry.passed, failed: entry.failed };
  }
  return { ok: true, tally: Object.freeze(tally) };
}

const XML_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function xmlText(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, entity: string) => {
    if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return XML_ENTITIES[entity] ?? whole;
  });
}

function xmlAttributes(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of text.matchAll(/([A-Za-z_:][A-Za-z0-9_.:-]*)="([^"]*)"/g)) out[match[1]!] = xmlText(match[2]!);
  return out;
}

/**
 * Tally a JUnit report (`bun test --reporter=junit`) per inventory item. A test counts
 * for every `[inventory:<item>]` tag in its name or in its describe chain (`classname`);
 * a test with a `<failure>` or `<error>` child fails, one with `<skipped>` is not
 * counted, any other passes. Untagged tests are ignored; unknown tags are never invented.
 */
export function tallyInventoryJunit(xml: string): Record<InventoryItemName, InventoryTally> {
  const counts = Object.fromEntries(PHASE1_INVENTORY_ITEMS.map((item) => [item, { passed: 0, failed: 0 }])) as Record<InventoryItemName, { passed: number; failed: number }>;
  for (const match of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const attributes = xmlAttributes(match[1] ?? "");
    const body = match[2] ?? "";
    if (/<skipped\b/.test(body)) continue;
    const failed = /<(?:failure|error)\b/.test(body);
    for (const item of inventoryTagsOf(`${attributes.name ?? ""} ${attributes.classname ?? ""}`)) {
      if (failed) counts[item].failed += 1;
      else counts[item].passed += 1;
    }
  }
  return counts;
}

/** The suites the tagged inventory conformance runs over (plan section 7). */
export const INVENTORY_CONFORMANCE_SUITES = ["packages/build", "tests/conformance/targets", "tests/conformance/loader"] as const;

/** What one tagged conformance run needs. */
export interface InventoryConformanceRun {
  readonly repoRoot: string;
  /** The JUnit report file to write (under the external work root). */
  readonly reportFile: string;
  /** The suites to run (default `INVENTORY_CONFORMANCE_SUITES`). */
  readonly suites?: readonly string[];
  readonly timeoutMs?: number;
}

/** Bun's test-file naming (`*.test.*`, `*_test.*`, `*.spec.*`, `*_spec.*`). */
const TEST_FILE = /[._](?:test|spec)\.(?:[cm]?[jt]sx?)$/;

/** The test files a run over `suites` launches (relative to `repoRoot`, forward slashes, sorted). */
export function launchedTestFiles(repoRoot: string, suites: readonly string[]): string[] {
  const out = new Set<string>();
  const visit = (relative: string) => {
    const absolute = path.join(repoRoot, ...relative.split("/"));
    let stat;
    try {
      stat = statSync(absolute);
    } catch {
      throw new Error(`the conformance suite ${relative} does not exist`);
    }
    if (stat.isFile()) {
      if (TEST_FILE.test(relative)) out.add(relative);
      return;
    }
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) visit(child);
      else if (entry.isFile() && TEST_FILE.test(entry.name)) out.add(child);
    }
  };
  for (const suite of suites) visit(suite.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, ""));
  return [...out].sort();
}

/** The test files a JUnit report holds a completed suite for (relative, forward slashes). */
export function reportedTestFiles(xml: string): Set<string> {
  const files = new Set<string>();
  for (const match of xml.matchAll(/<testsuite\b([^>]*)>/g)) {
    const file = xmlAttributes(match[1] ?? "").file;
    if (file) files.add(file.replace(/\\/g, "/").replace(/^\.\//, ""));
  }
  return files;
}

/**
 * Why a finished run is incomplete (undefined: complete): every launched test file has
 * its completed suite in the report, the report's declared test total equals the test
 * cases it holds, and the console records no module-load or between-test error. A
 * partial report never yields a tally (a file that failed to load, or a deferred
 * failure outside its test, can never leave a required item looking validated).
 */
export function conformanceRunProblem(input: { readonly launched: readonly string[]; readonly xml: string; readonly console: string; readonly status: number | null }): string | undefined {
  const reported = reportedTestFiles(input.xml);
  const missing = input.launched.filter((file) => !reported.has(file));
  if (missing.length > 0) return `no completion evidence for ${missing.length} launched test file(s): ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", …" : ""}`;
  const declared = /<testsuites\b[^>]*\btests="(\d+)"/.exec(input.xml);
  const cases = [...input.xml.matchAll(/<testcase\b/g)].length;
  if (!declared || Number.parseInt(declared[1]!, 10) !== cases) return "the report's declared test total differs from the test cases it holds";
  if (/Unhandled error/i.test(input.console)) return "the run recorded an unhandled error between tests";
  const errors = /^\s*(\d+) errors?\s*$/m.exec(input.console);
  if (errors && Number.parseInt(errors[1]!, 10) > 0) return `the run recorded ${errors[1]} error(s) outside a test (a module that failed to load)`;
  if (input.status !== 0 && !/<testcase\b[^>]*>[\s\S]*?<(?:failure|error)\b/.test(input.xml)) {
    return `the run exited ${input.status ?? "by signal"} without a recorded failing test`;
  }
  return undefined;
}

/**
 * Run the tagged conformance suites with the JUnit reporter and tally them per item
 * (a concrete `runInventoryConformance` for the composition root). The run must be
 * COMPLETE (`conformanceRunProblem`): otherwise it throws instead of tallying, so a
 * test that never ran can never count as zero failures.
 */
export function runInventoryConformanceSuites(run: InventoryConformanceRun): Record<InventoryItemName, InventoryTally> {
  mkdirSync(path.dirname(run.reportFile), { recursive: true });
  rmSync(run.reportFile, { force: true });
  const suites = run.suites ?? INVENTORY_CONFORMANCE_SUITES;
  const launched = launchedTestFiles(run.repoRoot, suites);
  if (launched.length === 0) throw new Error("the conformance suites hold no test file");
  const result = spawnSync(process.execPath, [
    "test", "--reporter=junit", `--reporter-outfile=${run.reportFile}`, "--timeout", "30000", ...suites,
  ], { cwd: run.repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: run.timeoutMs ?? 3_600_000, maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  if (result.error) throw new Error(`the inventory conformance run could not start: ${result.error.message}`);
  if (!existsSync(run.reportFile)) throw new Error(`the inventory conformance run wrote no report (exit ${result.status ?? "signal"})`);
  const xml = readFileSync(run.reportFile, "utf8");
  const problem = conformanceRunProblem({ launched, xml, console: `${result.stdout ?? ""}\n${result.stderr ?? ""}`, status: result.status });
  if (problem) throw new Error(`the inventory conformance run is incomplete: ${problem}`);
  return tallyInventoryJunit(xml);
}

// ---- The bound conformance artifact -------------------------------------------------------

export const INVENTORY_CONFORMANCE_FORMAT = "afw-inventory-conformance/1" as const;
/** The GATE-2 deliverable leg that binds the conformance artifact's digest into the candidate. */
export const INVENTORY_CONFORMANCE_LEG_PREFIX = "inventory-conformance:";

/**
 * The revision-specific conformance artifact: the verified tally (all 21 items, integer
 * counts, from a complete run) or why the run produced none. Its digest is bound into
 * the candidate through the name of the GATE-2 `inventory-conformance:<digest>` leg, so
 * a substituted count changes the candidate digest and stales the review.
 */
export type InventoryConformanceArtifact =
  | { readonly format: typeof INVENTORY_CONFORMANCE_FORMAT; readonly revision: string; readonly completed: true; readonly tally: Readonly<Record<InventoryItemName, InventoryTally>> }
  | { readonly format: typeof INVENTORY_CONFORMANCE_FORMAT; readonly revision: string; readonly completed: false; readonly error: string };

/** The artifact of one conformance outcome at a revision. */
export function conformanceArtifactOf(revision: string, conformance: InventoryConformance): InventoryConformanceArtifact {
  return conformance.ok
    ? { format: INVENTORY_CONFORMANCE_FORMAT, revision, completed: true, tally: conformance.tally }
    : { format: INVENTORY_CONFORMANCE_FORMAT, revision, completed: false, error: conformance.error };
}

/** Parse an artifact strictly (throws on any defect, including a malformed tally). */
export function parseConformanceArtifact(raw: unknown): InventoryConformanceArtifact {
  const v = raw as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v) || v.format !== INVENTORY_CONFORMANCE_FORMAT || typeof v.revision !== "string" || v.revision === "") {
    throw new Error("malformed inventory conformance artifact");
  }
  const keys = Object.keys(v).sort().join();
  if (v.completed === true && keys === "completed,format,revision,tally") {
    const conformance = inventoryConformanceOf(v.tally);
    if (!conformance.ok) throw new Error(`malformed inventory conformance artifact: ${conformance.error}`);
    return { format: INVENTORY_CONFORMANCE_FORMAT, revision: v.revision, completed: true, tally: conformance.tally };
  }
  if (v.completed === false && keys === "completed,error,format,revision" && typeof v.error === "string" && v.error.trim() !== "") {
    return { format: INVENTORY_CONFORMANCE_FORMAT, revision: v.revision, completed: false, error: v.error };
  }
  throw new Error("malformed inventory conformance artifact");
}

/** The conformance outcome an artifact records. */
export function conformanceOfArtifact(artifact: InventoryConformanceArtifact): InventoryConformance {
  return artifact.completed ? { ok: true, tally: artifact.tally } : { ok: false, error: artifact.error };
}

/** The leg name that binds an artifact: the prefix plus its evidence digest. */
export function conformanceLegName(artifact: InventoryConformanceArtifact): string {
  return `${INVENTORY_CONFORMANCE_LEG_PREFIX}${evidenceDigest(artifact)}`;
}

/** The binding leg: a deliverable that passes only for a completed run. */
export function conformanceLegOf(artifact: InventoryConformanceArtifact): Phase1Leg {
  const name = conformanceLegName(artifact);
  return artifact.completed
    ? { name, kind: "deliverable", outcome: "pass" }
    : { name, kind: "deliverable", outcome: "fail", reason: `the tagged inventory conformance run produced no verified tally: ${artifact.error}` };
}

// ---- The derivation ---------------------------------------------------------------------

/** Everything the derivation reads; each source is independent of the candidate. */
export interface InventoryInputs {
  /** The revision the candidate binds (the codex decision must be for it). */
  readonly revision: string;
  /** `implemented` per item: the `@afw/build` registry (`implementedInventory()`). */
  readonly implemented: Readonly<Record<string, unknown>>;
  /** The tagged conformance run. */
  readonly conformance: InventoryConformance;
  /** The bound provisioning snapshot (`provisioningSnapshotOf`). */
  readonly snapshot: ProvisioningSnapshot;
  /** The report pins (the committed `scripts/pins.json` at the revision). */
  readonly pins: unknown;
  /** The bundled pinned-version portable-route decision and its conformance result, when one exists. */
  readonly codex?: { readonly decision: unknown; readonly conformance: unknown } | undefined;
  /** The trusted install-run reader the decision's conformance result is checked against. */
  readonly codexInstallRun: CodexInstallRunReader;
}

/** The outcome of the codex-native portable-route decision check. */
export type CodexExemption =
  | { readonly status: "absent" }
  | { readonly status: "verified"; readonly ref: CodexDecisionRef }
  | { readonly status: "invalid"; readonly reason: string };

/** The derived inventory. */
export interface InventoryDerivation {
  /** The 21 items in report order. */
  readonly items: Phase1InventoryItem[];
  /** The must-deliver (and unexempted conditional) items that are not implemented and offline-validated. */
  readonly gaps: readonly InventoryItemName[];
  /** The GATE-2 `inventory` deliverable leg: pass iff there is no gap. */
  readonly leg: Phase1Leg;
  readonly codex: CodexExemption;
}

function offlineValidatedOf(conformance: InventoryConformance, item: InventoryItemName): boolean {
  if (!conformance.ok) return false;
  const tally = conformance.tally[item];
  return tally.passed >= 1 && tally.failed === 0;
}

function liveProvisioningOf(snapshot: ProvisioningSnapshot, item: InventoryItemName): Phase1InventoryItem["liveProvisioning"] {
  const host = INVENTORY_LIVE_HOST[item];
  if (host === "deferred") return "deferred";
  const present = new Map(snapshot.detection.map((d) => [d.id, d.present] as const));
  return host.every((id) => present.get(id) === true) ? "provisioned" : "unprovisioned";
}

/** Check the bundled codex decision through the contract (`verifyCodexPortableDecision`). */
export function codexExemptionOf(inputs: Pick<InventoryInputs, "revision" | "pins" | "codex" | "codexInstallRun">): CodexExemption {
  if (!inputs.codex) return { status: "absent" };
  try {
    const ref = codexDecisionRefOf(parseCodexPortableDecision(inputs.codex.decision));
    // The contract reads only the codex-native decision reference of the inventory.
    verifyCodexPortableDecision(inputs.codex.decision, {
      revision: inputs.revision,
      pins: inputs.pins as never,
      inventory: [{ name: "codex-native", decision: ref }] as never,
    }, inputs.codex.conformance, inputs.codexInstallRun);
    return { status: "verified", ref };
  } catch (error) {
    return { status: "invalid", reason: (error as Error).message };
  }
}

function describeGap(item: InventoryItemName, implemented: boolean, conformance: InventoryConformance): string {
  const missing: string[] = [];
  if (!implemented) missing.push("not implemented in the build registry");
  if (!conformance.ok) missing.push("no conformance tally");
  else if (!offlineValidatedOf(conformance, item)) {
    const t = conformance.tally[item];
    missing.push(`not offline-validated (${t.passed} passing, ${t.failed} failing tagged test(s))`);
  }
  return `${item}: ${missing.join("; ")}`;
}

/**
 * Derive the 21-item inventory and the inventory leg. Pure: every flag is computed
 * from its source, so removing a registration, a passing tagged test or a detected
 * host flips the item.
 */
export function deriveInventory(inputs: InventoryInputs): InventoryDerivation {
  const codex = codexExemptionOf(inputs);
  const implementedOf = (item: InventoryItemName) => inputs.implemented[item] === true;
  const flags = new Map<InventoryItemName, { implemented: boolean; offlineValidated: boolean }>();
  for (const item of PHASE1_INVENTORY_ITEMS) {
    flags.set(item, { implemented: implementedOf(item), offlineValidated: offlineValidatedOf(inputs.conformance, item) });
  }
  const install = flags.get(CODEX_PORTABLE_INSTALL_ROUTE)!;
  // The exemption stands only on a verified portable-ACCEPTED decision AND a delivered
  // portable install (the contract refuses `not-applicable` otherwise).
  const exempt = codex.status === "verified" && codex.ref.decision === "portable-accepted" && install.implemented && install.offlineValidated;
  const gaps: InventoryItemName[] = [];
  const items = PHASE1_INVENTORY_ITEMS.map((item): Phase1InventoryItem => {
    const { implemented, offlineValidated } = flags.get(item)!;
    const conditional = (CONDITIONAL_INVENTORY as readonly string[]).includes(item);
    const deferred = (DEFERRED_INVENTORY as readonly string[]).includes(item);
    const liveProvisioning = conditional && exempt ? "not-applicable" as const : liveProvisioningOf(inputs.snapshot, item);
    const required = (MUST_DELIVER_INVENTORY as readonly string[]).includes(item) || (conditional && !exempt);
    if (required && !deferred && !(implemented && offlineValidated)) gaps.push(item);
    return {
      name: item, implemented, offlineValidated, liveProvisioning,
      ...(conditional && codex.status === "verified" ? { decision: codex.ref } : {}),
    };
  });
  const leg: Phase1Leg = gaps.length === 0
    ? { name: INVENTORY_LEG, kind: "deliverable", outcome: "pass" }
    : {
      name: INVENTORY_LEG, kind: "deliverable", outcome: "fail",
      reason: `must-deliver inventory gap: ${gaps.map((item) => describeGap(item, flags.get(item)!.implemented, inputs.conformance)).join(" | ")}` +
        (inputs.conformance.ok ? "" : ` (the conformance run produced no tally: ${inputs.conformance.error})`),
    };
  return { items, gaps, leg, codex };
}

/**
 * The GATE-2 `inventory` deliverable leg provider for the composition root's GATE-2
 * assembler: it derives the inventory from the same sources the gate runner uses, so
 * GATE-2 and the report can never disagree. A source that throws yields a FAILING
 * leg (through `collectLegs`), never an unsupported one.
 */
export function inventoryLegProvider(source: () => Promise<InventoryInputs>): LegProvider {
  return {
    gate: "GATE-2",
    kind: "deliverable",
    name: INVENTORY_LEG,
    provide: async () => [deriveInventory(await source()).leg],
  };
}
