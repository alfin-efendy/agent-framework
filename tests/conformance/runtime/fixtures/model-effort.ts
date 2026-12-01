// Subject 5.I — Model and effort inheritance (spec section 5).
//
// F7 resolves model and effort INDEPENDENTLY (each field from a possibly different
// source: explicit option, selected profile, inherited host, configured default) using
// DISTINCT values per source, asserted on the precedence record, the journal AND the
// actual transport wire — on BOTH the `fake` driver seam and a recording ACP protocol
// transport (so an adapter, not only the fake seam, observes the matrix). F23 selects a
// project profile DISTINCT from the configured default while the host supplies different
// values: the selected profile wins over the host unoverridden, a matching qualified
// model wins over the profile and routes to a peer DISTINCT from the run default, and a
// conflicting harness/qualifier pair throws routing-conflict before dispatch. F24 routes
// a qualified selection AWAY from the run default through the supervisor to TWO recording
// transports (acp-generic and opencode), asserts the negotiated model/effort on each
// wire, and refuses an unsupported effort (setting-unsupported) before prompting.

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual, envelopeCode } from "./_assert.ts";
import { journalOf, recordsOfKind } from "../_harness.ts";
import { makeSupervisor, WRITE } from "../_support.ts";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import { OpenCodeDriver, readOnlyGrant, type DispatchRequest, type DriverContext } from "@afw/workflow";
import { offlineAcp } from "../../../../packages/workflow/test/support/offline-drivers.ts";
import { acpContext, RecordingAcpTransport, RecordingOpenCodeTransport } from "../../../../packages/workflow/test/support/acp-transports.ts";

/** An offline OpenCode driver that supplies the in-process ACP context (mirrors offlineAcp). */
function offlineOpenCode(transport: RecordingOpenCodeTransport) {
  return new (class extends OpenCodeDriver {
    override dispatch(req: DispatchRequest, ctx?: DriverContext) {
      return super.dispatch(req, ctx ?? acpContext(transport, req, "tool", "opencode", transport.route));
    }
  })(transport);
}

// --- F7 -------------------------------------------------------------------------

interface Resolved {
  readonly modelRule: string;
  readonly modelValue: string;
  readonly effortRule: string;
  readonly effortValue: string;
  readonly journalModel: string;
  readonly journalEffort: string;
  readonly wireModel: string;
  readonly wireEffort: string;
}

const DEFAULT_PROFILE = { model: "def-m", effort: "def-e" };
const PROF = { model: "prof-m", effort: "prof-e" };
const HOST = { model: "host-m", effort: "host-e" };

/** Resolve model+effort for one `agent('p', <callOpts>)` call on the FAKE seam; capture precedence, journal AND wire. */
async function resolveAt(callOpts: string, o: { profile?: { model: string; effort: string }; host?: { model: string; effort: string } } = {}): Promise<Resolved> {
  const wire = { model: "", effort: "" };
  const driver = new FakeDriver({ defaultResponse: (req) => { wire.model = req.model; wire.effort = req.effort; return { kind: "value", value: "ok" }; } });
  const { supervisor, workRoot } = makeSupervisor("f7", { fake: driver }, { defaultProfile: DEFAULT_PROFILE });
  const result = await supervisor.run(
    {
      script: `async function run(){ return await agent('p'${callOpts ? `, ${callOpts}` : ""}); }`,
      scriptId: "f7", args: null, driverId: "fake", callerGrant: WRITE,
      ...(o.profile ? { profile: o.profile } : {}),
      ...(o.host ? { hostInherited: o.host } : {}),
    },
    WRITE,
  );
  const dispatch = recordsOfKind(journalOf(workRoot, result.runId), "dispatch")[0]!;
  const resolved = result.precedence[Object.keys(result.precedence)[0]!]!;
  return {
    modelRule: resolved.model.rule, modelValue: resolved.model.value,
    effortRule: resolved.effort.rule, effortValue: resolved.effort.value,
    journalModel: dispatch.model, journalEffort: dispatch.effort,
    wireModel: wire.model, wireEffort: wire.effort,
  };
}

interface AcpResolved {
  readonly modelRule: string;
  readonly model: string;
  readonly effortRule: string;
  readonly effort: string;
  readonly wire: string[];
  readonly prompts: number;
}

/** Resolve the same precedence on a recording ACP PROTOCOL transport; capture the negotiated wire controls. */
async function resolveOnAcp(label: string, callOpts: string, o: { profile?: { model: string; effort: string }; host?: { model: string; effort: string }; def?: { model: string; effort: string } }): Promise<AcpResolved> {
  const transport = new RecordingAcpTransport({ reply: () => ({ kind: "text", text: "ok" }) });
  const { supervisor, workRoot } = makeSupervisor(label, { "acp-generic": offlineAcp(transport, "tool") }, o.def ? { defaultProfile: o.def } : {});
  const result = await supervisor.run(
    {
      script: `async function run(){ return await agent('p'${callOpts ? `, ${callOpts}` : ""}); }`,
      scriptId: label, args: null, driverId: "acp-generic", callerGrant: readOnlyGrant(),
      ...(o.profile ? { profile: o.profile } : {}),
      ...(o.host ? { hostInherited: o.host } : {}),
    },
    readOnlyGrant(),
  );
  void workRoot;
  const resolved = result.precedence[Object.keys(result.precedence)[0]!]!;
  return { modelRule: resolved.model.rule, model: resolved.model.value, effortRule: resolved.effort.rule, effort: resolved.effort.value, wire: transport.wireControls, prompts: transport.prompts };
}

export const f7: Fixture = defineFixture<Resolved>({
  id: "F7",
  subject: "5.I",
  title: "model and effort resolve INDEPENDENTLY per field (explicit/profile/host/default); the winning values reach the journal AND the wire — on the fake seam and a recording ACP protocol transport",
  guarantee: (r) =>
    r.modelRule === "explicit" && r.modelValue === "exp-m" && r.effortRule === "explicit" && r.effortValue === "exp-e" &&
    r.wireModel === "exp-m" && r.wireEffort === "exp-e" && r.journalModel === "exp-m" && r.journalEffort === "exp-e",
  good: () => resolveAt("{ model: 'exp-m', effort: 'exp-e' }", { profile: PROF, host: HOST }),
  // Bad: with no explicit selectors the fields resolve by profile, not explicit.
  bad: () => resolveAt("", { profile: PROF, host: HOST }),
  expected: async () => {
    const same = (r: Resolved) => r.wireModel === r.modelValue && r.wireEffort === r.effortValue && r.journalModel === r.modelValue && r.journalEffort === r.effortValue;
    // Each field at each precedence level, with the winning values on the journal AND the fake wire.
    const explicit = await resolveAt("{ model: 'exp-m', effort: 'exp-e' }", { profile: PROF, host: HOST });
    const profiled = await resolveAt("", { profile: PROF, host: HOST });
    const inherited = await resolveAt("", { host: HOST });
    const defaulted = await resolveAt("");
    for (const [label, r, rule, m, e] of [
      ["explicit", explicit, "explicit", "exp-m", "exp-e"],
      ["profile", profiled, "profile", "prof-m", "prof-e"],
      ["host", inherited, "host-inherited", "host-m", "host-e"],
      ["default", defaulted, "default", "def-m", "def-e"],
    ] as const) {
      assertStrictEqual(r.modelRule, rule, `F7 ${label}: model resolves by ${rule}`);
      assertStrictEqual(r.modelValue, m, `F7 ${label}: model value ${m}`);
      assertStrictEqual(r.effortRule, rule, `F7 ${label}: effort resolves by ${rule}`);
      assertStrictEqual(r.effortValue, e, `F7 ${label}: effort value ${e}`);
      assert(same(r), `F7 ${label}: the resolved model/effort reach the journal AND the fake wire`);
    }
    // INDEPENDENT fields: model explicit while effort falls to the profile, and vice versa.
    const modelOnly = await resolveAt("{ model: 'exp-m' }", { profile: PROF, host: HOST });
    assertStrictEqual(modelOnly.modelRule, "explicit", "F7 model is explicit while effort is not");
    assertStrictEqual(modelOnly.modelValue, "exp-m", "F7 the explicit model wins");
    assertStrictEqual(modelOnly.effortRule, "profile", "F7 effort independently falls to the profile");
    assertStrictEqual(modelOnly.effortValue, "prof-e", "F7 the profile effort wins where effort is not explicit");
    assert(same(modelOnly), "F7 the independently-resolved pair reaches the fake wire");
    const effortOnly = await resolveAt("{ effort: 'exp-e' }", { profile: PROF, host: HOST });
    assertStrictEqual(effortOnly.effortRule, "explicit", "F7 effort is explicit while model is not");
    assertStrictEqual(effortOnly.effortValue, "exp-e", "F7 the explicit effort wins");
    assertStrictEqual(effortOnly.modelRule, "profile", "F7 model independently falls to the profile");
    assertStrictEqual(effortOnly.modelValue, "prof-m", "F7 the profile model wins where model is not explicit");
    assert(same(effortOnly), "F7 the independently-resolved pair reaches the fake wire");

    // The SAME precedence matrix observed on a recording ACP PROTOCOL transport: each
    // winning model/effort is applied through `session/set_config_option` on the wire.
    for (const [label, callOpts, o, rule, m, e] of [
      ["explicit", "{ model: 'exp-m', effort: 'exp-e' }", { profile: PROF, host: HOST, def: DEFAULT_PROFILE }, "explicit", "exp-m", "exp-e"],
      ["profile", "", { profile: PROF, host: HOST, def: DEFAULT_PROFILE }, "profile", "prof-m", "prof-e"],
      ["host", "", { host: HOST, def: DEFAULT_PROFILE }, "host-inherited", "host-m", "host-e"],
      ["default", "", { def: DEFAULT_PROFILE }, "default", "def-m", "def-e"],
    ] as const) {
      const r = await resolveOnAcp(`f7-acp-${label}`, callOpts, o);
      assertStrictEqual(r.modelRule, rule, `F7 ${label} (ACP): model resolves by ${rule}`);
      assertStrictEqual(r.model, m, `F7 ${label} (ACP): model value ${m}`);
      assertStrictEqual(r.effortRule, rule, `F7 ${label} (ACP): effort resolves by ${rule}`);
      assertStrictEqual(r.effort, e, `F7 ${label} (ACP): effort value ${e}`);
      assertStrictEqual(r.prompts, 1, `F7 ${label} (ACP): one prompt`);
      assert(r.wire.some((c) => c.includes(`model=${m}`) && c.includes(`effort=${e}`)), `F7 ${label} (ACP): the winning model=${m}/effort=${e} reach the protocol wire, got ${JSON.stringify(r.wire)}`);
    }
    // INDEPENDENT fields on the ACP wire: model explicit while effort falls to the profile.
    const mixed = await resolveOnAcp("f7-acp-mixed", "{ model: 'exp-m' }", { profile: PROF, host: HOST, def: DEFAULT_PROFILE });
    assert(mixed.wire.some((c) => c.includes("model=exp-m") && c.includes("effort=prof-e")), `F7 the independently-resolved pair (explicit model, profile effort) reaches the ACP wire, got ${JSON.stringify(mixed.wire)}`);
  },
});

// --- F23 ------------------------------------------------------------------------

// Three DISTINCT sources: the configured default profile, the selected project profile
// and the inherited host. The selected profile must differ from BOTH the default and the host.
const DEFAULT_P23 = { model: "def-m" };
const SELECTED_P23 = { model: "sel-m" };
const HOST_P23 = { model: "host-m" };

interface RoutingEvidence {
  readonly status: string;
  readonly modelRule: string | undefined;
  readonly model: string | undefined;
  readonly driver: string | undefined;
  readonly wireModelFake: string | undefined;
  readonly wireAcp: string[];
  readonly conflictCode: string | undefined;
  readonly dispatchCount: number;
}

/**
 * Route `agent('p', <callOpts>)` with a selected profile DISTINCT from the configured
 * default, while the host supplies a third value. Two peers are registered: `fake` (the
 * run default) and `acp-generic` (a DISTINCT peer a qualified model can select). Capture
 * the resolved + wire model on whichever peer dispatched, or the routing conflict.
 */
async function route(label: string, callOpts: string): Promise<RoutingEvidence> {
  const fakeWire = { model: "" };
  const fake = new FakeDriver({ defaultResponse: (req) => { fakeWire.model = req.model; return { kind: "value", value: "ok" }; } });
  const acpTransport = new RecordingAcpTransport({ reply: () => ({ kind: "text", text: "ok" }) });
  const { supervisor, workRoot } = makeSupervisor(label, { fake, "acp-generic": offlineAcp(acpTransport, "tool") }, { defaultProfile: DEFAULT_P23 });
  try {
    const result = await supervisor.run(
      { script: `async function run(){ return await agent('p'${callOpts ? `, ${callOpts}` : ""}); }`, scriptId: label, args: null, driverId: "fake", callerGrant: readOnlyGrant(), profile: SELECTED_P23, hostInherited: HOST_P23 },
      readOnlyGrant(),
    );
    const dispatches = recordsOfKind(journalOf(workRoot, result.runId), "dispatch");
    const resolved = Object.keys(result.precedence).length > 0 ? result.precedence[Object.keys(result.precedence)[0]!]! : undefined;
    return {
      status: result.status, modelRule: resolved?.model.rule, model: resolved?.model.value, driver: dispatches[0]?.driver,
      wireModelFake: fakeWire.model || undefined, wireAcp: acpTransport.wireControls, conflictCode: undefined, dispatchCount: dispatches.length,
    };
  } catch (error) {
    return {
      status: "failed", modelRule: undefined, model: undefined, driver: undefined, wireModelFake: undefined, wireAcp: acpTransport.wireControls,
      conflictCode: envelopeCode(error), dispatchCount: recordsOfKind(journalOf(workRoot, "run-0001"), "dispatch").length,
    };
  }
}

export const f23: Fixture = defineFixture<RoutingEvidence>({
  id: "F23",
  subject: "5.I",
  title: "a matching qualified model wins over the selected profile and routes to a peer DISTINCT from the run default (reaching that peer's wire); the selected profile wins over the host unoverridden; a conflicting harness/qualifier pair throws routing-conflict before dispatch",
  guarantee: (e) =>
    e.status === "completed" && e.modelRule === "explicit" && e.model === "m-1" && e.driver === "acp-generic" &&
    e.wireAcp.some((c) => c.includes("model=m-1")) && e.conflictCode === undefined,
  // Matching: explicit harness 'acp-generic' + qualified model 'acp-generic:m-1' routes to
  // the acp-generic peer (NOT the fake default), the explicit selector winning over the profile.
  good: () => route("f23-match", "{ harness: 'acp-generic', model: 'acp-generic:m-1' }"),
  // Bad: a conflicting harness/qualifier pair (harness 'acp-generic' vs qualifier 'other').
  bad: () => route("f23-conflict", "{ harness: 'acp-generic', model: 'other:m-1' }"),
  expected: async () => {
    // Unoverridden: the selected profile wins over the host (and the default), on the default peer.
    const selected = await route("f23-selected", "");
    assertStrictEqual(selected.status, "completed", "F23 the unoverridden selected-profile call completes");
    assertStrictEqual(selected.modelRule, "profile", "F23 the selected profile wins over the host and default");
    assertStrictEqual(selected.model, "sel-m", "F23 the selected profile's model is resolved");
    assertStrictEqual(selected.driver, "fake", "F23 the unoverridden call runs on the run default peer");
    assertStrictEqual(selected.wireModelFake, "sel-m", "F23 the selected profile's model reaches the default peer's wire");

    // Matching qualified model wins over the profile and routes to the DISTINCT acp-generic peer.
    const match = await route("f23-match-chk", "{ harness: 'acp-generic', model: 'acp-generic:m-1' }");
    assertStrictEqual(match.modelRule, "explicit", "F23 the qualified model wins over the selected profile");
    assertStrictEqual(match.model, "m-1", "F23 the stripped qualified model is resolved");
    assertStrictEqual(match.driver, "acp-generic", "F23 the matching selection routes to the peer distinct from the run default");
    assert(match.wireAcp.some((c) => c.includes("model=m-1")), `F23 the stripped model reaches the acp-generic wire, got ${JSON.stringify(match.wireAcp)}`);
    assertStrictEqual(match.dispatchCount, 1, "F23 the matching selection dispatches once");

    // A conflicting harness/qualifier pair throws routing-conflict before any dispatch.
    const conflict = await route("f23-conflict-chk", "{ harness: 'acp-generic', model: 'other:m-1' }");
    assertStrictEqual(conflict.conflictCode, "routing-conflict", "F23 a conflicting harness/qualifier pair throws routing-conflict");
    assertStrictEqual(conflict.dispatchCount, 0, "F23 a routing conflict writes zero dispatch");
    assertEqual(conflict.wireAcp, [], "F23 a routing conflict negotiates no wire control");
  },
});

// --- F24 ------------------------------------------------------------------------

interface WireEvidence {
  readonly status: string;
  readonly prompts: number;
  readonly wireControls: string[];
  readonly settleFailure: string | undefined;
  readonly driver: string | undefined;
}

/**
 * Route a QUALIFIED model/effort through the supervisor to a recording ACP transport,
 * SELECTING acp-generic AWAY from the run default (`fake`). Observe the negotiated wire
 * controls, the selected peer and any pre-prompt refusal.
 */
async function runAcpWire(opts: { offer: { models: string[]; efforts: string[] }; model: string; effort: string }): Promise<WireEvidence> {
  const transport = new RecordingAcpTransport({ offer: opts.offer, reply: () => ({ kind: "text", text: "ok" }) });
  const { supervisor, workRoot } = makeSupervisor("f24-acp", { fake: new FakeDriver({}), "acp-generic": offlineAcp(transport, "tool") });
  const result = await supervisor.run(
    { script: `async function run(){ return await agent('p', { harness: 'acp-generic', model: 'acp-generic:${opts.model}', effort: '${opts.effort}' }); }`, scriptId: "f24-acp", args: null, driverId: "fake", callerGrant: readOnlyGrant() },
    readOnlyGrant(),
  );
  const dispatch = recordsOfKind(journalOf(workRoot, result.runId), "dispatch")[0];
  const settle = recordsOfKind(journalOf(workRoot, result.runId), "settle")[0];
  return { status: result.status, prompts: transport.prompts, wireControls: transport.wireControls, settleFailure: settle?.failure?.code, driver: dispatch?.driver };
}

/** Route the SAME qualified selection through a SECOND transport (opencode) to assert its route-specific wire encoding. */
async function runOpenCodeWire(opts: { offer: { models: string[]; efforts: string[] }; model: string; effort: string }): Promise<WireEvidence> {
  const transport = new RecordingOpenCodeTransport({ route: "opencode-acp", offer: opts.offer, reply: () => ({ kind: "text", text: "ok" }) });
  const { supervisor, workRoot } = makeSupervisor("f24-oc", { opencode: offlineOpenCode(transport) });
  const result = await supervisor.run(
    { script: `async function run(){ return await agent('p', { harness: 'opencode', model: 'opencode:${opts.model}', effort: '${opts.effort}' }); }`, scriptId: "f24-oc", args: null, driverId: "opencode", callerGrant: readOnlyGrant() },
    readOnlyGrant(),
  );
  const dispatch = recordsOfKind(journalOf(workRoot, result.runId), "dispatch")[0];
  const settle = recordsOfKind(journalOf(workRoot, result.runId), "settle")[0];
  return { status: result.status, prompts: transport.prompts, wireControls: transport.wireControls, settleFailure: settle?.failure?.code, driver: dispatch?.driver };
}

export const f24: Fixture = defineFixture<WireEvidence>({
  id: "F24",
  subject: "5.I",
  title: "a qualified model routed through the supervisor AWAY from the run default negotiates the stripped model/effort on the ACP wire (one prompt); an unavailable effort is setting-unsupported before prompting (zero prompts)",
  guarantee: (e) => e.status === "completed" && e.prompts === 1 && e.driver === "acp-generic" && e.wireControls.some((c) => c.includes("model=m-1") && c.includes("effort=low")),
  good: () => runAcpWire({ offer: { models: ["m-1"], efforts: ["low"] }, model: "m-1", effort: "low" }),
  // Bad: the requested effort is not advertised, so the route refuses before prompting.
  bad: () => runAcpWire({ offer: { models: ["m-1"], efforts: ["low"] }, model: "m-1", effort: "high" }),
  expected: async ([good]) => {
    // Selection away from the run default (`fake`): the qualified selection dispatches on acp-generic.
    assertStrictEqual(good!.driver, "acp-generic", "F24 the qualified selection routes away from the run default to acp-generic");
    assertStrictEqual(good!.prompts, 1, "F24 the confirmed control dispatches exactly one prompt");
    assert(good!.wireControls.some((c) => c.includes("model=m-1") && c.includes("effort=low")), "F24 the stripped qualified model and the effort are negotiated on the acp-generic wire");

    // A SECOND applicable transport (opencode) negotiates the same pair with its route-specific encoding.
    const oc = await runOpenCodeWire({ offer: { models: ["m-1"], efforts: ["low"] }, model: "m-1", effort: "low" });
    assertStrictEqual(oc.status, "completed", "F24 the opencode route completes");
    assertStrictEqual(oc.prompts, 1, "F24 the opencode route dispatches exactly one prompt");
    assertStrictEqual(oc.driver, "opencode", "F24 the opencode selection routes to the opencode peer");
    assert(oc.wireControls.some((c) => c.includes("opencode-acp") && c.includes("model=m-1") && c.includes("effort=low")), `F24 the opencode route negotiates its route-specific wire control, got ${JSON.stringify(oc.wireControls)}`);

    // An unavailable effort on a capable route is setting-unsupported before prompting.
    const refused = await runAcpWire({ offer: { models: ["m-1"], efforts: ["low"] }, model: "m-1", effort: "high" });
    assertStrictEqual(refused.settleFailure, "setting-unsupported", "F24 an unavailable effort is setting-unsupported");
    assertStrictEqual(refused.prompts, 0, "F24 a refused setting writes zero prompts");
    assertEqual(refused.wireControls, [], "F24 a refused setting records no confirmed wire control");
  },
});
