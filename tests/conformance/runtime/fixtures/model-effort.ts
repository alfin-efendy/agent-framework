// Subject 5.I — Model and effort inheritance (spec section 5).
//
// F7 resolves model and effort INDEPENDENTLY (each field from a possibly different
// source), asserted on the precedence record, the journal AND the actual wire fields
// the driver receives. F23 exercises a qualified model matching an explicit harness
// against COMPETING profile/host selectors, plus the conflicting-pair routing-conflict.
// F24 routes a qualified selection through the supervisor to a recording ACP transport
// and asserts the negotiated model/effort on the wire (or setting-unsupported).

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual, envelopeCode } from "./_assert.ts";
import { journalOf, recordsOfKind } from "../_harness.ts";
import { makeSupervisor, WRITE } from "../_support.ts";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import { readOnlyGrant } from "@afw/workflow";
import { offlineAcp } from "../../../../packages/workflow/test/support/offline-drivers.ts";
import { RecordingAcpTransport } from "../../../../packages/workflow/test/support/acp-transports.ts";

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

/** Resolve model+effort for one `agent('p', <callOpts>)` call; capture the precedence, journal AND wire fields. */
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

const PROF = { model: "prof-m", effort: "prof-e" };
const HOST = { model: "host-m", effort: "host-e" };

export const f7: Fixture = defineFixture<Resolved>({
  id: "F7",
  subject: "5.I",
  title: "model and effort resolve INDEPENDENTLY per field (explicit/profile/host/default); the winning values reach the journal AND the wire",
  guarantee: (r) =>
    r.modelRule === "explicit" && r.modelValue === "exp-m" && r.effortRule === "explicit" && r.effortValue === "exp-e" &&
    r.wireModel === "exp-m" && r.wireEffort === "exp-e" && r.journalModel === "exp-m" && r.journalEffort === "exp-e",
  good: () => resolveAt("{ model: 'exp-m', effort: 'exp-e' }", { profile: PROF, host: HOST }),
  // Bad: with no explicit selectors the fields resolve by profile, not explicit.
  bad: () => resolveAt("", { profile: PROF, host: HOST }),
  expected: async () => {
    const same = (r: Resolved) => r.wireModel === r.modelValue && r.wireEffort === r.effortValue && r.journalModel === r.modelValue && r.journalEffort === r.effortValue;
    // Each field at each precedence level, with the winning values on the wire.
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
      assert(same(r), `F7 ${label}: the resolved model/effort reach the journal AND the wire`);
    }
    // INDEPENDENT fields: model explicit while effort falls to the profile, and vice versa.
    const modelOnly = await resolveAt("{ model: 'exp-m' }", { profile: PROF, host: HOST });
    assertStrictEqual(modelOnly.modelRule, "explicit", "F7 model is explicit while effort is not");
    assertStrictEqual(modelOnly.modelValue, "exp-m", "F7 the explicit model wins");
    assertStrictEqual(modelOnly.effortRule, "profile", "F7 effort independently falls to the profile");
    assertStrictEqual(modelOnly.effortValue, "prof-e", "F7 the profile effort wins where effort is not explicit");
    assert(same(modelOnly), "F7 the independently-resolved pair reaches the wire");
    const effortOnly = await resolveAt("{ effort: 'exp-e' }", { profile: PROF, host: HOST });
    assertStrictEqual(effortOnly.effortRule, "explicit", "F7 effort is explicit while model is not");
    assertStrictEqual(effortOnly.effortValue, "exp-e", "F7 the explicit effort wins");
    assertStrictEqual(effortOnly.modelRule, "profile", "F7 model independently falls to the profile");
    assertStrictEqual(effortOnly.modelValue, "prof-m", "F7 the profile model wins where model is not explicit");
    assert(same(effortOnly), "F7 the independently-resolved pair reaches the wire");
  },
});

// --- F23 ------------------------------------------------------------------------

interface RoutingEvidence {
  readonly status: string;
  readonly modelRule: string | undefined;
  readonly model: string | undefined;
  readonly wireModel: string | undefined;
  readonly conflictCode: string | undefined;
  readonly dispatchCount: number;
}

/** Route `agent('p', <callOpts>)` with COMPETING profile+host; capture the resolved + wire model, or the conflict. */
async function route(label: string, callOpts: string): Promise<RoutingEvidence> {
  const wire = { model: "" };
  const driver = new FakeDriver({ defaultResponse: (req) => { wire.model = req.model; return { kind: "value", value: "ok" }; } });
  const { supervisor, workRoot } = makeSupervisor(label, { fake: driver }, { defaultProfile: DEFAULT_PROFILE });
  let conflictCode: string | undefined;
  let count = 0;
  try {
    const result = await supervisor.run(
      { script: `async function run(){ return await agent('p', ${callOpts}); }`, scriptId: label, args: null, driverId: "fake", callerGrant: WRITE, profile: PROF, hostInherited: HOST },
      WRITE,
    );
    const dispatches = recordsOfKind(journalOf(workRoot, result.runId), "dispatch");
    count = dispatches.length;
    const resolved = Object.keys(result.precedence).length > 0 ? result.precedence[Object.keys(result.precedence)[0]!]! : undefined;
    return { status: result.status, modelRule: resolved?.model.rule, model: resolved?.model.value, wireModel: wire.model || undefined, conflictCode: undefined, dispatchCount: count };
  } catch (error) {
    conflictCode = envelopeCode(error);
    count = recordsOfKind(journalOf(workRoot, "run-0001"), "dispatch").length;
    return { status: "failed", modelRule: undefined, model: undefined, wireModel: undefined, conflictCode, dispatchCount: count };
  }
}

export const f23: Fixture = defineFixture<RoutingEvidence>({
  id: "F23",
  subject: "5.I",
  title: "a qualified model matching an explicit harness wins over competing profile/host selectors and reaches the wire; a conflicting harness/qualifier pair throws routing-conflict before dispatch",
  guarantee: (e) => e.status === "completed" && e.modelRule === "explicit" && e.model === "m-1" && e.wireModel === "m-1" && e.conflictCode === undefined,
  // Matching: explicit harness 'fake' + qualified model 'fake:m-1', with a competing
  // profile ('prof-m') and host ('host-m') present — the explicit selector still wins.
  good: () => route("f23-match", "{ harness: 'fake', model: 'fake:m-1' }"),
  // Bad: a conflicting harness/qualifier pair (harness 'fake' vs qualifier 'other').
  bad: () => route("f23-conflict", "{ harness: 'fake', model: 'other:m-1' }"),
  expected: async () => {
    const match = await route("f23-match-chk", "{ harness: 'fake', model: 'fake:m-1' }");
    assertStrictEqual(match.model, "m-1", "F23 the qualified model wins over the competing profile/host");
    assertStrictEqual(match.wireModel, "m-1", "F23 the stripped model reaches the wire");
    assertStrictEqual(match.dispatchCount, 1, "F23 the matching selection dispatches once");
    const conflict = await route("f23-conflict-chk", "{ harness: 'fake', model: 'other:m-1' }");
    assertStrictEqual(conflict.conflictCode, "routing-conflict", "F23 a conflicting harness/qualifier pair throws routing-conflict");
    assertStrictEqual(conflict.dispatchCount, 0, "F23 a routing conflict writes zero dispatch");
  },
});

// --- F24 ------------------------------------------------------------------------

interface WireEvidence {
  readonly status: string;
  readonly prompts: number;
  readonly wireControls: string[];
  readonly settleFailure: string | undefined;
}

/** Route a QUALIFIED model/effort through the supervisor to a recording ACP transport; observe the negotiated wire controls. */
async function runAcpWire(opts: { offer: { models: string[]; efforts: string[] }; model: string; effort: string }): Promise<WireEvidence> {
  const transport = new RecordingAcpTransport({ offer: opts.offer, reply: () => ({ kind: "text", text: "ok" }) });
  const { supervisor, workRoot } = makeSupervisor("f24", { "acp-generic": offlineAcp(transport, "tool") });
  const result = await supervisor.run(
    { script: `async function run(){ return await agent('p', { harness: 'acp-generic', model: 'acp-generic:${opts.model}', effort: '${opts.effort}' }); }`, scriptId: "f24", args: null, driverId: "acp-generic", callerGrant: readOnlyGrant() },
    readOnlyGrant(),
  );
  const settle = recordsOfKind(journalOf(workRoot, result.runId), "settle")[0];
  return { status: result.status, prompts: transport.prompts, wireControls: transport.wireControls, settleFailure: settle?.failure?.code };
}

export const f24: Fixture = defineFixture<WireEvidence>({
  id: "F24",
  subject: "5.I",
  title: "a qualified model routed through the supervisor negotiates the stripped model/effort on the ACP wire (one prompt); an unavailable effort is setting-unsupported before prompting (zero prompts)",
  guarantee: (e) => e.status === "completed" && e.prompts === 1 && e.wireControls.some((c) => c.includes("model=m-1") && c.includes("effort=low")),
  good: () => runAcpWire({ offer: { models: ["m-1"], efforts: ["low"] }, model: "m-1", effort: "low" }),
  // Bad: the requested effort is not advertised, so the route refuses before prompting.
  bad: () => runAcpWire({ offer: { models: ["m-1"], efforts: ["low"] }, model: "m-1", effort: "high" }),
  expected: async ([good]) => {
    assertStrictEqual(good!.prompts, 1, "F24 the confirmed control dispatches exactly one prompt");
    assert(good!.wireControls.some((c) => c.includes("model=m-1") && c.includes("effort=low")), "F24 the stripped qualified model and the effort are negotiated on the wire");
    const refused = await runAcpWire({ offer: { models: ["m-1"], efforts: ["low"] }, model: "m-1", effort: "high" });
    assertStrictEqual(refused.settleFailure, "setting-unsupported", "F24 an unavailable effort is setting-unsupported");
    assertStrictEqual(refused.prompts, 0, "F24 a refused setting writes zero prompts");
    assertEqual(refused.wireControls, [], "F24 a refused setting records no confirmed wire control");
  },
});
