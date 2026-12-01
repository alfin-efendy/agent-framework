// Subject 5.I — Model and effort inheritance (spec section 5).
//
// F7 checks each precedence level (explicit, profile, host-inherited, default)
// resolving BOTH model and effort independently, asserted on the precedence record
// AND the actual dispatch record. F23 exercises matching and conflicting selectors
// (routing-conflict). F24 observes the applied transport controls on a recording
// route (the actual negotiated model/effort, or setting-unsupported before prompting).

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual, envelopeCode } from "./_assert.ts";
import { journalOf, makeFakeHarness, recordsOfKind } from "../_harness.ts";
import { WRITE } from "../_support.ts";
import {
  AcpGenericDriver,
  readOnlyGrant,
  type DispatchRequest,
  type RunResult,
} from "@afw/workflow";
import { acpContext, RecordingAcpTransport } from "../../../../packages/workflow/test/support/acp-transports.ts";

// --- F7 -------------------------------------------------------------------------

interface Resolved {
  readonly rule: string;
  readonly model: string;
  readonly effort: string;
  readonly dispatchModel: string;
  readonly dispatchEffort: string;
}

const PLAIN = "async function run(){ return await agent('p'); }";
const EXPLICIT = "async function run(){ return await agent('p', { model: 'exp-m', effort: 'exp-e' }); }";

async function resolveAt(o: {
  script: string;
  profile?: { model: string; effort: string };
  hostInherited?: { model: string; effort: string };
}): Promise<Resolved> {
  const harness = makeFakeHarness("f7", {}, { defaultProfile: { model: "def-m", effort: "def-e" } });
  const result: RunResult = await harness.supervisor.run(
    {
      script: o.script,
      scriptId: "f7",
      args: null,
      driverId: "fake",
      callerGrant: WRITE,
      ...(o.profile ? { profile: o.profile } : {}),
      ...(o.hostInherited ? { hostInherited: o.hostInherited } : {}),
    },
    WRITE,
  );
  const dispatch = recordsOfKind(journalOf(harness.workRoot, result.runId), "dispatch")[0]!;
  const opId = Object.keys(result.precedence)[0]!;
  const resolved = result.precedence[opId]!;
  return {
    rule: resolved.model.rule,
    model: resolved.model.value,
    effort: resolved.effort.value,
    dispatchModel: dispatch.model,
    dispatchEffort: dispatch.effort,
  };
}

export const f7: Fixture = defineFixture<Resolved>({
  id: "F7",
  subject: "5.I",
  title: "precedence resolves BOTH model and effort at explicit / profile / host / default",
  guarantee: (r) => r.rule === "explicit" && r.model === "exp-m" && r.effort === "exp-e" && r.dispatchModel === "exp-m" && r.dispatchEffort === "exp-e",
  good: () => resolveAt({ script: EXPLICIT, profile: { model: "prof-m", effort: "prof-e" }, hostInherited: { model: "host-m", effort: "host-e" } }),
  // Bad: the profiled scenario resolves by "profile", not "explicit".
  bad: () => resolveAt({ script: PLAIN, profile: { model: "prof-m", effort: "prof-e" }, hostInherited: { model: "host-m", effort: "host-e" } }),
  expected: async () => {
    const explicit = await resolveAt({ script: EXPLICIT, profile: { model: "prof-m", effort: "prof-e" }, hostInherited: { model: "host-m", effort: "host-e" } });
    const profiled = await resolveAt({ script: PLAIN, profile: { model: "prof-m", effort: "prof-e" }, hostInherited: { model: "host-m", effort: "host-e" } });
    const inherited = await resolveAt({ script: PLAIN, hostInherited: { model: "host-m", effort: "host-e" } });
    const defaulted = await resolveAt({ script: PLAIN });
    const by = (r: Resolved, rule: string, model: string, effort: string) =>
      r.rule === rule && r.model === model && r.effort === effort && r.dispatchModel === model && r.dispatchEffort === effort;
    assert(by(explicit, "explicit", "exp-m", "exp-e"), "F7 explicit wins for both model and effort");
    assert(by(profiled, "profile", "prof-m", "prof-e"), "F7 the selected profile wins over host and default");
    assert(by(inherited, "host-inherited", "host-m", "host-e"), "F7 the host-inherited value wins over default");
    assert(by(defaulted, "default", "def-m", "def-e"), "F7 the configured default is the last resort");
    // Effort is resolved independently of model, asserted on the real dispatch record.
    assertEqual(
      [explicit.dispatchEffort, profiled.dispatchEffort, inherited.dispatchEffort, defaulted.dispatchEffort],
      ["exp-e", "prof-e", "host-e", "def-e"],
      "F7 effort resolves independently at every level on the dispatch record",
    );
  },
});

// --- F23 ------------------------------------------------------------------------

interface RoutingEvidence {
  readonly status: string;
  readonly model: string | undefined;
  readonly conflictCode: string | undefined;
  readonly dispatchCount: number;
}

export const f23: Fixture = defineFixture<RoutingEvidence>({
  id: "F23",
  subject: "5.I",
  title: "a qualified model matching an explicit harness dispatches; a conflicting pair throws routing-conflict before dispatch",
  guarantee: (e) => e.status === "completed" && e.model === "m-1" && e.conflictCode === undefined,
  good: async () => {
    const harness = makeFakeHarness("f23-match");
    const result = await harness.supervisor.run(
      { script: "async function run(){ return await agent('p', { harness: 'fake', model: 'fake:m-1' }); }", scriptId: "f23", args: null, driverId: "fake", callerGrant: WRITE },
      WRITE,
    );
    const opId = Object.keys(result.precedence)[0]!;
    return { status: result.status, model: result.precedence[opId]!.model.value, conflictCode: undefined, dispatchCount: harness.driver.dispatchCount() };
  },
  // Bad: a conflicting harness/qualifier pair throws routing-conflict (no dispatch).
  bad: async () => {
    const harness = makeFakeHarness("f23-conflict");
    let code: string | undefined;
    try {
      await harness.supervisor.run(
        { script: "async function run(){ return await agent('p', { harness: 'fake', model: 'other:m-1' }); }", scriptId: "f23c", args: null, driverId: "fake", callerGrant: WRITE },
        WRITE,
      );
    } catch (error) {
      code = envelopeCode(error);
    }
    return { status: "failed", model: undefined, conflictCode: code, dispatchCount: harness.driver.dispatchCount() };
  },
  expected: async () => {
    const harness = makeFakeHarness("f23-conflict-chk");
    let code: string | undefined;
    try {
      await harness.supervisor.run(
        { script: "async function run(){ return await agent('p', { harness: 'fake', model: 'other:m-1' }); }", scriptId: "f23c2", args: null, driverId: "fake", callerGrant: WRITE },
        WRITE,
      );
    } catch (error) {
      code = envelopeCode(error);
    }
    assertStrictEqual(code, "routing-conflict", "F23 a conflicting harness/qualifier pair throws routing-conflict");
    assertEqual(harness.driver.dispatchCount(), 0, "F23 a routing conflict writes zero dispatch");
  },
});

// --- F24 ------------------------------------------------------------------------

function dispatchReq(over: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    opId: "op-1",
    callIdentity: "call-0",
    runId: "run-1",
    stepId: "call-0",
    attemptId: "op-1-a1",
    prompt: "do it",
    model: "m",
    effort: "medium",
    grant: readOnlyGrant(),
    worktree: { path: "/afw/wt", baseCommit: "c", owner: "run-1" },
    interaction: "autonomous",
    timeoutMs: 1000,
    attachments: [],
    options: {},
    ...over,
  } as DispatchRequest;
}
interface WireEvidence {
  readonly outcome: string;
  readonly prompts: number;
  readonly wireControls: string[];
  readonly failureCode: string | undefined;
}

async function runAcpWire(opts: { offer: { models: string[]; efforts: string[] }; model: string; effort: string }): Promise<WireEvidence> {
  const transport = new RecordingAcpTransport({ offer: opts.offer, reply: () => ({ kind: "text", text: "ok" }) });
  const req = dispatchReq({ model: opts.model, effort: opts.effort });
  const settlement = await new AcpGenericDriver(transport, "tool").dispatch(req, acpContext(transport, req, "tool"));
  return { outcome: settlement.outcome, prompts: transport.prompts, wireControls: transport.wireControls, failureCode: settlement.failure?.code };
}

export const f24: Fixture = defineFixture<WireEvidence>({
  id: "F24",
  subject: "5.I",
  title: "observed transport controls: the qualified model/effort is negotiated (one prompt); an unavailable effort throws setting-unsupported before prompting",
  guarantee: (e) => e.outcome === "value" && e.prompts === 1 && e.wireControls.some((c) => c.includes("model=gpt") && c.includes("effort=low")),
  good: () => runAcpWire({ offer: { models: ["gpt"], efforts: ["low"] }, model: "gpt", effort: "low" }),
  // Bad: the requested effort is not advertised, so it refuses before prompting.
  bad: () => runAcpWire({ offer: { models: ["gpt"], efforts: ["low"] }, model: "gpt", effort: "high" }),
  expected: async ([good]) => {
    assertStrictEqual(good!.prompts, 1, "F24 the confirmed control dispatches exactly one prompt");
    assert(good!.wireControls.some((c) => c.includes("model=gpt") && c.includes("effort=low")), "F24 the actual negotiated model/effort is recorded on the wire");
    const refused = await runAcpWire({ offer: { models: ["gpt"], efforts: ["low"] }, model: "gpt", effort: "high" });
    assertStrictEqual(refused.failureCode, "setting-unsupported", "F24 an unavailable effort throws setting-unsupported");
    assertStrictEqual(refused.prompts, 0, "F24 a refused setting writes zero prompts");
    assertEqual(refused.wireControls, [], "F24 a refused setting records no confirmed wire control");
  },
});
