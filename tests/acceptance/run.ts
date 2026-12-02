// The dedicated acceptance runner (spec section 16; plan task T11).
//
// `bun run acceptance` runs this. It IMPORTS each of the five gate modules
// EXPLICITLY (never relying on `bun test` discovery, so the `bunfig.toml`
// `pathIgnorePatterns` that keep `tests/acceptance/**` out of the offline suites
// never hide it) and requires EXACTLY ONE result per id G-A..G-E, failing on a
// missing or duplicate id. The capability probe runs FIRST (before the restricted
// gates), and `--only G-X` scopes the same runner to one id (the `gate:<check>`
// scripts). `bun run gate` (task T12) REUSES this runner — this file is the single
// source of the five checks.
//
// Exit codes: 0 when every selected gate passes; 1 when any gate fails; 3 when no
// gate fails but some gate is `unsupported` (an honest, distinct outcome — a
// missing/unauthenticated/rate-limited harness or an unprovisioned restricted
// boundary — which is NEVER a pass); 2 on a structural error (a missing or
// duplicate gate id). All generated state resolves under the external work root.
//
// Phase 1 (plan phase-1-wave-6-7 section 8). A second, separate registry holds exactly
// one module per Phase-1 gate the runner assembles: `--only GATE-2` (`bun run
// gate:probes`) imports `gates/gate-2-probes.ts`, `--only GATE-3` (`bun run
// gate:cross-harness`) imports `gates/gate-3-cross-harness.ts` — both EXPLICITLY. They
// run over the ONE production composition (`lib/phase1-wiring.ts`) of the clean HEAD
// revision, and each module refuses any composition the wiring did not mint, so a
// Phase-1 assembler is reachable only through this registry. `bun run gate` (Phase 1)
// takes its gate runners from `phase1GateRunners` here as well. The Phase-0 path
// (G-A..G-E) is unchanged. A dirty checkout is refused (exit 2): Phase-1 evidence binds
// a clean revision.

import * as path from "node:path";
import { bootstrapEnv } from "../../scripts/env-bootstrap.ts";
import {
  GATE_IDS, PHASE1_ACCEPTANCE_IDS,
  type GateContext, type GateId, type GateModule, type GateResult, type Outcome, type Phase1AcceptanceId,
} from "./lib/types.ts";
import { resolvedRepoRoot, resolvedWorkRoot } from "./lib/env.ts";
import { redactWorkRoot, type GateRunners, type Phase1GateResult } from "./lib/phase1.ts";
import { createPhase1Composition, type Phase1Composition } from "./lib/phase1-wiring.ts";
import { linuxEvidenceFromFile } from "../gate/lib/run-gate-phase1.ts";

import gate2Probes, { type Gate2ProbesModule } from "./gates/gate-2-probes.ts";
import gate3CrossHarness, { type Gate3CrossHarnessModule } from "./gates/gate-3-cross-harness.ts";

/**
 * The five Phase-0 gate modules, imported explicitly (never discovered) — and only on the
 * Phase-0 path: their offline fixtures and the capability probe never enter the Phase-1
 * import graph.
 */
export async function phase0Modules(): Promise<readonly GateModule[]> {
  const loaded = await Promise.all([
    import("./gates/g-a-install.ts"), import("./gates/g-b-cross-driver.ts"), import("./gates/g-c-worktree.ts"),
    import("./gates/g-d-authority.ts"), import("./gates/g-e-replay.ts"),
  ]);
  return loaded.map((module) => module.default);
}

/** The Phase-1 registry: exactly one module per Phase-1 acceptance id, imported explicitly. */
export interface Phase1Registry {
  readonly "GATE-2": Gate2ProbesModule;
  readonly "GATE-3": Gate3CrossHarnessModule;
}
export const PHASE1_REGISTRY: Phase1Registry = Object.freeze({ "GATE-2": gate2Probes, "GATE-3": gate3CrossHarness });

/**
 * Validate a Phase-1 registry: exactly the ids GATE-2 and GATE-3, each module carrying its
 * own id (fail closed on a missing, duplicate, extra or mis-identified module).
 */
export function validatePhase1Registry(registry: Readonly<Record<string, { readonly id: string } | undefined>>): void {
  const keys = Object.keys(registry);
  const missing = PHASE1_ACCEPTANCE_IDS.filter((id) => !registry[id]);
  if (missing.length > 0) throw new GateRegistryError(`missing Phase-1 gate id(s): ${missing.join(", ")}`);
  const unexpected = keys.filter((key) => !PHASE1_ACCEPTANCE_IDS.includes(key as Phase1AcceptanceId));
  if (unexpected.length > 0) throw new GateRegistryError(`unexpected Phase-1 gate id(s): ${unexpected.join(", ")}`);
  // Each module must carry the id it is registered under, so one module can never stand
  // for both gates.
  for (const id of PHASE1_ACCEPTANCE_IDS) {
    if (registry[id]!.id !== id) throw new GateRegistryError(`the Phase-1 module registered under ${id} reports the id ${registry[id]!.id}`);
  }
}

/**
 * The concrete gate runners `bun run gate` (Phase 1) executes, over ONE trusted
 * composition: GATE-1 is this host's fixture table bound to the composition's revision,
 * GATE-2 and GATE-3 are the registry's modules, the Linux evidence is read from the
 * `--linux-evidence` file, and the inventory conformance is the composition's single
 * shared tally (the GATE-2 inventory leg reads the same one).
 */
export function phase1GateRunners(composition: Phase1Composition): GateRunners {
  validatePhase1Registry(PHASE1_REGISTRY as unknown as Record<string, { readonly id: string }>);
  return {
    async runGate1() {
      const { runGateFixtures, fixtureEvidenceOf } = await import("../conformance/runtime/run.ts");
      const report = await runGateFixtures(false);
      if (report.revision !== composition.revision) {
        throw new Error(`the fixture table ran at revision ${report.revision}, not the composition's ${composition.revision}`);
      }
      return fixtureEvidenceOf(report, composition.revision);
    },
    runGate2: () => PHASE1_REGISTRY["GATE-2"].run(composition),
    runGate3: (summary) => PHASE1_REGISTRY["GATE-3"].run(composition, summary),
    loadLinuxEvidence: linuxEvidenceFromFile(),
    runInventoryConformance: () => composition.inventoryConformance() as ReturnType<GateRunners["runInventoryConformance"]>,
    trusted: composition.trusted,
  };
}

/**
 * Compose the Phase-1 production wiring over the clean HEAD revision of the repository.
 * Throws `GateRegistryError` (structural) on a checkout that cannot bind evidence.
 */
export function composePhase1(): Phase1Composition {
  bootstrapEnv();
  // The composition reads and binds the clean HEAD itself; a dirty or detached-incomplete
  // checkout is a structural refusal.
  try {
    return createPhase1Composition({ repoRoot: resolvedRepoRoot(), workRoot: resolvedWorkRoot() });
  } catch (error) {
    throw new GateRegistryError(error instanceof Error ? error.message : String(error));
  }
}

/** A structural error in the gate registry (a missing or duplicate gate id). */
export class GateRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateRegistryError";
  }
}

/**
 * Validate the gate registry: EXACTLY one module per id G-A..G-E, no missing and
 * no duplicate id. Throws `GateRegistryError` on any violation (fail closed), so a
 * silently dropped or doubled gate can never pass unnoticed.
 */
export function validateRegistry(modules: readonly GateModule[]): void {
  const ids = modules.map((m) => m.id);
  const seen = new Map<string, number>();
  for (const id of ids) seen.set(id, (seen.get(id) ?? 0) + 1);
  const duplicates = [...seen.entries()].filter(([, n]) => n > 1).map(([id]) => id);
  if (duplicates.length > 0) {
    throw new GateRegistryError(`duplicate gate id(s): ${duplicates.join(", ")}`);
  }
  const missing = GATE_IDS.filter((id) => !seen.has(id));
  if (missing.length > 0) {
    throw new GateRegistryError(`missing gate id(s): ${missing.join(", ")}`);
  }
  const unexpected = ids.filter((id) => !GATE_IDS.includes(id as GateId));
  if (unexpected.length > 0) {
    throw new GateRegistryError(`unexpected gate id(s): ${unexpected.join(", ")}`);
  }
}

/**
 * Parse `--only <id>` / `--only=<id>` from argv: a Phase-0 id (G-A..G-E, also `GA`) or a
 * Phase-1 id (GATE-2, GATE-3); undefined means run all five Phase-0 gates.
 */
export function parseOnly(argv: readonly string[]): GateId | Phase1AcceptanceId | undefined {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--only") {
      const next = argv[i + 1];
      if (next) return normalizeId(next);
    } else if (token.startsWith("--only=")) {
      return normalizeId(token.slice("--only=".length));
    }
  }
  return undefined;
}

/** Whether a parsed `--only` id names a Phase-1 gate. */
export function isPhase1AcceptanceId(id: string | undefined): id is Phase1AcceptanceId {
  return id !== undefined && PHASE1_ACCEPTANCE_IDS.includes(id as Phase1AcceptanceId);
}

function normalizeId(raw: string): GateId | Phase1AcceptanceId {
  const upper = raw.trim().toUpperCase();
  if (PHASE1_ACCEPTANCE_IDS.includes(upper as Phase1AcceptanceId)) return upper as Phase1AcceptanceId;
  const id = upper.replace(/^G([A-E])$/, "G-$1");
  if (!GATE_IDS.includes(id as GateId)) {
    throw new GateRegistryError(`--only expects one of ${[...GATE_IDS, ...PHASE1_ACCEPTANCE_IDS].join(", ")}, got "${raw}"`);
  }
  return id as GateId;
}

/** The outcome of running the acceptance suite. */
export interface AcceptanceRun {
  readonly results: GateResult[];
  /** The gate ids that were selected to run. */
  readonly selected: GateId[];
  /** The capability-probe summary (boundary + harness presence). */
  readonly probeSummary: { boundaryPolicyVerified: boolean; boundaryReason: string; claude: string; opencode: string };
}

/**
 * Run the acceptance suite (all five gates, or a single `--only` id). Runs the
 * capability probe FIRST (before the restricted gates) and enforces exactly one
 * result per selected id. Reused by `bun run gate` (task T12).
 */
export async function runAcceptance(opts: { only?: GateId; liveModels?: boolean } = {}): Promise<AcceptanceRun> {
  const MODULES = await phase0Modules();
  validateRegistry(MODULES);

  // Resolve and ensure the external work-root subtree (fails closed when unset,
  // inside the repo, or on the system drive). All generated state lands under it.
  bootstrapEnv();

  const { probeCapabilities } = await import("./probe-capabilities.ts");
  const probe = await probeCapabilities();
  const ctx: GateContext = {
    workRoot: resolvedWorkRoot(),
    repoRoot: resolvedRepoRoot(),
    probe,
    liveModels: opts.liveModels ?? process.env.AFW_ACCEPTANCE_LIVE_MODELS === "1",
  };

  const selected = opts.only ? [opts.only] : [...GATE_IDS];
  const results: GateResult[] = [];
  const producedIds = new Map<string, number>();
  for (const id of selected) {
    const module = MODULES.find((m) => m.id === id)!;
    const result = await module.run(ctx);
    // Each module must return a result for ITS OWN id; a mismatch is structural.
    if (result.id !== module.id) {
      throw new GateRegistryError(`gate module ${module.id} returned a result for a different id (${result.id})`);
    }
    producedIds.set(result.id, (producedIds.get(result.id) ?? 0) + 1);
    results.push(result);
  }
  // Exactly one result per selected id (fail closed on a duplicate).
  for (const [id, n] of producedIds) {
    if (n !== 1) throw new GateRegistryError(`gate ${id} produced ${n} results (exactly one is required)`);
  }
  if (producedIds.size !== selected.length) {
    throw new GateRegistryError(`expected ${selected.length} gate result(s), got ${producedIds.size}`);
  }

  return {
    results,
    selected,
    probeSummary: {
      boundaryPolicyVerified: probe.boundary.policyVerified,
      boundaryReason: probe.boundary.reason,
      claude: probe.harness.claude.present ? (probe.harness.claude.responded ? `present (${probe.harness.claude.version})` : "present (unresponsive)") : "absent",
      opencode: probe.harness.opencode.present ? (probe.harness.opencode.responded ? `present (${probe.harness.opencode.version})` : "present (unresponsive)") : "absent",
    },
  };
}

/** A fixed-width outcome tag for aligned output. */
function tag(outcome: string): string {
  return outcome.toUpperCase().padEnd(13, " ");
}

/** Print the per-gate report and return the process exit code. */
export function report(run: AcceptanceRun): number {
  const lines: string[] = [];
  lines.push(`afw acceptance — work root: ${resolvedWorkRoot()}`);
  lines.push(
    `capability probe — confined worker: unsupported-unimplemented (fail-closed); denial policy verified offline: ${run.probeSummary.boundaryPolicyVerified ? "yes (labeled policy check)" : "no"}; claude ${run.probeSummary.claude}; opencode ${run.probeSummary.opencode}`,
  );
  lines.push(`  ${run.probeSummary.boundaryReason}`);
  lines.push("");

  for (const result of run.results) {
    lines.push(`${result.id}  ${tag(result.outcome)}  ${result.title}`);
    for (const leg of result.legs) {
      const reason = leg.outcome === "unsupported" || leg.outcome === "fail" ? `  — ${leg.reason ?? leg.detail}` : `  — ${leg.detail}`;
      lines.push(`      ${tag(leg.outcome)}${leg.name}${reason}`);
    }
    lines.push("");
  }

  // A FAILED offline denial-policy check (for EITHER gated driver) is a real failure the
  // runner must NOT conceal behind an `unsupported`/`pass` summary (review acceptance-r3
  // #6): the OS-confinement deferral stays unsupported-unimplemented, but a policy check
  // that was supposed to hold offline and did not drives exit 1.
  const policyFailed = !run.probeSummary.boundaryPolicyVerified;
  if (policyFailed) {
    lines.push(
      "FAILED: the offline denial-policy check did not hold for every gated driver (per-driver " +
        "executor/egress receipt kind and digest, sentinel-unchanged, endpoint-live); this failed offline check drives " +
        "exit 1 and is never concealed by the confined-worker unsupported-unimplemented deferral.",
    );
  }

  const counts: Record<Outcome, number> = { pass: 0, fail: 0, unsupported: 0 };
  for (const r of run.results) counts[r.outcome] += 1;
  lines.push(
    `summary: ${counts.pass} pass, ${counts.fail} fail, ${counts.unsupported} unsupported of ${run.results.length} gate(s)` +
      `${policyFailed ? "; offline denial-policy check FAILED (exit 1)" : ""}`,
  );
  if (counts.unsupported > 0 && counts.fail === 0 && !policyFailed) {
    lines.push(
      "note: OpenCode model-ping and acp-live use a networked free model. The loader and cross-driver fixtures run offline. " +
        "The confined-worker legs remain unsupported-unimplemented until a real OS-confined launcher is provisioned.",
    );
  }
  process.stdout.write(lines.join("\n") + "\n");

  if (counts.fail > 0 || policyFailed) return 1;
  if (counts.unsupported > 0) return 3;
  return 0;
}

/** The outcome of one standalone Phase-1 gate run. */
export interface Phase1AcceptanceRun {
  readonly id: Phase1AcceptanceId;
  readonly revision: string;
  readonly result: Phase1GateResult;
  /** The GATE-2 routes behind the result (GATE-2 only): one line per shipped route. */
  readonly routes?: readonly string[];
}

/**
 * Run one Phase-1 gate standalone over the composition (`gate:probes`, `gate:cross-harness`).
 * GATE-2 runs every provider including the inventory leg; GATE-3 first runs the GATE-2
 * engine for the summary it selects its routes from (that summary is verified against the
 * trusted inputs before any route-dependent provider runs), then its own providers.
 */
export async function runPhase1Acceptance(id: Phase1AcceptanceId, composition: Phase1Composition): Promise<Phase1AcceptanceRun> {
  validatePhase1Registry(PHASE1_REGISTRY as unknown as Record<string, { readonly id: string }>);
  const routeLines = (summary: Awaited<ReturnType<Gate2ProbesModule["summary"]>>) => Object.values(summary.drivers).flatMap((driver) =>
    driver.routes.map((route) => `${route.driver}/${route.route}: ${route.outcome}${route.prerequisites?.length ? ` (${route.prerequisites.join(", ")})` : ""}`));
  if (id === "GATE-2") {
    const module = PHASE1_REGISTRY["GATE-2"];
    try {
      const run = await module.run(composition);
      return { id, revision: composition.revision, result: run.result, routes: routeLines(run.summary) };
    } catch (error) {
      const result = module.unavailableResult(error);
      if (result) return { id, revision: composition.revision, result };
      throw error;
    }
  }
  const summary = await PHASE1_REGISTRY["GATE-2"].summary(composition);
  const result = await PHASE1_REGISTRY["GATE-3"].run(composition, summary);
  return { id, revision: composition.revision, result };
}

/** Print a standalone Phase-1 run and return its exit code (0 pass, 1 fail, 3 withheld on named prerequisites). */
export function reportPhase1(run: Phase1AcceptanceRun, workRoot: string): number {
  const module = run.id === "GATE-2" ? PHASE1_REGISTRY["GATE-2"] : PHASE1_REGISTRY["GATE-3"];
  const lines: string[] = [];
  lines.push(`afw acceptance (phase 1) — ${run.id}: ${module.title}`);
  lines.push(`revision ${run.revision} · work root <AFW_WORK_ROOT>`);
  lines.push("");
  lines.push(`${run.id}  ${tag(run.result.outcome)}${run.result.outcome === "pass" ? "" : ` — ${run.result.reason ?? run.result.outcome}`}`);
  for (const leg of run.result.legs) {
    const why = leg.outcome === "pass" ? "" : ` — ${leg.prerequisites?.length ? `[${leg.prerequisites.join(", ")}] ` : ""}${leg.reason ?? ""}`;
    lines.push(`      ${tag(leg.outcome)}${leg.kind.padEnd(12, " ")}${leg.name}${why}`);
  }
  if (run.routes) {
    lines.push("");
    lines.push(`routes (${run.routes.length}):`);
    for (const route of run.routes) lines.push(`      ${route}`);
  }
  const counts = { pass: 0, fail: 0, unsupported: 0 };
  for (const leg of run.result.legs) counts[leg.outcome] += 1;
  lines.push("");
  lines.push(`summary: ${counts.pass} pass, ${counts.fail} fail, ${counts.unsupported} unsupported of ${run.result.legs.length} leg(s)`);
  process.stdout.write(lines.map((line) => redactWorkRoot(line, workRoot)).join("\n") + "\n");
  if (run.result.outcome === "fail") return 1;
  if (run.result.outcome === "unsupported") return 3;
  return 0;
}

/**
 * The one-line reason a Phase-1 refusal prints: the error's message only (never a stack),
 * its first line, with the physical work root and the checkout shown as `<AFW_WORK_ROOT>`
 * and `<repo>` — so a structural refusal names no absolute path of this machine.
 */
export function oneLineReason(error: unknown, roots: { readonly workRoot?: string; readonly repoRoot?: string }): string {
  const message = error instanceof Error ? error.message : String(error);
  let line = message.split(/\r?\n/)[0] ?? "";
  if (roots.workRoot) line = redactWorkRoot(line, roots.workRoot);
  if (roots.repoRoot) {
    for (const variant of new Set([roots.repoRoot, roots.repoRoot.replace(/\\/g, "/"), roots.repoRoot.replace(/\//g, "\\")])) {
      line = line.split(variant).join("<repo>");
    }
  }
  return line;
}

/** `bun run acceptance` / `bun run gate:<check>` entry. */
async function main(): Promise<void> {
  let only: GateId | Phase1AcceptanceId | undefined;
  try {
    only = parseOnly(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`acceptance: ${(err as Error).message}\n`);
    process.exit(2);
  }
  if (isPhase1AcceptanceId(only)) {
    let composition: Phase1Composition;
    const roots = { repoRoot: resolvedRepoRoot(), ...(process.env.AFW_WORK_ROOT ? { workRoot: process.env.AFW_WORK_ROOT } : {}) };
    try {
      composition = composePhase1();
    } catch (err) {
      process.stderr.write(`acceptance: structural error: ${oneLineReason(err, roots)}\n`);
      process.exit(2);
    }
    try {
      const run = await runPhase1Acceptance(only, composition);
      process.exit(reportPhase1(run, composition.workRoot));
    } catch (err) {
      const message = oneLineReason(err, { ...roots, workRoot: composition.workRoot });
      process.stderr.write(`acceptance: ${err instanceof GateRegistryError ? "structural error: " : ""}${message}\n`);
      process.exit(err instanceof GateRegistryError ? 2 : 1);
    }
  }
  try {
    const run = await runAcceptance(only ? { only } : {});
    const code = report(run);
    process.exit(code);
  } catch (err) {
    if (err instanceof GateRegistryError) {
      process.stderr.write(`acceptance: structural error: ${err.message}\n`);
      process.exit(2);
    }
    process.stderr.write(`acceptance: ${(err as Error).stack ?? String(err)}\n`);
    process.exit(1);
  }
}

// Awaited at the top level, so a long gate run never ends early while a step is pending
// without an active handle.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.path)) {
  await main();
}
