// Route enumeration for GATE-2 (plan phase-1-wave-6-7 section 5): every row is
// enumerated from a driver's SHIPPED route table, so no route can be skipped
// silently. The `RouteEnumerator` interface and its validator live in `@afw/schemas`;
// the driver owner exports the concrete enumerator built from its own tables, and
// the composition root injects it into the GATE-2 engine.
//
// The one shipped route-table shape `@afw/workflow` already exports is `AcpRoute`
// (`OPENCODE_ROUTES`, `HERMES_ROUTES`); `routeEntriesFromAcpRoutes` builds the entries
// from it. The native routes (Claude Code, Codex, Antigravity) and the Pi and Copilot
// CLI modes have no exported table shape, so their entries are built directly as
// `RouteEntry` values (driver, harness, mode, adapter version, primary first) and
// checked with `checkRouteList`.

import { checkRouteList, pinKeyOf, routeProvisioningItemOf, ROUTE_NAME_PATTERN } from "@afw/schemas";
import type { Phase1DriverId, ProvisioningItemId, RouteEntry } from "@afw/schemas";
import type { AcpRoute } from "../drivers/acp-generic.ts";

export { checkRouteList, ROUTE_NAME_PATTERN };
export type { RouteEntry, RouteEnumerator, RouteSubjectBase } from "@afw/schemas";

/** Trusted requirements carried from a shipped route into confined dispatch. */
export interface ConfinedRouteRequirements {
  readonly paid?: boolean;
  readonly routeItems?: readonly ProvisioningItemId[];
  readonly tools?: readonly string[];
}

/**
 * Build a driver's route entries from its shipped `AcpRoute` table. The route name is
 * the table's `name`, the subject mode is the route name (as the ACP capability
 * template records it), the single `primary` route is listed first and the named
 * fallbacks keep their table order. The requirements come from the table: a
 * `loginFree` route is not paid (the OpenCode free-model route then needs
 * `route.opencode-free-model.reachable`); an acp-generic peer needs
 * its named peer's item. Throws when the table has no single primary or a row is
 * not a valid shipped route-table row.
 */
export function routeEntriesFromAcpRoutes(
  identity: { readonly driver: Phase1DriverId; readonly adapterVersion: string; readonly harness?: string },
  routes: readonly AcpRoute[],
): readonly RouteEntry[] {
  const primaries = routes.filter((route) => route.primary === true);
  if (primaries.length !== 1) throw new Error(`driver ${identity.driver} route table must have exactly one primary route`);
  const ordered = [primaries[0]!, ...routes.filter((route) => route.primary !== true)];
  const entries = ordered.map((route): RouteEntry => {
    const pin = pinKeyOf(identity.driver, route.name);
    if (!pin) throw new Error(`ACP route ${route.name} has no pin slot`);
    return {
      route: route.name,
      primary: route.primary === true,
      subject: { driver: identity.driver, harness: identity.driver === "acp-generic" ? pin : identity.harness ?? pin,
        mode: route.name, adapterVersion: identity.adapterVersion },
      // The table's own spend policy: a documented login-free route spends no paid quota.
      requires: {
        paid: route.loginFree !== true,
        routeItems: identity.driver === "acp-generic" ? [routeProvisioningItemOf(identity.driver, route.name)!]
          : identity.driver === "opencode" && route.loginFree === true ? ["route.opencode-free-model.reachable"] : [],
      },
    };
  });
  return checkRouteList(identity.driver, entries);
}
