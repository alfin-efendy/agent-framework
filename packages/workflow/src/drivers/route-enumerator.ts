// The concrete GATE-2 route enumerator (plan phase-1-wave-6-7 sections 1.1 items 6 and
// 8, and 5; spec section 3.2).
//
// Every GATE-2 row is enumerated from a driver's SHIPPED route table, so no route can
// be skipped silently. The enumerator lists, for each of the eight Phase-1 drivers, its
// routes in shipped-table order with the primary first:
//
//   - the ACP tables (`OPENCODE_ROUTES`, `HERMES_ROUTES`, `ACP_GENERIC_PEER_ROUTES`)
//     through the contract's `routeEntriesFromAcpRoutes` — each `acp-generic` peer with
//     its own pin-key harness (`ACP_PEER_HARNESS`);
//   - the native and tool-process tables (`CLAUDE_CLI_ROUTES`, `CODEX_EXEC_ROUTES`,
//     `AGY_CLI_ROUTES`, `PI_RPC_ROUTES`, `COPILOT_ROUTES`) as direct `RouteEntry` values.
//
// Every list passes `checkRouteList` (names match `ROUTE_NAME_PATTERN`, one primary
// first, the pin-key harness, the per-route requirements). The composition root
// injects this enumerator into the GATE-2 engine as `Phase1Context.routes`.

import {
  ACP_PEER_HARNESS, DRIVER_HARNESS, PHASE1_DRIVER_IDS, checkRouteList,
  type Phase1DriverId, type RouteEntry, type RouteEnumerator,
} from "@afw/schemas";
import { routeEntriesFromAcpRoutes } from "../contracts/route-enumeration.ts";
import { ACP_GENERIC_PEER_ROUTES } from "./acp-generic.ts";
import { AGY_CLI_ROUTES } from "./agy-cli.ts";
import { CLAUDE_CLI_ROUTES } from "./claude-cli.ts";
import { CODEX_EXEC_ROUTES } from "./codex-exec.ts";
import { COPILOT_ROUTES } from "./copilot.ts";
import { HERMES_ROUTES } from "./hermes.ts";
import { OPENCODE_ROUTES } from "./opencode.ts";
import { PI_RPC_ROUTES } from "./pi-rpc.ts";
import { DRIVER_ADAPTER_VERSION, routeEntriesFromRows } from "./route-table.ts";

function harnessOf(driver: Phase1DriverId): string {
  const harness = DRIVER_HARNESS[driver];
  if (!harness) throw new Error(`driver ${driver} has no dedicated harness`);
  return harness;
}

/** The `acp-generic` entries: one per covered named peer, each with its own pin-key harness. */
function acpGenericEntries(): readonly RouteEntry[] {
  const entries = ACP_GENERIC_PEER_ROUTES.map((route) => {
    const harness = Object.hasOwn(ACP_PEER_HARNESS, route.name) ? ACP_PEER_HARNESS[route.name] : undefined;
    if (!harness) throw new Error(`acp-generic peer ${route.name} is outside the covered peers (ACP_PEER_HARNESS)`);
    const [entry] = routeEntriesFromAcpRoutes(
      { driver: "acp-generic", adapterVersion: DRIVER_ADAPTER_VERSION, harness }, [{ ...route, primary: true }]);
    return entry!;
  });
  return checkRouteList("acp-generic", entries.map((entry, index) => ({ ...entry, primary: index === 0 })));
}

function entriesOf(driver: Phase1DriverId): readonly RouteEntry[] {
  const identity = { driver, adapterVersion: DRIVER_ADAPTER_VERSION, harness: driver === "acp-generic" ? "" : harnessOf(driver) };
  switch (driver) {
    case "claude-cli": return routeEntriesFromRows(identity, CLAUDE_CLI_ROUTES);
    case "codex-exec": return routeEntriesFromRows(identity, CODEX_EXEC_ROUTES);
    case "agy-cli": return routeEntriesFromRows(identity, AGY_CLI_ROUTES);
    case "opencode": return routeEntriesFromAcpRoutes(identity, OPENCODE_ROUTES);
    case "pi-rpc": return routeEntriesFromRows(identity, PI_RPC_ROUTES);
    case "hermes": return routeEntriesFromAcpRoutes(identity, HERMES_ROUTES);
    case "copilot": return routeEntriesFromRows(identity, COPILOT_ROUTES);
    case "acp-generic": return acpGenericEntries();
  }
}

function freezeEntry(entry: RouteEntry): RouteEntry {
  return Object.freeze({
    route: entry.route,
    primary: entry.primary,
    subject: Object.freeze({ ...entry.subject }),
    requires: Object.freeze({ paid: entry.requires.paid, routeItems: Object.freeze([...entry.requires.routeItems]) }),
  });
}

let tables: Readonly<Record<Phase1DriverId, readonly RouteEntry[]>> | undefined;

/** Every Phase-1 driver's route list, built once from the shipped tables and deeply frozen. */
export function driverRouteTables(): Readonly<Record<Phase1DriverId, readonly RouteEntry[]>> {
  if (!tables) {
    const built = {} as Record<Phase1DriverId, readonly RouteEntry[]>;
    for (const driver of PHASE1_DRIVER_IDS) built[driver] = Object.freeze(entriesOf(driver).map(freezeEntry));
    tables = Object.freeze(built);
  }
  return tables;
}

/** One driver's route list (shipped-table order, primary first); throws for an unknown driver id. */
export function listDriverRoutes(driverId: Phase1DriverId): readonly RouteEntry[] {
  if (!(PHASE1_DRIVER_IDS as readonly string[]).includes(driverId)) throw new TypeError(`not a Phase-1 driver: ${String(driverId)}`);
  return driverRouteTables()[driverId];
}

/** The concrete route enumerator the composition root injects into the GATE-2 engine. */
export const driverRouteEnumerator: RouteEnumerator = Object.freeze({
  listRoutes: (driverId: Phase1DriverId) => listDriverRoutes(driverId),
});
