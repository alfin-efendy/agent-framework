import { describe, expect, test } from "bun:test";
import { createRedactor } from "@afw/compaction";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpGenericDriver } from "../src/drivers/acp-generic.ts";
import { RecordingAcpTransport } from "./support/acp-transports.ts";
import { SubprocessClaudeTransport } from "../../../tests/fixtures/fake-harness/transports.ts";
import { Journal } from "../src/journal/journal.ts";
import { prepareOperationRecovery, readOperationLookup, lookupRecordedOperation } from "../src/drivers/operation-recovery.ts";
import { ClaudeStreamProtocol, CodexProtocol, AgyStreamProtocol, RealClaudeTransport, RealCodexTransport, RealAgyTransport } from "../src/drivers/native-wire.ts";
import { NativePeerLauncher } from "./support/native-launcher.ts";
import { routeContext } from "./support/route-evidence.ts";
import {
  evidenceDigest,
  loadFixture,
  validate,
  type CapabilityRecord,
  type ProbeReport,
} from "@afw/schemas";
import { FakeDriver } from "../src/drivers/fake.ts";
import { readOnlyGrant } from "../src/permissions/grant.ts";
import type { RungSelection } from "../src/structured/native.ts";
import type { DispatchRequest } from "../src/drivers/types.ts";
import {
  RECOVERY_UNAVAILABLE,
  type BackendHandle,
  type OperationLookup,
} from "../src/contracts/backend-handle.ts";
import {
  ClaudeCliDriver,
  claudeCliTemplate,
} from "../src/drivers/claude-cli.ts";
import {
  CodexExecDriver,
  buildCodexArgs,
  codexExecTemplate,
} from "../src/drivers/codex-exec.ts";
import {
  AgyCliDriver,
  agyCliTemplate,
} from "../src/drivers/agy-cli.ts";


import { RecordingClaudeTransport, RecordingCodexTransport, RecordingAgyTransport } from "./support/native.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;
const INT_SCHEMA = {
  type: "object",
  properties: { lines: { type: "number" } },
  required: ["lines"],
  additionalProperties: false,
} as const;

const ctx = routeContext("claude-cli", "stream-json", "native", "m");
const { observed: _observed, ...unprobed } = ctx;

function dispatchRequest(over: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    opId: "op-1",
    callIdentity: "call-0",
    runId: "run-1",
    stepId: "call-0",
    attemptId: "op-1-a1",
    prompt: "count the files",
    model: "m",
    effort: "medium",
    grant: readOnlyGrant(),
    worktree: { path: "/afw/wt", baseCommit: "c".repeat(40), owner: "run-1" },
    interaction: "autonomous",
    timeoutMs: 1000,
    attachments: [],
    options: {},
    ...over,
  };
}

/** One normalized terminal stream line (`type:"result"`), plus any extra fields. */
function terminal(fields: Record<string, unknown>): string {
  return JSON.stringify({ type: "result", subtype: "success", ...fields });
}

/**
 * An observed capability selection for `selectRung`, built from the good fixtures and
 * overridden to the given structured-output rung and state (the structured.test.ts
 * pattern): the driver selects its rung from this BEFORE prompting.
 */
function selection(
  rung: CapabilityRecord["structuredOutput"],
  state: "observed" | "unsupported" | "untested",
): RungSelection {
  const record = loadFixture("capability-record", "good") as CapabilityRecord;
  const report = loadFixture("probe-report", "good") as Extract<ProbeReport, { outcome: "exercised" }>;
  record.structuredOutput = rung;
  record.states.structuredOutput = state;
  const failureOutcome = "No matching terminal result";
  if (state === "observed") {
    const witness = { witness: "Validated the terminal submission", failureOutcome };
    record.witnesses = { ...record.witnesses, structuredOutput: witness };
    report.dimensions.structuredOutput = { state, value: rung, controls: ["output-control"], ...witness };
    report.receipts.push({ ...report.receipts[0]!, id: "output-control", action: "accepted-" + rung, outcome: "pass" });
  } else {
    report.dimensions.structuredOutput =
      state === "untested"
        ? { state, failureOutcome }
        : { state, failureOutcome, prerequisite: "Structured output unavailable" };
  }
  const { evidenceDigest: _old, ...payload } = report;
  report.evidenceDigest = evidenceDigest(payload);
  record.probeReportRef!.digest = report.evidenceDigest;
  return { record, report };
}

/** A minimal takeover request for `lookupOperation` carrying the emitted handles. */
function lookupFor(handles: readonly BackendHandle[]): OperationLookup {
  return {
    runId: "run-1",
    opId: "op-1",
    attemptId: "op-1-a1",
    driver: "x",
    driverVersion: "0.0.0",
    recovery: { probeId: "p", reportDigest: "sha-256:0", route: "r", mapping: RECOVERY_UNAVAILABLE },
    handles,
  };
}

describe("native dispatch review regressions", () => {
  test("seeded credentials in final prompt or native schema never reach the wire", async () => {
    const marker = "private-" + "fixture-marker";
    for (const change of [{ prompt: marker }, {schema:{type:"string",enum:[marker]}}, {model: marker}]) {
      const peer = new RecordingClaudeTransport({ reply: () => ({ stdout:terminal({result:"ok"}),code:0 }) });
      const result = await new ClaudeCliDriver(peer).dispatch(dispatchRequest(change), {...ctx, redactor:createRedactor({secrets:[marker]})});
      expect([result.outcome, peer.calls.length]).toEqual(["failure", 0]);
      expect(JSON.stringify(result)).not.toContain(marker);
    }
  });

  test("the configured Codex schema names a file and app-server uses session messages", () => {
    const path = "stage/attempt/output.json";
    const req = dispatchRequest({schema: INT_SCHEMA});
    const args = buildCodexArgs(req, "exec", path);
    expect(args[args.indexOf("--output-schema") + 1]).toBe(path);
    expect(buildCodexArgs(req, "app-server")).toEqual(["app-server"]);
  });

  test("an interrupted turn checkpoints its initial handle and propagates cancellation", async () => {
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    let cancelled = false;
    const peer = {
      launch:"scripted" as const,
      async run(_args:readonly string[], _req:DispatchRequest, hooks?: {onFrame(frame: unknown): void; signal:AbortSignal}) {
        hooks?.onFrame({type:"system",subtype:"init",session_id:"live-one"});
        hooks?.signal.addEventListener("abort", () => {cancelled=true;finish();});
        started();
        await held;
        return {stdout:terminal({result:"late",session_id:"live-one"}),code:0};
      },
    };
    const handles: BackendHandle[] = [];
    const driver = new ClaudeCliDriver(peer);
    const result = driver.dispatch(dispatchRequest(), {...ctx,onBackendHandle:h=>handles.push(h)});
    await ready;
    const before = handles.map(h => h.value);
    await driver.cancel("op-1");
    finish();
    const settled = await result;
    expect([before, cancelled, settled.outcome]).toEqual([["live-one"],true,"failure"]);
  });

  test("unavailable recovery and an unrelated handle cannot identify an acceptance", async () => {
    let lookups = 0;
    const peer = Object.assign(new RecordingCodexTransport({reply:()=>({stdout:"",code:0})}),{
      async lookup() { lookups++; return {status:"unique" as const,acceptanceId:"unrelated",state:"settled" as const}; }
    });
    const driver = new CodexExecDriver(peer);
    const unrelated = {kind:"turn" as const,wireMethod:"turn/start",field:"turn.id",lookup:"thread/read",value:"other-turn"};
    const query = lookupFor([unrelated]);
    expect((await driver.lookupOperation({...query,driver:driver.id,recovery:{...query.recovery,route:"exec"}})).status).toBe("ambiguous");
    expect(lookups).toBe(0);
  });
  test("an unverified primary cannot authorize another launch principal", async () => {
    const primary = new RecordingClaudeTransport({ available: false, reply: () => ({ stdout: "", code: 0 }) });
    let sent = 0;
    const fake = new FakeDriver();
    const other = { id:"different", version:fake.version, launch:"os-process" as const, cancel:fake.cancel.bind(fake),
      capability:fake.capability.bind(fake), dispatch:fake.dispatch.bind(fake) };
    other.dispatch = async req => { sent++; return new FakeDriver().dispatch(req); };
    const driver = new ClaudeCliDriver(primary, { fallback: other });
    const result = await driver.dispatch(dispatchRequest(), ctx);
    expect({ launch: driver.launch, sent, outcome: result.outcome }).toEqual({ launch: "os-process", sent: 0, outcome: "failure" });
  });

  test("consumer authentication holds on the unavailable Antigravity primary", async () => {
    const primary = new RecordingAgyTransport({ available: false, auth: "consumer", reply: () => ({ stdout: "", code: 0 }) });
    const result = await new AgyCliDriver(primary, { fallback: new FakeDriver() }).dispatch(dispatchRequest(), ctx);
    expect(result.failure?.code).toBe("auth-required");
  });

  for (const bad of ["{", "null"]) {
    test("malformed bytes settle on the selected source " + bad, async () => {
      const transport = new RecordingClaudeTransport({ reply: () => ({ stdout: bad, code: 0 }) });
      const result = await new ClaudeCliDriver(transport).dispatch(dispatchRequest(), ctx);
      expect(result).toMatchObject({ outcome: "failure", outputSource: "text", failure: { code: "native-decode-failed" } });
    });
  }

  for (const observed of [undefined, selection("native", "observed")]) {
    test("a structured request requires exact observed subject before prompting " + String(!!observed), async () => {
      const peer = new RecordingClaudeTransport({ reply: () => ({ stdout: terminal({ structured_output: 5 }), code: 0 }) });
      const result = await new ClaudeCliDriver(peer, observed ? { observed } : {}).dispatch(dispatchRequest({ schema: true }), unprobed);
      expect([peer.calls.length, result.failure?.code]).toEqual([0, "structured-output-unobserved"]);
    });
  }

  test("missing one-shot settings cannot prompt", async () => {
    const peer = new RecordingClaudeTransport({ reply: () => ({ stdout: terminal({ result: "ok" }), code: 0 }) });
    const result = await new ClaudeCliDriver(peer).dispatch(dispatchRequest(), unprobed);
    expect([peer.calls.length, result.failure?.code]).toEqual([0, "setting-unsupported"]);
  });

  test("an accepted model cannot mask contradictory stream evidence", async () => {
    const peer = new RecordingClaudeTransport({ reply: () => ({ accepted: {model:"m"}, stdout: terminal({ model:"other", result:"ok" }), code:0 }) });
    const result = await new ClaudeCliDriver(peer).dispatch(dispatchRequest(), ctx);
    expect(result.failure?.code).toBe("setting-receipt-conflict");
  });

  test("Codex decodes the completed item closed by the successful turn", async () => {
    const stdout = [{ type:"thread.started", thread_id:"thread-one" },{type:"turn.started"},{type:"item.completed",item:{type:"agent_message",id:"item-1",text:"ok"}},{type:"turn.completed",usage:{}}].map(x=>JSON.stringify(x)).join("\n");
    const peer = new RecordingCodexTransport({ reply: () => ({ stdout, code: 0 }) });
    expect((await new CodexExecDriver(peer).dispatch(dispatchRequest(), routeContext("codex-exec","exec","native","m"))).value).toBe("ok");
  });

  test("unknown writer effect stays pending through settlement", async () => {
    const req = dispatchRequest();
    const peer = new RecordingClaudeTransport({ reply: () => ({ stdout: terminal({ result:"ok" }), code:0 }) });
    const result = await new ClaudeCliDriver(peer).dispatch({...req,grant:{...req.grant,level:"workspace-write"}},ctx);
    expect(result.sideEffect).toBe("pending");
  });
});


const cases = [
  { driver:"claude-cli", mode:"stream-json", make:(launcher:NativePeerLauncher) => new ClaudeCliDriver(new ClaudeStreamProtocol("claude",launcher)) },
  { driver:"agy-cli", mode:"stream-json", make:(launcher:NativePeerLauncher) => new AgyCliDriver(new AgyStreamProtocol({launcher,auth:"api-key"})) },
  { driver:"codex-exec", mode:"exec", make:(launcher:NativePeerLauncher) => new CodexExecDriver(new CodexProtocol({launcher})) },
  { driver:"codex-exec", mode:"app-server", make:(launcher:NativePeerLauncher) => new CodexExecDriver(new CodexProtocol({launcher,mode:"app-server"})) },
];

for (const { driver, mode, make } of cases) {
  describe(driver + " " + mode + " native wire", () => {
    for (const schema of [undefined, true, false, INT_SCHEMA]) {
      // Plain (slowest of 16 cases: "settles the terminal result for schema [object Object]"): 56 / 88 / 63 ms on Windows, 45 ms on WSL2; spawns processes.
      test("settles the terminal result for schema " + String(schema), async () => {
        const peer = new NativePeerLauncher();
        try {
          const req = dispatchRequest({ ...(schema !== undefined ? {schema}:{}), worktree:{path:peer.dir,owner:"run-1",baseCommit:"b".repeat(40)} });
          const handles: BackendHandle[] = [];
          const result = await make(peer).dispatch(req,{...routeContext(driver,mode,"native","m"),onBackendHandle:h=>handles.push(h)});
          expect(result.outputSource).toBe(schema === undefined ? "text" : "native");
          expect(result.resultToolReceipt).toBeUndefined();
          if (schema === false) expect(result.failure?.code).toBe("result-invalid");
          else expect(result.value).toEqual(schema === undefined ? "ready" : {lines:3});
          const requests = peer.requests();
          const args = requests[0]!.args as string[];
          expect(args).not.toContain(req.prompt);
          if (mode === "app-server") {
            expect(args).toEqual(["app-server"]);
            const turn = requests.find(r => r.method === "turn/start")!.params;
            expect(turn).toMatchObject({threadId:"thread-23",model:"m",effort:"medium",input:[{type:"text",text:req.prompt}]});
            expect(Object.hasOwn(turn,"outputSchema")).toBe(schema !== undefined);
            if (schema !== undefined) expect(turn.outputSchema).toEqual(schema);
            expect(handles.map(h=>h.value)).toEqual(["thread-23","accepted-turn-7"]);
          } else {
            expect(requests[1]).toEqual(schema === undefined ? {prompt:req.prompt} : {prompt:req.prompt,schema});
            const effortFlag = args.indexOf(mode === "exec" ? "-c" : "--effort");
            expect(args[effortFlag+1]).toBe(mode === "exec" ? "model_reasoning_effort=medium" : "medium");
            expect(args[args.indexOf(mode === "exec" ? "-m" : "--model")+1]).toBe("m");
            expect(handles.length).toBe(1);
            expect(peer.schemaFiles.length).toBe(mode === "exec" && schema !== undefined ? 1 : 0);
          }
        } finally { await peer.close(); }
      }, BUDGET_30_S);
    }

    for (const scenario of ["failed", ...(mode === "app-server" ? [] : ["invalid-utf8","truncated","null"]), ...(mode === "stream-json" ? ["absent"] : [])]) {
      // Plain (slowest of 15 cases: "rejects the selected terminal on truncated"): 45 / 40 / 57 ms on Windows, 23 ms on WSL2; spawns processes.
      test("rejects the selected terminal on " + scenario, async () => {
        const peer = new NativePeerLauncher(scenario);
        try {
          const result = await make(peer).dispatch(dispatchRequest({schema:true}),routeContext(driver,mode,"native","m"));
          expect(result).toMatchObject({outcome:"failure",outputSource:"native",failure:{code:"native-decode-failed"}});
        } finally { await peer.close(); }
      }, BUDGET_30_S);
    }
  });
}

// Plain: 45 / 38 / 42 ms on Windows, 21 ms on WSL2; spawns processes.
test("a resumed Codex thread must confirm effort before the peer receives turn/start",async () => {
  const peer = new NativePeerLauncher("no-effort");
  try {
    const wire = new CodexProtocol({launcher:peer,mode:"app-server",resumeThread:async () => "thread-23"});
    const result = await new CodexExecDriver(wire).dispatch(dispatchRequest(),routeContext("codex-exec","app-server","native","m"));
    expect(result.failure?.code).toBe("setting-unsupported");
    expect(peer.requests().map(row=>row.method).filter(Boolean)).toEqual(["initialize","initialized","thread/resume"]);
  } finally { await peer.close(); }
}, BUDGET_30_S);

// Plain: 41 / 40 / 40 ms on Windows, 23 ms on WSL2; spawns processes.
test("an app-server disconnect before the thread reply retains the already-observed thread locator", async () => {
  const peer = new NativePeerLauncher("disconnect-thread");
  const handles: BackendHandle[] = [];
  try {
    const result = await cases[3]!.make(peer).dispatch(dispatchRequest(),{...routeContext("codex-exec","app-server","native","m"),onBackendHandle:h=>handles.push(h)});
    expect(result.outcome).toBe("failure");
    expect(handles.map(h=>h.value)).toEqual(["thread-23"]);
    expect(peer.requests().filter(r=>r.method === "turn/start")).toEqual([]);
  } finally { await peer.close(); }
}, BUDGET_30_S);

test("an app-server transport lacking thread negotiation cannot receive a prompt", async () => {
  const transport = new RecordingCodexTransport({mode:"app-server",reply:()=>({code:0,stdout:""})});
  const driver = new CodexExecDriver(transport);
  const result = await driver.dispatch(dispatchRequest(),routeContext(driver.id,"app-server","native","m"));
  expect([transport.calls.length,result.failure?.code]).toEqual([0,"setting-unsupported"]);
});

// Plain: 66 / 37 / 36 ms on Windows, 22 ms on WSL2; spawns processes.
test("the literal resumed-thread request is inspected before delivery", async () => {
  const peer = new NativePeerLauncher();
  const seed = "private-" + "resume-locator";
  try {
    const wire = new CodexProtocol({launcher:peer,mode:"app-server",resumeThread:async () => seed});
    const driver = new CodexExecDriver(wire);
    const result = await driver.dispatch(dispatchRequest(),{...routeContext(driver.id,"app-server","native","m"),redactor:createRedactor({secrets:[seed]})});
    expect(result.failure?.code).toBe("credential-bearing-input");
    expect(JSON.stringify(peer.requests())).not.toContain(seed);
  } finally { await peer.close(); }
}, BUDGET_30_S);

// Plain: 106 / 129 / 100 ms on Windows, 55 ms on WSL2; spawns processes.
test("accepted turn survives interruption and reconnects without submitting work", async () => {
  const peer = new NativePeerLauncher("hold");
  const req = dispatchRequest({timeoutMs:4000});
  const context = routeContext("codex-exec","app-server","native","m");
  try {
    const journalFile = join(peer.dir, "journal.jsonl");
    const origin = new Journal(journalFile);
    const format = "afw-journal/phase-1" as const;
    const argsIdentity = evidenceDigest({});
    const grant = { ...req.grant, tools:{allow:[...req.grant.tools.allow],deny:[...req.grant.tools.deny]} };
    origin.append({kind:"run-open",format,runId:req.runId,args:{},argsIdentity,script:{id:"entry",hash:evidenceDigest("entry")},
      callerGrant:grant,projectPolicy:grant,resolvedGrant:grant,runCapabilityDigest:evidenceDigest("creator")});
    const record = context.observed!.record;
    const report = context.observed!.report as Extract<ProbeReport,{outcome:"exercised"}>;
    const locator = {kind:"turn",field:"turn.id",wireMethod:"turn/start",lookup:"thread/read",scope:"operation",uniqueAcceptance:true,evidenceRef:"lookup"} as const;
    report.recoveryMapping = {providerKey:"unavailable",operationLocator:locator};
    report.receipts.push({...report.receipts[0]!,id:locator.evidenceRef,action:"operationLocator",outcome:"pass",target:"turn.id",
      lookupTrial:{field:locator.field,lookup:locator.lookup,wireMethod:locator.wireMethod,beforeDisconnect:"accepted-turn-7",afterReconnect:"accepted-turn-7",acceptedOperations:1,repeatedKey:false}});
    const {evidenceDigest:previous,...payload} = report;
    report.evidenceDigest=evidenceDigest(payload);
    record.probeReportRef!.digest=report.evidenceDigest;
    let checkpoint!: () => void;
    const accepted = new Promise<void>(resolve=>{checkpoint=resolve;});
    const driver = new CodexExecDriver(new CodexProtocol({launcher:peer,mode:"app-server"}));
    const plan = prepareOperationRecovery(driver,record,report,{subject:report.subject,revision:report.revision},argsIdentity,{
      kind:"dispatch",format,runId:req.runId,opId:req.opId,attemptId:req.attemptId,callIdentity:req.callIdentity,effectIdentity:"effect",
      driver:driver.id,driverVersion:driver.version,route:"app-server",model:req.model,effort:req.effort,outputSource:"text",worktree:req.worktree,
      resolvedGrant:grant,options:{},attachments:[],prompt:req.prompt,deadlineAt:Date.now()+4000,admissionOrder:0,
    },origin);
    const pending = driver.dispatch(req, {...context,onBackendHandle:h=>{plan.onBackendHandle(h); if (h.kind === "turn") checkpoint();}});
    await Promise.race([accepted, pending.then(()=>{throw new Error("No accepted turn before settlement");})]);
    const lookup = readOperationLookup(new Journal(journalFile).readAll(), req);
    const handles = lookup.handles;
    expect(handles.map(h=>h.value)).toEqual(["thread-23","accepted-turn-7"]);
    expect((await driver.cancel(req.opId)).cancelled).toBe("best-effort");
    expect((await pending).failure?.code).toBe("operation-cancelled");
    expect(peer.cancelCalls).toBeGreaterThan(0);
    const operation = handles[1]!;
    const newDriver = new CodexExecDriver(new CodexProtocol({launcher:peer,mode:"app-server",
      reconnect:async () => ({request:req,threadId:"thread-23",turnId:"accepted-turn-7"})}));
    expect(await lookupRecordedOperation(newDriver,"app-server",lookup)).toEqual({status:"unique",state:"pending",acceptanceId:"accepted-turn-7"});
    expect(await newDriver.lookupOperation({...lookup,attemptId:"different"})).toEqual({status:"ambiguous"});
    expect(await newDriver.lookupOperation({...lookup,handles:[handles[0]!,{...operation,value:"another-turn"}]})).toEqual({status:"ambiguous"});
    expect(await newDriver.lookupOperation({...lookup,handles:[{...handles[0]!,field:"unrelated"},operation]})).toEqual({status:"ambiguous"});
    expect(peer.requests().filter(r=>r.method === "turn/start")).toHaveLength(1);
    expect(peer.requests().filter(r=>r.method === "thread/read")).toHaveLength(1);
  } finally { await peer.close(); }
}, BUDGET_30_S);

// Plain: 42 / 42 / 41 ms on Windows, 23 ms on WSL2; spawns processes.
test("Codex reports completed file-change paths while a writer awaits fenced capture",async () => {
  const peer = new NativePeerLauncher("write");
  try {
    const req = dispatchRequest();
    const result = await cases[2]!.make(peer).dispatch({...req,worktree:{...req.worktree,path:peer.dir},grant:{...req.grant,level:"workspace-write"}},routeContext("codex-exec","exec","native","m"));
    expect(result).toMatchObject({sideEffect:"pending",reportedChanges:["notes.md"]});
    expect(readFileSync(join(peer.dir,"notes.md"),"utf8")).toBe("worker change\n");
  } finally { await peer.close(); }
}, BUDGET_30_S);

for (const entry of cases.slice(0,2)) {
  // Plain (slowest of 2 cases: "agy-cli compares the model in the native runtime message"): 43 / 41 / 39 ms on Windows, 21 ms on WSL2; spawns processes.
  test(entry.driver + " compares the model in the native runtime message", async () => {
    const peer = new NativePeerLauncher("model-conflict");
    try {
      const result = await entry.make(peer).dispatch(dispatchRequest(),routeContext(entry.driver,entry.mode,"native","m"));
      expect(result.failure?.code).toBe("setting-receipt-conflict");
    } finally { await peer.close(); }
  }, BUDGET_30_S);
  for (const scenario of ["write","denied-write"]) {
    // Plain (slowest of 4 cases: "agy-cli reports paths from completed tool calls for write"): 43 / 177 / 42 ms on Windows, 21 ms on WSL2; spawns processes.
    test(entry.driver + " reports paths from completed tool calls for " + scenario, async () => {
      const peer = new NativePeerLauncher(scenario);
      try {
        const req = dispatchRequest();
        const result = await entry.make(peer).dispatch({...req,worktree:{...req.worktree,path:peer.dir},grant:{...req.grant,level:"workspace-write"}},
          routeContext(entry.driver,entry.mode,"native","m"));
        expect(result.sideEffect).toBe("pending");
        expect(result.reportedChanges ?? []).toEqual(scenario === "write" ? ["notes.md"] : []);
        if (scenario === "write") expect(readFileSync(join(peer.dir,"notes.md"),"utf8")).toBe("worker change\n");
      } finally { await peer.close(); }
    }, BUDGET_30_S);
  }
}

// Plain: 39 / 40 / 39 ms on Windows, 22 ms on WSL2; spawns processes.
test("a model reroute on the accepted app-server turn conflicts with the requested setting", async () => {
  const peer = new NativePeerLauncher("rerouted");
  try {
    const result = await cases[3]!.make(peer).dispatch(dispatchRequest(), routeContext("codex-exec","app-server","native","m"));
    expect(result.failure?.code).toBe("setting-receipt-conflict");
  } finally { await peer.close(); }
}, BUDGET_30_S);

test("admission exposes the named concrete fallback owner and binds its actual payload", async () => {
  const identity = {peer:"claude-agent-acp",credentialSource:"isolated profile",billingPrincipal:"worker login"};
  const payloads: string[] = [];
  const transport = Object.assign(new RecordingAcpTransport({route:identity.peer,reply:req=>{
    payloads.push(req.prompt); return {kind:"text",text:"accepted"};
  }}),{routeIdentity:identity});
  const fallback = new AcpGenericDriver(transport);
  const primary = new RecordingClaudeTransport({available:false,reply:()=>({code:0,stdout:""})});
  const driver = new ClaudeCliDriver(primary,{fallback});
  expect(driver.id).toBe(fallback.id);
  expect(driver.routeIdentity).toEqual(identity);
  const req = dispatchRequest();
  const authorization = { ...identity,runId:req.runId,opId:req.opId,attemptId:req.attemptId,stepId:req.stepId,
    grant:req.grant,launch:"in-process" as const };
  const selected = {...routeContext(fallback.id,identity.peer,"tool","m"), fallbackAuthorization:authorization };
  expect(driver.preflight?.(req, { ...selected, fallbackAuthorization: { ...authorization, billingPrincipal:"different" } })?.code).toBe("route-unavailable");
  expect(driver.requiresFencedCapture).toBe(true);
  const marker = "scoped-" + "credential";
  for (const refused of [
    driver.dispatch(req,{...selected,fallbackAuthorization:{...authorization,billingPrincipal:"another account"}}),
    driver.dispatch({...req,prompt:marker},{...selected,redactor:createRedactor({secrets:[marker]})}),
  ]) expect((await refused).outcome).toBe("failure");
  expect(payloads).toEqual([]);
  expect((await driver.dispatch(req,selected)).value).toBe("accepted");
  expect(payloads).toEqual([req.prompt]);
});

test("an eligible primary credential cannot authorize a consumer Antigravity fallback", async () => {
  const req = dispatchRequest();
  const identity = {peer:"agy-acp",credentialSource:"consumer",billingPrincipal:"different category"};
  const transport = Object.assign(new RecordingAcpTransport({route:identity.peer}),{routeIdentity:identity});
  const driver = new AgyCliDriver(new RecordingAgyTransport({auth:"enterprise",available:false,reply:()=>({code:0,stdout:""})}),
    {fallback:new AcpGenericDriver(transport)});
  const result = await driver.dispatch(req,{...ctx,fallbackAuthorization:{...identity,...req,launch:"in-process"}});
  expect([result.failure?.code, transport.prompts]).toEqual(["auth-required",0]);
});

// Plain: 45 / 41 / 42 ms on Windows, 15 ms on WSL2; spawns processes.
test("the conformance Claude peer reads the actual prompt through stdin", async () => {
  const peer = new NativePeerLauncher();
  try {
    const scripted = new SubprocessClaudeTransport();
    const req = dispatchRequest();
    const result = await new ClaudeCliDriver(scripted).dispatch({...req, worktree:{...req.worktree,path:peer.dir}},ctx);
    expect(result.value).toBe("fake-claude:" + req.prompt);
    expect(scripted.calls[0]?.args).not.toContain(req.prompt);
  } finally { await peer.close(); }
}, BUDGET_30_S);

test("a credential in a returned locator cannot enter durable checkpoints", async () => {
  const secret = "scoped-" + "private-marker";
  const handles: BackendHandle[] = [];
  const peer = new RecordingClaudeTransport({reply:()=>({code:0,stdout:terminal({session_id:secret,result:"ok"})})});
  const result = await new ClaudeCliDriver(peer).dispatch(dispatchRequest(),{
    ...ctx, redactor:createRedactor({secrets:[secret]}),onBackendHandle:h=>handles.push(h)});
  expect(handles).toEqual([]);
  expect(result.outcome).toBe("failure");
  expect(JSON.stringify(result)).not.toContain(secret);
});

// Plain: 37 / 36 / 37 ms on Windows, 20 ms on WSL2; spawns processes.
test("a failed durable checkpoint cancels the live peer before its prompt", async () => {
  const peer = new NativePeerLauncher();
  try {
    const driver = cases[3]!.make(peer);
    const result = await driver.dispatch(dispatchRequest(),{...routeContext(driver.id,"app-server","native","m"),onBackendHandle(){
      throw new Error("private journal detail");
    }});
    expect(result.failure?.code).toBe("backend-handle-checkpoint-failed");
    expect(JSON.stringify(result)).not.toContain("private journal detail");
    expect(peer.requests().filter(r=>r.method === "turn/start")).toHaveLength(0);
    expect(peer.cancelCalls).toBe(1);
  } finally { await peer.close(); }
}, BUDGET_30_S);

test("native capability templates leave all dimensions untested", async () => {
  for (const template of [agyCliTemplate,claudeCliTemplate,codexExecTemplate]) {
    const record = template("windows","m");
    expect(record.structuredOutput).toBe("native");
    expect(validate("capability-record",record).ok).toBe(true);
    expect(Object.values(record.states).every(s=>s === "untested")).toBe(true);
  }
});

test("public process transports require the assignment-owning launcher", async () => {
  const peer = new NativePeerLauncher();
  try {
    const forged = peer as unknown as import("../src/boundary/os-launcher.ts").OsBoundaryLauncher;
    expect(() => new RealClaudeTransport("claude", { launcher: forged })).toThrow();
    expect(() => new RealAgyTransport({ launcher: forged })).toThrow();
    expect(() => new RealCodexTransport({ launcher: forged })).toThrow();
    expect(peer.children.length).toBe(0);
  } finally { await peer.close(); }
});
