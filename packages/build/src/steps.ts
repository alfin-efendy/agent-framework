// The Phase-1 install, scan and trust steps, keyed by the ONE inventory item each
// bundle delivers (spec 16.3).
//
// This registry is consumed at run time: every live leg and the Codex portable-route
// runner obtain their steps from it (`stepOf`) instead of importing the functions
// directly, so removing a registration breaks exactly the legs that drive it AND
// flips exactly its inventory row (`inventory.ts`). The Codex install procedure is
// shared by both Codex routes: the native loader leg and the portable-route runner
// both drive the `codex-portable-install` bundle, and both drive the
// `codex-native-hook` trust step.

import type { InventoryItemName } from "@afw/schemas";
import { installIntoCodex, stageCodexMarketplace, trustCodexPluginHooks } from "./installs/codex.ts";
import { installIntoHermes, runHermesDoctor, runHermesInstallScanner } from "./installs/hermes.ts";
import { installIntoAntigravity, installIntoCopilot, installIntoCursor, installIntoPi, runAntigravityValidate } from "./installs/portable-hosts.ts";

/** The shipped step bundles, one per inventory item. */
export const PHASE1_STEPS = Object.freeze({
  "hermes-loader": Object.freeze({ install: installIntoHermes, doctor: runHermesDoctor }),
  "hermes-install-scanner": Object.freeze({ scan: runHermesInstallScanner }),
  "antigravity-loader": Object.freeze({ validate: runAntigravityValidate, install: installIntoAntigravity }),
  "pi-loader": Object.freeze({ install: installIntoPi }),
  "codex-native-hook": Object.freeze({ trust: trustCodexPluginHooks }),
  "codex-portable-install": Object.freeze({ stage: stageCodexMarketplace, install: installIntoCodex }),
  "cursor-portable-install": Object.freeze({ install: installIntoCursor }),
  "copilot-cli-portable-install": Object.freeze({ install: installIntoCopilot }),
} satisfies Partial<Record<InventoryItemName, Readonly<Record<string, (...args: never[]) => unknown>>>>);

/** The shipped step bundles' shape. */
export type Phase1Steps = typeof PHASE1_STEPS;
/** The inventory items that have a step bundle. */
export type StepItem = keyof Phase1Steps;
/** A step registry (the shipped one, or a test's with a registration removed). */
export type StepRegistry = { readonly [K in StepItem]?: Phase1Steps[K] };

/** The registered bundle for `item`; throws when it is not registered (the leg cannot run). */
export function stepOf<K extends StepItem>(steps: StepRegistry, item: K): Phase1Steps[K] {
  const bundle = steps[item];
  if (!bundle) throw new Error(`the ${item} step is not registered; the leg that drives it cannot run`);
  return bundle as Phase1Steps[K];
}
