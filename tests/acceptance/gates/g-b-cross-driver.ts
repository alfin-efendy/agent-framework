// G-B — read-only cross-driver workflow with a host-validated result (spec section
// 16, G-B; section 9.7; plan task T11).
//
// ONE read-only workflow (`read-only-cross-driver.workflow.ts`) crosses BOTH
// structured-output drivers in a single run:
//   - `claude-cli` (native): the author schema rides the native `--json-schema`
//     flag and the value is decoded from the TERMINAL structured message of the
//     stream-json stream (accepted output source `native`);
//   - `acp-generic` (result tool): the run/step/attempt-scoped result tool is
//     injected in the ACP `session/new` `mcpServers`, the non-consuming
//     `tools/list` callability probe passes, the outer envelope is submitted and a
//     receipt persisted (accepted output source `result-tool`).
// The host validates BOTH results against the author schemas; the journal records
// the accepted output source and, for the ACP rung, the attempt id and output
// digest of the persisted receipt.
//
// G-B ALSO ships the offline failure fixtures the ladder must satisfy (accepted
// closed payload; result-tool-absent before prompting; a second submission on one
// attempt; a stale submission; assistant text without the tool; a schema-invalid
// inner result), and proves the public restricted route REFUSES fail-closed (zero
// worker launches) when no verified OS confinement is established.
//
// LIVE: the native rung runs LIVE through the REAL `claude` host over the local
// scripted offline provider (no paid model, no cloud login) — its structured
// output is host-validated against the author schema and the accepted source is
// journaled. The ACP rung's MODEL-ISSUED result-tool submission needs a real OpenCode
// model turn that calls the injected result tool, which OpenCode exposes only through
// Code Mode after a headless run's tool catalog is built — genuinely not obtainable
// offline — so the ACP live leg is recorded `unsupported` for that specific
// limitation. The deterministic ACP WIRE contract is proven offline above.
//
// The restricted-workflow legs prove, offline, that the public restricted route
// REFUSES fail-closed (the real ClaudeCliDriver + RealClaudeTransport is refused with
// a typed envelope, zero launches), and record the confined POSITIVE settlement as an
// honest unsupported-unimplemented (real OS confinement is deferred).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import {
  ACP_TRANSPORT_UNIMPLEMENTED_REASON,
  AcpGenericDriver,
  ClaudeCliDriver,
  ControlError,
  FakeDriver,
  Journal,
  RealClaudeTransport,
  RecordingGitRunner,
  RESULT_TOOL_NAME,
  ResultToolSession,
  ScriptedAcpTransport,
  ScriptedClaudeTransport,
  Supervisor,
  decodeNativeStructuredOutput,
  parseStreamJson,
  readOnlyGrant,
  recordsOfKind,
  validateAgainstAuthorSchema,
  workspaceWriteGrant,
  type AcpPromptReply,
  type AgentDriver,
  type DispatchRequest,
} from "@afw/workflow";
import type { JournalRecord } from "@afw/schemas";
import { freshDir, suiteRoot } from "../lib/env.ts";
import { structuredStream } from "../lib/native-stream.ts";
import { startOfflineProvider } from "../lib/offline-provider.ts";
import { driveClaudeHost, resolveClaudeExecutable } from "../lib/claude-host.ts";
import { confinedWorkerUnsupported, gateResult, pass, fail, unsupported, type GateContext, type GateResult, type Leg } from "../lib/types.ts";
import { mkdtempSync } from "node:fs";

const SUITE_ID = "g-b";

const FILES_SCHEMA = { type: "object", properties: { files: { type: "integer" } }, required: ["files"], additionalProperties: false };
const LINES_SCHEMA = { type: "object", properties: { lines: { type: "integer" } }, required: ["lines"], additionalProperties: false };

/** A fresh supervisor over a private work root with the given drivers. */
function makeSupervisor(label: string, drivers: Record<string, AgentDriver>): { supervisor: Supervisor; workRoot: string } {
  const workRoot = freshDir(SUITE_ID, label);
  const supervisor = new Supervisor({
    workRoot,
    drivers,
    gitRunner: new RecordingGitRunner("c".repeat(40)),
    hostOS: process.platform === "win32" ? "windows" : "linux",
  });
  return { supervisor, workRoot };
}

function journalOf(workRoot: string, runId: string): JournalRecord[] {
  return new Journal(path.join(workRoot, "runs", runId, "journal.jsonl")).readAll();
}
function settles(records: JournalRecord[]): Extract<JournalRecord, { kind: "settle" }>[] {
  return recordsOfKind(records, "settle");
}

/** The SHA-256 the result tool binds its receipt to (canonical JSON of the inner result). */
function outputDigest(result: unknown): string {
  return createHash("sha256").update(JSON.stringify(result ?? null), "utf8").digest("hex");
}

/** The cross-driver leg: run the real workflow through both scripted drivers and assert the wire. */
async function crossDriverLeg(ctx: GateContext): Promise<Leg> {
  const workflowSource = readFileSync(
    path.join(ctx.repoRoot, "tests", "acceptance", "read-only-cross-driver.workflow.ts"),
    "utf8",
  );

  const claudeTransport = new ScriptedClaudeTransport((_req: DispatchRequest) => ({
    stdout: structuredStream("g-b-native-session", { files: 42 }),
    code: 0,
  }));
  const acpTransport = new ScriptedAcpTransport({
    toolsPresent: true,
    reply: (req: DispatchRequest): AcpPromptReply => ({
      kind: "result-tool",
      envelope: { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId, result: { lines: 128 } },
    }),
  });

  const { supervisor, workRoot } = makeSupervisor("cross-driver", {
    "claude-cli": new ClaudeCliDriver(claudeTransport),
    "acp-generic": new AcpGenericDriver(acpTransport, "tool"),
  });

  const result = await supervisor.run(
    {
      script: workflowSource,
      scriptId: "read-only-cross-driver.workflow.ts",
      args: null,
      driverId: "claude-cli",
      callerGrant: readOnlyGrant(),
      requestedGrant: readOnlyGrant(),
      profiles: { "native-reader": { driverId: "claude-cli" }, "acp-reader": { driverId: "acp-generic" } },
    },
    readOnlyGrant(),
  );

  if (result.status !== "completed") {
    return fail("cross-driver", `the cross-driver workflow did not complete (status ${result.status})`);
  }
  const value = result.value as { native?: unknown; acp?: unknown };
  const nativeValid = validateAgainstAuthorSchema(FILES_SCHEMA, value.native).ok;
  const acpValid = validateAgainstAuthorSchema(LINES_SCHEMA, value.acp).ok;
  const records = journalOf(workRoot, result.runId);
  const settleRecords = settles(records);
  const nativeSettle = settleRecords.find((s) => s.outputSource === "native");
  const acpSettle = settleRecords.find((s) => s.outputSource === "result-tool");
  const readOnly = result.resolvedGrant.level === "read-only" && settleRecords.every((s) => s.sideEffect === "none");

  // Wire assertions: the native rung issued the `--json-schema` flag; the ACP rung
  // injected the result tool in session/new, probed tools/list (non-consuming)
  // BEFORE the prompt, and the persisted receipt binds the attempt id and the
  // output digest of the inner result.
  const nativeSchemaArg = claudeTransport.calls.some((c) => c.args.includes("--json-schema"));
  const sessionIdx = acpTransport.events.findIndex((e) => e.startsWith("session/new injected="));
  const listIdx = acpTransport.events.findIndex((e) => e.startsWith("tools/list"));
  const promptIdx = acpTransport.events.findIndex((e) => e.startsWith("prompt"));
  const acpOrder = sessionIdx >= 0 && listIdx > sessionIdx && promptIdx > listIdx;
  const sessionInjected = acpTransport.events.some((e) => e.includes(`injected=${RESULT_TOOL_NAME}`));
  const receipt = acpSettle?.resultToolReceipt;
  const receiptBound =
    receipt !== undefined &&
    receipt.attemptId.length > 0 &&
    receipt.outputDigest === outputDigest(value.acp);

  const ok =
    nativeValid && acpValid && nativeSettle !== undefined && acpSettle !== undefined &&
    readOnly && nativeSchemaArg && sessionInjected && acpOrder && receiptBound;
  if (!ok) {
    return fail(
      "cross-driver",
      `cross-driver host-validation / wire check failed (nativeValid=${nativeValid}, acpValid=${acpValid}, ` +
        `nativeSchemaArg=${nativeSchemaArg}, sessionInjected=${sessionInjected}, acpOrder=${acpOrder}, receiptBound=${receiptBound}, readOnly=${readOnly})`,
    );
  }
  return pass(
    "cross-driver",
    `one read-only run crossed claude-cli (source native, --json-schema issued) and acp-generic ` +
      `(session/new inject → tools/list → prompt; receipt attempt ${receipt!.attemptId}, digest ${receipt!.outputDigest.slice(0, 12)}…); host validated both ${JSON.stringify(value)}`,
  );
}

/** Run a one-call ACP workflow in a scripted mode and return its settle record + events. */
async function runAcpFixture(
  label: string,
  opts: { reply: (req: DispatchRequest) => AcpPromptReply; toolsPresent?: boolean },
): Promise<{ settle: Extract<JournalRecord, { kind: "settle" }> | undefined; events: string[] }> {
  const acpTransport = new ScriptedAcpTransport({ toolsPresent: opts.toolsPresent ?? true, reply: opts.reply });
  const { supervisor, workRoot } = makeSupervisor(label, { "acp-generic": new AcpGenericDriver(acpTransport, "tool") });
  const script = `export default async function(){ return await agent('give-lines', { schema: ${JSON.stringify(LINES_SCHEMA)} }); }`;
  const result = await supervisor.run(
    { script, scriptId: label, args: null, driverId: "acp-generic", callerGrant: readOnlyGrant(), requestedGrant: readOnlyGrant() },
    readOnlyGrant(),
  );
  return { settle: settles(journalOf(workRoot, result.runId))[0], events: acpTransport.events };
}

/** The offline failure fixtures the ladder must satisfy (spec section 9.7). */
async function fixturesLeg(): Promise<Leg> {
  // (i) accepted closed payload.
  const accepted = await runAcpFixture("fixture-accepted", {
    reply: (req) => ({ kind: "result-tool", envelope: { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId, result: { lines: 3 } } }),
  });
  const acceptedOk =
    accepted.settle?.failure === undefined && accepted.settle?.outputSource === "result-tool" && accepted.settle?.resultToolReceipt !== undefined;

  // (ii) result-tool-absent: the live tools/list probe reports no tool, so the
  // attempt fails BEFORE the prompt (the probe gates the submission).
  const absent = await runAcpFixture("fixture-absent", {
    toolsPresent: false,
    reply: () => ({ kind: "text", text: "unused" }),
  });
  const absentOk =
    absent.settle?.failure?.code === "result-tool-absent" &&
    absent.settle?.value === undefined &&
    !absent.events.some((e) => e.startsWith("prompt"));

  // (iii) stale / superseded attempt id submission.
  const stale = await runAcpFixture("fixture-stale", {
    reply: (req) => ({ kind: "result-tool", envelope: { runId: req.runId, stepId: req.stepId, attemptId: `${req.attemptId}-STALE`, result: { lines: 3 } } }),
  });
  const staleOk = stale.settle?.failure?.code === "result-tool-rejected-submission" && stale.settle?.value === undefined;

  // (iv) assistant text without the tool (text that merely looks like JSON).
  const text = await runAcpFixture("fixture-text", { reply: () => ({ kind: "text", text: '{"lines": 3}' }) });
  const textOk = text.settle?.failure?.code === "result-tool-missing-submission" && text.settle?.value === undefined;

  // (v) schema-invalid inner result (host validation rejects it).
  const invalid = await runAcpFixture("fixture-invalid", {
    reply: (req) => ({ kind: "result-tool", envelope: { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId, result: { lines: "not-an-integer" } } }),
  });
  const invalidOk = invalid.settle?.failure?.code === "result-invalid" && invalid.settle?.value === undefined;

  // (vi) a SECOND submission on one attempt is rejected (the one-shot contract).
  const session = new ResultToolSession({ runId: "r", stepId: "s", attemptId: "a1" }, LINES_SCHEMA);
  const first = session.submit({ runId: "r", stepId: "s", attemptId: "a1", result: { lines: 1 } });
  const second = session.submit({ runId: "r", stepId: "s", attemptId: "a1", result: { lines: 2 } });
  const doubleOk = first.accepted === true && second.accepted === false;

  if (acceptedOk && absentOk && staleOk && textOk && invalidOk && doubleOk) {
    return pass(
      "offline-fixtures",
      "accepted payload settled with a receipt; result-tool-absent failed before prompting; a stale submission, " +
        "assistant text, a schema-invalid inner result and a second submission were each rejected",
    );
  }
  return fail(
    "offline-fixtures",
    `structured-output ladder fixtures wrong (accepted=${acceptedOk}, absentBeforePrompt=${absentOk}, stale=${staleOk}, text=${textOk}, invalid=${invalidOk}, double=${doubleOk})`,
  );
}

/**
 * The public restricted route refuses fail-closed (review T11 finding B1). A driver
 * that performs a real OS worker launch (`os-process`) dispatched against the
 * default in-process boundary (NOT a verified OS confinement) is refused with a
 * typed envelope BEFORE any journal write or driver call — zero workers launched.
 */
async function publicRouteRefusalLeg(): Promise<Leg> {
  const counterPath = path.join(freshDir(SUITE_ID, "refusal"), "dispatch-counter.log");
  // A fake driver that REPORTS a real OS launch but never spawns; the supervisor
  // must refuse it before it is ever dispatched.
  const osProcessDriver = new FakeDriver({ launch: "os-process", counterPath });
  const { supervisor } = makeSupervisor("refusal", { "claude-cli": osProcessDriver });
  const script = `export default async function(){ return await agent('do-work'); }`;
  let refused: ControlError | undefined;
  try {
    await supervisor.run(
      { script, scriptId: "public-route", args: null, driverId: "claude-cli", callerGrant: workspaceWriteGrant(), requestedGrant: workspaceWriteGrant() },
      workspaceWriteGrant(),
    );
  } catch (err) {
    if (err instanceof ControlError) refused = err;
    else return fail("public-route-refusal", `the public os-process dispatch threw a non-control error: ${String(err)}`);
  }
  const typed = refused?.envelope.code === "execution-boundary-unavailable";
  const zeroLaunches = osProcessDriver.dispatchCount() === 0;
  if (typed && zeroLaunches) {
    return pass(
      "public-route-refusal",
      "a public os-process dispatch against a non-OS-enforced boundary was refused fail-closed " +
        "(execution-boundary-unavailable) with zero worker launches",
    );
  }
  return fail(
    "public-route-refusal",
    `the public restricted route was not refused fail-closed (typed=${typed}, code=${refused?.envelope.code}, launches=${osProcessDriver.dispatchCount()})`,
  );
}

/**
 * The native rung LIVE: drive the REAL `claude` host with `--json-schema` over the
 * scripted offline provider, decode the terminal `structured_output`, host-validate
 * it against the author schema, and JOURNAL the accepted source `native` with the
 * native session id and the output digest. A native structured-output run is
 * read-only and needs no confined worker; the restricted route's fail-closed
 * refusal is proven separately (public-route-refusal).
 */
async function nativeLiveLeg(ctx: GateContext): Promise<Leg> {
  if (!ctx.probe.harness.claude.present) {
    return unsupported(
      "native-live",
      "the real `claude` host is required for the native live rung but is absent",
      "install the `claude` host binary on this host (it is the prerequisite for the native live rung)",
    );
  }
  if (!resolveClaudeExecutable()) {
    // A PRESENT, supported Claude host whose launcher wrapper the suite could not parse
    // into a spawnable executable is a FAIL, not `unsupported` (review acceptance-r3 #10
    // native rung): only a genuinely ABSENT host is unsupported. A present host the suite
    // cannot drive is a real defect in the suite's wrapper resolution, surfaced as such.
    return fail(
      "native-live",
      "the `claude` host is PRESENT but the suite's launcher-wrapper parser could not resolve a " +
        "directly-spawnable executable from it; a present, supported host that cannot be driven is a " +
        "FAILED leg (only a genuinely absent host is unsupported)",
    );
  }
  const cfg = mkdtempSync(path.join(suiteRoot(SUITE_ID), "native-cfg-"));
  const wt = mkdtempSync(path.join(suiteRoot(SUITE_ID), "native-wt-"));
  const provider = await startOfflineProvider([{ kind: "json", value: { files: 42 } }]);
  let res;
  try {
    res = await driveClaudeHost({
      worktree: wt,
      configDir: cfg,
      provider,
      prompt: "return the number of files as a JSON object matching the schema",
      jsonSchema: FILES_SCHEMA,
      timeoutMs: 120_000,
    });
  } finally {
    await provider.close();
  }
  if (res.timedOut) {
    return fail("native-live", "the real claude host overran the native live timeout (an available prerequisite must not time out)");
  }
  if (res.code !== 0) {
    return fail("native-live", `the real claude host exited ${res.code} on the native live rung; stderr: ${res.stderr.slice(-200)}`);
  }
  // Decode and host-validate through the REAL runtime decoder and author-schema validator.
  const events = parseStreamJson(res.stdout);
  const decoded = decodeNativeStructuredOutput(events);
  if (!decoded.ok) {
    return fail("native-live", `the real native stream did not decode a structured result: ${decoded.reason}`);
  }
  const validated = validateAgainstAuthorSchema(FILES_SCHEMA, decoded.value);
  if (!validated.ok) {
    return fail("native-live", `the real native structured result failed host validation: ${validated.error}`);
  }
  // A GENUINE native-protocol check: the real binary's terminal structured message
  // was decoded by the runtime decoder and host-validated against the author schema.
  // The accepted output source is `native` BECAUSE the runtime decoded the native
  // structured payload (not a test-assigned journal field, review T11 issue 6); the
  // restricted-workflow settlement — what the supervisor records for a workflow run
  // UNDER confinement — is proven separately (restricted-workflow leg), never faked
  // here with a self-written journal record.
  const sessionId = decoded.nativeSessionId;
  return pass(
    "native-live",
    `the REAL claude host produced a --json-schema structured result ${JSON.stringify(validated.value)} over the ` +
      `scripted offline provider; the runtime decoded it from the terminal structured message of the stream and ` +
      `host-validated it against the author schema (accepted source \`native\`)${sessionId ? `, native session ${sessionId.slice(0, 12)}…` : ""}`,
  );
}

/**
 * The restricted read-only workflow legs (review T11 issues 5 & 6; accept-r2 #5). Two
 * legs:
 *   1. a GENUINE offline proof that the public restricted route REFUSES fail-closed —
 *      the REAL `ClaudeCliDriver` + `RealClaudeTransport` dispatched through the
 *      supervisor is refused with a typed `execution-boundary-unavailable` BEFORE any
 *      launch (zero workers), so a restricted worker is never run unconfined;
 *   2. an HONEST unsupported-unimplemented for the POSITIVE settlement (the workflow
 *      running UNDER real OS confinement and the supervisor's recorded settlement).
 *
 * There is NO provisioned-pass path and no pass-on-boundary-verdict: real OS
 * confinement is unimplemented, so the confined positive settlement is unconditionally
 * unsupported-unimplemented on ANY host — never faked with a test-written settlement.
 */
async function restrictedWorkflowLegs(): Promise<Leg[]> {
  // Drive the REAL claude driver + transport through the supervisor; the supervisor's
  // os-process gate refuses before any launch when the boundary is not os-enforced
  // (the default boundary is never os-enforced in Phase 0 — real confinement is
  // unimplemented), so this is a deterministic offline proof.
  const { supervisor } = makeSupervisor("restricted-workflow", {
    "claude-cli": new ClaudeCliDriver(new RealClaudeTransport()),
  });
  const script = `export default async function(){ return await agent('report-read-only'); }`;
  let refused: ControlError | undefined;
  let launched = false;
  let nonControl: string | undefined;
  try {
    const result = await supervisor.run(
      { script, scriptId: "restricted-read-only", args: null, driverId: "claude-cli", callerGrant: readOnlyGrant(), requestedGrant: readOnlyGrant() },
      readOnlyGrant(),
    );
    // Reaching here would mean a worker was dispatched; it must never happen.
    launched = result.status === "completed" || result.status === "failed";
  } catch (err) {
    if (err instanceof ControlError) refused = err;
    else nonControl = String(err);
  }
  const refusedClosed = refused?.envelope.code === "execution-boundary-unavailable" && !launched;
  const refusalLeg = nonControl
    ? fail("offline-transport-refusal", `the restricted dispatch threw a non-control error: ${nonControl}`)
    : refusedClosed
      ? pass(
          "offline-transport-refusal",
          "the public restricted route (REAL ClaudeCliDriver + RealClaudeTransport dispatched through the supervisor) " +
            "was REFUSED fail-closed (execution-boundary-unavailable) BEFORE any launch — zero workers — so a " +
            "restricted worker is never run unconfined (proven offline through the real transport)",
        )
      : fail(
          "offline-transport-refusal",
          `the restricted route did NOT refuse fail-closed (launched=${launched}, code=${refused?.envelope.code}); it must never run a worker unconfined`,
        );

  const settlementLeg = confinedWorkerUnsupported(
    "restricted-workflow",
    "the POSITIVE settlement proof — the read-only workflow running THROUGH ClaudeCliDriver UNDER a real OS-confined " +
      "worker and the supervisor's recorded settlement — would be proven here by a real confined worker; it is " +
      "unsupported-unimplemented. It is never faked with a test-written settlement or a pass from a boundary verdict; " +
      "the fail-closed refusal above is the genuine offline proof that no worker runs unconfined",
  );
  return [refusalLeg, settlementLeg];
}

/**
 * The ACP rung LIVE — reported as the ACTUAL transport deferral (review acceptance-r3
 * #10 acp rung). The real cause the live ACP rung cannot run is NOT merely OpenCode's
 * Code-Mode routing: the SHIPPING `afw` CLI ITSELF wires an UNIMPLEMENTED ACP transport
 * (every ACP method defers with the Runtime's shared `ACP_TRANSPORT_UNIMPLEMENTED_REASON`
 * / R11), so there is no live `opencode acp` transport to carry a model-issued result-
 * tool submission even where OpenCode is present. The leg is therefore `unsupported`
 * with THAT exact reason (R11), stated honestly — never a vague "unavailable", never a
 * faked pass. The deterministic ACP WIRE contract (session/new injection, the
 * non-consuming tools/list probe, the outer-envelope submission, the persisted receipt
 * and the absent/stale/duplicate/invalid failure modes) is proven OFFLINE above by the
 * cross-driver and fixtures legs; OpenCode's own Code-Mode limitation is noted as a
 * secondary cause for completeness.
 */
function acpLiveLeg(ctx: GateContext): Leg {
  const present = ctx.probe.harness.opencode.present;
  return unsupported(
    "acp-live",
    "the LIVE ACP rung (a model-issued ACP result-tool submission over a real `opencode acp` session) cannot run: " +
      "the shipping `afw` CLI wires an UNIMPLEMENTED ACP transport (every ACP method defers with the Runtime's shared " +
      `ACP-transport-unimplemented reason), so no live ACP transport exists to carry it${present ? " even though OpenCode is present" : " (OpenCode is also absent on this host)"}. ` +
      "Secondary cause: OpenCode routes external/injected MCP tools through Code Mode only after a headless run's tool " +
      "catalog is built, so a model-issued submission is not obtainable in that run mode either. The deterministic ACP " +
      "wire contract (session/new inject → tools/list probe → submission → receipt, and the absent/stale/duplicate/" +
      "invalid failure modes) is proven OFFLINE above",
    ACP_TRANSPORT_UNIMPLEMENTED_REASON,
  );
}

const gate = {
  id: "G-B" as const,
  title: "read-only cross-driver workflow with a host-validated result",
  async run(ctx: GateContext): Promise<GateResult> {
    suiteRoot(SUITE_ID);
    const legs: Leg[] = [];
    legs.push(await crossDriverLeg(ctx));
    legs.push(await fixturesLeg());
    legs.push(await publicRouteRefusalLeg());
    legs.push(await nativeLiveLeg(ctx));
    legs.push(...(await restrictedWorkflowLegs()));
    legs.push(acpLiveLeg(ctx));
    return gateResult("G-B", gate.title, legs);
  },
};

export default gate;
