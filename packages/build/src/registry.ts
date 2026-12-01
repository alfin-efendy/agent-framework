// The default emitter registry. Phase 0 shipped `portable` and `opencode`; Phase 1
// registers the native emitters its drivers bring online (spec 16.3) without any
// change to the framework: `antigravity`, `codex` (the conditional native Codex
// root), `hermes` and `pi`.

import { EmitterRegistry } from "./emitter.ts";
import { antigravityEmitter } from "./emitters/antigravity.ts";
import { codexEmitter } from "./emitters/codex.ts";
import { hermesEmitter } from "./emitters/hermes.ts";
import { opencodeEmitter } from "./emitters/opencode.ts";
import { piEmitter } from "./emitters/pi.ts";
import { portableEmitter } from "./emitters/portable.ts";

/** A fresh registry with every shipped emitter. */
export function defaultRegistry(): EmitterRegistry {
  return new EmitterRegistry()
    .register(portableEmitter)
    .register(opencodeEmitter)
    .register(antigravityEmitter)
    .register(codexEmitter)
    .register(hermesEmitter)
    .register(piEmitter);
}

/** The Phase 0 target ids, sorted (the two roots Phase 0 delivered). */
export const PHASE0_TARGET_IDS: readonly string[] = Object.freeze(["opencode", "portable"]);

/** The native target ids Phase 1 adds, sorted. */
export const PHASE1_NATIVE_TARGET_IDS: readonly string[] = Object.freeze(["antigravity", "codex", "hermes", "pi"]);

/** Every shipped target id, sorted (the default registry's ids). */
export const SHIPPED_TARGET_IDS: readonly string[] = Object.freeze(defaultRegistry().ids());
