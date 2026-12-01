// The concrete trusted model-family resolver (spec section 11; plan phase-1-wave-6-7
// section 4, W6-XMV deliverable 3) composed with the contract's two decision rules.
//
// Labels resolve ONLY through the trusted routing tables (project profiles, route
// table, pinned models, the trusted model table); an unknown label, an unknown model,
// an ambiguous or inconsistent configuration resolves to `undefined`, which the
// contract refuses (zero dispatch before, a refused acceptance after). Model ids here
// are synthetic; families come from the closed `MODEL_FAMILIES` vocabulary.

import { describe, expect, test } from "bun:test";
import {
  admitCrossModelPair, observeCrossModelReply, MODEL_FAMILIES, UNKNOWN_FAMILY_STAMP,
} from "../src/contracts/model-family.ts";
import {
  createModelFamilyResolver, isObservedModelId, isRoutingLabel, TrustedModelFamilyResolver,
  type TrustedModelRouting, type TrustedRouteLabel,
} from "../src/routing/index.ts";

const MODELS = { "model-a-1": "anthropic", "model-o-1": "openai", "model-g-1": "google", "free-model-x": "minimax" } as const;
const PINS = { claude: "model-a-1", codex: "model-o-1", opencode: "free-model-x", agy: null } as const;
const ROUTING: TrustedModelRouting = {
  models: MODELS,
  profiles: {
    producer: { model: "model-a-1" },
    reviewer: { model: "model-o-1" },
    "same-as-producer": { model: "model-a-1" },
    "declared-family": { family: "google" },
    "harness-routed": { harness: "opencode" },
    inconsistent: { model: "model-a-1", family: "openai" },
    "unknown-model": { model: "model-unlisted" },
  },
  routes: { "review-route": { model: "model-g-1" } },
  pinnedModels: PINS,
};

describe("routing-label and observed-model grammars", () => {
  test("a routing label is a bounded run of letters, digits and ._:/@+- starting alphanumerically", () => {
    for (const ok of ["producer", "tier-strong", "claude-cli:m-1", "anthropic/model-a-1", "a", "x".repeat(128)]) expect(isRoutingLabel(ok)).toBe(true);
    for (const bad of ["", " producer", "two words", "-lead", "_x", "x".repeat(129), "a\nb", 7, null, undefined, {}, ["p"]]) {
      expect(isRoutingLabel(bad)).toBe(false);
    }
  });

  test("an observed model id has no whitespace or control character and at most 256 characters", () => {
    for (const ok of ["model-a-1", "provider/model[1m]", "x".repeat(256)]) expect(isObservedModelId(ok)).toBe(true);
    for (const bad of ["", "has space", "tab\there", "x".repeat(257), 3, undefined]) expect(isObservedModelId(bad)).toBe(false);
  });
});

describe("the trusted resolver maps labels and observed models over the closed vocabulary", () => {
  const resolver = createModelFamilyResolver(ROUTING);

  test("a profile, a route, a pinned harness, a pinned model and a tabled model each resolve through trusted tables", () => {
    expect(resolver.familyOfLabel("producer")).toBe("anthropic");
    expect(resolver.familyOfLabel("reviewer")).toBe("openai");
    expect(resolver.familyOfLabel("declared-family")).toBe("google");
    expect(resolver.familyOfLabel("harness-routed")).toBe("minimax"); // the harness's pinned model
    expect(resolver.familyOfLabel("review-route")).toBe("google");
    expect(resolver.familyOfLabel("codex")).toBe("openai"); // a harness whose model is pinned
    expect(resolver.familyOfLabel("free-model-x")).toBe("minimax"); // a pinned model id
    expect(resolver.familyOfLabel("model-g-1")).toBe("google"); // a trusted model id
    for (const family of [resolver.familyOfLabel("producer"), resolver.familyOfLabel("reviewer")]) expect(MODEL_FAMILIES).toContain(family!);
  });

  test("a label no trusted table names is UNKNOWN — never guessed from its spelling", () => {
    for (const label of ["anthropic", "openai", "unregistered", "agy", "model-unlisted", "constructor", "toString", "__proto__", "", "two words"]) {
      expect(resolver.familyOfLabel(label)).toBeUndefined();
    }
  });

  test("an inconsistent or unresolvable entry is UNKNOWN (fail closed)", () => {
    expect(resolver.familyOfLabel("inconsistent")).toBeUndefined(); // declared family disagrees with its model
    expect(resolver.familyOfLabel("unknown-model")).toBeUndefined(); // routes to a model the table does not know
    const ambiguous = createModelFamilyResolver({ models: { "model-a-1": "anthropic", "model-o-1": "openai" },
      profiles: { shared: { model: "model-a-1" } }, routes: { shared: { model: "model-o-1" } } });
    expect(ambiguous.familyOfLabel("shared")).toBeUndefined(); // two sources disagree
    const agreeing = createModelFamilyResolver({ models: { "model-a-1": "anthropic", "model-a-2": "anthropic" },
      profiles: { shared: { model: "model-a-1" } }, routes: { shared: { model: "model-a-2" } } });
    expect(agreeing.familyOfLabel("shared")).toBe("anthropic"); // two sources agree
  });

  test("an observed model resolves through the trusted table or a closed-vocabulary provider qualifier only", () => {
    expect(resolver.familyOfObservedModel("model-o-1")).toBe("openai");
    expect(resolver.familyOfObservedModel("openai/any-model")).toBe("openai"); // the transport-reported provider IS a family id
    expect(resolver.familyOfObservedModel("aggregator/model-a-1")).toBeUndefined(); // an aggregator provider is not a family
    expect(resolver.familyOfObservedModel("model-unlisted")).toBeUndefined();
    expect(resolver.familyOfObservedModel("has space")).toBeUndefined();
    expect(resolver.familyOfObservedModel(undefined as unknown as string)).toBeUndefined();
    const conflicting = createModelFamilyResolver({ models: { "openai/model-x": "anthropic" } });
    expect(conflicting.familyOfObservedModel("openai/model-x")).toBeUndefined(); // table and qualifier disagree
  });

  test("an unknown or malformed configuration fails at construction, not at resolution", () => {
    expect(() => new TrustedModelFamilyResolver({ models: { "model-a-1": "family-blue" as never } })).toThrow("closed model-family vocabulary");
    expect(() => new TrustedModelFamilyResolver({ profiles: { "bad label": { model: "m" } } })).toThrow("not a routing label");
    expect(() => new TrustedModelFamilyResolver({ profiles: { p: {} } })).toThrow("names no model, harness or family");
    expect(() => new TrustedModelFamilyResolver({ pinnedModels: { "not-a-harness": "m" } as never })).toThrow("not a harness id");
    expect(() => new TrustedModelFamilyResolver({ profiles: { p: { family: "nobody" as never } } })).toThrow("closed model-family vocabulary");
  });

  test("a nested entry is read from its OWN fields: an inherited or accessor field throws at construction", () => {
    // Each field below would resolve if read through the prototype chain or a getter.
    const inherited = Object.create({ model: "model-a-1" }) as TrustedRouteLabel;
    expect(() => new TrustedModelFamilyResolver({ models: MODELS, profiles: { p: inherited } })).toThrow("inherits model");
    const inheritedFamily = Object.assign(Object.create({ family: "openai" }), { model: "model-a-1" }) as TrustedRouteLabel;
    expect(() => new TrustedModelFamilyResolver({ models: MODELS, routes: { r: inheritedFamily } })).toThrow("inherits family");
    class EntryWithAccessor { get harness(): string { return "codex"; } }
    expect(() => new TrustedModelFamilyResolver({ pinnedModels: PINS, profiles: { p: new EntryWithAccessor() } })).toThrow("inherits harness");
    const ownAccessor = Object.defineProperty({}, "model", { get: () => "model-a-1", enumerable: true }) as TrustedRouteLabel;
    expect(() => new TrustedModelFamilyResolver({ models: MODELS, profiles: { p: ownAccessor } })).toThrow("not an accessor");
    // An inherited table or table row is malformed the same way.
    const inheritedTables = Object.create({ profiles: { p: { model: "model-a-1" } } }) as TrustedModelRouting;
    expect(() => new TrustedModelFamilyResolver(inheritedTables)).toThrow("inherits profiles");
    const accessorRow = Object.defineProperty({}, "model-a-1", { get: () => "anthropic", enumerable: true }) as Record<string, "anthropic">;
    expect(() => new TrustedModelFamilyResolver({ models: accessorRow })).toThrow("not an accessor");
    // The control: the same entries written as own data fields resolve.
    expect(createModelFamilyResolver({ models: MODELS, profiles: { p: { model: "model-a-1" } } }).familyOfLabel("p")).toBe("anthropic");
  });

  test("every identity source an entry supplies must agree: an explicit model never hides a dissenting harness pin", () => {
    const pins = { claude: "model-a-1", codex: "model-o-1", agy: null } as const;
    const models = { "model-a-1": "anthropic", "model-o-1": "openai", "model-o-2": "openai" } as const;
    const dissent = createModelFamilyResolver({ models, pinnedModels: pins,
      profiles: { p: { model: "model-a-1", harness: "codex" } }, routes: { r: { model: "model-o-1", harness: "claude", family: "openai" } } });
    expect(dissent.familyOfLabel("p")).toBeUndefined(); // the model is anthropic, the harness pin openai
    expect(dissent.familyOfLabel("r")).toBeUndefined(); // the declared family and model agree, the pin dissents
    const agree = createModelFamilyResolver({ models, pinnedModels: pins,
      profiles: { p: { model: "model-o-2", harness: "codex" }, unpinned: { model: "model-o-2", harness: "agy" }, bare: { harness: "agy" } } });
    expect(agree.familyOfLabel("p")).toBe("openai"); // model and pin are both openai
    expect(agree.familyOfLabel("unpinned")).toBe("openai"); // an unpinned harness supplies no identity to dissent with
    expect(agree.familyOfLabel("bare")).toBeUndefined(); // ...and alone names no family
    expect(admitCrossModelPair(dissent, "p", "r")).toEqual({ admitted: false, refusal: "missing-model-family" });
  });

  test("the resolver's tables are copied: mutating the input after construction changes nothing", () => {
    const models: Record<string, "anthropic" | "openai"> = { "model-a-1": "anthropic" };
    const isolated = createModelFamilyResolver({ models, profiles: { p: { model: "model-a-1" } } });
    models["model-a-1"] = "openai";
    expect(isolated.familyOfLabel("p")).toBe("anthropic");
  });
});

describe("the contract rules over the concrete resolver", () => {
  const resolver = createModelFamilyResolver(ROUTING);

  test("pre-dispatch: distinct known families admit; same family or an unknown label refuses", () => {
    expect(admitCrossModelPair(resolver, "producer", "reviewer")).toEqual({ admitted: true, family: "anthropic", peerFamily: "openai" });
    expect(admitCrossModelPair(resolver, "producer", "same-as-producer")).toEqual({ admitted: false, refusal: "same-model-family" });
    expect(admitCrossModelPair(resolver, "producer", "codex")).toEqual({ admitted: true, family: "anthropic", peerFamily: "openai" });
    expect(admitCrossModelPair(resolver, "producer", "unregistered")).toEqual({ admitted: false, refusal: "missing-model-family" });
    expect(admitCrossModelPair(resolver, "inconsistent", "reviewer")).toEqual({ admitted: false, refusal: "missing-model-family" });
  });

  test("post-settlement: the transport-observed model's family is stamped and compared with the resolved one", () => {
    expect(observeCrossModelReply(resolver, "anthropic", "model-a-1")).toEqual({
      stamp: { __resolvedFamily: "anthropic", __observedFamily: "anthropic", __observedModel: "model-a-1" },
    });
    expect(observeCrossModelReply(resolver, "anthropic", "model-o-1")).toEqual({
      stamp: { __resolvedFamily: "anthropic", __observedFamily: "openai", __observedModel: "model-o-1" }, refusal: "observed-family-mismatch",
    });
    expect(observeCrossModelReply(resolver, "anthropic", "model-unlisted")).toEqual({
      stamp: { __resolvedFamily: "anthropic", __observedFamily: UNKNOWN_FAMILY_STAMP, __observedModel: "model-unlisted" }, refusal: "observed-family-unknown",
    });
    expect(observeCrossModelReply(resolver, "anthropic", undefined)).toEqual({
      stamp: { __resolvedFamily: "anthropic", __observedFamily: UNKNOWN_FAMILY_STAMP }, refusal: "observed-family-unknown",
    });
  });
});
