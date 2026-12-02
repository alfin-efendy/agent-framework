// The REHEARSAL's sequence host: recording writers on two distinct writer routes, real
// git, the production daemon composition and the live supervisor loop; the race runs
// in separate supervisor processes (the REHEARSAL race children). Its records are
// `source: "rehearsal"` and never count toward a real leg.

import { crossProcessRace, rehearsalRaceChildren } from "../race.ts";
import type { SequenceHost } from "../sequence.ts";
import { createScene } from "../scene.ts";
import { composeScene, REHEARSAL_WRITERS } from "./scene.ts";
import { readDispatchLog } from "./writers.ts";

export function rehearsalSequenceHost(root: string, revision: string): SequenceHost {
  return {
    source: "rehearsal",
    revision,
    routes: [
      { driver: REHEARSAL_WRITERS[0], route: "in-process", mode: "in-process", harness: REHEARSAL_WRITERS[0] },
      { driver: REHEARSAL_WRITERS[1], route: "in-process", mode: "in-process", harness: REHEARSAL_WRITERS[1] },
    ],
    newScene: (label) => createScene(root, label),
    compose: (scene, options) => composeScene(scene, options),
    // Every dispatch of the writer's prompt anywhere in the scene, by any process: a
    // redispatch under a new operation id is counted too.
    dispatches: (scene, writer) => readDispatchLog(scene.dispatchLog).filter((entry) => entry.prompt === writer.prompt).length,
    // The recording writers launch through no launcher: a rehearsal has no issuance (and never counts).
    issuances: () => [],
    race: crossProcessRace(rehearsalRaceChildren()),
  };
}
