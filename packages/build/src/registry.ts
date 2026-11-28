// The default emitter registry: the two Phase 0 targets. Later phases register
// additional emitters (spec 17.1) without changing the framework.

import { EmitterRegistry } from "./emitter.ts";
import { portableEmitter } from "./emitters/portable.ts";
import { opencodeEmitter } from "./emitters/opencode.ts";

/** A fresh registry with the Phase 0 emitters (`portable`, `opencode`). */
export function defaultRegistry(): EmitterRegistry {
  return new EmitterRegistry().register(portableEmitter).register(opencodeEmitter);
}

/** The Phase 0 target ids, sorted. */
export const PHASE0_TARGET_IDS = defaultRegistry().ids();
