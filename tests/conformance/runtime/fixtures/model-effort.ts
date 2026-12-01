// Subject 5.I — Model and effort inheritance (spec section 5).
//
// F7 resolves model and effort INDEPENDENTLY (each field from a possibly different
// source: explicit option, selected profile, inherited host, configured default) using
// DISTINCT values per source, asserted on the precedence record, the journal AND the
// actual transport wire — on BOTH the `fake` driver seam and a recording ACP protocol
// transport (so an adapter, not only the fake seam, observes the matrix). F23 selects a
// NAMED project profile that names its own harness, model and effort while the host and
// the default supply other values: unoverridden it routes to its harness, a matching
// explicit harness + qualified model wins over it (on its harness and on another one),
// and a conflicting pair throws routing-conflict with zero prompts at every peer. F24
// routes a qualified selection AWAY from the run default to EACH applicable recording
// route (acp-generic, opencode, claude-cli), asserts the protocol fields or argv on that
// route alone, and refuses an unsupported effort (setting-unsupported) before prompting.

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual, envelopeCode } from "./_assert.ts";
import { journalOf, recordsOfKind } from "../_harness.ts";
import { makeSupervisor, WRITE } from "../_support.ts";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import { OpenCodeDriver, readOnlyGrant, type DispatchRequest, type DriverContext } from "@afw/workflow";
import { offlineAcp, offlineClaude } from "../../../../packages/workflow/test/support/offline-drivers.ts";
import { SubprocessClaudeTransport } from "../../../fixtures/fake-harness/transports.ts";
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
//
// A NAMED project profile (`reviewer`) selects its own harness (acp-generic), model and
// effort — distinct from the run default harness (fake), the configured default profile
// and the host-inherited values. Unoverridden, the selected profile wins over the host
// and routes to its harness. A matching explicit harness + qualified model wins over the
// profile (on the profile's harness, and on a DIFFERENT harness, opencode). A conflicting
// explicit harness/qualifier pair throws routing-conflict with zero dispatches and zero
// prompts at every peer.

const DEFAULT_P23 = { model: "def-m", effort: "def-e" };
const HOST_P23 = { model: "host-m", effort: "host-e" };
const NAMED_P23 = { reviewer: { driverId: "acp-generic", model: "sel-m", effort: "low" } };
const OFFER_P23 = { models: ["sel-m", "m-1", "m-2"], efforts: ["low"] };

interface RoutingEvidence {
  readonly label: string;
  readonly status: string;
  readonly modelRule: string | undefined;
  readonly model: string | undefined;
  readonly effortRule: string | undefined;
  readonly effort: string | undefined;
  readonly driver: string | undefined;
  readonly journalModel: string | undefined;
  readonly wireAcp: string[];
  readonly wireOpenCode: string[];
  readonly prompts: { readonly fake: number; readonly acp: number; readonly opencode: number };
  readonly conflictCode: string | undefined;
  readonly dispatchCount: number;
}

/** Route `agent('p', <callOpts>)` with the named profile declared, the host and the default supplying other values. */
async function route(label: string, callOpts: string): Promise<RoutingEvidence> {
  const fake = new FakeDriver({});
  let fakePrompts = 0;
  const fakeDispatch = fake.dispatch.bind(fake);
  fake.dispatch = (req) => { fakePrompts += 1; return fakeDispatch(req); };
  const acp = new RecordingAcpTransport({ offer: OFFER_P23, reply: () => ({ kind: "text", text: "ok" }) });
  const oc = new RecordingOpenCodeTransport({ route: "opencode-acp", offer: OFFER_P23, reply: () => ({ kind: "text", text: "ok" }) });
  const { supervisor, workRoot } = makeSupervisor(label, { fake, "acp-generic": offlineAcp(acp, "tool"), opencode: offlineOpenCode(oc) }, { defaultProfile: DEFAULT_P23 });
  const wire = () => ({ wireAcp: acp.wireControls, wireOpenCode: oc.wireControls, prompts: { fake: fakePrompts, acp: acp.prompts, opencode: oc.prompts } });
  try {
    const result = await supervisor.run(
      { script: `async function run(){ return await agent('p', ${callOpts}); }`, scriptId: label, args: null, driverId: "fake", callerGrant: readOnlyGrant(),
        profiles: NAMED_P23, hostInherited: HOST_P23 },
      readOnlyGrant(),
    );
    const dispatches = recordsOfKind(journalOf(workRoot, result.runId), "dispatch");
    const resolved = Object.keys(result.precedence).length > 0 ? result.precedence[Object.keys(result.precedence)[0]!]! : undefined;
    return {
      label, status: result.status, modelRule: resolved?.model.rule, model: resolved?.model.value, effortRule: resolved?.effort.rule, effort: resolved?.effort.value,
      driver: dispatches[0]?.driver, journalModel: dispatches[0]?.model, ...wire(), conflictCode: undefined, dispatchCount: dispatches.length,
    };
  } catch (error) {
    return {
      label, status: "refused", modelRule: undefined, model: undefined, effortRule: undefined, effort: undefined, driver: undefined, journalModel: undefined,
      ...wire(), conflictCode: envelopeCode(error), dispatchCount: recordsOfKind(journalOf(workRoot, "run-0001"), "dispatch").length,
    };
  }
}

const F23_SELECTED = "{ profile: 'reviewer' }";
const F23_MATCH = "{ profile: 'reviewer', harness: 'acp-generic', model: 'acp-generic:m-1' }";
const F23_MATCH_OTHER = "{ profile: 'reviewer', harness: 'opencode', model: 'opencode:m-2' }";
const F23_CONFLICT = "{ profile: 'reviewer', harness: 'acp-generic', model: 'opencode:m-1' }";

function selectedHolds(e: RoutingEvidence): boolean {
  return e.status === "completed" && e.driver === "acp-generic" && e.modelRule === "profile" && e.model === "sel-m" &&
    e.effortRule === "profile" && e.effort === "low" && e.journalModel === "sel-m" &&
    e.wireAcp.some((c) => c.includes("model=sel-m") && c.includes("effort=low")) &&
    e.prompts.acp === 1 && e.prompts.fake === 0 && e.prompts.opencode === 0;
}

export const f23: Fixture = defineFixture<RoutingEvidence>({
  id: "F23",
  subject: "5.I",
  title: "a NAMED project profile selects its own harness, model and effort over the host and the default (routing to its harness, not the run default); a matching explicit harness + qualified model wins over the profile on its harness and on a different harness; a conflicting pair throws routing-conflict with zero dispatches and zero prompts at every peer",
  guarantee: selectedHolds,
  good: () => route("f23-selected", F23_SELECTED),
  // Bad (measured): the conflicting explicit pair — refused before dispatch, so the
  // selected profile's harness never receives the call.
  bad: () => route("f23-conflict", F23_CONFLICT),
  expected: async ([selected]) => {
    const s = selected!;
    assertStrictEqual(s.driver, "acp-generic", "F23 the selected named profile routes to ITS harness (not the run default)");
    assertStrictEqual(s.modelRule, "profile", "F23 the selected profile's model wins over the host and default");
    assertStrictEqual(s.model, "sel-m", "F23 the selected profile's model is resolved");
    assertStrictEqual(s.effortRule, "profile", "F23 the selected profile's effort wins over the host and default");
    assertStrictEqual(s.effort, "low", "F23 the selected profile's effort is resolved");
    assert(s.wireAcp.some((c) => c.includes("model=sel-m") && c.includes("effort=low")), `F23 the profile's model and effort reach the profile harness's wire, got ${JSON.stringify(s.wireAcp)}`);
    assertEqual(s.prompts, { fake: 0, acp: 1, opencode: 0 }, "F23 exactly the profile's harness is prompted once");

    const match = await route("f23-match", F23_MATCH);
    assertStrictEqual(match.status, "completed", "F23 the matching qualified selection completes");
    assertStrictEqual(match.modelRule, "explicit", "F23 the qualified model wins over the selected profile");
    assertStrictEqual(match.model, "m-1", "F23 the stripped qualified model is resolved");
    assertStrictEqual(match.effortRule, "profile", "F23 the effort independently stays with the selected profile");
    assertStrictEqual(match.driver, "acp-generic", "F23 the matching explicit harness dispatches");
    assert(match.wireAcp.some((c) => c.includes("model=m-1") && c.includes("effort=low")), `F23 the explicit model reaches the wire, got ${JSON.stringify(match.wireAcp)}`);
    assertEqual(match.prompts, { fake: 0, acp: 1, opencode: 0 }, "F23 only the explicit harness is prompted");

    const other = await route("f23-match-other", F23_MATCH_OTHER);
    assertStrictEqual(other.status, "completed", "F23 a matching explicit selection of a DIFFERENT harness completes");
    assertStrictEqual(other.driver, "opencode", "F23 the explicit harness wins over the profile's harness");
    assertStrictEqual(other.modelRule, "explicit", "F23 the explicit qualified model wins over the profile model");
    assertStrictEqual(other.model, "m-2", "F23 the stripped qualified model is resolved on the other harness");
    assert(other.wireOpenCode.some((c) => c.includes("opencode-acp") && c.includes("model=m-2") && c.includes("effort=low")), `F23 the explicit selection reaches the other harness's wire, got ${JSON.stringify(other.wireOpenCode)}`);
    assertEqual(other.prompts, { fake: 0, acp: 0, opencode: 1 }, "F23 only the explicitly selected harness is prompted (the profile's harness is not)");

    const conflict = await route("f23-conflict-chk", F23_CONFLICT);
    assertStrictEqual(conflict.conflictCode, "routing-conflict", "F23 a conflicting harness/qualifier pair throws routing-conflict");
    assertStrictEqual(conflict.dispatchCount, 0, "F23 a routing conflict writes zero dispatch");
    assertEqual(conflict.prompts, { fake: 0, acp: 0, opencode: 0 }, "F23 a routing conflict prompts no peer");
    assertEqual([...conflict.wireAcp, ...conflict.wireOpenCode], [], "F23 a routing conflict negotiates no wire control");
  },
});

// --- F24 ------------------------------------------------------------------------
//
// A matching explicit harness + qualified model on EACH applicable recording route
// (acp-generic and opencode over the ACP protocol, claude-cli over its argv), always
// selected AWAY from the run default (fake): the named harness alone is prompted, once,
// with the stripped model and the effort on its wire; every other peer is untouched (the
// wrong-route controls). An unavailable effort on each ACP route is setting-unsupported
// before prompting (zero prompts anywhere). (The offline claude route confirms any
// requested pair, so its unsupported-effort case is a GATE-2 probe outcome.)

interface WireEvidence {
  readonly harness: string;
  readonly status: string;
  readonly driver: string | undefined;
  readonly settleFailure: string | undefined;
  readonly prompts: { readonly fake: number; readonly acp: number; readonly opencode: number; readonly claude: number };
  readonly acpWire: string[];
  readonly openCodeWire: string[];
  readonly claudeArgs: string[][];
}

const OFFER_P24 = { models: ["m-1"], efforts: ["low"] };

async function runWire(harness: "acp-generic" | "opencode" | "claude-cli", effort: string): Promise<WireEvidence> {
  const fake = new FakeDriver({});
  let fakePrompts = 0;
  const fakeDispatch = fake.dispatch.bind(fake);
  fake.dispatch = (req) => { fakePrompts += 1; return fakeDispatch(req); };
  const acp = new RecordingAcpTransport({ offer: OFFER_P24, reply: () => ({ kind: "text", text: "ok" }) });
  const oc = new RecordingOpenCodeTransport({ route: "opencode-acp", offer: OFFER_P24, reply: () => ({ kind: "text", text: "ok" }) });
  const claude = new SubprocessClaudeTransport();
  const { supervisor, workRoot } = makeSupervisor(`f24-${harness}-${effort}`, {
    fake, "acp-generic": offlineAcp(acp, "tool"), opencode: offlineOpenCode(oc), "claude-cli": offlineClaude(claude),
  });
  const result = await supervisor.run(
    { script: `async function run(){ return await agent('p', { harness: '${harness}', model: '${harness}:m-1', effort: '${effort}' }); }`, scriptId: `f24-${harness}`, args: null, driverId: "fake", callerGrant: readOnlyGrant() },
    readOnlyGrant(),
  );
  const records = journalOf(workRoot, result.runId);
  return {
    harness,
    status: result.status,
    driver: recordsOfKind(records, "dispatch")[0]?.driver,
    settleFailure: recordsOfKind(records, "settle")[0]?.failure?.code,
    prompts: { fake: fakePrompts, acp: acp.prompts, opencode: oc.prompts, claude: claude.calls.length },
    acpWire: acp.wireControls,
    openCodeWire: oc.wireControls,
    claudeArgs: claude.calls.map((c) => c.args),
  };
}

/** The named harness alone was prompted once, with the stripped model and effort on ITS wire. */
function wireHolds(e: WireEvidence): boolean {
  const others = Object.entries(e.prompts).filter(([peer]) => peer !== { "acp-generic": "acp", opencode: "opencode", "claude-cli": "claude" }[e.harness]);
  const onWire = e.harness === "acp-generic" ? e.acpWire.some((c) => c.includes("model=m-1") && c.includes("effort=low"))
    : e.harness === "opencode" ? e.openCodeWire.some((c) => c.includes("opencode-acp") && c.includes("model=m-1") && c.includes("effort=low"))
      : e.claudeArgs.length === 1 && argPair(e.claudeArgs[0]!, "--model") === "m-1" && argPair(e.claudeArgs[0]!, "--effort") === "low";
  return e.status === "completed" && e.driver === e.harness && e.settleFailure === undefined && onWire &&
    others.every(([, n]) => n === 0) && Object.values(e.prompts).reduce((a, b) => a + b, 0) === 1;
}

function argPair(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

export const f24: Fixture = defineFixture<WireEvidence>({
  id: "F24",
  subject: "5.I",
  title: "a matching explicit harness + qualified model on EACH applicable recording route (acp-generic, opencode, claude-cli) dispatches on the named harness away from the run default with the stripped model and effort on its own wire (protocol fields or argv) — one prompt there, zero at every other peer; an unavailable effort on each ACP route is setting-unsupported before prompting (zero prompts anywhere)",
  guarantee: wireHolds,
  good: async () => [await runWire("acp-generic", "low"), await runWire("opencode", "low"), await runWire("claude-cli", "low")],
  // Bad (measured): the requested effort is not advertised, so the route refuses before prompting.
  bad: async () => [await runWire("acp-generic", "high"), await runWire("opencode", "high")],
  expected: async (goods) => {
    for (const e of goods) {
      assertStrictEqual(e.driver, e.harness, `F24 (${e.harness}) the qualified selection dispatches on the named harness, away from the run default`);
      assertStrictEqual(e.status, "completed", `F24 (${e.harness}) the confirmed control completes`);
      assertStrictEqual(e.prompts.fake, 0, `F24 (${e.harness}) the run default peer is never prompted`);
      assertStrictEqual(Object.values(e.prompts).reduce((a, b) => a + b, 0), 1, `F24 (${e.harness}) exactly one prompt across all peers`);
    }
    const [acp, oc, claude] = goods;
    assert(acp!.acpWire.some((c) => c.includes("model=m-1") && c.includes("effort=low")), `F24 the acp-generic protocol carries the stripped model and the effort, got ${JSON.stringify(acp!.acpWire)}`);
    assertEqual(acp!.openCodeWire, [], "F24 the acp-generic selection touches no other ACP peer's wire");
    assert(oc!.openCodeWire.some((c) => c.includes("opencode-acp") && c.includes("model=m-1") && c.includes("effort=low")), `F24 the opencode route negotiates its route-specific control, got ${JSON.stringify(oc!.openCodeWire)}`);
    assertEqual(oc!.acpWire, [], "F24 the opencode selection touches no other ACP peer's wire");
    assertStrictEqual(argPair(claude!.claudeArgs[0] ?? [], "--model"), "m-1", "F24 the claude-cli argv carries the stripped model");
    assertStrictEqual(argPair(claude!.claudeArgs[0] ?? [], "--effort"), "low", "F24 the claude-cli argv carries the effort");
    assertEqual([...claude!.acpWire, ...claude!.openCodeWire], [], "F24 the claude-cli selection touches no ACP peer's wire");
    // An unavailable effort on each ACP route is refused before prompting.
    for (const harness of ["acp-generic", "opencode"] as const) {
      const refused = await runWire(harness, "high");
      assertStrictEqual(refused.settleFailure, "setting-unsupported", `F24 (${harness}) an unavailable effort is setting-unsupported`);
      assertEqual(refused.prompts, { fake: 0, acp: 0, opencode: 0, claude: 0 }, `F24 (${harness}) a refused setting prompts no peer`);
      assertEqual([...refused.acpWire, ...refused.openCodeWire], [], `F24 (${harness}) a refused setting records no confirmed wire control`);
    }
  },
});
