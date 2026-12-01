// The concrete trusted model-family resolver (spec section 11; plan phase-1-wave-6-7
// section 1.1 item 3, task W6-XMV deliverable 3).
//
// `contracts/model-family.ts` fixes the `ModelFamilyResolver` interface, the closed
// family vocabulary (`MODEL_FAMILIES`) and the two decision rules. This module is the
// concrete resolver the composition root injects. It maps:
//
//   - a routing LABEL (a project profile, a route-table entry, a harness whose model is
//     pinned, or a trusted model id) to a family, through the trusted routing tables
//     only — a label that no table names is UNKNOWN, never guessed from its spelling;
//   - a TRANSPORT-observed model id to a family, through the trusted model table or a
//     provider qualifier the transport itself reported (`<family>/<model>` where the
//     provider segment is exactly a closed-vocabulary family id).
//
// Every table is supplied by trusted configuration at composition (the project
// configuration bound at the receiver, the route table, `scripts/pins.json`, the
// operator's model table); nothing comes from a workflow argument or a worker reply.
// Construction reads OWN data fields only — of the configuration, of every table and
// of every nested profile/route entry — so an inherited or accessor field (a
// prototype's `model`, a getter) can never supply a value: such a configuration is
// malformed and throws. Every lookup is an own-property lookup on a frozen
// null-prototype copy, so an inherited name (`constructor`, `toString`, ...) never
// resolves. Every identity source a label or entry supplies must agree — the label
// tables, an entry's declared family, its model through the model table and its
// harness's pinned model — and any dissent (a label two sources resolve differently, a
// profile whose declared family or harness pin disagrees with its model, a model the
// table and its provider qualifier assign differently) resolves to `undefined`
// (UNKNOWN), which every caller refuses.

import { HARNESS_IDS, type HarnessId } from "@afw/schemas";
import { isModelFamily, type ModelFamily, type ModelFamilyResolver } from "../contracts/model-family.ts";
import { isObservedModelId, isRoutingLabel } from "./label.ts";

export type { ModelFamily, ModelFamilyResolver };

/** One trusted routing entry (a profile or a route-table row): its model, harness and/or declared family. */
export interface TrustedRouteLabel {
  /** The model id the entry routes to (resolved through the trusted model table). */
  readonly model?: string;
  /** The harness the entry routes to (its pinned model must agree with `model`, and is used when `model` is absent). */
  readonly harness?: string;
  /** A family the trusted configuration declares for the entry (must agree with its model). */
  readonly family?: ModelFamily;
}

/** The trusted routing configuration the resolver is built from (composition-time only). */
export interface TrustedModelRouting {
  /** The trusted model table: model id → family. The authoritative source of a model's family. */
  readonly models?: Readonly<Record<string, ModelFamily>>;
  /** Named project profiles, bound at the trusted receiver when the run opens. */
  readonly profiles?: Readonly<Record<string, TrustedRouteLabel>>;
  /** Route-table labels (a route name → the model, harness and/or family its table fixes). */
  readonly routes?: Readonly<Record<string, TrustedRouteLabel>>;
  /** The pinned model id per harness (`scripts/pins.json` `models.<harness>.id`); `null` is unpinned. */
  readonly pinnedModels?: Readonly<Partial<Record<HarnessId, string | null>>>;
}

type Table<V> = Readonly<Record<string, V>>;

function own<V>(table: Table<V>, key: string): V | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * The OWN data value of `field` on a trusted configuration object, or `undefined` when
 * it names none. An inherited field (from any prototype) or an accessor is malformed
 * configuration and throws, so it can never supply a value.
 */
function ownField(value: object, field: string, where: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, field);
  if (descriptor === undefined) {
    if (field in value) throw new TypeError(`${where} inherits ${field} instead of declaring it as an own field`);
    return undefined;
  }
  if (!("value" in descriptor)) throw new TypeError(`${where} ${field} must be a data field, not an accessor`);
  return descriptor.value;
}

/** A frozen null-prototype copy of a table whose keys and (own data) values are validated. */
function copyTable<V>(input: Table<V> | undefined, what: string, check: (key: string, value: V) => void): Table<V> {
  const out = Object.create(null) as Record<string, V>;
  if (input === undefined) return Object.freeze(out);
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new TypeError(`the trusted ${what} table must be an object`);
  for (const key of Object.keys(input)) {
    const value = ownField(input, key, `the trusted ${what} table`) as V;
    check(key, value);
    out[key] = value;
  }
  return Object.freeze(out);
}

function checkFamily(value: unknown, where: string): void {
  if (!isModelFamily(value)) throw new TypeError(`${where} names ${JSON.stringify(value)}, which is not in the closed model-family vocabulary`);
}

/** Validate one nested profile/route entry from its OWN data fields only and return a frozen copy. */
function checkEntry(value: TrustedRouteLabel, where: string): TrustedRouteLabel {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${where} must be an object`);
  const label = (field: "model" | "harness"): string | undefined => {
    const raw = ownField(value, field, where);
    if (raw !== undefined && !isRoutingLabel(raw)) throw new TypeError(`${where} ${field} ${JSON.stringify(raw)} is not a routing label`);
    return raw as string | undefined;
  };
  const model = label("model");
  const harness = label("harness");
  const declared = ownField(value, "family", where);
  if (declared !== undefined) checkFamily(declared, where);
  const family = declared as ModelFamily | undefined;
  if (model === undefined && harness === undefined && family === undefined) throw new TypeError(`${where} names no model, harness or family`);
  return Object.freeze({ ...(model !== undefined ? { model } : {}), ...(harness !== undefined ? { harness } : {}), ...(family !== undefined ? { family } : {}) });
}

/** A resolution outcome: not named by a source, named and resolved, or named but unresolvable/ambiguous. */
type Lookup = { readonly named: false } | { readonly named: true; readonly family: ModelFamily | undefined };
const NOT_NAMED: Lookup = { named: false };

/** Combine the outcomes of every source that names a key: all must resolve, and to one family. */
function combine(lookups: readonly Lookup[]): ModelFamily | undefined {
  const named = lookups.filter((l): l is Extract<Lookup, { named: true }> => l.named);
  if (named.length === 0) return undefined;
  const first = named[0]!.family;
  return first !== undefined && named.every((l) => l.family === first) ? first : undefined;
}

/**
 * The trusted resolver. Construction validates every table (an out-of-vocabulary
 * family, a malformed label or model id throws, so a bad configuration fails closed at
 * composition instead of resolving silently).
 */
export class TrustedModelFamilyResolver implements ModelFamilyResolver {
  readonly #models: Table<ModelFamily>;
  readonly #profiles: Table<TrustedRouteLabel>;
  readonly #routes: Table<TrustedRouteLabel>;
  readonly #pinned: Table<string>;

  constructor(routing: TrustedModelRouting = {}) {
    if (routing === null || typeof routing !== "object" || Array.isArray(routing)) throw new TypeError("the trusted routing configuration must be an object");
    const table = <K extends keyof TrustedModelRouting>(name: K): TrustedModelRouting[K] =>
      ownField(routing, name, "the trusted routing configuration") as TrustedModelRouting[K];
    this.#models = copyTable(table("models"), "model", (key, value) => {
      if (!isObservedModelId(key)) throw new TypeError(`the trusted model table key ${JSON.stringify(key)} is not a model id`);
      checkFamily(value, `the trusted model ${key}`);
    });
    const entries = (input: Table<TrustedRouteLabel> | undefined, what: string): Table<TrustedRouteLabel> => {
      const checked = Object.create(null) as Record<string, TrustedRouteLabel>;
      copyTable(input, what, (key, value) => {
        if (!isRoutingLabel(key)) throw new TypeError(`the trusted ${what} label ${JSON.stringify(key)} is not a routing label`);
        checked[key] = checkEntry(value, `the trusted ${what} ${key}`);
      });
      return Object.freeze(checked);
    };
    this.#profiles = entries(table("profiles"), "profile");
    this.#routes = entries(table("routes"), "route");
    const pinned = Object.create(null) as Record<string, string>;
    copyTable(table("pinnedModels") as Table<string | null> | undefined, "pinned-model", (key, value) => {
      if (!(HARNESS_IDS as readonly string[]).includes(key)) throw new TypeError(`the pinned-model table key ${JSON.stringify(key)} is not a harness id`);
      if (value === null) return;
      if (!isRoutingLabel(value)) throw new TypeError(`the pinned model of ${key} is not a routing label`);
      pinned[key] = value;
    });
    this.#pinned = Object.freeze(pinned);
  }

  /** The family of a model id named by trusted configuration or reported by a transport. */
  #familyOfModel(modelId: string): ModelFamily | undefined {
    if (!isObservedModelId(modelId)) return undefined;
    const lookups: Lookup[] = [];
    const tabled = own(this.#models, modelId);
    if (tabled !== undefined) lookups.push({ named: true, family: tabled });
    // A provider-qualified id whose provider segment IS a closed-vocabulary family id.
    const slash = modelId.indexOf("/");
    if (slash > 0) {
      const provider = modelId.slice(0, slash);
      if (isModelFamily(provider)) lookups.push({ named: true, family: provider });
    }
    return combine(lookups);
  }

  /**
   * The family of one entry: EVERY identity source it supplies must agree — its declared
   * family, its model (through the model table) and its harness's pinned model. An
   * explicit model never hides a dissenting pin; a harness with no pin and no model names
   * no family (unknown).
   */
  #familyOfEntry(entry: TrustedRouteLabel): ModelFamily | undefined {
    const lookups: Lookup[] = [];
    if (entry.family !== undefined) lookups.push({ named: true, family: entry.family });
    if (entry.model !== undefined) lookups.push({ named: true, family: this.#familyOfModel(entry.model) });
    if (entry.harness !== undefined) {
      const pin = own(this.#pinned, entry.harness);
      if (pin !== undefined) lookups.push({ named: true, family: this.#familyOfModel(pin) });
      else if (entry.model === undefined) lookups.push({ named: true, family: undefined });
    }
    return combine(lookups);
  }

  familyOfLabel(label: string): ModelFamily | undefined {
    if (!isRoutingLabel(label)) return undefined;
    const profile = own(this.#profiles, label);
    const route = own(this.#routes, label);
    const pin = own(this.#pinned, label);
    const isPinnedModel = Object.values(this.#pinned).includes(label);
    const isTabledModel = own(this.#models, label) !== undefined;
    return combine([
      profile ? { named: true, family: this.#familyOfEntry(profile) } : NOT_NAMED,
      route ? { named: true, family: this.#familyOfEntry(route) } : NOT_NAMED,
      pin !== undefined ? { named: true, family: this.#familyOfModel(pin) } : NOT_NAMED,
      isPinnedModel || isTabledModel ? { named: true, family: this.#familyOfModel(label) } : NOT_NAMED,
    ]);
  }

  familyOfObservedModel(modelId: string): ModelFamily | undefined {
    return typeof modelId === "string" ? this.#familyOfModel(modelId) : undefined;
  }
}

/** Build the trusted resolver from composition-time routing configuration. */
export function createModelFamilyResolver(routing: TrustedModelRouting = {}): ModelFamilyResolver {
  return new TrustedModelFamilyResolver(routing);
}
