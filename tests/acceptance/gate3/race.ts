// The cross-process interruption race (spec 7.3 F41): ONE race driver over COMPOSABLE child
// processes. The origin supervisor process is cut (hard exit) at its durable boundary,
// then two fresh supervisor processes compose the same scene and run `afw resume` after
// a common start signal, contending for the run lock.
//
// Who the child processes are is a seam with two kinds that can never be confused:
//
//   rehearsal    `rehearsalRaceChildren()`: the rehearsal child (recording writers, the
//                rehearsal's offline fence). Its records are `source: "rehearsal"` and
//                never count toward a real leg.
//   production   `productionRaceChildren({ entry, env })`: minted only for an entry module
//                the production composition supplies, a child process that composes the
//                REAL daemon (the provisioned launcher, the production drivers, the
//                launcher's own fence) and speaks this protocol through `runRaceChild`.
//                The rehearsal child is refused as a production entry.
//
// The two kinds carry distinct type brands (a rehearsal child does not type-check where a
// production child is required) and are recorded in separate registries at mint time, so
// a cast or a forged object is refused at run time too (`productionRace`).
//
// The request reaches a child as JSON on stdin (never in argv); the outcomes are written to
// files in the scene's private race directory (never parsed from a stream a hard exit
// could truncate). A capability is a disposable capability of a scratch scene.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { childEnv } from "../lib/env.ts";
import { CUT_EXIT_CODE, type CutBoundary, type CutPlan } from "./cutting.ts";
import { singleWriterScript, WRITER_EPSILON } from "./fixtures/scoped.ts";
import { refMoves, refTip } from "./rehearsal/git.ts";
import { assignmentOf, loadScene, WRITER_GRANT, type ComposedScene, type SceneSpec } from "./rehearsal/scene.ts";
import type { RaceRun, WriterRoute } from "./sequence.ts";

/** The request a race child process receives on stdin. */
export type RaceChildRequest =
  | { readonly mode: "origin"; readonly scene: string; readonly script: string; readonly driverId: string;
      readonly route: WriterRoute; readonly cut?: CutPlan }
  | { readonly mode: "resume"; readonly scene: string; readonly index: number; readonly runId: string;
      readonly capability: string; readonly route: WriterRoute };

/** A spawned race child: its process id, its exit and its diagnostic stream. */
export interface RaceChildProcess {
  readonly pid: number | undefined;
  readonly exited: Promise<number>;
  stderrText(): Promise<string>;
}

declare const REHEARSAL_BRAND: unique symbol;
declare const PRODUCTION_BRAND: unique symbol;

/** The rehearsal's race children (never a production race). */
export interface RehearsalRaceChildren {
  readonly kind: "rehearsal";
  readonly [REHEARSAL_BRAND]: true;
  spawn(scene: SceneSpec, request: RaceChildRequest): RaceChildProcess;
}

/** The production race children: child processes that compose the REAL daemon. */
export interface ProductionRaceChildren {
  readonly kind: "production";
  readonly [PRODUCTION_BRAND]: true;
  /** The production entry module the children run. */
  readonly entry: string;
  spawn(scene: SceneSpec, request: RaceChildRequest): RaceChildProcess;
}

export type RaceChildren = RehearsalRaceChildren | ProductionRaceChildren;

const mintedRehearsal = new WeakSet<object>();
const mintedProduction = new WeakSet<object>();

/** The rehearsal child entry (recording writers; never a production child). */
export const REHEARSAL_RACE_CHILD = path.join(import.meta.dir, "rehearsal", "child.ts");
const REHEARSAL_DIR = path.join(import.meta.dir, "rehearsal");

function spawnEntry(entry: string, scene: SceneSpec, request: RaceChildRequest, env: Record<string, string>): RaceChildProcess {
  const child = Bun.spawn([process.execPath, entry], { stdin: "pipe", stdout: "ignore", stderr: "pipe", env, cwd: scene.dir });
  child.stdin.write(JSON.stringify({ ...request, scene: scene.dir }));
  child.stdin.end();
  return { pid: child.pid, exited: child.exited, stderrText: () => new Response(child.stderr).text() };
}

/** The rehearsal's race children: the rehearsal child process over the scene. */
export function rehearsalRaceChildren(): RehearsalRaceChildren {
  const children = Object.freeze({
    kind: "rehearsal" as const,
    spawn: (scene: SceneSpec, request: RaceChildRequest) => spawnEntry(REHEARSAL_RACE_CHILD, scene, request, childEnv()),
  }) as RehearsalRaceChildren;
  mintedRehearsal.add(children);
  return children;
}

const key = (file: string) => {
  const resolved = path.resolve(file);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

/**
 * Mint the production race children for the composition's entry module: an absolute,
 * existing module file that composes the real daemon in the child process and runs
 * `runRaceChild` over it. The rehearsal child (or anything under the rehearsal directory)
 * is refused. `env` is the environment the children receive (default: the scrubbed child
 * environment).
 */
export function productionRaceChildren(spec: { readonly entry: string; readonly env?: () => Record<string, string> }): ProductionRaceChildren {
  const entry = spec.entry;
  if (typeof entry !== "string" || !path.isAbsolute(entry)) throw new Error("a production race child is an absolute entry module path");
  if (key(entry) === key(REHEARSAL_RACE_CHILD) || key(entry).startsWith(key(REHEARSAL_DIR) + path.sep)) {
    throw new Error("the rehearsal race child is never a production race child");
  }
  if (!existsSync(entry) || !statSync(entry).isFile() || !/\.(?:ts|js|mjs)$/.test(entry)) {
    throw new Error("the production race child entry is not an existing module file");
  }
  const env = spec.env ?? childEnv;
  const children = Object.freeze({
    kind: "production" as const,
    entry,
    spawn: (scene: SceneSpec, request: RaceChildRequest) => spawnEntry(entry, scene, request, env()),
  }) as unknown as ProductionRaceChildren;
  mintedProduction.add(children);
  return children;
}

/** Why `children` cannot run the PRODUCTION race (undefined when it can). */
export function productionRaceRefusal(children: unknown): string | undefined {
  if (children === undefined) return "no production race child is composed (Gate3Seams.race: productionRaceChildren({ entry }))";
  const object = typeof children === "object" && children !== null ? children : undefined;
  if (object && mintedProduction.has(object)) return undefined;
  return object && mintedRehearsal.has(object)
    ? "the production race refuses a rehearsal race child (it composes recording writers, never the real daemon)"
    : "the production race accepts only race children minted by productionRaceChildren";
}

/** The production race over minted production children (a rehearsal or forged child throws). */
export function productionRace(children: ProductionRaceChildren): (scene: SceneSpec, cut: CutBoundary, route: WriterRoute) => Promise<RaceRun> {
  const refusal = productionRaceRefusal(children);
  if (refusal) throw new Error(refusal);
  return crossProcessRace(children);
}

async function waitFor(file: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path.basename(file)}`);
    await Bun.sleep(10);
  }
}

/** The race driver over the given children (the same measurement for both kinds). */
export function crossProcessRace(children: RaceChildren): (scene: SceneSpec, cut: CutBoundary, route: WriterRoute) => Promise<RaceRun> {
  return async (scene, cut, route) => {
    const raceDir = path.join(scene.dir, "race");
    mkdirSync(raceDir, { recursive: true });
    const origin = children.spawn(scene, { mode: "origin", scene: scene.dir, script: singleWriterScript(WRITER_EPSILON, route.driver),
      driverId: route.driver, route, cut: { boundary: cut, action: "exit" } satisfies CutPlan });
    const originExit = await origin.exited;
    const handoffFile = path.join(raceDir, "handoff.json");
    if (!existsSync(handoffFile)) throw new Error(`the origin created no run (exit ${originExit}): ${await origin.stderrText()}`);
    const handoff = JSON.parse(readFileSync(handoffFile, "utf8")) as { runId: string; capability: string };
    rmSync(handoffFile, { force: true });
    const originFile = path.join(raceDir, "origin.json");
    const originStatus = existsSync(originFile) ? (JSON.parse(readFileSync(originFile, "utf8")) as { status: string }).status
      : originExit === CUT_EXIT_CODE ? "cut" : `exit ${originExit}`;
    const opId = (() => {
      const dir = path.join(scene.workRoot, "runs", handoff.runId, "commits");
      return existsSync(dir) ? readdirSync(dir)[0] : undefined;
    })();
    const branch = opId ? assignmentOf(scene, handoff.runId, opId)?.branch ?? "" : "";
    const before = { tip: branch ? refTip(scene.repo, scene.dir, `refs/heads/${branch}`) : "", moves: branch ? refMoves(scene.repo, scene.dir, branch) : 0 };
    const resumers = [0, 1].map((index) =>
      children.spawn(scene, { mode: "resume", scene: scene.dir, index, runId: handoff.runId, capability: handoff.capability, route }));
    try {
      await Promise.all([0, 1].map((index) => waitFor(path.join(raceDir, `ready-${index}`), 120_000)));
    } finally {
      writeFileSync(path.join(raceDir, "go"), "go", "utf8");
    }
    await Promise.all(resumers.map((r) => r.exited));
    const outcomes = [0, 1].map((index) => {
      const file = path.join(raceDir, `resume-${index}.json`);
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as { code: number; out: string; err: string; pid?: number; startedAt?: number; endedAt?: number }
        : { code: -1, out: "", err: "the resumer wrote no outcome" };
    });
    return { processModel: "cross-process", runId: handoff.runId, capability: handoff.capability, originExit, originStatus,
      originPid: origin.pid ?? null, resumers: outcomes, before };
  };
}

// ---- the child side (shared by the rehearsal child and the production entry) ---------------

/** Read the race request a child process received on stdin. */
export async function readRaceChildRequest(): Promise<RaceChildRequest> {
  return JSON.parse(await Bun.stdin.text()) as RaceChildRequest;
}

/**
 * Run one race child over the composition `compose` supplies (the rehearsal scene, or the
 * production daemon over the scene on the request's exact route):
 *
 *   origin   compose with the cut plan, create the run (the run id and its capability are
 *            written to the scene's private handoff file at creation) and run until the cut
 *            ends this process at its durable boundary;
 *   resume   compose the same scene, signal readiness, wait for the parent's start signal
 *            (so both resumers race), then run `afw resume <run>` through the CLI against
 *            this process's own supervisor and write the outcome.
 */
export async function runRaceChild(request: RaceChildRequest,
  compose: (scene: SceneSpec, options: { readonly cut?: CutPlan; readonly route: WriterRoute }) => Promise<ComposedScene>): Promise<never> {
  const scene = loadScene(request.scene);
  const raceDir = path.join(scene.dir, "race");
  if (request.mode === "origin") {
    const composed = await compose(scene, { route: request.route, ...(request.cut ? { cut: request.cut } : {}) });
    const created = await composed.daemon.supervisor.createDetachedRun(
      { script: request.script, scriptId: `gate3-${scene.label}`, args: null, driverId: request.driverId },
      WRITER_GRANT,
      { ceiling: WRITER_GRANT, deliver: async () => {} },
    );
    writeFileSync(path.join(raceDir, "handoff.json"), JSON.stringify({ runId: created.runId, capability: created.capabilityToken }), "utf8");
    let outcome: { status: string; error?: string };
    try {
      const result = await created.completion;
      outcome = { status: result.status, ...(result.error ? { error: result.error } : {}) };
    } catch (error) {
      outcome = { status: "rejected", error: error instanceof Error ? error.message : String(error) };
    }
    writeFileSync(path.join(raceDir, "origin.json"), JSON.stringify(outcome), "utf8");
    await composed.close();
    process.exit(0);
  }
  const composed = await compose(scene, { route: request.route });
  const cli = composed.cli({ [request.runId]: request.capability });
  writeFileSync(path.join(raceDir, `ready-${request.index}`), "ready", "utf8");
  const deadline = Date.now() + 120_000;
  while (!existsSync(path.join(raceDir, "go"))) {
    if (Date.now() > deadline) {
      writeFileSync(path.join(raceDir, `resume-${request.index}.json`), JSON.stringify({ code: -1, out: "", err: "no start signal" }), "utf8");
      process.exit(1);
    }
    await Bun.sleep(5);
  }
  const startedAt = Date.now();
  const result = await cli.exec(["resume", request.runId]);
  writeFileSync(path.join(raceDir, `resume-${request.index}.json`),
    JSON.stringify({ code: result.code, out: result.out, err: result.err, startedAt, endedAt: Date.now(), pid: process.pid }), "utf8");
  await composed.close();
  process.exit(0);
}
