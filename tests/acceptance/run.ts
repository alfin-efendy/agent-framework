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

import * as path from "node:path";
import { bootstrapEnv } from "../../scripts/env-bootstrap.ts";
import { probeCapabilities } from "./probe-capabilities.ts";
import { GATE_IDS, type GateContext, type GateId, type GateModule, type GateResult, type Outcome } from "./lib/types.ts";
import { resolvedRepoRoot, resolvedWorkRoot } from "./lib/env.ts";

import gA from "./gates/g-a-install.ts";
import gB from "./gates/g-b-cross-driver.ts";
import gC from "./gates/g-c-worktree.ts";
import gD from "./gates/g-d-authority.ts";
import gE from "./gates/g-e-replay.ts";

/** The five gate modules, imported explicitly (never discovered). */
const MODULES: readonly GateModule[] = [gA, gB, gC, gD, gE];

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

/** Parse `--only G-X` / `--only=G-X` from argv; undefined means run all five. */
export function parseOnly(argv: readonly string[]): GateId | undefined {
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

function normalizeId(raw: string): GateId {
  const id = raw.trim().toUpperCase().replace(/^G([A-E])$/, "G-$1");
  if (!GATE_IDS.includes(id as GateId)) {
    throw new GateRegistryError(`--only expects one of ${GATE_IDS.join(", ")}, got "${raw}"`);
  }
  return id as GateId;
}

/** The outcome of running the acceptance suite. */
export interface AcceptanceRun {
  readonly results: GateResult[];
  /** The gate ids that were selected to run. */
  readonly selected: GateId[];
  /** The capability-probe summary (boundary + harness presence). */
  readonly probeSummary: { boundaryEnforceable: boolean; boundaryReason: string; claude: string; opencode: string };
}

/**
 * Run the acceptance suite (all five gates, or a single `--only` id). Runs the
 * capability probe FIRST (before the restricted gates) and enforces exactly one
 * result per selected id. Reused by `bun run gate` (task T12).
 */
export async function runAcceptance(opts: { only?: GateId; liveModels?: boolean } = {}): Promise<AcceptanceRun> {
  validateRegistry(MODULES);

  // Resolve and ensure the external work-root subtree (fails closed when unset,
  // inside the repo, or on the system drive). All generated state lands under it.
  bootstrapEnv();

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
      boundaryEnforceable: probe.boundary.enforceable,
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
  lines.push(`capability probe — boundary: ${run.probeSummary.boundaryEnforceable ? "OS-enforced" : "refused (fail-closed)"}; claude ${run.probeSummary.claude}; opencode ${run.probeSummary.opencode}`);
  if (!run.probeSummary.boundaryEnforceable) {
    lines.push(`  ${run.probeSummary.boundaryReason}`);
  }
  lines.push("");

  for (const result of run.results) {
    lines.push(`${result.id}  ${tag(result.outcome)}  ${result.title}`);
    for (const leg of result.legs) {
      const reason = leg.outcome === "unsupported" || leg.outcome === "fail" ? `  — ${leg.reason ?? leg.detail}` : `  — ${leg.detail}`;
      lines.push(`      ${tag(leg.outcome)}${leg.name}${reason}`);
    }
    lines.push("");
  }

  const counts: Record<Outcome, number> = { pass: 0, fail: 0, unsupported: 0 };
  for (const r of run.results) counts[r.outcome] += 1;
  lines.push(
    `summary: ${counts.pass} pass, ${counts.fail} fail, ${counts.unsupported} unsupported of ${run.results.length} gate(s)`,
  );
  if (counts.unsupported > 0 && counts.fail === 0) {
    lines.push(
      "note: an `unsupported` gate is an HONEST, non-pass outcome — a missing/unauthenticated harness or an " +
        "unprovisioned restricted boundary on this host; it is never a faked pass. Run on the designated, " +
        "provisioned Windows acceptance runner (authenticated harnesses + AFW_ACCEPTANCE_BOUNDARY) for a live pass.",
    );
  }
  process.stdout.write(lines.join("\n") + "\n");

  if (counts.fail > 0) return 1;
  if (counts.unsupported > 0) return 3;
  return 0;
}

/** `bun run acceptance` / `bun run gate:<check>` entry. */
async function main(): Promise<void> {
  let only: GateId | undefined;
  try {
    only = parseOnly(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`acceptance: ${(err as Error).message}\n`);
    process.exit(2);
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

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.path)) {
  void main();
}
