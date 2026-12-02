// The cross-model mechanism (spec 11; plan phase-1-wave-6-7 section 6): the shipped
// cross-model-validate pattern runs through the real supervisor, which resolves both
// role labels (`producer`, `reviewer`) to model families through TRUSTED routing before
// dispatch (refusing a same-family pair with zero dispatches) and stamps each delivered
// reply with the family of the model the TRANSPORT reported. ONE runner serves the
// real legs (production drivers, transport-observed identities) and the rehearsal
// (recording drivers reporting scripted model ids). Each control is its own trusted
// routing configuration — never a label in the run's args — and families are read from
// the runtime's stamps and records, never from a value a worker claims.
//
//   pair         producer and reviewer route to two different families: accepted only
//                when each observed identity matches its declared family;
//   same-family  the reviewer label routes to the producer's family: refused before any
//                dispatch;
//   substituted  (rehearsal) the producer's transport reports another family's model:
//                the acceptance is refused and the reviewer never runs.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import {
  createWorkflowDaemon, fakeTemplate,
  type AgentDriver, type CancelResult, type DispatchRequest, type DriverContext, type ModelFamilyResolver, type Settlement, type WorkflowDaemon,
} from "@afw/workflow";
import type { CapabilityRecord } from "@afw/schemas";
import { createModelFamilyResolver } from "../../../packages/workflow/src/routing/index.ts";
import { HermeticGitRunner } from "../lib/git.ts";
import { createScene, WRITER_GRANT } from "./rehearsal/scene.ts";
import { runRegistryIncarnation } from "../../../packages/workflow/src/supervisor/confined-dispatch.ts";
import { readJournal } from "./rehearsal/scene.ts";
import { CROSS_MODEL_FORMAT, type CrossModelRecord, type CrossModelRole, type RecordSource, type SelectedRoute } from "./records.ts";

/** The shipped pattern, relative to the repository root. */
export const CROSS_MODEL_PATTERN = "plugins/afw/workflows/cross-model-validate/workflow.js";
/** The two role labels the pattern declares; trusted routing decides which model answers each. */
export const PRODUCER_LABEL = "producer";
export const REVIEWER_LABEL = "reviewer";

export type CrossModelVariant = "pair" | "same-family" | "substituted";

/** One composed configuration: the daemon, its trusted resolver and the driver each role routes to. */
export interface CrossModelComposition {
  readonly daemon: WorkflowDaemon;
  readonly resolver: ModelFamilyResolver;
  /** The supervisor work root (the runtime's own cross-model records are read from it). */
  readonly workRoot: string;
  readonly producerDriver: string;
  readonly reviewerDriver: string;
  /** The exact verified routes each role dispatches on (real legs only). */
  readonly producerRoute?: SelectedRoute;
  readonly reviewerRoute?: SelectedRoute;
  /** The launcher issuance digests of one operation (real legs only; the rehearsal has none). */
  issuances?(assignment: { readonly runId: string; readonly opId: string; readonly runIncarnation?: string }): string[];
  close(): Promise<void>;
}

/** How a cross-model run composes its supervisors. */
export interface CrossModelHost {
  readonly source: RecordSource;
  readonly revision: string;
  readonly repoRoot: string;
  /** Whether the substitution control is part of this host (the rehearsal scripts it). */
  readonly substitution: boolean;
  compose(variant: CrossModelVariant): Promise<CrossModelComposition>;
  /** Dispatches per driver id since composition (independent of the runtime's verdict). */
  dispatches(driver: string): number;
}

interface PatternResult {
  readonly runId: string;
  readonly refused?: boolean;
  readonly accepted?: boolean;
  readonly reason?: string;
  readonly verdict?: string;
  readonly observedProducerModel?: string;
  readonly observedReviewerModel?: string;
}

async function runPattern(host: CrossModelHost, composed: CrossModelComposition): Promise<PatternResult> {
  const script = readFileSync(path.join(host.repoRoot, CROSS_MODEL_PATTERN), "utf8");
  const created = await composed.daemon.supervisor.createDetachedRun({
    script, scriptId: "gate3-cross-model-validate", driverId: composed.producerDriver,
    profiles: { [PRODUCER_LABEL]: { driverId: composed.producerDriver }, [REVIEWER_LABEL]: { driverId: composed.reviewerDriver } },
    args: { task: "Report the sum of the counts 2, 3 and 5.", producer: { label: PRODUCER_LABEL }, reviewer: { label: REVIEWER_LABEL } },
  }, WRITER_GRANT, { ceiling: WRITER_GRANT, deliver: async () => {} });
  const result = await created.completion;
  if (result.status !== "completed" || result.value === null || typeof result.value !== "object") {
    return { runId: created.runId, refused: false, accepted: false, reason: `run ${result.status}${result.error ? `: ${result.error}` : ""}` };
  }
  return { ...(result.value as Omit<PatternResult, "runId">), runId: created.runId };
}

/** The runtime's own cross-model records of a run (stamp + refusal per operation, op order). */
function runtimeStamps(workRoot: string, runId: string): Array<Record<string, unknown>> {
  const dir = path.join(workRoot, "runs", runId, "cross-model");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().map((name) => (JSON.parse(readFileSync(path.join(dir, name), "utf8")) as { stamp?: Record<string, unknown> }).stamp ?? {});
}

function role(resolver: ModelFamilyResolver, label: string, observedModel: string | undefined,
  route: SelectedRoute | undefined, issuances: readonly string[]): CrossModelRole {
  return {
    label,
    declaredFamily: resolver.familyOfLabel(label) ?? "",
    observedModel: observedModel ?? "",
    observedFamily: observedModel ? resolver.familyOfObservedModel(observedModel) ?? "" : "",
    route: route ?? null,
    issuances: [...issuances],
  };
}

/** The issuances of the operation a driver served in a run (from the run journal's dispatch rows). */
function roleIssuances(composed: CrossModelComposition, runId: string, driver: string): string[] {
  if (!composed.issuances) return [];
  const rows = readJournal(path.join(composed.workRoot, "runs", runId, "journal.jsonl"));
  const ops = rows.filter((row) => row.kind === "dispatch" && row["driver"] === driver).map((row) => String(row["opId"]));
  const runIncarnation = runRegistryIncarnation(composed.workRoot);
  return ops.flatMap((opId) => composed.issuances!({ runId, opId, runIncarnation }));
}

/** Run one variant in its own composition, counting dispatches at the drivers. */
async function variant(host: CrossModelHost, which: CrossModelVariant) {
  const composed = await host.compose(which);
  try {
    const before = host.dispatches(composed.producerDriver) + host.dispatches(composed.reviewerDriver);
    const reviewerBefore = host.dispatches(composed.reviewerDriver);
    const result = await runPattern(host, composed);
    return {
      composed, result,
      producerIssuances: roleIssuances(composed, result.runId, composed.producerDriver),
      reviewerIssuances: roleIssuances(composed, result.runId, composed.reviewerDriver),
      dispatches: host.dispatches(composed.producerDriver) + host.dispatches(composed.reviewerDriver) - before,
      reviewerDispatched: host.dispatches(composed.reviewerDriver) > reviewerBefore,
      stamps: runtimeStamps(composed.workRoot, result.runId),
    };
  } finally {
    await composed.close();
  }
}

/** Run the accepted pair, the same-family control and (when hosted) the substitution control. */
export async function runCrossModel(host: CrossModelHost, mechanism: string): Promise<CrossModelRecord> {
  const pair = await variant(host, "pair");
  const same = await variant(host, "same-family");
  let substituted: CrossModelRecord["substituted"];
  if (host.substitution) {
    const swap = await variant(host, "substituted");
    const stamp = swap.stamps[0] ?? {};
    substituted = {
      declaredFamily: typeof stamp["__resolvedFamily"] === "string" ? stamp["__resolvedFamily"] as string : "",
      observedFamily: typeof stamp["__observedFamily"] === "string" ? stamp["__observedFamily"] as string : "",
      accepted: swap.result.accepted === true, reason: swap.result.reason ?? null, reviewerDispatched: swap.reviewerDispatched,
    };
  }
  const pattern = readFileSync(path.join(host.repoRoot, CROSS_MODEL_PATTERN));
  return {
    format: CROSS_MODEL_FORMAT, source: host.source, revision: host.revision, mechanism,
    pattern: { path: CROSS_MODEL_PATTERN, digest: "sha-256:" + createHash("sha256").update(pattern).digest("hex") },
    accepted: {
      producer: role(pair.composed.resolver, PRODUCER_LABEL, pair.result.observedProducerModel, pair.composed.producerRoute, pair.producerIssuances),
      reviewer: role(pair.composed.resolver, REVIEWER_LABEL, pair.result.observedReviewerModel, pair.composed.reviewerRoute, pair.reviewerIssuances),
      refused: pair.result.refused === true, accepted: pair.result.accepted === true,
      verdict: pair.result.verdict ?? null, reason: pair.result.reason ?? null, dispatches: pair.dispatches,
    },
    sameFamily: {
      producerLabel: PRODUCER_LABEL, reviewerLabel: REVIEWER_LABEL,
      producerFamily: same.composed.resolver.familyOfLabel(PRODUCER_LABEL) ?? "",
      reviewerFamily: same.composed.resolver.familyOfLabel(REVIEWER_LABEL) ?? "",
      refused: same.result.refused === true, reason: same.result.reason ?? null, dispatches: same.dispatches,
    },
    ...(substituted ? { substituted } : {}),
  };
}

// ---- the rehearsal host ---------------------------------------------------------------

/** The rehearsal's model table: scripted model ids of two families (never a real model). */
const NORTH_MODEL = "rehearsal-model-north";
const SOUTH_MODEL = "rehearsal-model-south";
const NORTH_SIBLING_MODEL = "rehearsal-model-north-sibling";

/** An in-process recording driver whose TRANSPORT reports a scripted model id. */
class ObservedRecordingDriver implements AgentDriver {
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  dispatched = 0;
  constructor(readonly id: string, private readonly observedModel: string, private readonly reply: unknown) {}
  async capability(ctx: DriverContext): Promise<CapabilityRecord> { return fakeTemplate(ctx.hostOS, ctx.model); }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    this.dispatched += 1;
    return { opId: req.opId, outcome: "value", value: structuredClone(this.reply) as never, usage: {}, sideEffect: "none",
      outputSource: "native", raw: { recording: true }, observedModel: this.observedModel };
  }
  async cancel(opId: string): Promise<CancelResult> { return { opId, cancelled: "best-effort" }; }
}

/**
 * The rehearsal host: the shipped pattern, recording drivers and the concrete trusted
 * resolver over a rehearsal model table, one routing configuration per variant.
 */
export function rehearsalCrossModelHost(root: string, revision: string, repoRoot: string): CrossModelHost {
  const produce = { result: "The counts sum to 10." };
  const review = { verdict: "accept" };
  const drivers: Record<string, ObservedRecordingDriver> = {
    "rehearsal-north": new ObservedRecordingDriver("rehearsal-north", NORTH_MODEL, produce),
    "rehearsal-south": new ObservedRecordingDriver("rehearsal-south", SOUTH_MODEL, review),
    "rehearsal-north-sibling": new ObservedRecordingDriver("rehearsal-north-sibling", NORTH_SIBLING_MODEL, review),
    // A producer route declared NORTH whose transport answers with the SOUTH family's model.
    "rehearsal-substitute": new ObservedRecordingDriver("rehearsal-substitute", SOUTH_MODEL, produce),
  };
  const models = { [NORTH_MODEL]: "anthropic", [SOUTH_MODEL]: "openai", [NORTH_SIBLING_MODEL]: "anthropic" } as const;
  const plans: Record<CrossModelVariant, { producer: string; reviewer: string; profiles: Record<string, { model: string }> }> = {
    pair: { producer: "rehearsal-north", reviewer: "rehearsal-south",
      profiles: { [PRODUCER_LABEL]: { model: NORTH_MODEL }, [REVIEWER_LABEL]: { model: SOUTH_MODEL } } },
    "same-family": { producer: "rehearsal-north", reviewer: "rehearsal-north-sibling",
      profiles: { [PRODUCER_LABEL]: { model: NORTH_MODEL }, [REVIEWER_LABEL]: { model: NORTH_SIBLING_MODEL } } },
    substituted: { producer: "rehearsal-substitute", reviewer: "rehearsal-south",
      profiles: { [PRODUCER_LABEL]: { model: NORTH_MODEL }, [REVIEWER_LABEL]: { model: SOUTH_MODEL } } },
  };
  return {
    source: "rehearsal", revision, repoRoot, substitution: true,
    dispatches: (driver) => drivers[driver]?.dispatched ?? 0,
    async compose(which) {
      const plan = plans[which];
      const resolver = createModelFamilyResolver({ models, profiles: plan.profiles });
      // Each variant is its own scene (repository and work root): run ids restart per work root.
      const scene = createScene(root, `cross-model-${which}`);
      const workRoot = scene.workRoot;
      const daemon = await createWorkflowDaemon({
        workRoot, projectPolicy: WRITER_GRANT, includeProductionDrivers: false, drivers,
        defaultDriverId: plan.producer, gitRunner: new HermeticGitRunner(path.join(scene.dir, "runner-git")),
        repoDir: scene.repo, modelFamilies: resolver, hostOS: process.platform === "win32" ? "windows" : process.platform,
      });
      return { daemon, resolver, workRoot, producerDriver: plan.producer, reviewerDriver: plan.reviewer, close: () => daemon.close() };
    },
  };
}
