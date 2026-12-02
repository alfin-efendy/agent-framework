// One supervisor PROCESS of the rehearsal's interruption race (spec 7.3 F41, cross-process):
// the rehearsal composition (recording writers, the rehearsal's offline fence) driven by
// the shared race-child protocol (`runRaceChild`). It is minted only as a REHEARSAL race
// child (`rehearsalRaceChildren`) and is refused as a production race child, so its
// records never count toward a real leg.

import { readRaceChildRequest, runRaceChild } from "../race.ts";
import { composeScene } from "./scene.ts";

await runRaceChild(await readRaceChildRequest(), (scene, options) => composeScene(scene, options.cut ? { cut: options.cut } : {}));
