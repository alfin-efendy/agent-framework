// The emitter/validator inventory registration (spec 16.3): which shipped piece
// implements each of the 21 inventory items. `implemented` is DERIVED from the
// registrations the build actually consumes at run time, never written as a literal
// and never inferred from an imported function existing or a descriptor field:
//   - `emitter`: the emitter registry `generate` / `build` run (`defaultRegistry`);
//   - `validator`: the validator registry `validateGenerated` runs (`TARGET_VALIDATORS`);
//   - `leg`: the live-leg registry the live gate runs (`PHASE1_LIVE_LEGS`);
//   - `step`: the install / scan / trust step registry the legs and the portable
//     route drive (`PHASE1_STEPS`);
//   - `route`: the decision-route registry (`PHASE1_DECISION_ROUTES`);
//   - `acp-peer`: the covered ACP peers the route enumerator admits (`ACP_PEER_HARNESS`).
// Every registration belongs to EXACTLY ONE row, so removing any single
// registration flips exactly that row. Offline validation is a separate fact (the
// `[inventory:<item>]` tagged tests that cover the item DIRECTLY), and live
// provisioning another (the live legs on the runner).

import { ACP_PEER_HARNESS, DEFERRED_INVENTORY, PHASE1_INVENTORY_ITEMS, type InventoryItemName } from "@afw/schemas";
import { PHASE1_LIVE_LEGS } from "./hosts/legs.ts";
import { CURSOR_GENERIC_ACP_PATH } from "./installs/portable-hosts.ts";
import { defaultRegistry } from "./registry.ts";
import { PHASE1_DECISION_ROUTES } from "./routes.ts";
import { PHASE1_STEPS } from "./steps.ts";
import { TARGET_VALIDATORS } from "./validators/index.ts";

/** What kind of shipped piece implements an item. */
export type InventoryPieceKind = "emitter" | "loader-fixture" | "validator" | "install-scanner" | "trust-step" | "install" | "acp-path" | "deferred";

/** One runtime-consumed registration an item rests on. */
export interface InventoryRegistrationRef {
  readonly source: "emitter" | "validator" | "leg" | "step" | "route" | "acp-peer";
  /** The registry key (emitter / validator id, leg inventory item, step / route item, ACP peer name). */
  readonly id: string;
}

/** One registration row: the item, the piece kind, where it lives, and its derived presence. */
export interface InventoryRegistration {
  readonly item: InventoryItemName;
  readonly kind: InventoryPieceKind;
  /** The module and export (or registry key) that implements the item. */
  readonly ref: string;
  /** The runtime-consumed registrations the item rests on (empty for a deferred item). */
  readonly registrations: readonly InventoryRegistrationRef[];
  /** Derived from the shipped registries; `false` for a deferred item. */
  readonly implemented: boolean;
}

/** The shipped registries the derivation reads (injectable so a test can remove one). */
export interface InventorySources {
  readonly emitters: { has(id: string): boolean };
  readonly validators: Readonly<Record<string, unknown>>;
  readonly legs: readonly { readonly inventory: InventoryItemName }[];
  readonly steps: Readonly<Record<string, unknown>>;
  readonly routes: Readonly<Record<string, unknown>>;
  readonly acpPeers: Readonly<Record<string, unknown>>;
}

/** The registries the build actually ships. */
export function shippedInventorySources(): InventorySources {
  return {
    emitters: defaultRegistry(), validators: TARGET_VALIDATORS, legs: PHASE1_LIVE_LEGS,
    steps: PHASE1_STEPS, routes: PHASE1_DECISION_ROUTES, acpPeers: ACP_PEER_HARNESS,
  };
}

const emitter = (id: string): InventoryRegistrationRef => ({ source: "emitter", id });
const validator = (id: string): InventoryRegistrationRef => ({ source: "validator", id });
const leg = (id: InventoryItemName): InventoryRegistrationRef => ({ source: "leg", id });
const step = (id: InventoryItemName): InventoryRegistrationRef => ({ source: "step", id });
const route = (id: InventoryItemName): InventoryRegistrationRef => ({ source: "route", id });

/** Each item's kind, reference and the registrations it rests on (each registration in exactly one row). */
const ROWS: Readonly<Record<InventoryItemName, { kind: InventoryPieceKind; ref: string; registrations: readonly InventoryRegistrationRef[] }>> = {
  portable: { kind: "emitter", ref: "emitters/portable.ts portableEmitter + validators/portable.ts", registrations: [emitter("portable"), validator("portable")] },
  opencode: { kind: "emitter", ref: "emitters/opencode.ts opencodeEmitter + validators/portable.ts", registrations: [emitter("opencode"), validator("opencode")] },
  hermes: { kind: "emitter", ref: "emitters/hermes.ts hermesEmitter", registrations: [emitter("hermes")] },
  "hermes-loader": { kind: "loader-fixture", ref: "hosts/legs.ts hermesLoaderLeg + steps.ts hermes-loader", registrations: [leg("hermes-loader"), step("hermes-loader")] },
  "hermes-validator": { kind: "validator", ref: "validators/hermes.ts validateHermesRoot", registrations: [validator("hermes")] },
  "hermes-install-scanner": { kind: "install-scanner", ref: "hosts/legs.ts hermesScannerLeg + steps.ts hermes-install-scanner", registrations: [leg("hermes-install-scanner"), step("hermes-install-scanner")] },
  antigravity: { kind: "emitter", ref: "emitters/antigravity.ts antigravityEmitter", registrations: [emitter("antigravity")] },
  "antigravity-loader": { kind: "loader-fixture", ref: "hosts/legs.ts antigravityLoaderLeg + steps.ts antigravity-loader", registrations: [leg("antigravity-loader"), step("antigravity-loader")] },
  "antigravity-validator": { kind: "validator", ref: "validators/antigravity.ts validateAntigravityRoot", registrations: [validator("antigravity")] },
  pi: { kind: "emitter", ref: "emitters/pi.ts piEmitter", registrations: [emitter("pi")] },
  "pi-loader": { kind: "loader-fixture", ref: "hosts/legs.ts piLoaderLeg + steps.ts pi-loader", registrations: [leg("pi-loader"), step("pi-loader")] },
  "pi-validator": { kind: "validator", ref: "validators/pi.ts validatePiRoot", registrations: [validator("pi")] },
  "codex-native-hook": { kind: "trust-step", ref: "steps.ts codex-native-hook (installs/codex.ts trustCodexPluginHooks)", registrations: [step("codex-native-hook")] },
  "codex-native": { kind: "emitter", ref: "emitters/codex.ts codexEmitter + validators/codex.ts + hosts/codex.ts codexLoaderLeg", registrations: [emitter("codex"), validator("codex"), leg("codex-native")] },
  "codex-portable-install": { kind: "install", ref: "steps.ts codex-portable-install + routes.ts codex-portable-install (codex-portable.ts runCodexPortableConformance)", registrations: [step("codex-portable-install"), route("codex-portable-install")] },
  "cursor-portable-install": { kind: "install", ref: "hosts/legs.ts cursorInstallLeg + steps.ts cursor-portable-install", registrations: [leg("cursor-portable-install"), step("cursor-portable-install")] },
  "cursor-generic-acp": { kind: "acp-path", ref: `installs/portable-hosts.ts CURSOR_GENERIC_ACP_PATH, admitted only as a covered ACP peer (ACP_PEER_HARNESS ${CURSOR_GENERIC_ACP_PATH.peer})`, registrations: [{ source: "acp-peer", id: CURSOR_GENERIC_ACP_PATH.peer }] },
  "copilot-cli-portable-install": { kind: "install", ref: "hosts/legs.ts copilotInstallLeg + steps.ts copilot-cli-portable-install", registrations: [leg("copilot-cli-portable-install"), step("copilot-cli-portable-install")] },
  gemini: { kind: "deferred", ref: "deferred to the phase that provisions Gemini CLI", registrations: [] },
  kimi: { kind: "deferred", ref: "deferred to the phase that provisions Kimi", registrations: [] },
  skills: { kind: "deferred", ref: "deferred to the phase that ships targets/skills", registrations: [] },
};

/** Whether one registration is present in the sources (a registered, consumable entry). */
export function registrationPresent(ref: InventoryRegistrationRef, sources: InventorySources): boolean {
  switch (ref.source) {
    case "emitter": return sources.emitters.has(ref.id);
    case "validator": return typeof sources.validators[ref.id] === "function";
    case "leg": return sources.legs.some((entry) => entry.inventory === ref.id);
    case "step": {
      const bundle = Object.hasOwn(sources.steps, ref.id) ? sources.steps[ref.id] : undefined;
      return typeof bundle === "object" && bundle !== null && Object.values(bundle).length > 0 && Object.values(bundle).every((fn) => typeof fn === "function");
    }
    case "route": return Object.hasOwn(sources.routes, ref.id) && typeof sources.routes[ref.id] === "function";
    case "acp-peer": return Object.hasOwn(sources.acpPeers, ref.id) && typeof sources.acpPeers[ref.id] === "string";
  }
}

/** The registration of every inventory item, in report order. */
export function inventoryRegistrations(sources: InventorySources = shippedInventorySources()): InventoryRegistration[] {
  return PHASE1_INVENTORY_ITEMS.map((item) => {
    const row = ROWS[item];
    const deferred = (DEFERRED_INVENTORY as readonly string[]).includes(item);
    const implemented = !deferred && row.registrations.length > 0 && row.registrations.every((ref) => registrationPresent(ref, sources));
    return { item, kind: row.kind, ref: row.ref, registrations: row.registrations, implemented };
  });
}

/** `implemented` per inventory item (derived; deferred items are never implemented here). */
export function implementedInventory(sources: InventorySources = shippedInventorySources()): Readonly<Record<InventoryItemName, boolean>> {
  return Object.freeze(Object.fromEntries(inventoryRegistrations(sources).map((row) => [row.item, row.implemented]))) as Readonly<Record<InventoryItemName, boolean>>;
}

/** The sources with ONE registration removed (for the flip proof). */
export function withoutRegistration(sources: InventorySources, ref: InventoryRegistrationRef): InventorySources {
  const omit = (record: Readonly<Record<string, unknown>>) => Object.fromEntries(Object.entries(record).filter(([key]) => key !== ref.id));
  switch (ref.source) {
    case "emitter": return { ...sources, emitters: { has: (id: string) => id !== ref.id && sources.emitters.has(id) } };
    case "validator": return { ...sources, validators: omit(sources.validators) };
    case "leg": return { ...sources, legs: sources.legs.filter((entry) => entry.inventory !== ref.id) };
    case "step": return { ...sources, steps: omit(sources.steps) };
    case "route": return { ...sources, routes: omit(sources.routes) };
    case "acp-peer": return { ...sources, acpPeers: omit(sources.acpPeers) };
  }
}
