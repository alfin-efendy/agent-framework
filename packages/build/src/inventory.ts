// The emitter/validator inventory registration (spec 16.3): which shipped piece
// implements each of the 21 inventory items. `implemented` is DERIVED from the
// registries the build actually ships (the emitter registry, the validator
// registry, the install steps and the live legs), never written as a literal, so
// removing a registration flips the item. Offline validation is a separate fact
// (the `[inventory:<item>]` tagged tests), and live provisioning another (the live
// legs on the runner).

import { DEFERRED_INVENTORY, PHASE1_INVENTORY_ITEMS, type InventoryItemName } from "@afw/schemas";
import { defaultRegistry } from "./registry.ts";
import { TARGET_VALIDATORS } from "./validators/index.ts";
import { PHASE1_LIVE_LEGS } from "./hosts/legs.ts";
import { installIntoCodex, stageCodexMarketplace, trustCodexPluginHooks } from "./installs/codex.ts";
import { runHermesInstallScanner } from "./installs/hermes.ts";
import { CURSOR_GENERIC_ACP_PATH, installIntoCopilot, installIntoCursor } from "./installs/portable-hosts.ts";
import { runCodexPortableConformance } from "./codex-portable.ts";

/** What kind of shipped piece implements an item. */
export type InventoryPieceKind = "emitter" | "loader-fixture" | "validator" | "install-scanner" | "trust-step" | "install" | "acp-path" | "deferred";

/** One registration row: the item, the piece kind, where it lives, and its derived presence. */
export interface InventoryRegistration {
  readonly item: InventoryItemName;
  readonly kind: InventoryPieceKind;
  /** The module and export (or registry key) that implements the item. */
  readonly ref: string;
  /** Derived from the shipped registries; `false` for a deferred item. */
  readonly implemented: boolean;
}

/** The shipped registries the derivation reads (injectable so a test can remove one). */
export interface InventorySources {
  readonly emitters: { has(id: string): boolean };
  readonly validators: Readonly<Record<string, unknown>>;
  readonly legs: readonly { readonly inventory: InventoryItemName }[];
}

/** The registries the build actually ships. */
export function shippedInventorySources(): InventorySources {
  return { emitters: defaultRegistry(), validators: TARGET_VALIDATORS, legs: PHASE1_LIVE_LEGS };
}

/** The registration of every inventory item, in report order. */
export function inventoryRegistrations(sources: InventorySources = shippedInventorySources()): InventoryRegistration[] {
  const emitters = sources.emitters;
  const TARGET_VALIDATORS = sources.validators;
  const legFor = (item: InventoryItemName) => sources.legs.some((leg) => leg.inventory === item);
  const rows: Record<InventoryItemName, Omit<InventoryRegistration, "item">> = {
    portable: { kind: "emitter", ref: "emitters/portable.ts portableEmitter + validators/portable.ts", implemented: emitters.has("portable") && typeof TARGET_VALIDATORS["portable"] === "function" },
    opencode: { kind: "emitter", ref: "emitters/opencode.ts opencodeEmitter + validators/portable.ts", implemented: emitters.has("opencode") && typeof TARGET_VALIDATORS["opencode"] === "function" },
    hermes: { kind: "emitter", ref: "emitters/hermes.ts hermesEmitter", implemented: emitters.has("hermes") },
    "hermes-loader": { kind: "loader-fixture", ref: "hosts/legs.ts hermesLoaderLeg", implemented: legFor("hermes-loader") },
    "hermes-validator": { kind: "validator", ref: "validators/hermes.ts validateHermesRoot", implemented: typeof TARGET_VALIDATORS["hermes"] === "function" },
    "hermes-install-scanner": { kind: "install-scanner", ref: "installs/hermes.ts runHermesInstallScanner", implemented: typeof runHermesInstallScanner === "function" && legFor("hermes-install-scanner") },
    antigravity: { kind: "emitter", ref: "emitters/antigravity.ts antigravityEmitter", implemented: emitters.has("antigravity") },
    "antigravity-loader": { kind: "loader-fixture", ref: "hosts/legs.ts antigravityLoaderLeg", implemented: legFor("antigravity-loader") },
    "antigravity-validator": { kind: "validator", ref: "validators/antigravity.ts validateAntigravityRoot", implemented: typeof TARGET_VALIDATORS["antigravity"] === "function" },
    pi: { kind: "emitter", ref: "emitters/pi.ts piEmitter", implemented: emitters.has("pi") },
    "pi-loader": { kind: "loader-fixture", ref: "hosts/legs.ts piLoaderLeg", implemented: legFor("pi-loader") },
    "pi-validator": { kind: "validator", ref: "validators/pi.ts validatePiRoot", implemented: typeof TARGET_VALIDATORS["pi"] === "function" },
    "codex-native-hook": { kind: "trust-step", ref: "installs/codex.ts trustCodexPluginHooks", implemented: typeof trustCodexPluginHooks === "function" },
    "codex-native": { kind: "emitter", ref: "emitters/codex.ts codexEmitter + validators/codex.ts + hosts/codex.ts codexLoaderLeg", implemented: emitters.has("codex") && typeof TARGET_VALIDATORS["codex"] === "function" && legFor("codex-native") },
    "codex-portable-install": { kind: "install", ref: "installs/codex.ts stageCodexMarketplace + installIntoCodex; codex-portable.ts runCodexPortableConformance", implemented: typeof stageCodexMarketplace === "function" && typeof installIntoCodex === "function" && typeof runCodexPortableConformance === "function" },
    "cursor-portable-install": { kind: "install", ref: "installs/portable-hosts.ts installIntoCursor + emitters/portable.ts (.cursor-plugin)", implemented: typeof installIntoCursor === "function" && legFor("cursor-portable-install") },
    "cursor-generic-acp": { kind: "acp-path", ref: "installs/portable-hosts.ts CURSOR_GENERIC_ACP_PATH", implemented: CURSOR_GENERIC_ACP_PATH.driver === "acp-generic" && CURSOR_GENERIC_ACP_PATH.args.length > 0 },
    "copilot-cli-portable-install": { kind: "install", ref: "installs/portable-hosts.ts installIntoCopilot + emitters/portable.ts (com.github.copilot)", implemented: typeof installIntoCopilot === "function" && legFor("copilot-cli-portable-install") },
    gemini: { kind: "deferred", ref: "deferred to the phase that provisions Gemini CLI", implemented: false },
    kimi: { kind: "deferred", ref: "deferred to the phase that provisions Kimi", implemented: false },
    skills: { kind: "deferred", ref: "deferred to the phase that ships targets/skills", implemented: false },
  };
  return PHASE1_INVENTORY_ITEMS.map((item) => ({ item, ...rows[item], implemented: (DEFERRED_INVENTORY as readonly string[]).includes(item) ? false : rows[item].implemented }));
}

/** `implemented` per inventory item (derived; deferred items are never implemented here). */
export function implementedInventory(sources: InventorySources = shippedInventorySources()): Readonly<Record<InventoryItemName, boolean>> {
  return Object.freeze(Object.fromEntries(inventoryRegistrations(sources).map((row) => [row.item, row.implemented]))) as Readonly<Record<InventoryItemName, boolean>>;
}
