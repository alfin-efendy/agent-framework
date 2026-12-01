// The Phase-1 decision routes: the runners whose evidence decides an inventory item
// rather than a live leg (spec 16.3). The live gate and the operator entry obtain the
// Codex portable-route runner from this registry, so removing the registration
// leaves them nothing to run AND flips exactly the `codex-portable-install` row.

import type { InventoryItemName } from "@afw/schemas";
import { runCodexPortableConformance } from "./codex-portable.ts";

/** The shipped decision routes, one per inventory item. */
export const PHASE1_DECISION_ROUTES = Object.freeze({
  "codex-portable-install": runCodexPortableConformance,
} satisfies Partial<Record<InventoryItemName, (...args: never[]) => unknown>>);

/** A decision-route registry (the shipped one, or a test's with a registration removed). */
export type DecisionRouteRegistry = { readonly [K in keyof typeof PHASE1_DECISION_ROUTES]?: (typeof PHASE1_DECISION_ROUTES)[K] };

/** The registered runner for `item`; throws when it is not registered. */
export function decisionRouteOf<K extends keyof typeof PHASE1_DECISION_ROUTES>(routes: DecisionRouteRegistry, item: K): (typeof PHASE1_DECISION_ROUTES)[K] {
  const route = routes[item];
  if (!route) throw new Error(`the ${item} decision route is not registered`);
  return route as (typeof PHASE1_DECISION_ROUTES)[K];
}
