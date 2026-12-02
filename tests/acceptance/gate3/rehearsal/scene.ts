// The REHEARSAL scene composition: the production daemon composition (`createWorkflowDaemon`)
// over a shared writer scene (../scene.ts) with the operator's recording writers, the
// production pinned-checker runner over the fixture checkers, the cutting trusted
// commit-service factory and the rehearsal's offline fence. Every process of a scene (the
// interrupted origin, the two racing resumers, the observer) composes the SAME scene from its
// `scene.json`, so they share the work root, the repository and the durable dispatch log,
// and race the supervisor's own run lock.
//
// A rehearsal never counts toward a real leg: its fence is a test double (fence.ts) and
// its writers are recording drivers. Its artifacts are labelled `source: "rehearsal"`.

import * as path from "node:path";
import { createWorkflowDaemon } from "@afw/workflow";
import { HermeticGitRunner } from "../../lib/git.ts";
import { gate3CommitServiceFactory, type CutPlan } from "../cutting.ts";
import { gate3CheckerRunner, WRITERS } from "../fixtures/scoped.ts";
import { sceneCli, WRITER_GRANT, type ComposedScene, type SceneSpec } from "../scene.ts";
import { rehearsalFence } from "./fence.ts";
import { RecordingWriter, type WriterResponse } from "./writers.ts";

/** The two recording writers of the rehearsal: two distinct writer routes. */
export const REHEARSAL_WRITERS = ["rehearsal-writer-a", "rehearsal-writer-b"] as const;

/** Every scripted writer response (keyed by prompt), from the fixtures. */
function responses(): Record<string, WriterResponse> {
  return Object.fromEntries(Object.values(WRITERS).map((w) => [w.prompt, {
    files: { [w.path]: w.content, ...(w.stray ?? {}) }, value: w.value,
  }]));
}

/** Compose the scene's production daemon (optionally cutting at one boundary). */
export async function composeScene(scene: SceneSpec, options: { readonly cut?: CutPlan } = {}): Promise<ComposedScene> {
  const checker = gate3CheckerRunner();
  const scripted = responses();
  const drivers = Object.fromEntries(REHEARSAL_WRITERS.map((id) => [id, new RecordingWriter(id, scripted, scene.dispatchLog)]));
  const gitRunner = new HermeticGitRunner(path.join(scene.dir, "runner-git"));
  const daemon = await createWorkflowDaemon({
    workRoot: scene.workRoot,
    projectPolicy: WRITER_GRANT,
    includeProductionDrivers: false,
    drivers,
    defaultDriverId: REHEARSAL_WRITERS[0],
    gitRunner,
    repoDir: scene.repo,
    checkerRunner: checker,
    commitServiceFactory: gate3CommitServiceFactory({ checker, fence: rehearsalFence(), ...(options.cut ? { cut: options.cut } : {}) }),
    hostOS: process.platform === "win32" ? "windows" : process.platform,
  });
  return { scene, daemon, cli: (capabilities) => sceneCli(scene, daemon, gitRunner, capabilities), close: () => daemon.close() };
}
