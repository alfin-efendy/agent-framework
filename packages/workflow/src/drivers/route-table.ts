// The shipped route-table row shape of the native and tool-process drivers (spec
// section 3.2; plan phase-1-wave-6-7 section 5).
//
// The ACP-based drivers already ship their routes as `AcpRoute` tables
// (`OPENCODE_ROUTES`, `HERMES_ROUTES`, `ACP_GENERIC_PEER_ROUTES`). The native drivers
// (Claude Code, Codex, Antigravity) and the Pi and Copilot CLI drivers ship theirs as
// `DriverRouteRow` tables: each row is one primary or named-fallback route with its
// shipped route-table name, the dispatch MODE the driver runs it under (the mode its
// capability record, its probe evidence and its launcher route carry), and the
// route's trusted requirements (whether it spends paid quota, and its route-level
// provisioning items). The drivers select their mode from these rows, and the route
// enumerator lists GATE-2 rows from the same tables, so a route cannot exist in one
// and be missing from the other.

import { checkRouteList, type Phase1DriverId, type ProvisioningItemId, type RouteEntry } from "@afw/schemas";

/** The adapter version every shipped driver records in its dispatch journal and subject. */
export const DRIVER_ADAPTER_VERSION = "0.0.0";

/** One row of a native or tool-process driver's shipped route table. */
export interface DriverRouteRow {
  /** The shipped route-table name (`ROUTE_NAME_PATTERN`). */
  readonly name: string;
  /** The dispatch mode the driver runs this route under (capability record, probe subject, launcher route). */
  readonly mode: string;
  /** True for the single primary route; the rest are named fallbacks. */
  readonly primary?: boolean;
  /** Whether the route spends the operator's paid quota (needs `operator.live-spend-consent`). */
  readonly paid: boolean;
  /** The route-level provisioning items the route needs (for example `route.pi-acp.peer`). */
  readonly routeItems?: readonly ProvisioningItemId[];
}

/**
 * The typed selected-route accessor of a native or tool-process adapter (review M7): the
 * shipped row the instance ACTUALLY runs — the Codex app-server row for an app-server
 * adapter, the Pi JSON row for a Pi adapter on its JSON fallback — or `undefined` when the
 * instance can run none of its own rows (its primary is unavailable, or it delegates to a
 * named ACP fallback peer, which is a route of `acp-generic`). The trusted route resolver
 * binds the launch mode from this row, never from the table's primary, so an alternate
 * adapter is never established under the primary mode. The ACP-based adapters publish
 * their named route through `driverRouteName` / `selectedRoute()` instead.
 */
export interface SelectedRouteRowAdapter {
  selectedRouteRow(): DriverRouteRow | undefined;
}

/** The row a native or tool-process adapter publishes through its typed accessor, if it has one. */
export function selectedRouteRowOf(driver: object): DriverRouteRow | undefined {
  if (!("selectedRouteRow" in driver) || typeof driver.selectedRouteRow !== "function") return undefined;
  const row: unknown = (driver as SelectedRouteRowAdapter).selectedRouteRow();
  return row && typeof row === "object" && typeof (row as DriverRouteRow).mode === "string" ? row as DriverRouteRow : undefined;
}

/** The row of `rows` whose mode is `mode` (throws when the shipped table has none). */
export function routeRowOfMode(rows: readonly DriverRouteRow[], mode: string): DriverRouteRow {
  const row = rows.find((candidate) => candidate.mode === mode);
  if (!row) throw new Error(`no shipped route row runs mode ${JSON.stringify(mode)}`);
  return row;
}

/**
 * Build a driver's GATE-2 route entries from its shipped `DriverRouteRow` table: the
 * single primary first, the named fallbacks in table order, the subject harness the
 * pin-key harness, the subject mode the row's dispatch mode, and the row's trusted
 * requirements. The list is validated with `checkRouteList`.
 */
export function routeEntriesFromRows(
  identity: { readonly driver: Phase1DriverId; readonly adapterVersion: string; readonly harness: string },
  rows: readonly DriverRouteRow[],
): readonly RouteEntry[] {
  const primaries = rows.filter((row) => row.primary === true);
  if (primaries.length !== 1) throw new Error(`driver ${identity.driver} route table must have exactly one primary route`);
  const ordered = [primaries[0]!, ...rows.filter((row) => row.primary !== true)];
  return checkRouteList(identity.driver, ordered.map((row): RouteEntry => ({
    route: row.name,
    primary: row.primary === true,
    subject: { driver: identity.driver, harness: identity.harness, mode: row.mode, adapterVersion: identity.adapterVersion },
    requires: { paid: row.paid, routeItems: [...(row.routeItems ?? [])] },
  })));
}
