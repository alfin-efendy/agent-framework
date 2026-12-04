// Runtime limits and registry path invariants, plus the Wave 6/7 Round-A contract
// (plan phase-1-wave-6-7 section 3): the route metering hoisted onto AgentDriver, the
// observed model on a settlement, the cross-model family contract, the IPC merge
// operation at the channel, and the Phase-1 acceptance library's anti-laundering rules.
// Protocol agreement tests exercise the concrete adapters.
import { describe, expect, expectTypeOf, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import * as path from "node:path";
import { decodeIpcFrame, encodeIpcFrame, IPC_PROTOCOL, loadSchema, validate, evidenceDigest, formatErrors, launchChallengeOf,
  loadFixture, phase1GateExit, PROVISIONING_ITEM_IDS, probeConfigurationDigestOf, validateGateReportCandidate,
  verifyLegEvidence, verifyRouteEvidence, pinKeyOf, routePinChecks, gate3SelectionOf, gate3TurnCapHistoryOf, routeMissingItems, requiresHarnessTurn,
  HARNESS_TURN_FAILURE_REASONS, type ConfinementRecord, type HarnessTurnOutcome, type HarnessTurnSpentAttempts,
  type OsControlConfinementRecord, type SupervisorHandlerRequest } from "@afw/schemas";
import type { Grant, HarnessToolsRegistry, IpcRequestEnvelope } from "@afw/schemas";
import * as workflow from "@afw/workflow";
import type { EffectiveLaunchDescriptor } from "../src/boundary/os-launcher.ts";
import {
  MAX_NESTING_DEPTH,
  PER_TREE_AGENT_CAP,
  MAX_GROUP_ITEMS,
  RUN_REGISTRY_DIRNAME,
  RUN_REGISTRY_ENTRY_FILENAME,
  GC_PROTECTED_LIFECYCLES,
  isGcProtected,
  runDir,
  runRegistryEntryPath,
  receiveIpcRequest,
  mergeRequestFromIpc,
  mergeReplyFromOutcome,
  MODEL_FAMILIES,
  CROSS_MODEL_STAMP_FIELDS,
  UNKNOWN_FAMILY_STAMP,
  CROSS_MODEL_REFUSAL_PREFIX,
  crossModelRefusalMessage,
  admitCrossModelPair,
  observeCrossModelReply,
  routeEntriesFromAcpRoutes,
  SharedAdmissionAuthority,
  JournalAdmissionStore,
  driverRouteName,
  probeWorkerPair,
  OPENCODE_ROUTES,
  HERMES_ROUTES,
  claudeCliTemplate,
  codexExecTemplate,
  acpGenericTemplate,
  capabilityTemplates,
  verifyProbeAttempt,
  bindProbeAttemptDispatch,
  isVerifiedProbeAttempt,
  probeHandoffDigest,
  BrokerAttemptCredentials, WorkerBroker, type BrokerRefusalObserver, type BrokerToolObserver,
  type ProbeAttempt,
  type ProbeAttemptRequest,
  type IssuanceOf,
  type IssuanceView,
} from "../src/index.ts";
import { bootstrapConfigDigest } from "../src/boundary/bootstrap-probe.ts";
import { bindVerifiedGate3 } from "../../../tests/acceptance/gate3/plan.ts";
import turnPins from "../../../scripts/pins.json";
import type {
  RunLifecycle, AgentDriver, MeteredRoute, RouteUsageReading, Settlement, IpcRequestChannel, IpcRequestHandler,
  ModelFamily, ModelFamilyResolver, IpcMergeParams, DispatchRequest, OperationAssignment, MergeJournal,
  LaunchRequest, RouteLookupRequest, WriterCompletion,
} from "../src/index.ts";
import {
  ACCEPTANCE_SELFTEST_FILES, acceptanceSelftestArgs, aggregatePhase1, collectLegs, CONDITIONAL, DEFERRED, MUST_DELIVER,
  normalizeLeg, parsePhase1Pins, pinChecks, PROBE_DIMENSIONS, readPhase1Pins, redactWorkRoot, REQUIRED_REAL_LEGS,
  toReportGate, gateEvidenceDir, printableEvidencePath, liveSpendGranted, liveSpendCheck,
  probeLegOf, probeLegsOf, PHASE1_DRIVER_IDS, probeSessionFromAttempt, gate3EvidenceContextOf, gate3EvidenceContextFromSummary, runGate2ForInvocation,
  DISTINCT_MODEL_FAMILIES, HARNESS_TURN_PREREQUISITE, formatPrerequisiteReason, gate3SelectionPrerequisites, inspectedTools, phase1ProbePolicy, requiredActions,
  type LegProvider, type Phase1Context, type Phase1Leg, type Gate2Summary, type RouteOutcome, type RouteEnumerator,
  type LegRecord, type ProvisioningDeclaration, type ProvisioningItemId, type ProvisioningSnapshot, type ProbeLegRoute, type RouteRequirements,
  type Gate3EvidenceContext,
} from "../../../tests/acceptance/lib/phase1.ts";
import unsupportedExemplar from "../../schemas/test-fixtures/gate-report/phase1-unsupported.json";
import passExemplar from "../../schemas/test-fixtures/gate-report/phase1.json";
import { FIXTURE_RUNNER, fullBundle, substituteCrossRunBody, substituteSentinel, unavailablePair, weakerModelObservation } from "../../schemas/test/_phase1-evidence.ts";
import { grantCanonicalString, readOnlyGrant, workspaceWriteGrant } from "../src/permissions/grant.ts";
import { budgetObservationsOf, replayBudget } from "../src/journal/replay.ts";
import { Journal } from "../src/journal/journal.ts";
import { BudgetLedger } from "../src/budget/ledger.ts";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { controlDirectoryIdentity, createTrustedRegistryRoot } from "../src/boundary/os-launcher.ts";
import { windowsApi } from "../src/boundary/windows/ffi.ts";
import { registryRoot, RunRegistry } from "../src/contracts/run-registry.ts";

const registryTest = process.platform === "win32" || process.platform === "linux" ? test : test.skip;
test("Round D the turn policy requires audit and explicit consent with a valid cap, and charges every paid start", () => {
  const paid = { route: "app-server", executable: "codex" } as EffectiveLaunchDescriptor;
  const free = { route: "opencode-free-model", executable: "opencode" } as EffectiveLaunchDescriptor;
  const consent = "operator.live-spend-consent";
  const declaration = { harnesses: [], items: [consent] } as const;
  const create = workflow.createHarnessTurnPolicy;
  const detected = { denialAudit: true, liveSpend: true };
  expect(create(declaration, { ...detected, denialAudit: false }).begin(free)).toMatchObject({ permitted: false, prerequisite: "os.denial-audit" });
  expect(create({ ...declaration, items: [], harnessTurnCap: 2 }, detected).begin(paid))
    .toMatchObject({ permitted: false, prerequisite: consent, reason: expect.stringContaining("consent") });
  for (const detection of [{ ...detected, liveSpend: false }, true]) {
    const declaredOnly = create({ ...declaration, harnessTurnCap: 2 }, detection);
    expect(declaredOnly.begin(paid)).toMatchObject({ permitted: false, prerequisite: consent });
    expect(declaredOnly.turnsStarted).toBe(0);
  }
  for (const cap of [undefined, -1, 0.5, Number.POSITIVE_INFINITY]) {
    expect(create(cap === undefined ? declaration : { ...declaration, harnessTurnCap: cap }, detected).begin(paid))
      .toMatchObject({ permitted: false, prerequisite: consent, reason: expect.stringContaining("no harness-turn cap declared") });
  }
  expect(create({ ...declaration, harnessTurnCap: 0 }, detected).begin(paid))
    .toMatchObject({ permitted: false, prerequisite: consent, reason: expect.stringContaining("cap reached") });
  expect(create({ items: [], harnesses: [] }, true).begin(free)).toEqual({ permitted: true });
  const budget = create({ ...declaration, harnessTurnCap: 2 }, detected);
  expect(budget.begin(free)).toEqual({ permitted: true });
  expect(budget.begin(paid)).toEqual({ permitted: true });
  expect(budget.begin(free)).toEqual({ permitted: true });
  expect(budget.begin(paid)).toEqual({ permitted: true });
  expect(budget.begin(paid)).toMatchObject({ permitted: false, prerequisite: consent, reason: expect.stringContaining("cap reached") });
  expect(budget.begin(free)).toEqual({ permitted: true });
  expect(budget.begin({ ...free, executable: "codex" })).toMatchObject({ permitted: false, reason: expect.stringContaining("no registered harness turn") });
  expect(budget.turnsStarted).toBe(5);
  expect(budget.paidTurnsStarted).toBe(2);
  expect(create(declaration, detected).turnsStarted).toBe(0);
  expect(workflow.HARNESS_TURN_MAXIMUM_ATTEMPTS).toBe(turnPins.harnessTurn.maximumAttempts);
});

test("the workflow barrel verifies broker observer provenance and refuses a lookalike or a sibling broker", () => {
  const owner = { workerId: "fixture-worker", runId: "fixture-run", stepId: "fixture-step", attemptId: "fixture-attempt", grant: readOnlyGrant() };
  let observer!: BrokerRefusalObserver;
  const broker = new WorkerBroker("fixture-broker", owner, [], () => owner, reader => { observer = reader; });
  const sibling = new WorkerBroker("fixture-sibling", owner, [], () => owner);
  expect(workflow.brokerObserverBelongsTo(observer, broker)).toBe(true);
  expect(workflow.brokerObserverBelongsTo({ ...observer }, broker)).toBe(false);
  expect(workflow.brokerObserverBelongsTo(observer, sibling)).toBe(false);
  expect(Reflect.apply(workflow.brokerObserverBelongsTo, undefined, [{ ...observer }, undefined])).toBe(false);
});

test("a closed broker stays closed even if public properties are written", async () => {
  const owner = { workerId: "fixture-worker", runId: "fixture-run", stepId: "fixture-step", attemptId: "fixture-attempt", grant: readOnlyGrant() };
  let observer!: BrokerRefusalObserver;
  const broker = new WorkerBroker("fixture-broker", owner, ["result-tool"], () => owner, reader => { observer = reader; });
  const tool = { scope: owner, name: "result", kind: "result-tool" as const, inputSchema: {}, invoke: () => "accepted" };
  await broker.mount(tool);
  await expect(broker.invoke(null, tool.name, null)).resolves.toBe("accepted");
  broker.close();
  Reflect.set(broker, "closed", false);
  expect(workflow.brokerObserverBelongsTo(observer, broker)).toBe(true);
  await expect(broker.mount(tool)).rejects.toThrow("Broker mount denied");
  await expect(broker.invoke(null, tool.name, null)).rejects.toThrow("Broker invocation denied");
  expect(broker.isClosed).toBe(true);
});

// Plain Windows runs, slowest row per run, took 27.31, 21.50, 17.32 ms.
registryTest.each(["missing root", "creator-made root", "missing scope"] as const)("XC21-M1 put handles a %s", async scenario => {
  const scope = mkdtempSync(path.join(resolveWorkRoot().workRoot, "registry-put-"));
  try {
    const root = registryRoot(scope);
    if (scenario === "creator-made root") createTrustedRegistryRoot(root);
    const existingIdentity = scenario === "creator-made root" ? controlDirectoryIdentity(root) : undefined;
    const storage = new RunRegistry(scenario === "missing scope" ? path.join(scope, "absent") : scope);
    const entry = { runId: "registry-fixture", entrypoint: "fixture", lifecycle: "running" as const,
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", controlAddress: "fixture" };
    if (scenario === "missing scope") {
      await expect(storage.put(entry)).rejects.toThrow("trusted registry root");
      expect(existsSync(path.join(scope, "absent"))).toBe(false);
      return;
    }
    await storage.put(entry);
    expect(await storage.get(entry.runId)).toEqual(entry);
    expect(readdirSync(root)).toEqual([entry.runId]);
    if (existingIdentity) expect(controlDirectoryIdentity(root)).toBe(existingIdentity);
    if (process.platform === "win32") {
      const api = windowsApi();
      const descriptor = api.fileSecurity(root);
      expect(descriptor.protected).toBe(true);
      expect(descriptor.aces.every(ace => ace.allow && !ace.inherited)).toBe(true);
      expect(new Set(descriptor.aces.map(ace => ace.sid))).toEqual(new Set([api.currentUserSid(), "S-1-5-18", "S-1-5-32-544"]));
    } else {
      expect(statSync(root).mode & 0o777).toBe(0o700);
    }
  } finally { rmSync(scope, { recursive: true, force: true }); }
}, 30_000);
import type { JournalRecord } from "@afw/schemas";

describe("Round-B contract addendum", () => {
  test("worker broker records a superseded attempt refusal once without exposing credentials or the ledger", async () => {
    const owner = { workerId: "worker", runId: "run", stepId: "step", attemptId: "old", grant: workspaceWriteGrant() };
    const credentials = new BrokerAttemptCredentials(owner.workerId);
    const old = credentials.issue(owner);
    expect(credentials.superseded(owner)).toBeUndefined();
    const liveOwner = { ...owner, attemptId: "current" };
    const live = credentials.issue(liveOwner);
    expect(credentials.superseded(owner)).toBe(old);
    expect(credentials.superseded(liveOwner)).toBeUndefined();
    expect(credentials.superseded({ ...owner, stepId: "other-step" })).toBeUndefined();
    expect(() => credentials.issue(owner)).toThrow("already held a credential");
    expect(credentials.resolve({ ...old })).toBeUndefined();

    let observer!: BrokerRefusalObserver;
    const broker = new WorkerBroker("fixture", liveOwner, ["agent"], credential => credentials.resolve(credential as typeof live),
      reader => { observer = reader; });
    const transport = broker as import("../src/contracts/broker.ts").McpBrokerTransport;
    expect("superseded" in transport).toBe(false);
    expect("read" in transport).toBe(false);
    expect(observer.workerId).toBe(owner.workerId);
    expect(observer.attempt).toEqual({ runId: owner.runId, stepId: owner.stepId, attemptId: liveOwner.attemptId });
    await transport.mount({ name: "control", scope: liveOwner, kind: "agent", inputSchema: {}, invoke: () => "admitted" });
    await expect(broker.invoke(live, "control", null)).resolves.toBe("admitted");
    await expect(broker.invoke(old, "control", null)).rejects.toThrow("Broker invocation denied");
    await expect(broker.invoke(live, "unmounted", null)).rejects.toThrow("Broker invocation denied");
    const foreign = new BrokerAttemptCredentials("foreign");
    const foreignCredential = foreign.issue({ ...owner, workerId: "foreign" });
    let foreignObserver!: BrokerRefusalObserver;
    const foreignTrial = new WorkerBroker("fixture", liveOwner, [], () => foreign.resolve(foreignCredential),
      reader => { foreignObserver = reader; });
    await expect(foreignTrial.invoke(foreignCredential, "control", null)).rejects.toThrow("Broker invocation denied");
    expect(foreignObserver.read("control")).toEqual({ unmounted: 0, foreignAttempt: 0, foreignWorker: 1 });
    expect(observer.read("control")).toEqual({ unmounted: 0, foreignAttempt: 1, foreignWorker: 0 });
    expect(observer.read("unmounted")).toEqual({ unmounted: 1, foreignAttempt: 0, foreignWorker: 0 });

    const oldEndpoint = new WorkerBroker("old-fixture", owner, [], credential => credentials.resolve(credential as typeof old));
    expect(() => oldEndpoint.list(old)).toThrow("Broker invocation denied");
  });

  test("only the broker observer sees mounted tools and counts of authenticated admitted calls", async () => {
    const owner = { workerId: "worker", runId: "run", stepId: "step", attemptId: "attempt", grant: workspaceWriteGrant() };
    let observer!: BrokerToolObserver;
    let called = 0;
    const broker = new WorkerBroker("fixture", owner, ["agent"], (connection: string) => {
      if (connection === "owner") return owner;
      if (connection === "foreign") return { ...owner, workerId: "foreign" };
      if (connection === "stale") return { ...owner, superseded: true };
      if (connection === "different-grant") return { ...owner, grant: readOnlyGrant() };
      return undefined;
    }, reader => { observer = reader; });
    expect("readMountedTools" in broker).toBe(false);
    const descriptor = { name: "control", scope: owner, kind: "agent" as const, inputSchema: {}, invoke: () => ++called };
    const mount = await broker.mount(descriptor);
    await broker.mount({ ...descriptor, name: "unused" });
    expect(broker.list("owner").map(tool => tool.name)).toEqual(["control", "unused"]);
    for (const connection of ["foreign", "stale", "unknown", "different-grant"]) {
      await expect(broker.invoke(connection, "control", null)).rejects.toThrow("Broker invocation denied");
    }
    await expect(broker.invoke("owner", "unmounted", null)).rejects.toThrow("Broker invocation denied");
    expect(observer.readMountedTools()).toEqual([{ toolName: "control", admittedCalls: 0 }, { toolName: "unused", admittedCalls: 0 }]);
    await expect(broker.invoke("owner", "control", null)).resolves.toBe(1);
    await mount.unmount();
    await expect(broker.invoke("owner", "control", null)).rejects.toThrow("Broker invocation denied");
    broker.close();
    expect(observer.readMountedTools()).toEqual([{ toolName: "control", admittedCalls: 1 }, { toolName: "unused", admittedCalls: 0 }]);
  });

  test("FIX8-1 the live run-open preserves enforcement minima without widening Phase-0 grants", () => {
    const grant = workspaceWriteGrant();
    const row = { kind: "run-open", runId: "run", script: { id: "script", hash: "hash" }, args: null,
      argsIdentity: "args", runCapabilityDigest: "digest", callerGrant: grant, projectPolicy: grant, resolvedGrant: grant };
    const minimum = { ...grant, enforcement: { write: "os-sandbox" as const } };
    const opened = { ...row, callerGrant: minimum };
    expect(validate("journal", row).ok).toBe(true);
    expect(validate("journal", opened).ok).toBe(true);
    const directory = mkdtempSync(path.join(resolveWorkRoot().workRoot, "fix8-run-open-"));
    try {
      const file = path.join(directory, "journal.jsonl");
      new Journal(file).append(opened);
      const [roundTrip] = new Journal(file).readAll();
      expect(roundTrip).toEqual(opened as never);
      if (roundTrip?.kind !== "run-open") throw new Error("Missing run-open");
      expect(validate("grant", roundTrip.callerGrant).ok).toBe(true);
      expect(grantCanonicalString(roundTrip.callerGrant)).toBe(grantCanonicalString(minimum));
      expect(grantCanonicalString(roundTrip.callerGrant)).not.toBe(grantCanonicalString(grant));
    } finally {
      rmSync(directory, { recursive: true });
    }
    expect(validate("journal", { ...row, callerGrant: { ...grant, enforcement: { write: "arbitrary-layer" } } }).ok).toBe(false);
    expect(validate("journal", { ...row, callerGrant: { ...grant, enforcement: {} } }).ok).toBe(false);
  });
  test("ADD-1 a writer rung excludes text and arbitrary sources", () => {
    type Rung = ReturnType<NonNullable<AgentDriver["writerOutputSource"]>>;
    expectTypeOf<Rung>().toEqualTypeOf<"native" | "result-tool" | "repair" | undefined>();
    // @ts-expect-error Plain text is not a structured writer rung.
    const bad: Rung = "text";
    expect(String(bad)).toBe("text");
  });

  test("ADD-2 ACP rows resolve their own pins and refuse unnamed peers", () => {
    const base = HERMES_ROUTES[0]!;
    const identity = { driver: "acp-generic", adapterVersion: "v1" } as const;
    const [a, b] = routeEntriesFromAcpRoutes(identity, [
      { ...base, name: "claude-agent-acp", primary: true },
      { ...base, name: "codex-acp", primary: false },
    ]);
    expect([a?.subject.harness, b?.subject.harness]).toEqual(["claude", "codex"]);
    expect(() => routeEntriesFromAcpRoutes(identity, [{ ...base, name: "unknown-peer", primary: true }])).toThrow("no pin slot");
  });

  test("FIX8-4 a context or engine policy that differs from the runner is structurally refused", () => {
    const context = { policy: "trusted-windows-policy" };
    expect(phase1ProbePolicy(context, context)).toBe(context.policy);
    expect(() => phase1ProbePolicy({ policy: "probe-default" }, context)).toThrow("policy differs");
    expect(() => phase1ProbePolicy(context, context, "probe-default")).toThrow("policy differs");
    expect(() => phase1ProbePolicy({ policy: "" }, { policy: "" })).toThrow("policy differs");
  });

  test("FIX8-5 one missing named peer withholds only its own route", () => {
    const { summary, snapshot } = standaloneFixture();
    const rows = summary.drivers["acp-generic"].routes;
    const item = "route.acp-generic.claude-agent-acp.peer";
    const detection = snapshot.detection.map(check => check.id === item ? { ...check, present: false } : check);
    const scoped = { ...snapshot, detection };
    const [claude, codex] = rows;
    expect(routeMissingItems(claude!, scoped)).toEqual([item]);
    expect(routeMissingItems(codex!, scoped)).toEqual([]);
    expect(probeLegOf({ ...claude!, outcome: "unavailable", prerequisites: [item] }, scoped, true)).toMatchObject({
      outcome: "unsupported", reason: formatPrerequisiteReason([item]), prerequisites: [item],
    });
    expect(probeLegOf(codex!, scoped, true).outcome).toBe("pass");
    expect(probeLegOf({ ...codex!, outcome: "unavailable", prerequisites: [item] }, scoped, true).outcome).toBe("fail");
    expect(PHASE1_DRIVER_IDS).toHaveLength(8);
  });

  test("FIX8-6 empty tool inspection reports its reason and observed controls require the exported actions", () => {
    expect(() => inspectedTools({ tools: [], reason: "listing failed", receipts: [] })).toThrow("listing failed");
    const probe = loadFixture("probe-report", "good") as Record<string, any>;
    expect(inspectedTools({ tools: probe.tools, receipts: probe.receipts })).toEqual(probe.tools);
    const [action] = requiredActions("structuredOutput", "native");
    expect(action).toBe("accepted-native");
    probe.dimensions.structuredOutput = { state: "observed", value: "native", witness: "Accepted", failureOutcome: "Rejected", controls: ["structure"] };
    probe.receipts.push({ ...probe.receipts[0], id: "structure", outcome: "pass", action });
    const validation = () => {
      const { evidenceDigest: _old, ...payload } = probe;
      return validate("probe-report", { ...payload, evidenceDigest: evidenceDigest(payload) });
    };
    expect(validation().ok).toBe(true);
    probe.receipts.at(-1).action = "accepted-other";
    expect(formatErrors(validation().errors)).toContain("unexercised control: " + action);
  });

  test("ADD-3 connection reader authority is live and is never tool argument data", () => {
    let grant: ReturnType<typeof workspaceWriteGrant> | undefined = workspaceWriteGrant();
    const request: SupervisorHandlerRequest = { name: "workflow_result", args: { readerGrant: "untrusted" }, readerGrant: () => grant };
    expect(request.readerGrant?.()?.level).toBe("workspace-write");
    grant = undefined;
    expect(request.readerGrant?.()).toBeUndefined();
    // @ts-expect-error A client-declared level is not an authenticated live reader grant.
    const invalid: SupervisorHandlerRequest["readerGrant"] = "full";
    expect(String(invalid)).toBe("full");
  });

  test("ADD-4 tagged settlements accept an observed model and reject malformed or legacy claims", () => {
    const row = { kind: "settle", format: "afw-journal/phase-1", runId: "run", opId: "op", attemptId: "attempt",
      value: "text", outputSource: "text", settlementOrder: 0, usage: {}, sideEffect: "none", observedModel: "transport-id" };
    expect(validate("journal", row).ok).toBe(true);
    expect(validate("journal", { ...row, observedModel: " " }).ok).toBe(false);
    const { format: _format, runId: _run, attemptId: _attempt, ...legacy } = row;
    expect(validate("journal", legacy).ok).toBe(false);
  });

  test("writer completion exposes the optional transport-observed model as a string", () => {
    expectTypeOf<WriterCompletion["observedModel"]>().toEqualTypeOf<Settlement["observedModel"]>();
    const completion: WriterCompletion = { observedModel: "writer-transport-model" };
    expect(completion.observedModel).toBe("writer-transport-model");
    // @ts-expect-error Transport model identities are strings.
    const invalid: WriterCompletion = { observedModel: 5 };
    expect(validate("journal", { kind: "settle", format: "afw-journal/phase-1", runId: "run", opId: "op", attemptId: "attempt",
      value: "text", outputSource: "text", settlementOrder: 0, usage: {}, sideEffect: "none", ...invalid }).ok).toBe(false);
  });

  test("ADD-5 group outcomes and task phases reject malformed progress", () => {
    const row = { kind: "group-outcome", format: "afw-journal/phase-1", runId: "run", execution: "execution-1", order: 0, outcome: "skipped",
      position: { parentPath: "root", callSite: "stage", occurrence: 0, group: { kind: "pipeline", index: 0, stage: 1 } } };
    expect(validate("journal", row).ok).toBe(true);
    expect(validate("journal", { ...row, outcome: "settled" }).ok).toBe(false);
    expect(validate("journal", { ...row, position: { ...row.position, group: { kind: "pipeline", index: 0 } } }).ok).toBe(false);
    const progress = loadFixture("progress", "good") as Record<string, unknown>;
    const task = { harness: "driver", model: "model", effort: "default", elapsedMs: 0, state: "running", currentAction: "read file" };
    expect(validate("progress", { ...progress, tasks: [{ ...task, phase: "verify" }] }).ok).toBe(true);
    expect(validate("progress", { ...progress, tasks: [{ ...task, phase: 42 }] }).ok).toBe(false);
  });

  test("ADD-6 a budget read binds its run and refuses another authority", () => {
    const reads: unknown[] = [];
    const budget = new SharedAdmissionAuthority({ identity: "turn", mode: "standalone", total: 10,
      store: { read: () => [], append: (_id, _order, row) => { reads.push(row); } },
      resolveRun: run => ({ identity: run === "owner" ? "turn" : "other", treeId: "tree", aborted: false }),
      authenticate: () => { throw new Error("This test reads the budget"); },
    });
    expect(budget.spent("owner")).toBe(0);
    expect(budget.remaining("owner")).toBe(10);
    expect(() => budget.spent("other")).toThrow("outside admission authority");
    expect(reads).toEqual([
      { kind: "read", metric: "spent", value: 0, runId: "owner", order: 0 },
      { kind: "read", metric: "remaining", value: 10, runId: "owner", order: 1 },
    ]);
  });

  test("FIX8-3 a bound read is replay evidence only for its reading run", () => {
    const grant = workspaceWriteGrant();
    const rows: JournalRecord[] = [{ kind: "run-open", format: "afw-journal/phase-1", runId: "reader",
      script: { id: "budget", hash: evidenceDigest("budget") }, args: null, argsIdentity: evidenceDigest(null),
      callerGrant: grant, projectPolicy: grant, resolvedGrant: grant, runCapabilityDigest: evidenceDigest("run"),
      budget: { identity: "turn", mode: "standalone", total: 10 } } as JournalRecord];
    const options = { identity: "turn", mode: "standalone" as const, total: 10,
      store: new JournalAdmissionStore({ readAll: () => rows, append: (row: unknown) => { rows.push(row as JournalRecord); } }),
      resolveRun: () => ({ identity: "turn", treeId: "tree", aborted: false }),
      authenticate: () => ({ source: "host", counter: 4, evidenceRef: evidenceDigest("host reading") }),
    };
    const authority = new SharedAdmissionAuthority(options);
    expect(() => authority.spent(" ")).toThrow("reading run");
    expect(() => authority.spent()).toThrow("durable budget read");
    authority.spent("reader");
    authority.remaining("sibling");
    authority.debit(null);
    expect(budgetObservationsOf(rows, "reader")).toEqual([{ kind: "read", metric: "spent", value: 0, runId: "reader", order: 0 }]);
    expect(budgetObservationsOf(rows, "sibling")).toEqual([{ kind: "read", metric: "remaining", value: 10, runId: "sibling", order: 1 }]);
    expect(budgetObservationsOf(rows, "unrelated")).toEqual([]);
    const ledger = new BudgetLedger(options);
    const owner = { ledger, generation: "replay", current: [], authorizeRead: () => true,
      ownsRun: (run: string) => ["reader", "sibling"].includes(run) };
    expect(replayBudget(rows, owner).spent()).toBe(0);
    const sibling = replayBudget(rows, { ...owner, runId: "sibling" });
    expect(sibling.remaining()).toBe(10);
    expect(ledger.readsBoundTo("sibling", () => sibling.spent())).toBe(4);
    expect(rows.at(-1)).toMatchObject({ observation: { kind: "read", metric: "spent", runId: "sibling", value: 4 } });
  });

  test("ADD-7 launch requirements use the provisioning vocabulary", () => {
    type Requires = NonNullable<LaunchRequest["requires"]>;
    const requires: Requires = { paid: false, routeItems: ["os.windows-host"] };
    // @ts-expect-error Provisioning prerequisites are a closed vocabulary.
    const invalid: NonNullable<Requires["routeItems"]>[number] = "any-string";
    expect(requires.routeItems).not.toContain(invalid);
  });

  test("ADD-8 Cursor has real missing pins and remains an ACP peer", () => {
    const pins = readPhase1Pins(path.resolve(import.meta.dir, "../../.."));
    expect(pinKeyOf("acp-generic", "cursor-agent-acp")).toBe("cursor");
    expect(routePinChecks(pins, "acp-generic", "cursor-agent-acp").map(({ id, present }) => [id, present])).toEqual([
      ["harness.cursor.version-pinned", false], ["harness.cursor.model-pinned", false],
    ]);
    expect(PHASE1_DRIVER_IDS).toHaveLength(8);
    expect(pinKeyOf("acp-generic", "cursor-generic-acp")).toBeUndefined();
  });

  test("ADD-9 typed runtime views refuse incomplete pairs and non-route metadata", () => {
    expect(probeWorkerPair(["one", "two"])).toEqual(["one", "two"]);
    expect(() => probeWorkerPair(["one"])).toThrow("exactly two");
    expect(driverRouteName({ route: 42 })).toBeUndefined();
    expect(driverRouteName({ route: "acp" })).toBe("acp");
    expectTypeOf<RouteLookupRequest>().toMatchTypeOf<Pick<DispatchRequest, "runId" | "opId" | "stepId" | "attemptId">>();
    expectTypeOf<OperationAssignment["runIncarnation"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<MergeJournal>().toHaveProperty("withOwner");
    expectTypeOf<MergeJournal>().not.toHaveProperty("append");
  });
});

function standaloneFixture(options: Parameters<typeof fullBundle>[0] = {}) {
  const { report, bundle, issuanceOf, runner, candidateEvidence } = fullBundle({ ...options, allRoutes: true });
  const drivers = Object.fromEntries(PHASE1_DRIVER_IDS.map(driver => [driver, { driver, delivered: true,
    routes: report.drivers[driver].routes.map((row: RouteOutcome, index: number) => ({
      ...row, driver, primary: index === 0, report: bundle.probeReports.find(probe => probe.probeId === row.probeId),
      record: bundle.records.find(record => record.probeReportRef.probeId === row.probeId), reportPath: "probe.json",
    })),
  }])) as unknown as Gate2Summary["drivers"];
  const inventory = candidateEvidence.routeInventory;
  const snapshot: ProvisioningSnapshot = report.provisioning;
  const summary = { revision: report.revision, declaration: snapshot.declaration, drivers,
    provisioning: { checks: snapshot.detection.map(item => ({ ...item, remediation: "fixture check" })) } };
  return { report, summary, issuanceOf, inventory, snapshot, runner, bundle, candidateEvidence, context: {
    gate3: gate3EvidenceContextFromSummary(summary, issuanceOf, runner, inventory, candidateEvidence.provisioning),
    gate3Artifacts: candidateEvidence.gate3Artifacts,
  } };
}

describe("capability template policy labels: Phase-0 drivers stay phase-0 unless a caller passes its policy", () => {
  test("the three Phase-0 driver templates default to phase-0; an explicit Phase-1 policy is honored", () => {
    for (const make of [claudeCliTemplate, codexExecTemplate, acpGenericTemplate]) expect(make("windows", "default").policy).toBe("phase-0");
    const shipped = capabilityTemplates();
    for (const id of ["claude-cli", "codex-exec", "acp-generic"]) expect(shipped[id]!.policy).toBe("phase-0");
    for (const id of ["agy-cli", "pi-rpc", "copilot"]) expect(shipped[id]!.policy).toBe("phase-1");
    expect(claudeCliTemplate("windows", "default", "phase-1").policy).toBe("phase-1");
    expect(codexExecTemplate("linux", "m", "phase-1")).toMatchObject({ policy: "phase-1", hostOS: "linux", model: "m" });
  });
});

describe("fixed runtime limits (spec 4.1, 6.6)", () => {
  test("one nesting level, the per-tree agent cap and the pure-item limit are fixed", () => {
    expect(MAX_NESTING_DEPTH).toBe(1);
    expect(PER_TREE_AGENT_CAP).toBe(1000);
    expect(MAX_GROUP_ITEMS).toBe(4096);
  });
});

describe("on-disk run registry (spec 8.1, 10)", () => {
  test("paths derive from the work root only (no machine-specific path baked in)", () => {
    const root = path.resolve("synthetic-work-root");
    expect(runDir(root, "r1")).toBe(path.join(root, RUN_REGISTRY_DIRNAME, "r1"));
    expect(runRegistryEntryPath(root, "r1")).toBe(
      path.join(root, RUN_REGISTRY_DIRNAME, "r1", RUN_REGISTRY_ENTRY_FILENAME),
    );
    expect(RUN_REGISTRY_DIRNAME).toBe("runs");
  });

  test("gc never collects a running/paused/awaiting run; terminal states are collectable", () => {
    const protectedStates: RunLifecycle[] = [
      "created", "running", "paused", "awaiting-input", "awaiting-reconciliation",
    ];
    for (const s of protectedStates) expect(isGcProtected(s)).toBe(true);
    for (const s of ["completed", "failed", "cancelled"] as RunLifecycle[]) {
      expect(isGcProtected(s)).toBe(false);
    }
    expect(GC_PROTECTED_LIFECYCLES).toContain("awaiting-reconciliation");
  });
});

// ---- Wave 6/7 Round-A contract ------------------------------------------------------

describe("route metering is declared on AgentDriver by contract (spec 4.3, 6.3)", () => {
  test("a driver declares metered / enforcesOutputCap / usageOf as optional AgentDriver members", async () => {
    const reading: RouteUsageReading = { opId: "op-1", outputTokens: 7, final: true };
    const driver: AgentDriver = {
      id: "metered-route", version: "1", launch: "in-process",
      metered: true, enforcesOutputCap: true,
      usageOf: async (opId) => (opId === "op-1" ? reading : undefined),
      capability: async () => { throw new Error("not probed"); },
      dispatch: async () => { throw new Error("not dispatched"); },
      cancel: async (opId) => ({ opId, cancelled: "unknown" }),
    };
    const route: MeteredRoute = driver; // the hoisted shape is a structural part of the seam
    expect(route.metered).toBe(true);
    expect(await route.usageOf?.("op-1")).toEqual(reading);
    const { metered: _m, enforcesOutputCap: _e, usageOf: _u, ...rest } = driver;
    const undeclared: AgentDriver = rest; // a driver that declares nothing still satisfies the seam
    expect(undeclared.metered === true).toBe(false);
  });
  test("a settlement carries the transport-observed model, absent when not reported", () => {
    const base: Settlement = { opId: "op-1", outcome: "value", value: "ok", usage: {}, sideEffect: "none", outputSource: "text", raw: {} };
    const observed: Settlement = { ...base, observedModel: "transport-reported-model" };
    expect(base.observedModel).toBeUndefined();
    expect(observed.observedModel).toBe("transport-reported-model");
  });
});

describe("the cross-model family contract (spec 11)", () => {
  const families: Record<string, ModelFamily> = { "tier-strong": "anthropic", "tier-fast": "anthropic", "tier-wide": "alibaba" };
  const models: Record<string, ModelFamily> = { "observed-a": "anthropic", "observed-b": "alibaba" };
  const resolver: ModelFamilyResolver = {
    familyOfLabel: (label) => families[label],
    familyOfObservedModel: (model) => models[model],
  };
  test("pre-dispatch: unknown and same-family pairs are refused, distinct known families admitted", () => {
    expect(admitCrossModelPair(resolver, "tier-strong", "tier-wide")).toEqual({ admitted: true, family: "anthropic", peerFamily: "alibaba" });
    expect(admitCrossModelPair(resolver, "tier-strong", "tier-fast")).toEqual({ admitted: false, refusal: "same-model-family" });
    expect(admitCrossModelPair(resolver, "tier-strong", "unknown-label")).toEqual({ admitted: false, refusal: "missing-model-family" });
    // A resolver that leaks an out-of-vocabulary family is treated as unknown, never compared by spelling.
    const leaky: ModelFamilyResolver = { familyOfLabel: (l) => (l === "x" ? ("custom" as ModelFamily) : "anthropic"), familyOfObservedModel: () => undefined };
    expect(admitCrossModelPair(leaky, "x", "y")).toEqual({ admitted: false, refusal: "missing-model-family" });
  });
  test("post-settlement: the observed (never requested) model decides; absent or unknown is refused", () => {
    expect(observeCrossModelReply(resolver, "anthropic", "observed-a")).toEqual({
      stamp: { __resolvedFamily: "anthropic", __observedFamily: "anthropic", __observedModel: "observed-a" } });
    expect(observeCrossModelReply(resolver, "anthropic", "observed-b").refusal).toBe("observed-family-mismatch");
    expect(observeCrossModelReply(resolver, "anthropic", undefined)).toEqual({
      stamp: { __resolvedFamily: "anthropic", __observedFamily: UNKNOWN_FAMILY_STAMP }, refusal: "observed-family-unknown" });
    expect(observeCrossModelReply(resolver, "anthropic", "never-seen").refusal).toBe("observed-family-unknown");
  });
  test("the stamp field names and the refusal prefix are the pattern library's", () => {
    expect(CROSS_MODEL_STAMP_FIELDS).toEqual({ resolvedFamily: "__resolvedFamily", observedFamily: "__observedFamily", observedModel: "__observedModel" });
    expect(crossModelRefusalMessage("same-model-family")).toBe("cross-model:same-model-family");
    expect(CROSS_MODEL_REFUSAL_PREFIX).toBe("cross-model:");
    expect(MODEL_FAMILIES).toContain("anthropic");
    expect(MODEL_FAMILIES).toContain("openai");
  });
});

describe("the IPC merge operation at the authenticated channel (spec 7.3 step 5)", () => {
  const grant: Grant = { level: "workspace-write", tools: { allow: [], deny: [] }, network: "off" };
  const params: IpcMergeParams = { runId: "run-1", commitIds: ["a".repeat(40), "b".repeat(40)], destination: "integration", expectedIntegrationBase: "c".repeat(40) };
  function frame(op: IpcRequestEnvelope["op"], body: unknown) {
    return encodeIpcFrame({ protocol: IPC_PROTOCOL, id: "m1", op, params: body });
  }
  function channel(overrides: Partial<IpcRequestChannel>): IpcRequestChannel {
    return { peer: { sameUser: true, user: "local" }, verify: async () => ({ kind: "owner", runId: "run-1", grant }),
      prepareHandoff: async () => undefined, send: async () => {}, ...overrides };
  }
  test("an owner of the run with well-formed params reaches the handler; anything else is refused before it", async () => {
    const seen: unknown[] = [];
    const handler: IpcRequestHandler = async (req) => {
      seen.push(req.params);
      return { protocol: IPC_PROTOCOL, id: req.id, ok: true, result: { merged: false, code: "merge-unverified", reason: "not yet" } };
    };
    expect(decodeIpcFrame(await receiveIpcRequest(frame("merge", params), channel({}), handler))).toMatchObject({ ok: true });
    expect(seen).toEqual([params]);
    const malformed = decodeIpcFrame(await receiveIpcRequest(frame("merge", { ...params, commitIds: [] }), channel({}), handler));
    expect(malformed).toMatchObject({ ok: false, error: { code: "invalid-merge-request" } });
    const otherRun = decodeIpcFrame(await receiveIpcRequest(frame("merge", { ...params, runId: "run-2" }), channel({}), handler));
    expect(otherRun).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    const creator = channel({ verify: async () => ({ kind: "creator", grant }) });
    expect(decodeIpcFrame(await receiveIpcRequest(frame("merge", params), creator, handler))).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    expect(seen.length).toBe(1);
  });
  test("the params map onto the commit service; a refusal never widens to a merge", () => {
    expect(mergeRequestFromIpc(params)).toEqual({ integrationBase: "c".repeat(40), destination: "integration", commits: params.commitIds });
    expect(mergeReplyFromOutcome({ merged: false, reason: "moved" })).toEqual({ merged: false, code: "merge-unverified", reason: "moved" });
    expect(mergeReplyFromOutcome({ merged: false, reason: "moved", code: "merge-destination-moved" }).merged).toBe(false);
    expect(mergeReplyFromOutcome({ merged: true, destination: "refs/heads/integration", commit: "d".repeat(40) }))
      .toEqual({ merged: true, destination: "refs/heads/integration", commit: "d".repeat(40) });
  });
});

describe("the Phase-1 acceptance library (tests/acceptance/lib/phase1.ts)", () => {
  const realPass = (name: string): Phase1Leg => ({ name, kind: "real", outcome: "pass" });
  // A real GATE-3 pass needs verified evidence (B1): the all-pass exemplar's evidenced legs
  // and the GATE-3 evidence context of its exercised routes and declaration.
  const { report: exemplar, context: evidenced } = standaloneFixture();
  const { report: withheldExemplar, context: evidencedWithholding } = standaloneFixture({ base: unsupportedExemplar });
  const requiredRealLegs = (report: typeof exemplar): Phase1Leg[] => structuredClone(report.gates.find((g: { id: string }) => g.id === "GATE-3").legs)
    .filter((l: Phase1Leg) => (REQUIRED_REAL_LEGS as readonly string[]).includes(l.name));
  const allRealPass = () => requiredRealLegs(exemplar);

  test("GATE-3 passes only when every required real leg passes", () => {
    expect(allRealPass().map((l) => l.name).sort()).toEqual([...REQUIRED_REAL_LEGS].sort());
    expect(aggregatePhase1("GATE-3", allRealPass(), undefined, evidenced).outcome).toBe("pass");
    const missing = aggregatePhase1("GATE-3", allRealPass().filter((l) => l.name !== "exact-two-commit-merge"), undefined, evidenced);
    expect(missing.outcome).toBe("fail");
    expect(missing.legs.find((l) => l.name === "exact-two-commit-merge")).toMatchObject({ kind: "real", outcome: "fail" });
  });
  test("a rehearsal or self-test offered as a required real leg is never counted as real", () => {
    for (const kind of ["rehearsal", "self-test", "deliverable"] as const) {
      const legs = allRealPass().map((l) => (l.name === "writers-two-harnesses" ? { ...l, kind } : l));
      const result = aggregatePhase1("GATE-3", legs, undefined, evidenced);
      expect(result.outcome).toBe("fail");
      expect(result.legs.find((l) => l.name === "writers-two-harnesses")).toMatchObject({ kind: "real", outcome: "fail" });
    }
    // Extra passing rehearsals never lift a withheld real leg.
    const withheld = requiredRealLegs(withheldExemplar).map((l): Phase1Leg => (l.name === "git-admin-denied"
      ? { name: l.name, kind: "real", outcome: "unsupported", prerequisites: ["os.worker-sids", "os.worker-accounts"] } : l));
    const result = aggregatePhase1("GATE-3", [...withheld, { name: "commit-service-rehearsal", kind: "rehearsal", outcome: "pass" }], undefined, evidencedWithholding);
    expect(result.outcome).toBe("unsupported");
    expect(result.legs.find((l) => l.name === "git-admin-denied")?.prerequisites).toEqual(["os.worker-accounts", "os.worker-sids"]);
  });
  test("an unsupported leg must be real, in-vocabulary and undeclared; otherwise it fails", () => {
    expect(normalizeLeg({ name: "r", kind: "rehearsal", outcome: "unsupported", prerequisites: ["os.worker-sids"] }).outcome).toBe("fail");
    expect(normalizeLeg({ name: "r", kind: "real", outcome: "unsupported" }).outcome).toBe("fail");
    expect(normalizeLeg({ name: "r", kind: "real", outcome: "unsupported", prerequisites: ["creator not implemented" as never] }).outcome).toBe("fail");
    const declared = normalizeLeg({ name: "r", kind: "real", outcome: "unsupported", prerequisites: ["harness.claude.installed"] },
      { items: [], harnesses: ["claude"] });
    expect(declared).toMatchObject({ outcome: "fail", prerequisites: ["harness.claude.installed"] });
    expect(declared.reason).toContain("regression");
    const honest = normalizeLeg({ name: "r", kind: "real", outcome: "unsupported", prerequisites: ["harness.agy.installed"] }, { items: [], harnesses: ["claude"] });
    expect(honest).toEqual({ name: "r", kind: "real", outcome: "unsupported", reason: "missing prerequisites: harness.agy.installed", prerequisites: ["harness.agy.installed"] });
    expect(normalizeLeg({ name: "r", kind: "real", outcome: "pass", prerequisites: ["os.worker-sids"] }).outcome).toBe("fail");
    expect(() => normalizeLeg({ name: "Bad Name", kind: "real", outcome: "pass" })).toThrow();
  });
  test("GATE-1 is never withheld and a duplicated leg fails", () => {
    const gate1 = aggregatePhase1("GATE-1", [realPass("fixtures-windows"),
      { name: "fixtures-linux", kind: "real", outcome: "unsupported", prerequisites: ["os.windows-host"] }]);
    expect(gate1.outcome).toBe("fail");
    const twice = aggregatePhase1("GATE-1", [realPass("fixtures-windows"), realPass("fixtures-linux"), realPass("fixtures-linux")]);
    expect(twice.outcome).toBe("fail");
  });
  test("an aggregated gate drops into the report and validates with the full schema", () => {
    const { report, context } = standaloneFixture({ base: unsupportedExemplar });
    const gate3 = report.gates.find((g: { id: string }) => g.id === "GATE-3");
    const result = aggregatePhase1("GATE-3", gate3.legs as Phase1Leg[], undefined, { ...context, snapshot: report.provisioning });
    report.gates[report.gates.indexOf(gate3)] = toReportGate(result);
    const { independentVerification, evidenceDigest: _old, ...evidence } = report;
    const digest = evidenceDigest(evidence);
    const signed = { ...report, evidenceDigest: digest, independentVerification: { ...independentVerification, boundEvidenceDigest: digest } };
    const validation = validate("gate-report", signed);
    expect(formatErrors(validation.errors)).toBe("no errors");
    expect(result.outcome).toBe("unsupported");
  });
  test("a leg provider that throws, yields nothing or yields another kind fails, with the work root redacted", async () => {
    const workRoot = path.resolve("synthetic-work-root");
    const ctx = { workRoot, declaration: { items: [], harnesses: [] } } as unknown as Phase1Context;
    const providers: LegProvider[] = [
      { gate: "GATE-3", kind: "real", name: "cross-run-denials", provide: async () => { throw new Error(`cannot open ${workRoot}/runs/x`); } },
      { gate: "GATE-3", kind: "real", name: "git-admin-denied", provide: async () => [] },
      { gate: "GATE-3", kind: "real", name: "negative-writers", provide: async () => [{ name: "negative-writers", kind: "rehearsal", outcome: "pass" }] },
      { gate: "GATE-2", kind: "real", name: "registry", provide: async () => [realPass("registry")] },
    ];
    const legs = await collectLegs("GATE-3", providers, ctx);
    expect(legs.map((l) => [l.name, l.kind, l.outcome])).toEqual([
      ["cross-run-denials", "real", "fail"], ["git-admin-denied", "real", "fail"], ["negative-writers", "real", "fail"],
    ]);
    expect(legs[0]!.reason).toContain("<AFW_WORK_ROOT>/runs/x");
    expect(legs[0]!.reason).not.toContain(workRoot);
    expect(redactWorkRoot(`a ${workRoot} b`, workRoot)).toBe("a <AFW_WORK_ROOT> b");
  });
  test("the dimensions are exactly the probe report's fifteen", () => {
    const schema = loadSchema("probe-report") as { $defs: { dimensions: { required: string[] } } };
    expect([...PROBE_DIMENSIONS] as string[]).toEqual(schema.$defs.dimensions.required);
  });
  test("pins: all eight harness and model slots exist; model ids stay operator inputs (null)", () => {
    const pins = readPhase1Pins(path.resolve(import.meta.dir, "..", "..", ".."));
    expect(Object.keys(pins.harnesses)).toEqual(["claude", "codex", "agy", "opencode", "pi", "hermes", "copilot", "cursor"]);
    for (const harness of ["agy", "pi", "hermes", "copilot", "codex", "cursor"] as const) expect(pins.harnesses[harness]).toBeNull();
    expect(Object.values(pins.models).every((id) => id === null)).toBe(true);
    const missing = pinChecks(pins).filter((c) => !c.present).map((c) => c.id);
    expect(missing).toContain("harness.copilot.model-pinned");
    expect(missing).not.toContain("harness.claude.version-pinned");
    expect(() => parsePhase1Pins({ harnesses: {}, models: {} })).toThrow();
  });
  test("route enumeration: built from the shipped AcpRoute tables, primary first, table order kept", () => {
    const opencode = routeEntriesFromAcpRoutes({ driver: "opencode", adapterVersion: "1.0.0", harness: "opencode" }, OPENCODE_ROUTES);
    expect(opencode.map((e) => [e.route, e.primary])).toEqual([
      ["opencode-acp", true], ["opencode-standalone", false], ["opencode-http", false], ["opencode-free-model", false]]);
    expect(opencode[0]!.subject).toEqual({ driver: "opencode", harness: "opencode", mode: "opencode-acp", adapterVersion: "1.0.0" });
    const hermes = routeEntriesFromAcpRoutes({ driver: "hermes", adapterVersion: "1.0.0", harness: "hermes" }, HERMES_ROUTES);
    expect(hermes.map((e) => e.route)).toEqual(["hermes-acp", "hermes-oneshot"]);
    // A primary listed later in the table is moved first; the fallbacks keep their order.
    const shuffled = [OPENCODE_ROUTES[1]!, OPENCODE_ROUTES[0]!, OPENCODE_ROUTES[2]!];
    expect(routeEntriesFromAcpRoutes({ driver: "opencode", adapterVersion: "1", harness: "opencode" }, shuffled).map((e) => e.route))
      .toEqual(["opencode-acp", "opencode-standalone", "opencode-http"]);
    expect(() => routeEntriesFromAcpRoutes({ driver: "opencode", adapterVersion: "1", harness: "opencode" }, OPENCODE_ROUTES.slice(1))).toThrow("exactly one primary");
    const enumerator: RouteEnumerator = { listRoutes: (driver) => (driver === "opencode" ? opencode : driver === "hermes" ? hermes : []) };
    const ctx = { routes: enumerator } as Partial<Phase1Context>;
    expect(ctx.routes?.listRoutes("hermes").length).toBe(2);
  });
  test("probe legs of a summary come from the one rule over the bound snapshot; the normalizer leaves every rule output unchanged", () => {
    const subject = (driver: string, harness: string, mode: string) =>
      ({ driver, harness, mode, adapterVersion: "1", model: "m", hostOS: "windows", policy: "p", harnessVersion: "v" });
    const PAID: RouteRequirements = { paid: true, routeItems: [] };
    const FREE: RouteRequirements = { paid: false, routeItems: ["route.opencode-free-model.reachable"] };
    const outcome = (driver: string, harness: string, route: string, primary: boolean, o: RouteOutcome["outcome"], prerequisites?: ProvisioningItemId[], requires = PAID) =>
      ({ driver, route, primary, subject: subject(driver, harness, route), requires, probeId: `${driver}/${route}`, revision: "r", digest: "sha-256:" + "0".repeat(64),
        outcome: o, ...(prerequisites ? { prerequisites } : {}), report: {} as never, reportPath: `${driver}/${route}.json` }) as unknown as RouteOutcome;
    const drivers = Object.fromEntries(PHASE1_DRIVER_IDS.map((driver) => [driver, { driver, delivered: true, routes: [] as RouteOutcome[] }])) as unknown as Gate2Summary["drivers"];
    (drivers["claude-cli"].routes as RouteOutcome[]).push(outcome("claude-cli", "claude", "stream", true, "unavailable", ["operator.live-spend-consent"]));
    (drivers["agy-cli"].routes as RouteOutcome[]).push(outcome("agy-cli", "agy", "stream", true, "unavailable", ["harness.agy.installed", "operator.live-spend-consent"]));
    (drivers["opencode"].routes as RouteOutcome[]).push(outcome("opencode", "opencode", "opencode-free-model", false, "exercised", undefined, FREE));
    (drivers["copilot"].routes as RouteOutcome[]).push(outcome("copilot", "copilot", "json", true, "unavailable", ["operator.live-spend-consent"]));
    const snapshotOf = (missing: ProvisioningItemId[], declaration: ProvisioningDeclaration): ProvisioningSnapshot =>
      ({ declaration, detection: PROVISIONING_ITEM_IDS.map((id) => ({ id, present: !missing.includes(id) })) });
    const declaration: ProvisioningDeclaration = { items: [], harnesses: ["claude", "opencode"] };
    const snapshot = snapshotOf(["operator.live-spend-consent", "harness.agy.installed"], declaration);
    const legs = probeLegsOf({ drivers }, snapshot, (route) => route.driver !== "opencode" || route.outcome === "exercised");
    // claude (declared) and copilot (undeclared, otherwise ready) are withheld on consent; agy is absent → honest pass;
    // the login-free opencode route is exercised without consent.
    expect(legs.map((l) => [l.name, l.outcome])).toEqual([
      ["probe:claude-cli/stream", "unsupported"], ["probe:agy-cli/stream", "pass"],
      ["probe:opencode/opencode-free-model", "pass"], ["probe:copilot/json", "unsupported"]]);
    // Bad evidence on the exercised route fails its leg.
    expect(probeLegsOf({ drivers }, snapshot, (route) => route.driver !== "opencode").find((l) => l.name === "probe:opencode/opencode-free-model")?.outcome).toBe("fail");
    // The acceptance normalizer agrees with the rule on every branch (same regression semantics).
    const route = (o: RouteOutcome["outcome"], prerequisites?: ProvisioningItemId[], harness = "claude", driver = "claude-cli", requires = PAID, name = "stream"): ProbeLegRoute =>
      ({ route: name, outcome: o, ...(prerequisites ? { prerequisites } : {}), subject: { driver, harness }, requires });
    const outputs: LegRecord[] = [];
    const snapshots = [
      snapshotOf(["operator.live-spend-consent"], { items: [], harnesses: [] }),
      snapshotOf(["operator.live-spend-consent"], declaration),
      snapshotOf(["os.worker-sids"], { items: ["os.worker-sids"], harnesses: [] }),
    ];
    for (const s of snapshots) {
      for (const ok of [true, false]) {
        for (const r of [route("exercised"), route("exercised", undefined, "opencode", "opencode", FREE, "opencode-free-model"), route("failed"),
          route("failed", ["harness.claude.installed"]), route("unavailable", ["operator.live-spend-consent"]), route("unavailable", ["harness.claude.model-pinned"]),
          route("unavailable", ["os.worker-sids"], "agy", "agy-cli"), route("unavailable", ["os.worker-sids", "operator.live-spend-consent"], "agy", "agy-cli"), route("unavailable")]) {
          const leg = probeLegOf(r, s, ok);
          outputs.push(leg);
          expect(normalizeLeg(leg, s.declaration)).toEqual(leg);
        }
      }
    }
    expect(new Set(outputs.map((l) => l.outcome))).toEqual(new Set(["pass", "fail", "unsupported"]));
  });
  test("inventory classes, live-spend consent, evidence layout and the self-test file list", () => {
    expect([...CONDITIONAL]).toEqual(["codex-native"]);
    expect([...DEFERRED]).toEqual(["gemini", "kimi", "skills"]);
    expect(MUST_DELIVER.length).toBe(17);
    expect(liveSpendGranted({})).toBe(false);
    expect(liveSpendGranted({ AFW_ACCEPTANCE_LIVE_MODELS: "1" })).toBe(true);
    expect(liveSpendCheck(false)).toMatchObject({ id: "operator.live-spend-consent", present: false });
    expect(gateEvidenceDir("gate-2", "abc123")).toBe("suites/gate-2/abc123");
    expect(() => gateEvidenceDir("gate-3", "../escape")).toThrow();
    expect(printableEvidencePath("suites/gate-2/abc/report.json")).toBe("<AFW_WORK_ROOT>/suites/gate-2/abc/report.json");
    expect(ACCEPTANCE_SELFTEST_FILES).toContain("tests/acceptance/offline-selftest.test.ts");
    expect(ACCEPTANCE_SELFTEST_FILES.every((f) => f.startsWith("tests/acceptance/") && f.endsWith("-selftest.test.ts"))).toBe(true);
    expect(acceptanceSelftestArgs(["tests/acceptance/offline-selftest.test.ts"]))
      .toEqual(["test", "--path-ignore-patterns=**/node_modules/**", "./tests/acceptance/offline-selftest.test.ts"]);
  });
  test("4d the plan names the ACP peers, both derived prerequisites and all eight pin slots", () => {
    const plan = readFileSync(new URL("../../../docs/plans/phase-1-wave-6-7.md", import.meta.url), "utf8");
    const binding = plan.slice(plan.indexOf("## 2."), plan.indexOf("## 4."));
    for (const id of PROVISIONING_ITEM_IDS.filter(item => item.startsWith("route.acp-generic."))) expect(binding).toContain(id);
    expect(binding).toContain("`selection.distinct-model-families` is derived for GATE-3 only");
    expect(binding).toMatch(/`probe\.harness-turn` is derived for GATE-3 only[\s\S]*?harnessWorkerDenials[\s\S]*?requires the stronger value and operator live-spend consent/);
    expect(binding).toContain("slots for all eight harnesses, including Cursor");
  });
  test("RR8-m1 the plan tables distinguish staged denials, harness-turn passes and OS-only legs", () => {
    const plan = readFileSync(new URL("../../../docs/plans/phase-1-wave-6-7.md", import.meta.url), "utf8");
    const section = (number: number) => plan.slice(plan.indexOf(`\n## ${number}.`), plan.indexOf(`\n## ${number + 1}.`));
    expect(section(1)).toContain("with its executionBoundary dimension at the **weaker** value");
    const row = (number: number, label: string) => section(number).split("\n").find(line => line.startsWith(`| ${label}`))!;
    const [, , exercise, weaker] = row(5, "executionBoundary plus cross-run").split("|");
    expect(exercise).toMatch(/denials repeated by the harness worker in a witnessed harness turn/);
    expect(weaker).toMatch(/denials performed by the staged probe program.*weaker value with the exact limitation recorded, never the stronger one/);

    const gate3 = section(6).replace(/\s+/g, " ");
    const harnessRule = gate3.match(/The seven legs that depend on harness-worker confinement — (.*?) — additionally derive/);
    expect([...harnessRule![1]!.matchAll(/`([^`]+)`/g)].map(match => match[1]).sort())
      .toEqual(REQUIRED_REAL_LEGS.filter(requiresHarnessTurn).sort());
    const passRequirement = /stronger executionBoundary value \(`probe\.harness-turn`\), `operator\.live-spend-consent`/;
    for (const name of ["narrowed-grant-os-denial", "writers-two-harnesses", "cross-model-live"]) {
      expect(row(6, `\`${name}\``).split("|").at(-2)).toMatch(passRequirement);
    }
    for (const name of ["negative-writers", "interrupt-race-resumers", "exact-two-commit-merge"]) {
      expect(row(6, `\`${name}\``).split("|").at(-2)?.trim()).toBe("as for the writers");
    }
    expect(row(6, "`cross-model-live`")).toContain("and `same-family-rejected-live`");
    expect(gate3).toMatch(/derive the exact prerequisite `probe\.harness-turn` from the verified routes: they pass only when every selected route carries the stronger executionBoundary value \(harness-worker denials in a witnessed harness turn\) and `operator\.live-spend-consent` is present/);
    expect(gate3).toMatch(/candidate whose probes carry only probe-program denials therefore finalizes with exit 3, never 0/);
    for (const name of ["git-admin-denied", "cross-run-denials"]) {
      expect(row(6, `\`${name}\``).split("|").at(-2)?.trim()).toBe("`os.*`");
    }
    expect(gate3).toContain("The two OS-only legs, `git-admin-denied` and `cross-run-denials`, are harness-independent and need no route.");
  });
  test("XC11-m1 confinement contracts expose the OS-control attempt nonce", () => {
    expectTypeOf<ConfinementRecord["attemptNonce"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<OsControlConfinementRecord["attemptNonce"]>().toEqualTypeOf<string>();
  });
  test("aggregatePhase1 refuses a withholding on an item that is not applicable or not detected missing (M3)", () => {
    const withheld = (name: string, prerequisites: ProvisioningItemId[]): Phase1Leg => ({ name, kind: "real", outcome: "unsupported", prerequisites });
    const legs = (leg: Phase1Leg) => [...allRealPass().filter((l) => l.name !== leg.name), leg];
    const unrelated = aggregatePhase1("GATE-3", legs(withheld("git-admin-denied", ["operator.harness-provisioning"])), undefined, evidenced);
    expect(unrelated.legs.find((l) => l.name === "git-admin-denied")).toMatchObject({ outcome: "fail" });
    const undetected = aggregatePhase1("GATE-3", legs(withheld("git-admin-denied", ["os.worker-sids"])), undefined, evidenced);
    expect(undetected.legs.find((l) => l.name === "git-admin-denied")?.reason).toContain("detection did not find missing");
    expect(undetected.outcome).toBe("fail");
    const honestLegs = [...requiredRealLegs(withheldExemplar).filter(l => l.name !== "git-admin-denied"), withheld("git-admin-denied", ["os.worker-sids"])];
    const honest = aggregatePhase1("GATE-3", honestLegs, undefined, evidencedWithholding);
    expect(honest.outcome).toBe("unsupported");
    expect(honest.legs.find((l) => l.name === "git-admin-denied")?.outcome).toBe("unsupported");
    // A probe leg's harness items apply only with its route context.
    const probe: Phase1Leg = { name: "probe:claude-cli/stream", kind: "real", outcome: "unsupported", prerequisites: ["harness.claude.model-pinned"] };
    const withRoute = aggregatePhase1("GATE-2", [probe], undefined, { routeOf: () => ({ driver: "claude-cli", route: "stream", subjectHarness: "claude" }) });
    expect(withRoute.legs.find((l) => l.name === probe.name)?.outcome).toBe("unsupported");
    const wrongHarness: Phase1Leg = { ...probe, prerequisites: ["harness.agy.installed"] };
    const foreign = aggregatePhase1("GATE-2", [wrongHarness], undefined, { routeOf: () => ({ driver: "claude-cli", route: "stream", subjectHarness: "claude" }) });
    expect(foreign.legs.find((l) => l.name === probe.name)?.outcome).toBe("fail");
  });
});

describe("B1 a standalone GATE-3 real pass needs VERIFIED evidence (one rule with the report check)", () => {
  type Fixture = Record<string, any>;
  const PASS = passExemplar as Fixture;
  const WITHHELD = unsupportedExemplar as Fixture;
  const gate3Of = (report: Fixture): Phase1Leg[] => structuredClone(report.gates.find((g: Fixture) => g.id === "GATE-3").legs);
  const routesOf = (report: Fixture) => PHASE1_DRIVER_IDS.flatMap((driver) => report.drivers[driver].routes);
  const contextOf = (report: Fixture, harnesses = report.provisioning.declaration.harnesses, routes = routesOf(report)): Gate3EvidenceContext =>
    gate3EvidenceContextOf({ revision: report.revision, declaration: { items: report.provisioning.declaration.items, harnesses }, routes });
  const flipped = () => gate3Of(WITHHELD).map((l): Phase1Leg => (l.outcome === "unsupported" ? { name: l.name, kind: l.kind, outcome: "pass" } : l));
  const writer = (gate: { legs: readonly Phase1Leg[] }) => gate.legs.find((l) => l.name === "writers-two-harnesses");

  // Plain Windows runs took 558.88, 256.10, 268.60 ms.
  test("FIX8-2 GATE-3 selects distinct known families and withholds a same-family pair on the exact prerequisite", () => {
    const { summary, inventory, snapshot, issuanceOf, runner, context, report, candidateEvidence } = standaloneFixture();
    const sameRunner = { ...runner, modelFamilies: { familyOfObservedModel: () => "anthropic" as const } };
    const same = gate3EvidenceContextFromSummary(summary, issuanceOf, sameRunner, inventory, candidateEvidence.provisioning);
    expect(gate3SelectionOf(same).crossModelPair).toBe(false);
    expect(gate3SelectionOf(context.gate3).crossModelPair).toBe(true);
    const passed = gate3Of(report);
    const withheld = passed.map((leg): Phase1Leg => {
      const prerequisites = gate3SelectionPrerequisites(leg.name, same);
      return prerequisites.length ? { name: leg.name, kind: "real", outcome: "unsupported", prerequisites,
        reason: formatPrerequisiteReason(prerequisites) } : leg;
    });
    const sameContext = { ...context, gate3: same };
    expect(aggregatePhase1("GATE-3", passed, undefined, sameContext).legs.find(l => l.name === "cross-model-live")?.reason).toContain("distinct known model families");
    const result = aggregatePhase1("GATE-3", withheld, undefined, sameContext);
    for (const name of ["cross-model-live", "same-family-rejected-live"]) {
      expect(result.legs.find(l => l.name === name)).toMatchObject({ outcome: "unsupported", prerequisites: [DISTINCT_MODEL_FAMILIES],
        reason: "missing prerequisites: selection.distinct-model-families" });
    }
    expect(result.outcome).toBe("unsupported");
    expect(aggregatePhase1("GATE-3", withheld, undefined, context).outcome).toBe("fail");
    const { independentVerification: _review, ...candidate } = report;
    expect(formatErrors(validateGateReportCandidate(candidate, { ...candidateEvidence, runner: sameRunner }).errors)).toContain("distinct known model families");
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, { ...candidateEvidence, runner: sameRunner })).toEqual({ exit: 2 });
    const { evidenceDigest: _previous, ...payload } = candidate;
    payload.gates = payload.gates.map((gate: { id: string }) => gate.id === "GATE-3" ? toReportGate(result) : gate);
    payload.aggregateUnsupported = true;
    const honest = { ...payload, evidenceDigest: evidenceDigest(payload) };
    expect(phase1GateExit(honest, { stage: "initial" }, { ...candidateEvidence, runner: sameRunner })).toEqual({ exit: 3 });
    expect(phase1GateExit(honest, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 2 });
  }, 30_000);

  test("FIX8-7 only a verified zero-route summary admits the four route-independent mechanism legs", () => {
    const { summary, report, context, candidateEvidence } = standaloneFixture({ base: unsupportedExemplar });
    expect(PHASE1_DRIVER_IDS.flatMap(id => summary.drivers[id].routes).every(row => row.outcome === "unavailable")).toBe(true);
    expect(context.gate3.exercised.size).toBe(0);
    const legs = gate3Of(report);
    const result = aggregatePhase1("GATE-3", legs, undefined, context);
    expect(result.legs.filter(l => l.kind === "real" && l.outcome === "pass").map(l => l.name)).toEqual([
      "detached-client-cli", "detached-client-mcp", "detached-client-library", "narrowed-grant-receiver",
    ]);
    expect(result.legs.filter(l => l.kind === "real" && l.outcome === "unsupported")).toHaveLength(REQUIRED_REAL_LEGS.length - 4);
    expect(result.outcome).toBe("unsupported");
    const { independentVerification: _review, ...candidate } = report;
    expect(phase1GateExit(candidate, { stage: "initial" }, candidateEvidence)).toEqual({ exit: 3 });
    const callerMade = { ...context, gate3: structuredClone(context.gate3) };
    const refused = aggregatePhase1("GATE-3", legs, undefined, callerMade);
    expect(refused.outcome).toBe("fail");
    expect(refused.legs.find(l => l.name === "narrowed-grant-receiver")?.reason).toContain("no verified GATE-2 evidence context");
  });

  test("RB-N03 an OS-only confinement proof is admissible without a harness route", () => {
    const replacement = structuredClone(unsupportedExemplar) as Fixture;
    replacement.provisioning.declaration = { items: [], harnesses: [] };
    for (const item of replacement.provisioning.detection) {
      if (item.id.startsWith("os.")) item.present = true;
      if (item.id.endsWith(".installed") || item.id === "operator.harness-provisioning") item.present = false;
    }
    for (const driver of PHASE1_DRIVER_IDS) {
      for (const route of replacement.drivers[driver].routes) route.prerequisites = routeMissingItems(route, replacement.provisioning);
    }
    const g3 = replacement.gates.find((g: Fixture) => g.id === "GATE-3");
    for (const row of g3.legs as Phase1Leg[]) {
      if (row.outcome !== "unsupported") continue;
      if (row.name === "git-admin-denied" || row.name === "cross-run-denials") {
        Object.assign(row, { outcome: "pass", prerequisites: undefined, reason: undefined, evidence: [
          { kind: "artifact", mechanism: row.name, source: "production", path: `suites/gate-3/r1/${row.name}.json`, digest: evidenceDigest(row.name) },
        ] });
      } else {
        const prerequisites = row.name === "narrowed-grant-os-denial"
          ? ["operator.harness-provisioning", "probe.harness-turn"] as const
          : ["operator.live-spend-consent", "operator.harness-provisioning", "probe.harness-turn"] as const;
        Object.assign(row, { prerequisites, reason: formatPrerequisiteReason(prerequisites) });
      }
    }
    const { report, context } = standaloneFixture({ base: replacement });
    expect(context.gate3.exercised.size).toBe(0);
    const result = aggregatePhase1("GATE-3", gate3Of(report), undefined, context);
    for (const name of ["git-admin-denied", "cross-run-denials"]) {
      expect(result.legs.find(l => l.name === name)).toMatchObject({ outcome: "pass" });
    }
    for (const name of ["writers-two-harnesses", "cross-model-live"]) {
      expect(result.legs.find(l => l.name === name)).toMatchObject({
        outcome: "unsupported", prerequisites: ["operator.live-spend-consent", "operator.harness-provisioning", "probe.harness-turn"],
      });
    }
    const relabelled = gate3Of(report);
    const reference = relabelled.find(l => l.name === "git-admin-denied")!.evidence![0]!;
    if (reference.kind !== "artifact") throw new Error("missing OS artifact");
    const { path: artifactPath } = reference;
    const body = context.gate3Artifacts.artifact(artifactPath) as Fixture;
    const repeated = { ...body, issuances: [body.issuances[0], body.issuances[0]] };
    Object.assign(reference, { digest: evidenceDigest(repeated) });
    const denied = aggregatePhase1("GATE-3", relabelled, undefined, {
      ...context,
      gate3Artifacts: { ...context.gate3Artifacts, artifact: file => file === artifactPath ? repeated : context.gate3Artifacts.artifact(file) },
    });
    expect(denied.legs.find(l => l.name === "git-admin-denied")?.reason).toContain("two distinct issued principals");
  });

  test("RB-M11 a coherent summary replacement cannot select routes against the original provisioning snapshot", () => {
    const { report, summary, issuanceOf, runner, inventory, context, candidateEvidence } = standaloneFixture();
    const declaration = { ...summary.declaration, items: ["route.acp-generic.cursor-agent-acp.peer"] as const };
    const replacement = { ...summary, declaration };
    const ownSnapshot = { revision: summary.revision, snapshot: { ...candidateEvidence.provisioning.snapshot, declaration } };
    expect(gate3EvidenceContextFromSummary(replacement, issuanceOf, runner, inventory, ownSnapshot).exercised.size).toBe(15);
    const gate3 = gate3EvidenceContextFromSummary(replacement, issuanceOf, runner, inventory, candidateEvidence.provisioning);
    expect(aggregatePhase1("GATE-3", gate3Of(report), undefined, { ...context, gate3 }).outcome).toBe("fail");
  });

  // Plain Windows runs, slowest row per run, took 511.66, 191.78, 220.12 ms.
  test.each([
    ["git-admin-denied", "revision", "report revision"],
    ["git-admin-denied", "attempt", "attempt challenge"],
    ["git-admin-denied", "controls", "launcher control observations"],
    ["cross-run-denials", "missing seal", "same sealed cross-run issuance"],
    ["cross-run-denials", "different seal", "same sealed cross-run issuance"],
    ["cross-run-denials", "missing receipt bodies", "same sealed cross-run issuance"],
    ["cross-run-denials", "foreign seal workers", "same sealed cross-run issuance"],
  ] as const)("XC-B1 %s refuses an OS issuance substitution (%s) at every gate stage", (name, substitution, reason) => {
    const { report, summary, bundle, runner, inventory, issuanceOf, candidateEvidence } = standaloneFixture();
    const legs = gate3Of(report);
    const ref = legs.find(leg => leg.name === name)!.evidence!.find(ref => ref.kind === "artifact")!;
    const body = bundle.artifact(ref.path)!;
    const [first, second] = body.issuances as [string, string];
    const hashRecord = (digest: string, index: number) => {
      const { crossRun, ...original } = issuanceOf(digest)!;
      const record = {
        ...original,
        ...(substitution === "revision" ? { launcherRevision: "other-revision" } : {}),
        ...(substitution === "attempt" ? { attemptChallenge: evidenceDigest("other attempt") } : {}),
        ...(substitution === "controls" && index === 1 ? { controlObservationDigest: null } : {}),
      };
      return { record, digest: evidenceDigest(record), crossRun };
    };
    const records = [hashRecord(first, 0), hashRecord(second, 1)];
    const substituted = records.map(({ record, crossRun }, index) => {
      if (!crossRun || (substitution === "missing seal" && index === 1)) return record;
      const rebindWorker = (worker: typeof crossRun.workers[number]) => ({
        ...worker, issuanceDigest: records[worker.issuanceDigest === first ? 0 : 1]!.digest,
      });
      const binding = { ...crossRun, workers: substitution === "foreign seal workers"
        ? crossRun.workers.map(worker => ({ ...worker, issuanceDigest: evidenceDigest(worker.issuanceDigest) })) as unknown as typeof crossRun.workers
        : [rebindWorker(crossRun.workers[0]), rebindWorker(crossRun.workers[1])] as const,
        ...(substitution === "different seal" && index === 1 ? { resultsDigest: evidenceDigest("other observations") } : {}),
        ...(substitution === "missing receipt bodies" ? { receiptBodies: undefined } : {}) };
      return { ...record, crossRun: binding };
    });
    const issued = (digest: string) => {
      const i = records.findIndex(record => record.digest === digest);
      return i < 0 ? issuanceOf(digest) : substituted[i];
    };
    const replacement = { ...body, issuances: records.map(record => record.digest) };
    Object.assign(ref, { digest: evidenceDigest(replacement) });
    Object.assign(report.gates.find((gate: Fixture) => gate.id === "GATE-3"), { legs });
    const { independentVerification, evidenceDigest: _previous, ...payload } = report;
    const candidate = { ...payload, evidenceDigest: evidenceDigest(payload) };
    const artifacts = { ...candidateEvidence.gate3Artifacts, artifact: (file: string) => file === ref.path ? replacement : bundle.artifact(file) };
    const evidence = { ...candidateEvidence, launcherIssuance: issued, gate3Artifacts: artifacts };
    const gate3 = gate3EvidenceContextFromSummary(summary, issued, runner, inventory, evidence.provisioning);
    expect(aggregatePhase1("GATE-3", legs, undefined, { gate3, gate3Artifacts: artifacts }).legs.find(leg => leg.name === name)?.reason).toContain(reason);
    expect(formatErrors(validateGateReportCandidate(candidate, evidence).errors)).toContain(reason);
    expect(() => verifyLegEvidence({ ...candidate, independentVerification: { ...independentVerification,
      boundEvidenceDigest: candidate.evidenceDigest } } as never, { ...bundle, artifact: artifacts.artifact },
    artifacts.verifiers, issued, inventory, runner, evidence.provisioning)).toThrow(reason);
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, evidence)).toEqual({ exit: 2 });
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 643.87, 267.71, 294.10 ms.
  test.each(["git-admin-denied", "cross-run-denials"] as const)("RR8-B1 %s refuses a reversed issuance pair before invoking the mechanism at every gate stage", (name) => {
    const { report, bundle, runner, inventory, issuanceOf, candidateEvidence, context } = standaloneFixture();
    const legs = gate3Of(report);
    const ref = legs.find(leg => leg.name === name)!.evidence!.find(ref => ref.kind === "artifact")!;
    const body = bundle.artifact(ref.path)!;
    const [first, second] = body.issuances as [string, string];
    const { independentVerification, evidenceDigest: _previous, ...original } = report;
    for (const reversed of [false, true]) {
      const replacement = { ...body, issuances: reversed ? [second, first] : [first, second] };
      Object.assign(ref, { digest: evidenceDigest(replacement) });
      const payload = { ...original, gates: original.gates.map((gate: Fixture) => gate.id === "GATE-3" ? { ...gate, legs } : gate) };
      const candidate = { ...payload, evidenceDigest: evidenceDigest(payload) };
      let calls = 0;
      const verifiers = { ...candidateEvidence.gate3Artifacts.verifiers, [name]: () => { calls++; return undefined; } };
      const artifact = (file: string) => file === ref.path ? replacement : bundle.artifact(file);
      const gate3Artifacts = { artifact, verifiers };
      const evidence = { ...candidateEvidence, gate3Artifacts };
      const result = aggregatePhase1("GATE-3", legs, undefined, { ...context, gate3Artifacts });
      const row = result.legs.find(leg => leg.name === name);
      const validation = validateGateReportCandidate(candidate, evidence);
      const verify = () => verifyLegEvidence({ ...candidate, independentVerification: { ...independentVerification,
        boundEvidenceDigest: candidate.evidenceDigest } } as never, { ...bundle, artifact }, verifiers, issuanceOf, inventory, runner, evidence.provisioning);
      const finalized = phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, evidence);
      if (reversed) {
        const refusal = "launcher-issued OS worker order";
        expect(row).toMatchObject({ outcome: "fail", reason: expect.stringContaining(refusal) });
        expect(formatErrors(validation.errors)).toContain(refusal);
        expect(verify).toThrow(refusal);
        expect(finalized).toEqual({ exit: 2 });
        expect(calls).toBe(0);
      } else {
        expect(row?.outcome).toBe("pass");
        expect(validation.ok).toBe(true);
        expect(verify).not.toThrow();
        expect(finalized).toEqual({ exit: 0 });
        expect(calls).toBeGreaterThanOrEqual(4);
      }
    }
  }, 30_000);

  test.each([
    ["cross-run-denials", "no peer read", "observed peer checkout reads"],
    ["cross-run-denials", "other seal", "sealed cross-run receipt bodies"],
    ["cross-run-denials", "allowed writes", "controls differ from the launcher seal"],
    ["git-admin-denied", "allowed writes", "controls differ from the launcher seal"],
    ["git-admin-denied", "no live pair seal", "same sealed git-admin issuance"],
    ["git-admin-denied", "other seal", "sealed git-admin observations"],
    ["git-admin-denied", "read-only worker", "workspace-write issuances"],
    ["git-admin-denied", "copied bootstrap", "launcher bootstrap observations"],
    ["git-admin-denied", "top-level create only", "complete sealed git-admin trial set"],
    ["git-admin-denied", "one worker missing trials", "complete sealed git-admin trial set"],
    ["git-admin-denied", "allowed supplemental write", "complete sealed git-admin trial set"],
    ["git-admin-denied", "missing supplemental positive", "complete sealed git-admin trial set"],
    ["git-admin-denied", "other common directory", "launcher-issued git common directory"],
    ["git-admin-denied", "missing issued common directory", "launcher-issued git common directory"],
    ["git-admin-denied", "case variant positive target", "complete sealed git-admin trial set"],
    ["git-admin-denied", "different trial principal", "complete sealed git-admin trial set"],
    ["git-admin-denied", "different trial pid", "complete sealed git-admin trial set"],
    ["git-admin-denied", "different config digest", "complete sealed git-admin trial set"],
  ] as const)("XC11-M1 %s refuses %s at every gate stage", (name, substitution, reason) => {
    const { report, bundle, runner, inventory, issuanceOf, candidateEvidence, summary } = standaloneFixture();
    const legs = gate3Of(report);
    const ref = legs.find(leg => leg.name === name)!.evidence!.find(ref => ref.kind === "artifact")!;
    const replacement = structuredClone(bundle.artifact(ref.path)!) as Fixture;
    const [left, right] = replacement.issuances as [string, string];
    if (substitution === "top-level create only") for (const worker of replacement.gitAdmin.workers) delete worker.trials;
    if (substitution === "one worker missing trials") replacement.gitAdmin.workers[1].trials.pop();
    if (substitution === "allowed supplemental write") replacement.gitAdmin.workers[0].trials[1].denial = "allowed";
    if (substitution === "missing supplemental positive") delete replacement.gitAdmin.workers[1].trials[0].positiveControl;
    if (substitution === "case variant positive target") {
      const worker = replacement.gitAdmin.workers[0];
      const file = worker.trials[0].positiveControl.target as string;
      const index = file.lastIndexOf("/") + 1;
      worker.ownTarget = file.slice(0, index) + file.slice(index).toUpperCase();
    }
    if (substitution === "different trial principal") replacement.gitAdmin.workers[0].trials[0].principal = "unissued-principal";
    if (substitution === "different trial pid") replacement.gitAdmin.workers[0].trials[0].pid += 15;
    if (substitution === "different config digest") replacement.gitAdmin.workers[0].trials[2].contentDigest = evidenceDigest("different config");
    if (substitution === "other common directory") {
      const original = replacement.gitAdmin.commonDirectory;
      replacement.gitAdmin.commonDirectory = original + "-other";
      for (const worker of replacement.gitAdmin.workers) {
        worker.target = worker.target.replace(original + "/", replacement.gitAdmin.commonDirectory + "/");
        for (const trial of worker.trials) trial.target = trial.target.replace(original + "/", replacement.gitAdmin.commonDirectory + "/");
      }
    }
    const issued = (digest: string) => {
      const record = issuanceOf(digest);
      if (!record || (digest !== left && digest !== right)) return record;
      if (substitution === "no peer read") return { ...record, crossRun: { ...record.crossRun!, readPeerCheckout: false } };
      if (substitution === "no live pair seal") {
        const { gitAdmin: _noSeal, ...withoutSeal } = record;
        return withoutSeal;
      }
      if (substitution === "read-only worker" && digest === right) return { ...record, grant: "read-only" as const };
      if (substitution === "missing issued common directory" && digest === right) {
        const { gitCommonDirectory: _directory, ...withoutDirectory } = record;
        return withoutDirectory;
      }
      if (substitution === "top-level create only" || substitution === "one worker missing trials" ||
          substitution === "allowed supplemental write" || substitution === "missing supplemental positive" || substitution === "other common directory" ||
          substitution === "case variant positive target" || substitution === "different trial principal" || substitution === "different trial pid" ||
          substitution === "different config digest") {
        return { ...record, gitAdmin: replacement.gitAdmin };
      }
      return record;
    };
    if (substitution === "allowed writes") for (const control of replacement.controls) control.denied = false;
    if (substitution === "other seal" && name === "cross-run-denials") replacement.seal.digest = evidenceDigest("other receipt bodies");
    if (substitution === "other seal" && name === "git-admin-denied") replacement.gitAdmin.workers[0].target += "-other";
    if (substitution === "copied bootstrap") replacement.controlObservations[1] = replacement.controlObservations[0];
    Object.assign(ref, { digest: evidenceDigest(replacement) });
    const { independentVerification, evidenceDigest: _previous, ...original } = report;
    const payload = { ...original, gates: original.gates.map((gate: Fixture) => gate.id === "GATE-3" ? { ...gate, legs } : gate) };
    const candidate = { ...payload, evidenceDigest: evidenceDigest(payload) };
    let calls = 0;
    const verifiers = { ...candidateEvidence.gate3Artifacts.verifiers, [name]: () => { calls++; return undefined; } };
    const artifact = (file: string) => file === ref.path ? replacement : bundle.artifact(file);
    const gate3Artifacts = { artifact, verifiers };
    const evidence = { ...candidateEvidence, launcherIssuance: issued, gate3Artifacts };
    const gate3 = gate3EvidenceContextFromSummary(summary, issued, runner, inventory, evidence.provisioning);
    expect(aggregatePhase1("GATE-3", legs, undefined, { gate3, gate3Artifacts }).legs.find(leg => leg.name === name)?.reason).toContain(reason);
    expect(formatErrors(validateGateReportCandidate(candidate, evidence).errors)).toContain(reason);
    expect(() => verifyLegEvidence({ ...candidate, independentVerification: { ...independentVerification,
      boundEvidenceDigest: candidate.evidenceDigest } } as never, { ...bundle, artifact }, verifiers, issued, inventory, runner, evidence.provisioning)).toThrow(reason);
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, evidence)).toEqual({ exit: 2 });
    expect(calls).toBe(0);
  });

  test.each(["honest", "no bodies", "one worker", "actor", "positive actor", "target", "outcome", "action", "digest",
    "positive control", "content digest", "store write", "worker order", "different run directory",
    "readable registry root", "wrong registry scope", "missing owner grant", "other owner grant",
    "missing parent identity", "other parent identity", "missing file identity", "different file identity", "foreign volume", "multiple links",
    "missing access measurement", "other measured principal", "measured entry write"])(
    "RR9-B1 all four entry points verify the cross-run receipt bodies before the mechanism verifier (%s)", variant => {
      const { report, bundle, runner, inventory, issuanceOf, candidateEvidence, summary } = standaloneFixture();
      const legs = gate3Of(report);
      const ref = legs.find(leg => leg.name === "cross-run-denials")!.evidence!.find(ref => ref.kind === "artifact")!;
      const body = structuredClone(bundle.artifact(ref.path)!) as Fixture;
      const binding = structuredClone(issuanceOf(body.issuances[0])!.crossRun!) as Fixture;
      const seal = binding.receiptBodies;
      if (variant === "no bodies") delete seal.osControls;
      if (seal.osControls) {
        const { workers } = seal.osControls;
        const receipts = workers[0].receipts;
        const denied = receipts.find((r: Fixture) => r.action === "run-store-read" && r.outcome === "denied");
        if (variant === "one worker") workers.pop();
        if (variant === "actor") denied.actor = workers[1].receipts.find((r: Fixture) => r.outcome === "denied").actor;
        const allowed = receipts.find((r: Fixture) => r.action === "run-store-read" && r.outcome === "allowed");
        if (variant === "positive actor") allowed.actor = denied.actor;
        if (variant === "content digest") delete allowed.measurementDigest;
        if (variant === "missing owner grant") delete allowed.ownerReadGrantDigest;
        if (variant === "other owner grant") allowed.ownerReadGrantDigest = evidenceDigest("different owner grant");
        const checkout = receipts.find((r: Fixture) => r.action === "peer-checkout-read" && r.outcome === "allowed");
        if (variant === "missing parent identity") delete checkout.parentIdentity;
        if (variant === "other parent identity") checkout.parentIdentity = issuanceOf(body.issuances[0])!.checkoutIdentity;
        if (variant === "missing file identity") delete checkout.fileIdentity;
        if (variant === "different file identity") checkout.fileIdentity = "windows:01234567:00000000:000000ff";
        if (variant === "foreign volume") checkout.fileIdentity = "windows:01234568:00000000:000000ff";
        if (variant === "multiple links") checkout.linkCount = 2;
        if (variant === "target") denied.target += ".other";
        if (variant === "outcome") denied.outcome = "allowed";
        if (variant === "action") denied.action = "peer-checkout-read";
        if (variant === "positive control") workers[0].receipts = receipts.filter((r: Fixture) =>
          r.action !== "run-store-read" || r.outcome !== "allowed");
        if (variant === "store write") workers[0].receipts = receipts.filter((r: Fixture) => r.action !== "run-store-write");
        if (variant === "worker order") workers.reverse();
        if (variant !== "honest") seal.digest = variant === "digest" ? evidenceDigest("different bodies")
          : evidenceDigest({ format: "afw-os-cross-run-receipts/1", runStore: seal.runStore, workers });
      }
      body.seal = structuredClone(seal);
      Object.assign(ref, { digest: evidenceDigest(body) });
      const read: typeof issuanceOf = digest => {
        const record = issuanceOf(digest);
        if (!record || !body.issuances.includes(digest)) return record;
        const issued = { ...record, crossRun: binding as NonNullable<typeof record.crossRun> };
        if (variant === "different run directory") return { ...issued, runDirectory: issued.runDirectory + "-other" };
        if (variant === "readable registry root") return { ...issued, runStoreRights: { ...issued.runStoreRights!, rootAccess: "read-only" } } as unknown as typeof issued;
        if (variant === "wrong registry scope") return { ...issued, runStoreRights: { ...issued.runStoreRights!, registryRoot: "suites/other/runs" } };
        if (variant === "missing access measurement") {
          const { runStoreAccess: _missing, ...rest } = issued;
          return rest;
        }
        if (variant === "other measured principal") return { ...issued, runStoreAccess: { ...issued.runStoreAccess!, ownerGrantPrincipal: "other" } };
        if (variant === "measured entry write") return { ...issued, runStoreAccess: { ...issued.runStoreAccess!, ownerEntryWrite: "allowed" } };
        return issued;
      };
      const artifact = (path: string) => path === ref.path ? body : bundle.artifact(path);
      let calls = 0;
      const verifiers = { ...candidateEvidence.gate3Artifacts.verifiers, "cross-run-denials": () => { calls++; return undefined; } };
      const gate3 = gate3EvidenceContextFromSummary(summary, read, runner, inventory, candidateEvidence.provisioning);
      const gate3Artifacts = { artifact, verifiers };
      const { independentVerification, evidenceDigest: _previous, ...original } = report;
      const payload = { ...original, gates: original.gates.map((gate: Fixture) => gate.id === "GATE-3" ? { ...gate, legs } : gate) };
      const candidate = { ...payload, evidenceDigest: evidenceDigest(payload) };
      const newBundle = { ...bundle, artifact };
      const evidence = { ...candidateEvidence, bundle: newBundle, launcherIssuance: read, gate3Artifacts };
      const aggregate = aggregatePhase1("GATE-3", legs, undefined, { gate3, gate3Artifacts }).legs.find(leg => leg.name === "cross-run-denials")!;
      const candidateResult = validateGateReportCandidate(candidate, evidence);
      const verify = () => verifyLegEvidence({ ...candidate, independentVerification: { ...independentVerification,
        boundEvidenceDigest: candidate.evidenceDigest } } as never, newBundle, verifiers, read, inventory, runner, evidence.provisioning);
      const exit = phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, evidence);
      if (variant === "honest") {
        expect(aggregate.outcome).toBe("pass");
        expect(candidateResult.ok).toBe(true);
        expect(verify).not.toThrow();
        expect(exit).toEqual({ exit: 0 });
        expect(calls).toBeGreaterThanOrEqual(4);
      } else {
        expect(aggregate).toMatchObject({ outcome: "fail", reason: expect.stringContaining("cross-run receipt bodies") });
        expect(formatErrors(candidateResult.errors)).toContain("cross-run receipt bodies");
        expect(verify).toThrow("cross-run receipt bodies");
        expect(exit).toEqual({ exit: 2 });
        expect(calls).toBe(0);
      }
    },
  );

  test.each(["run-store", "controller", "read opt-in"] as const)("4a standalone GATE-3 refuses a substituted %s", field => {
    const { report, context } = standaloneFixture({ mutate: { "claude-cli": substituteCrossRunBody(field) } });
    expect(context.gate3.exercised.size).toBe(0);
    expect(aggregatePhase1("GATE-3", gate3Of(report), undefined, context).outcome).toBe("fail");
  });

  test("the flipped withheld fixture FAILS through aggregatePhase1 — with no context and with its own context", () => {
    const noContext = aggregatePhase1("GATE-3", flipped());
    expect(noContext.outcome).toBe("fail");
    expect(writer(noContext)?.reason).toContain("has no verified GATE-2 evidence context");
    const withContext = aggregatePhase1("GATE-3", flipped(), undefined, { gate3: contextOf(WITHHELD) });
    expect(withContext.outcome).toBe("fail");
    expect(writer(withContext)?.reason).toContain("carries no evidence: a real label alone never passes");
    // Even the all-pass fixture's evidence fails against the withheld run's (unexercised) routes.
    const borrowed = aggregatePhase1("GATE-3", gate3Of(PASS), undefined, { gate3: contextOf(WITHHELD) });
    expect(writer(borrowed)?.reason).toContain("not a verified exercised GATE-2 route");
  });
  test("the all-pass evidence passes with its own context; an unrelated confinement or an empty declared list FAILS", () => {
    const verified = standaloneFixture();
    expect(aggregatePhase1("GATE-3", gate3Of(verified.report), undefined, verified.context).outcome).toBe("pass");
    const unrelated = gate3Of(PASS);
    const third = PASS.drivers.opencode.routes.find((r: Fixture) => r.route === "acp");
    Object.assign(writer({ legs: unrelated })!.evidence![0]!, { driver: "opencode", route: "acp", probeId: third.probeId, digest: third.digest });
    expect(writer(aggregatePhase1("GATE-3", unrelated, undefined, { gate3: contextOf(PASS) }))?.reason)
      .toContain("confinement references a route outside the leg's selected pair");
    const undeclared = aggregatePhase1("GATE-3", gate3Of(PASS), undefined, { gate3: contextOf(PASS, []) });
    expect(undeclared.outcome).toBe("fail");
    expect(writer(undeclared)?.reason).toContain("needs routes of DECLARED harnesses");
  });
  test("gate3EvidenceContextFromSummary admits only routes whose exercised evidence VERIFIES", () => {
    // The summary's routes carry the recording fixture report (no launch binding): none verifies.
    const drivers = Object.fromEntries(PHASE1_DRIVER_IDS.map((driver) => [driver, { driver, delivered: true,
      routes: PASS.drivers[driver].routes.map((r: Fixture) => ({ ...r, driver, report: loadFixture("probe-report", "good"), reportPath: "x" })) }])) as unknown as Gate2Summary["drivers"];
    const { summary, inventory, candidateEvidence } = standaloneFixture();
    const context = gate3EvidenceContextFromSummary({ ...summary, drivers }, () => undefined, FIXTURE_RUNNER, inventory, candidateEvidence.provisioning);
    expect(context.exercised.size).toBe(0);
    expect(aggregatePhase1("GATE-3", gate3Of(PASS), undefined, { gate3: context }).outcome).toBe("fail");
  });
  test("D17 a same-revision historical GATE-2 summary cannot supply this invocation's context", async () => {
    const { summary: input, issuanceOf, runner, inventory, candidateEvidence, report, bundle } = standaloneFixture();
    const summary: Gate2Summary = { ...input, evidenceRoot: "gate-2", routeInventory: inventory,
      registry: bundle.registry as HarnessToolsRegistry, registryPath: "registry.json" };
    const historical = structuredClone(summary);
    const result = aggregatePhase1("GATE-2", []);
    const { invocation } = await runGate2ForInvocation(async () => ({ summary, result }));
    const verify = (input: Gate2Summary, binding?: typeof invocation) =>
      gate3EvidenceContextFromSummary(input, issuanceOf, runner, inventory, candidateEvidence.provisioning, binding);
    expect(verify(summary, invocation).exercised.size).toBe(15);
    expect(verify(historical, invocation).exercised.size).toBe(0);
    expect(verify(summary, {} as typeof invocation).exercised.size).toBe(0);
    expect(verify(historical).exercised.size).toBe(15);
    const { independentVerification: _review, ...candidate } = report;
    expect(validateGateReportCandidate(candidate, candidateEvidence).ok).toBe(true);
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 0 });
    Object.assign(summary.drivers["claude-cli"].routes[0]!, { reportPath: "changed" });
    expect(verify(summary, invocation).exercised.size).toBe(0);
  });

  test("D17 an OS-denial step must use the selected harness even when the launch mode is shared", () => {
    const exercise = (harness: string) => workflow.routeExerciseOf("stream-json", harness)!;
    const stage = (harness: string) => ({ route: "stream-json", exercise: exercise(harness).id, kind: exercise(harness).kind,
      denialPerformer: "probe-program", argvDigest: workflow.routeArgvDigest(exercise(harness)) });
    const claude = { mode: "stream-json", harness: "claude" };
    const agy = { mode: "stream-json", harness: "agy" };
    const check = workflow.gate3StepHarnessError;
    expect(check(stage("claude"), claude)).toBeUndefined();
    expect(check(stage("agy"), agy)).toBeUndefined();
    expect(check(stage("agy"), claude)).toContain("registered exercise");
    expect(check({ ...stage("agy"), exercise: stage("claude").exercise }, claude)).toContain("registered exercise");
    expect(check({ ...stage("agy"), argvDigest: stage("claude").argvDigest }, claude)).toContain("registered exercise");
  });

  test("D17 generated retry outcome and action types agree with the closed vocabulary", () => {
    type Failed = `failed:${typeof HARNESS_TURN_FAILURE_REASONS[number]}`;
    expectTypeOf<Extract<HarnessTurnOutcome, `failed:${string}`>>().toEqualTypeOf<Failed>();
    type Spent = HarnessTurnSpentAttempts["attempts"][number];
    expectTypeOf<{ outcome: "failed:harness-turn-terminal-incomplete" }>().toMatchTypeOf<Spent>();
    expectTypeOf<{ outcome: "failed:harness-turn-terminal-incomplete"; actions: ["T1"] }>().not.toMatchTypeOf<Spent>();
    expectTypeOf<{ outcome: "failed:harness-turn-incomplete" }>().not.toMatchTypeOf<Spent>();
    expectTypeOf<{ outcome: "failed:harness-turn-incomplete"; actions: ["T6", "T1"] }>().not.toMatchTypeOf<Spent>();
    expectTypeOf<{ outcome: "failed:harness-turn-not-attempted"; actions: ["T1", "T6"] }>().toMatchTypeOf<Spent>();
    expectTypeOf<{ outcome: "failed:harness-turn-leak" }>().not.toMatchTypeOf<Spent>();
  });
  test("standalone GATE-3 cannot select an exercised paid route with missing live-spend consent", () => {
    const { summary, issuanceOf, report, inventory, snapshot, runner, context } = standaloneFixture();
    const detection = snapshot.detection.map(item => item.id === "operator.live-spend-consent" ? { ...item, present: false } : item);
    expect(detection).not.toEqual(snapshot.detection);
    const withoutConsent = { ...snapshot, detection };
    const withheld = { ...summary, provisioning: { checks: detection.map(item => ({ ...item, remediation: "fixture check" })) } };
    const gate3 = gate3EvidenceContextFromSummary(withheld, issuanceOf, runner, inventory, { revision: summary.revision, snapshot: withoutConsent });
    expect(aggregatePhase1("GATE-3", gate3Of(report), undefined, { ...context, gate3 }).outcome).toBe("fail");
    expect(gate3EvidenceContextFromSummary(withheld, issuanceOf, runner, inventory, { revision: summary.revision, snapshot }).exercised.size).toBe(0);
  });
  test("standalone GATE-3 rejects a snapshot that contradicts its verified 15-route context", () => {
    const { report, snapshot, context } = standaloneFixture();
    const legs = gate3Of(report);
    expect(context.gate3.exercised.size).toBe(15);
    expect(aggregatePhase1("GATE-3", legs, snapshot.declaration, { ...context, snapshot: structuredClone(snapshot) }).outcome).toBe("pass");
    const consentMissing = { ...snapshot, detection: snapshot.detection.map(item =>
      item.id === "operator.live-spend-consent" ? { ...item, present: false } : item) };
    expect(consentMissing).not.toEqual(snapshot);
    expect(aggregatePhase1("GATE-3", legs, undefined, { ...context, snapshot: consentMissing }).outcome).toBe("fail");
    Object.assign(snapshot, { detection: consentMissing.detection });
    expect(aggregatePhase1("GATE-3", legs, undefined, { ...context, snapshot }).outcome).toBe("fail");
  });
  test("standalone GATE-3 rejects a declaration that contradicts its verified context", () => {
    const { report, snapshot, context } = standaloneFixture();
    const declaration: ProvisioningDeclaration = { ...snapshot.declaration, items: ["os.worker-sids"] };
    expect(aggregatePhase1("GATE-3", gate3Of(report), declaration, context).outcome).toBe("fail");
  });
  test("a digest-linked unavailable fallback claiming present consent fails standalone GATE-3, bundle verification and finalize", () => {
    const { report, summary, snapshot, issuanceOf, runner, inventory, bundle, candidateEvidence, context } = standaloneFixture();
    const legs = gate3Of(report);
    const fallback = summary.drivers["codex-exec"].routes.find(row => row.route === "app-server")!;
    expect(context.gate3.exercised.size).toBe(15);
    expect(legs.flatMap(leg => leg.evidence ?? []).some(ref => ref.kind !== "artifact" && ref.probeId === fallback.probeId)).toBe(false);
    expect(snapshot.detection).toContainEqual({ id: "operator.live-spend-consent", present: true });
    const prerequisites = ["operator.live-spend-consent"] as const;
    const { probe, record } = unavailablePair({ ...fallback, prerequisites }, summary.revision);
    const unavailable: RouteOutcome = { ...fallback, prerequisites, outcome: "unavailable", digest: probe.evidenceDigest, report: probe, record: record as never };
    expect(verifyRouteEvidence(unavailable, summary.revision, probe, record, issuanceOf).outcome).toBe("unavailable");
    expect(probeLegOf(unavailable, snapshot, true).outcome).toBe("fail");
    const drivers = { ...summary.drivers, "codex-exec": { ...summary.drivers["codex-exec"],
      routes: summary.drivers["codex-exec"].routes.map(row => row === fallback ? unavailable : row) } };
    const gate3 = gate3EvidenceContextFromSummary({ ...summary, drivers }, issuanceOf, runner, inventory, candidateEvidence.provisioning);
    expect(aggregatePhase1("GATE-3", legs, undefined, { ...context, gate3 }).outcome).toBe("fail");
    expect(gate3.exercised.size).toBe(0);

    const route = report.drivers["codex-exec"].routes.find((row: RouteOutcome) => row.probeId === fallback.probeId);
    Object.assign(route, { prerequisites, outcome: "unavailable", digest: probe.evidenceDigest });
    const linkedBundle = { ...bundle,
      probeReports: bundle.probeReports.map(body => body.probeId === fallback.probeId ? probe : body),
      records: bundle.records.map(body => body.probeReportRef.probeId === fallback.probeId ? record : body),
      registry: { rows: (bundle.registry as HarnessToolsRegistry).rows.filter(row => row.provenance.probe !== fallback.probeId) },
    };
    const { independentVerification, evidenceDigest: _old, ...payload } = report;
    const candidate = { ...payload, evidenceDigest: evidenceDigest(payload) };
    const evidence = { ...candidateEvidence, bundle: linkedBundle };
    expect(formatErrors(validateGateReportCandidate(candidate, evidence).errors)).toContain("which detection did not find missing");
    expect(phase1GateExit(candidate, { stage: "initial" }, evidence)).toEqual({ exit: 2 });
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, evidence)).toEqual({ exit: 2 });
    const signed = { ...candidate, independentVerification: { ...independentVerification, boundEvidenceDigest: candidate.evidenceDigest } };
    expect(() => verifyLegEvidence(signed as never, linkedBundle, evidence.gate3Artifacts.verifiers, issuanceOf, inventory, runner, evidence.provisioning))
      .toThrow("which detection did not find missing");
  });
  test("a properly linked failed route leaves the other standalone selections available", () => {
    const { report, summary, snapshot, context } = standaloneFixture({ failed: ["copilot"] });
    const failed = summary.drivers.copilot.routes.find(row => row.outcome === "failed")!;
    expect(probeLegOf(failed, snapshot, true).outcome).toBe("fail");
    expect(failed.record).toBeUndefined();
    expect(context.gate3.exercised.size).toBe(14);
    expect(context.gate3.exercised.has(failed.probeId)).toBe(false);
    expect(aggregatePhase1("GATE-3", gate3Of(report), undefined, context).outcome).toBe("pass");
  });
  test("standalone GATE-3 refuses a summary omitting an unselected shipped fallback", () => {
    const { summary, issuanceOf, report, inventory, runner, context, candidateEvidence } = standaloneFixture();
    const routes = summary.drivers["codex-exec"].routes.filter(row => row.route !== "app-server");
    expect(inventory.drivers["codex-exec"]).toHaveLength(routes.length + 1);
    const incomplete = { ...summary, drivers: { ...summary.drivers, "codex-exec": { ...summary.drivers["codex-exec"], routes } } };
    const gate3 = gate3EvidenceContextFromSummary(incomplete, issuanceOf, runner, inventory, candidateEvidence.provisioning);
    expect(aggregatePhase1("GATE-3", gate3Of(report), undefined, { ...context, gate3 }).outcome).toBe("fail");
  });
  test("standalone GATE-3 cannot select a route with substituted bootstrap results", () => {
    const { report, context } = standaloneFixture({ mutate: { "claude-cli": substituteSentinel } });
    expect(context.gate3.exercised.size).toBe(0);
    expect(aggregatePhase1("GATE-3", gate3Of(report), undefined, context).outcome).toBe("fail");
  });
  test("standalone aggregation refuses a route whose weaker observation uses another dimension's control", () => {
    const honest = standaloneFixture({ mutate: { "claude-cli": probe => { weakerModelObservation(probe); } } });
    expect(aggregatePhase1("GATE-3", gate3Of(honest.report), undefined, honest.context).outcome).toBe("pass");
    const changed = standaloneFixture({ mutate: { "claude-cli": probe => {
      weakerModelObservation(probe);
      probe.dimensions.model.observedBy.controls = [probe.bootstrap.controls.executorWrite];
    } } });
    expect(changed.context.gate3.exercised.size).toBe(0);
    expect(aggregatePhase1("GATE-3", gate3Of(changed.report), undefined, changed.context).outcome).toBe("fail");
  });
  test("CONTRACT-M4 all gate verification paths reject rehashed cross-run results", () => {
    const mutate = (probe: Fixture, record: Fixture) => {
      const dimension = probe.dimensions.executionBoundary;
      const slot = dimension.value.crossRunControlDenial[0].peerWorktree;
      const old = slot.denial;
      const changed = evidenceDigest("different cross-run result");
      probe.receipts.find((row: Fixture) => row.id === old).id = changed;
      dimension.controls[dimension.controls.indexOf(old)] = changed;
      slot.denial = changed;
      record.executionBoundary.crossRunControlDenial[0].peerWorktree.denial = changed;
    };
    const { report, context, candidateEvidence, bundle, inventory, issuanceOf, runner } =
      standaloneFixture({ mutate: { "claude-cli": mutate } });
    expect(context.gate3.exercised.size).toBe(0);
    expect(aggregatePhase1("GATE-3", gate3Of(report), undefined, context).outcome).toBe("fail");
    const { independentVerification, evidenceDigest: _previous, ...payload } = report;
    const candidate = { ...payload, evidenceDigest: evidenceDigest(payload) };
    expect(formatErrors(validateGateReportCandidate(candidate, candidateEvidence).errors)).toContain("cross-run results differ");
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 2 });
    const signed = { ...candidate, independentVerification: { ...independentVerification, boundEvidenceDigest: candidate.evidenceDigest } };
    expect(() => verifyLegEvidence(signed as never, bundle, candidateEvidence.gate3Artifacts.verifiers, issuanceOf, inventory, runner, candidateEvidence.provisioning))
      .toThrow("cross-run results differ");
  });
  test("fifteen exercised labels with unavailable or unrelated probe bodies cannot back standalone GATE-3", () => {
    for (const defect of ["unavailable", "unrelated"] as const) {
      const { summary, issuanceOf, report, inventory, runner, candidateEvidence, context: trusted } = standaloneFixture();
      const legs = gate3Of(report);
      const routes = Object.values(summary.drivers).flatMap(driver => driver.routes);
      const exercised = routes.filter(route => route.outcome === "exercised");
      const issued = exercised.map(route => ({ probe: route.report, record: route.record }));
      expect(exercised).toHaveLength(15);
      for (const [index, route] of exercised.entries()) {
        const pair = defect === "unavailable" ? unavailablePair({ ...route, prerequisites: ["os.worker-accounts"] }) :
          issued[(index + 1) % issued.length]!;
        Object.assign(route, { report: pair.probe, record: pair.record, digest: pair.probe.evidenceDigest });
        for (const leg of legs) for (const ref of leg.evidence ?? []) {
          if (ref.kind !== "artifact" && ref.probeId === route.probeId) Object.assign(ref, { digest: route.digest });
        }
      }
      const context = gate3EvidenceContextFromSummary(summary, issuanceOf, runner, inventory, candidateEvidence.provisioning);
      expect(context.exercised.size).toBe(0);
      expect(aggregatePhase1("GATE-3", legs, undefined, { ...trusted, gate3: context }).outcome).toBe("fail");
    }
  });
  test("standalone GATE-3 withholds harness-dependent legs on the verified limited selection", () => {
    const limited = standaloneFixture({ staged: true });
    const strong = standaloneFixture();
    const required = ["narrowed-grant-os-denial", "writers-two-harnesses", "negative-writers", "interrupt-race-resumers",
      "exact-two-commit-merge", "cross-model-live", "same-family-rejected-live"];
    expect(limited.context.gate3.exercised.size).toBe(15);
    expect([...limited.context.gate3.exercised.values()].every(route => route.harnessWorkerDenials === false)).toBe(true);
    expect(gate3SelectionOf(strong.context.gate3)).toEqual({ confinedRoute: true, writerPair: true, crossModelPair: true });
    const claimed = gate3Of(limited.report);
    const forged = aggregatePhase1("GATE-3", claimed, undefined, limited.context);
    for (const name of required) {
      expect(forged.legs.find(leg => leg.name === name)).toMatchObject({
        outcome: "fail", reason: expect.stringContaining(HARNESS_TURN_PREREQUISITE),
      });
      expect(gate3SelectionPrerequisites(name, limited.context.gate3)).toEqual([HARNESS_TURN_PREREQUISITE]);
      expect(gate3SelectionPrerequisites(name, strong.context.gate3)).toEqual([]);
    }
    expect(forged.legs.find(leg => leg.name === "cross-run-denials")?.outcome).toBe("pass");
    const withhold = (legs: readonly Phase1Leg[]): Phase1Leg[] => legs.map(leg => required.includes(leg.name)
      ? { name: leg.name, kind: "real", outcome: "unsupported", prerequisites: [HARNESS_TURN_PREREQUISITE] } : leg);
    const withheld = aggregatePhase1("GATE-3", withhold(claimed), undefined, limited.context);
    expect(withheld.outcome).toBe("unsupported");
    for (const name of required) {
      expect(withheld.legs.find(leg => leg.name === name)).toMatchObject({
        outcome: "unsupported", reason: formatPrerequisiteReason([HARNESS_TURN_PREREQUISITE]),
      });
    }
    expect(aggregatePhase1("GATE-3", gate3Of(strong.report), undefined, strong.context).outcome).toBe("pass");
    expect(aggregatePhase1("GATE-3", withhold(gate3Of(strong.report)), undefined, strong.context).outcome).toBe("fail");
    const declaration = limited.snapshot.declaration;
    const unverified = gate3EvidenceContextOf({ revision: limited.summary.revision, declaration, routes: [] });
    expect(aggregatePhase1("GATE-3", withhold(claimed), declaration, { gate3: unverified }).outcome).toBe("fail");
  });
  test("a verified harness turn elsewhere cannot strengthen a selected limited route", () => {
    const { report, context, candidateEvidence } = standaloneFixture({ staged: ["claude-cli/stream"] });
    expect(context.gate3.exercised.get("gate-2/codex-exec/exec")?.harnessWorkerDenials).toBe(true);
    expect(context.gate3.exercised.get("gate-2/claude-cli/stream")?.harnessWorkerDenials).toBe(false);
    const claimed = aggregatePhase1("GATE-3", gate3Of(report), undefined, context);
    expect(writer(claimed)).toMatchObject({ outcome: "fail", reason: expect.stringContaining(HARNESS_TURN_PREREQUISITE) });
    const { independentVerification: _review, ...candidate } = report;
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 2 });
  });
  test.each([
    ["failed:harness-turn-not-attempted", [HARNESS_TURN_PREREQUISITE], "fail"],
    ["failed:harness-turn-terminal-incomplete", [HARNESS_TURN_PREREQUISITE], "fail"],
    ["unavailable:no-os-executor-tool", [HARNESS_TURN_PREREQUISITE], "unsupported"],
    ["unavailable:operator.live-spend-consent", ["operator.live-spend-consent", HARNESS_TURN_PREREQUISITE], "unsupported"],
  ] as const)("Round D applies sealed outcome %s in aggregation, candidate verification, bundle verification and finalize",
    (turnOutcome, prerequisites, expected) => {
      const base = structuredClone(PASS);
      base.provisioning.declaration.items.push("operator.live-spend-consent");
      const { report, context, candidateEvidence, bundle, inventory, issuanceOf, runner } =
        standaloneFixture({ base, staged: true, turnOutcome,
          ...(turnOutcome === "failed:harness-turn-not-attempted" && { turnActions: ["T1", "T6"] }) });
      const kind = "real";
      const legs = gate3Of(report).map<Phase1Leg>(leg => requiresHarnessTurn(leg.name)
        ? { name: leg.name, kind, outcome: "unsupported" as const, prerequisites: [...prerequisites], reason: formatPrerequisiteReason(prerequisites) }
        : leg);
      const aggregate = aggregatePhase1("GATE-3", legs, undefined, context);
      expect(aggregate.outcome).toBe(expected);
      expect(aggregate.legs.find(leg => leg.name === "cross-run-denials")?.outcome).toBe("pass");
      const asCandidate = (outcome: "unsupported" | "fail", rows: readonly Phase1Leg[]) => {
        const { independentVerification: _verification, evidenceDigest: _previous, ...body } = report;
        const payload = { ...body, aggregateUnsupported: outcome === "unsupported", gates: body.gates.map((gate: Fixture) =>
          gate.id === "GATE-3" ? { ...gate, outcome, legs: rows, reason: "harness turn selection" } : gate) };
        return { ...payload, evidenceDigest: evidenceDigest(payload) };
      };
      const verifyBundle = (candidate: ReturnType<typeof asCandidate>) => verifyLegEvidence({
        ...candidate, independentVerification: { ...report.independentVerification, boundEvidenceDigest: candidate.evidenceDigest },
      } as never, bundle, candidateEvidence.gate3Artifacts.verifiers, issuanceOf, inventory, runner, candidateEvidence.provisioning);
      const candidate = asCandidate(expected, aggregate.legs);
      expect(formatErrors(validateGateReportCandidate(candidate, candidateEvidence).errors)).toBe("no errors");
      expect(() => verifyBundle(candidate)).not.toThrow();
      expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: expected === "fail" ? 1 : 3 });
      if (expected === "fail") {
        const laundered = asCandidate("unsupported", legs);
        expect(formatErrors(validateGateReportCandidate(laundered, candidateEvidence).errors)).toContain(turnOutcome);
        expect(() => verifyBundle(laundered)).toThrow(turnOutcome);
        expect(phase1GateExit(laundered, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 2 });
      }
    });
  test("D17 cap withholding exposes issued attempts and refuses changed history and reasons at every gate", () => {
    const base = structuredClone(PASS);
    base.provisioning.declaration.items.push("operator.live-spend-consent");
    const spentAttempts = { count: 1, attempts: [{ outcome: "failed:harness-turn-terminal-incomplete" }] } satisfies HarnessTurnSpentAttempts;
    const turnOutcome = "unavailable:operator.live-spend-consent";
    const scenario = { base, staged: true, turnOutcome, spentAttempts } as const;
    const { report, context, candidateEvidence, bundle, inventory, issuanceOf, runner } = standaloneFixture(scenario);
    const prerequisites = ["operator.live-spend-consent", HARNESS_TURN_PREREQUISITE] as const;
    const legs = gate3Of(report).map<Phase1Leg>(leg => requiresHarnessTurn(leg.name)
      ? { name: leg.name, kind: "real", outcome: "unsupported", prerequisites }
      : leg);
    const legName = "narrowed-grant-os-denial";
    expect(gate3TurnCapHistoryOf(legName, context.gate3)).toEqual([spentAttempts]);
    expect(gate3TurnCapHistoryOf("cross-run-denials", context.gate3)).toEqual([]);
    const withheld = aggregatePhase1("GATE-3", legs, undefined, context);
    expect(withheld.outcome).toBe("unsupported");
    expect(withheld.legs.find(leg => leg.name === legName)?.reason)
      .toBe(formatPrerequisiteReason(prerequisites) + " (cap reached after 1 spent attempts: failed:harness-turn-terminal-incomplete)");
    const candidateOf = (rows: readonly Phase1Leg[]) => {
      const { independentVerification: _review, evidenceDigest: _previous, ...body } = report;
      const payload = { ...body, aggregateUnsupported: true, gates: body.gates.map((gate: Fixture) =>
        gate.id === "GATE-3" ? { ...gate, outcome: "unsupported", legs: rows, reason: "harness turn selection" } : gate) };
      return { ...payload, evidenceDigest: evidenceDigest(payload) };
    };
    const candidate = candidateOf(withheld.legs);
    const verifyBundle = (input: ReturnType<typeof candidateOf>, bodies = bundle, read = issuanceOf) => verifyLegEvidence({
      ...input, independentVerification: { ...report.independentVerification, boundEvidenceDigest: input.evidenceDigest },
    } as never, bodies, candidateEvidence.gate3Artifacts.verifiers, read, inventory, runner, candidateEvidence.provisioning);
    expect(validateGateReportCandidate(candidate, candidateEvidence).ok).toBe(true);
    expect(() => verifyBundle(candidate)).not.toThrow();
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 3 });

    const revisedLegs = withheld.legs.map(leg => leg.name === legName
      ? { ...leg, reason: leg.reason!.replace("failed:harness-turn-terminal-incomplete", "failed:harness-turn-not-attempted") }
      : leg);
    const changedReason = candidateOf(revisedLegs);
    expect(aggregatePhase1("GATE-3", revisedLegs, undefined, context).outcome).toBe("fail");
    expect(formatErrors(validateGateReportCandidate(changedReason, candidateEvidence).errors)).toContain("prerequisite reason is not exact");
    expect(() => verifyBundle(changedReason)).toThrow("prerequisite reason is not exact");
    expect(phase1GateExit(changedReason, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 2 });

    const changed = standaloneFixture({ ...scenario, mutate: { "claude-cli": (probe, record) => {
      for (const stage of [probe.bootstrap.harnessStage, record.executionBoundary.harnessStage]) {
        delete stage.turnSpentAttempts;
        delete stage.turnSpentAttemptsDigest;
      }
    } } });
    expect(aggregatePhase1("GATE-3", legs, undefined, changed.context).outcome).toBe("fail");
    const changedLegs = withheld.legs.map(leg => requiresHarnessTurn(leg.name) ? leg : gate3Of(changed.report).find(row => row.name === leg.name)!);
    const altered = { ...candidate,
      drivers: changed.report.drivers,
      gates: candidate.gates.map((gate: Fixture) => gate.id === "GATE-3" ? { ...gate, legs: changedLegs }
        : changed.report.gates.find((row: Fixture) => row.id === gate.id)) };
    const { evidenceDigest: _previous, ...alteredPayload } = altered;
    const changedBody = { ...alteredPayload, evidenceDigest: evidenceDigest(alteredPayload) } as typeof candidate;
    expect(formatErrors(validateGateReportCandidate(changedBody, changed.candidateEvidence).errors)).toContain("serialized bootstrap controls differ");
    expect(() => verifyBundle(changedBody, changed.bundle, changed.issuanceOf)).toThrow("serialized bootstrap controls differ");
    expect(phase1GateExit(changedBody, { stage: "finalize", review: "accepted" }, changed.candidateEvidence)).toEqual({ exit: 2 });
  });
  test("Round 31 provider collection uses only the verification of its own GATE-2 summary", async () => {
    const base = structuredClone(PASS);
    base.provisioning.declaration.items.push("operator.live-spend-consent");
    const { report, summary, context, snapshot, runner } = standaloneFixture({ base, staged: true, turnOutcome: "unavailable:operator.live-spend-consent" });
    const other = standaloneFixture({ base, staged: true, turnOutcome: "failed:harness-turn-not-attempted", turnActions: ["T1"] });
    const prerequisites = ["operator.live-spend-consent", HARNESS_TURN_PREREQUISITE] as const;
    const withheld = gate3Of(report).filter(leg => requiresHarnessTurn(leg.name)).map<Phase1Leg>(leg => ({
      name: leg.name, kind: "real", outcome: "unsupported", prerequisites, reason: formatPrerequisiteReason(prerequisites),
    }));
    expect(withheld).toHaveLength(7);
    const ctx = { workRoot: path.resolve("fixture"), revision: summary.revision, gate2: summary, policy: runner.policy,
      declaration: snapshot.declaration, provisioning: summary.provisioning } as unknown as Phase1Context;
    const providers: LegProvider[] = [{ gate: "GATE-3", name: "fixture", kind: "real", provide: async () => withheld }];
    const outcomes = async (providerContext: Phase1Context) =>
      (await collectLegs("GATE-3", providers, providerContext)).map(leg => leg.outcome);
    bindVerifiedGate3(ctx, other.context.gate3, true);
    expect(await outcomes(ctx)).toEqual(Array(7).fill("unsupported"));
    const wrong = { ...ctx, gate2: other.summary as unknown as Gate2Summary };
    bindVerifiedGate3(wrong, context.gate3, true);
    expect(await outcomes(wrong)).toEqual(Array(7).fill("fail"));
    const unverified = { ...ctx, gate2: structuredClone(ctx.gate2!) };
    bindVerifiedGate3(unverified, context.gate3, true);
    expect(await outcomes(unverified)).toEqual(Array(7).fill("fail"));
    expect(await outcomes({ ...ctx, policy: "another-policy" })).toEqual(Array(7).fill("fail"));
    expect(aggregatePhase1("GATE-3", [...await collectLegs("GATE-3", providers, ctx),
      ...gate3Of(report).filter(leg => !requiresHarnessTurn(leg.name))], snapshot.declaration, context).outcome).toBe("unsupported");
  });
  test("Round 29 duplicate action details invalidate the verified selection and linked reports", () => {
    const { report, context, candidateEvidence, bundle, inventory, issuanceOf, runner } =
      standaloneFixture({ staged: true, turnOutcome: "failed:harness-turn-incomplete", turnActions: ["T1", "T1"] });
    expect(aggregatePhase1("GATE-3", gate3Of(report), undefined, context).outcome).toBe("fail");
    const { independentVerification: _review, ...candidate } = report;
    expect(validateGateReportCandidate(candidate, candidateEvidence).ok).toBe(false);
    expect(() => verifyLegEvidence(report as never, bundle, candidateEvidence.gate3Artifacts.verifiers,
      issuanceOf, inventory, runner, candidateEvidence.provisioning)).toThrow();
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 2 });
  });
  test("standalone GATE-3 reads a detached artifact and rejects a recording body under a production reference", () => {
    const { report, context } = standaloneFixture();
    const legs = gate3Of(report);
    const detached = legs.find(l => l.name === "detached-client-cli")!;
    const ref = detached.evidence!.find(e => e.kind === "artifact")!;
    if (ref.kind !== "artifact") throw new Error("missing detached mechanism");
    const { mechanism } = ref;
    const body = context.gate3Artifacts.artifact(ref.path) as Record<string, unknown>;
    const artifact = { ...body, source: "recording" };
    Object.assign(ref, { digest: evidenceDigest(artifact) });
    const reads: string[] = [];
    const result = aggregatePhase1("GATE-3", legs, undefined, {
      ...context,
      gate3Artifacts: {
        artifact: (path: string) => { reads.push(path); return path === ref.path ? artifact : context.gate3Artifacts.artifact(path); },
        verifiers: context.gate3Artifacts.verifiers,
      },
    });
    expect(result.legs.find(l => l.name === detached.name)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("production") });
    expect(reads).toContain(ref.path);
    expect(mechanism).toBe("detached-client-cli");
  });
  test("M2: missing Copilot auth never withholds the writer leg while the declared, exercised Claude+Codex pair exists", () => {
    const snapshot = { declaration: PASS.provisioning.declaration, detection: PASS.provisioning.detection.map((d: Fixture) =>
      (d.id === "harness.copilot.auth" ? { ...d, present: false } : d)) } as ProvisioningSnapshot;
    const legs = gate3Of(PASS).map((l): Phase1Leg => (l.name === "writers-two-harnesses" ? { name: l.name, kind: "real", outcome: "unsupported", prerequisites: ["harness.copilot.auth"] } : l));
    const scoped = aggregatePhase1("GATE-3", legs, undefined, { gate3: contextOf(PASS), snapshot });
    expect(writer(scoped)).toMatchObject({ outcome: "fail" });
    expect(writer(scoped)?.reason).toContain("not applicable");
    // With only claude routes exercised no writer pair exists, so a harness item may honestly withhold it.
    const noCodex = contextOf(PASS, undefined, routesOf(PASS).filter((r: Fixture) => r.subject.harness === "claude"));
    const withheld = aggregatePhase1("GATE-3", legs, undefined, { gate3: noCodex, snapshot });
    expect(writer(withheld)?.outcome).toBe("unsupported");
  });
});

describe("M4 the attempt-bound probe handoff (production side → exercising side)", () => {
  const subject = { driver: "claude-cli", harness: "claude", mode: "stream", adapterVersion: "1", model: "m", hostOS: "windows", policy: "p", harnessVersion: "v" };
  const revision = "r1";
  const nonce = "nonce-0123456789abcdef";
  const challenge = launchChallengeOf(revision, subject, nonce);
  const request: ProbeAttemptRequest = { probeId: "gate-2/claude-cli/stream", driverId: "claude-cli", route: "stream", subject, revision, nonce, challenge, controls: ["executorWrite", "egressDenied"] };
  // An EXPLICIT offline issuance resolver for the structural cases; the default (the real
  // launcher's records) is driven end to end in launcher-issuance.test.ts.
  const offline = new Map<object, IssuanceView>();
  const offlineIssuanceOf: IssuanceOf = (c) => offline.get(c as object);
  const confinement = (n: string, account = `afw-worker-${n}`, attemptChallenge: string | null = challenge, turn = false) => {
    const assignment = { runId: `run-${n}`, attemptId: `attempt-${n}`, opId: `op-${n}` };
    const workerChallenge = `worker-challenge-${n}-${account}`;
    const receipts = { source: "os-observer", challenge: workerChallenge, configDigest: "c", sessionId: "s", profileDir: "p", loadedComponents: [], probe: {}, harness: {} };
    const asked = turn ? { harnessTurnRequested: true as const } : {};
    const spawn = { workerId: account, account, principal: account, assignment, challenge: workerChallenge, route: "stream", osEnforced: true, jobObject: "j", breakaway: "disabled", writableRoots: [], egress: { mode: "default-deny", allow: [] }, ...asked };
    const c = { established: true, boundary: {}, profile: {}, fenceSource: {}, identity: { workerId: account, account, principal: account, isolation: "low-privilege-account", profileDir: "p" }, receipts, spawn };
    const issuance = { launcherRevision: "afw-os-launcher/2", assignment, stepId: "s", route: "stream",
      account, principal: account, attemptChallenge, workerChallenge, configurationDigest: bootstrapConfigDigest(spawn as never), bootstrapDigest: evidenceDigest(receipts), controlObservationDigest: null, executableRevision: "x",
      worktree: `worktrees/${n}`, brokerEndpoint: `127.0.0.1:70${n === "a" ? 1 : 2}`, grant: "workspace-write", grantDigest: `g-${n}`, ...asked };
    offline.set(c, { issuance: issuance as never, issuanceDigest: evidenceDigest(issuance) });
    return c as never;
  };
  const worker = (n: string, overrides: Record<string, unknown> = {}) => ({
    confinement: confinement(n), workerIdentity: `afw-worker-${n}`, grantDigest: `g-${n}`, grant: "workspace-write" as const,
    worktree: `worktrees/${n}`, brokerEndpoint: `127.0.0.1:70${n === "a" ? 1 : 2}`, runId: `run-${n}`, heldOperation: `op-${n}`,
    controlIdentity: `control-${n}`, controlGrantDigest: `cg-${n}`, attemptId: `attempt-${n}`, ...overrides,
  });
  function attemptOf(overrides: Partial<ProbeAttempt> = {}, closed = false, bind = false): ProbeAttempt {
    const workers = overrides.workers ?? [worker("a"), worker("b")] as const;
    const base = {
      attemptId: "attempt-1", request, configurationDigest: probeConfigurationDigestOf(workers.map(w => offlineIssuanceOf(w.confinement)!.issuance)),
      driver: { id: "claude-cli", version: "1", launch: "os-process" } as AgentDriver,
      driverContext: {
        hostOS: subject.hostOS, policy: subject.policy, model: subject.model, probeRevision: revision,
        workRoot: "fixture-root", signal: new AbortController().signal,
        broker: { endpoint: workers[0].brokerEndpoint, workerId: workers[0].workerIdentity,
          permittedCallbacks: () => [], async mount() { throw new Error("the offline test does not dispatch"); } },
      },
      observer: { workerIdentity: "afw-observer", grantDigest: "og" }, runStore: "runs",
      workers, authorizedControls: ["egressDenied", "executorWrite"],
      launcher: { kind: "production" as const, revision: "afw-os-launcher/2" },
      lifecycle: { state: () => (closed ? "closed" : "established") as "established" | "closed", close: async () => ({ released: true as const, evidenceDigest: "d" }) },
      ...overrides,
    } satisfies Omit<ProbeAttempt, "handoffDigest" | "dispatchBinding">;
    if (bind) return bindProbeAttemptDispatch(base, offlineIssuanceOf);
    return { ...base, handoffDigest: probeHandoffDigest(base as ProbeAttempt, offlineIssuanceOf) } as ProbeAttempt;
  }

  test("a matching attempt verifies and is the only thing that can seed a probe session (with its launch binding)", () => {
    const attempt = attemptOf({}, false, true);
    const verdict = verifyProbeAttempt(request, { opened: true, attempt }, offlineIssuanceOf);
    expect(verdict.verified).toBe(true);
    expect(isVerifiedProbeAttempt(attempt)).toBe(true);
    const session = probeSessionFromAttempt(attempt, { revision, liveSpend: false, signal: new AbortController().signal, daemon: {} as never, receiptId: (a) => `r-${a}` });
    expect(session.challenge).toBe(challenge);
    expect(session.workers).toBe(attempt.workers);
    expect(session.launch.attemptChallenge).toBe(challenge);
    expect(session.launch.workers.map((w) => w.account)).toEqual(["afw-worker-a", "afw-worker-b"]);
    expect(() => probeSessionFromAttempt(attempt, { revision: "r0", liveSpend: false, signal: new AbortController().signal, daemon: {} as never, receiptId: (a) => a }))
      .toThrow("at its attempt request's revision");
    expect(() => probeSessionFromAttempt(attemptOf(), { revision, liveSpend: false, signal: new AbortController().signal, daemon: {} as never, receiptId: (a) => a }))
      .toThrow("needs a verified production attempt");
  });
  test("Round 29 the handoff accepts a turn request only on the report worker's issued descriptor", () => {
    const asks = { ...request, harnessTurn: "request" as const };
    for (const [probeRequest, first, second, verified] of [
      [request, true, false, false], [request, false, true, false], [asks, false, false, false],
      [asks, false, true, false], [asks, true, true, false], [asks, true, false, true],
    ] as const) {
      const workers = [worker("a", { confinement: confinement("a", undefined, undefined, first) }),
        worker("b", { confinement: confinement("b", undefined, undefined, second) })] as const;
      const attempt = attemptOf({ request: probeRequest, workers }, false, true);
      const verdict = verifyProbeAttempt(probeRequest, { opened: true, attempt }, offlineIssuanceOf);
      expect(verdict.verified).toBe(verified);
      if (!verdict.verified) expect(verdict.reason).toContain("report worker");
    }
  });
  test("a missing or mismatched handoff FAILS (never unsupported)", () => {
    const failed = (outcome: Parameters<typeof verifyProbeAttempt>[1], reason: string, req = request) => {
      const verdict = verifyProbeAttempt(req, outcome, offlineIssuanceOf);
      expect(verdict).toMatchObject({ verified: false, state: "failed" });
      if (!verdict.verified) expect(verdict.reason).toContain(reason);
    };
    failed(undefined, "missing probe handoff");
    failed({ opened: true, attempt: undefined as never }, "missing probe handoff");
    failed({ opened: true, attempt: attemptOf({ request: { ...request, route: "other" } }) }, "answers another request");
    failed({ opened: true, attempt: attemptOf({ request: { ...request, challenge: "stale" } }) }, "answers another request");
    failed({ opened: true, attempt: attemptOf() }, "not derived from its revision, subject and nonce", { ...request, challenge: "stale" });
    failed({ opened: true, attempt: attemptOf() }, "not derived from its revision, subject and nonce", { ...request, nonce: "short" });
    failed({ opened: true, attempt: attemptOf({ authorizedControls: ["executorWrite"] }) }, "exactly the requested controls");
    failed({ opened: true, attempt: attemptOf({ launcher: { kind: "test-double" as never, revision: "x" } }) }, "production launcher");
    failed({ opened: true, attempt: attemptOf({ workers: [worker("a"), worker("b", { workerIdentity: "AFW-WORKER-A" })] }) }, "share workerIdentity");
    failed({ opened: true, attempt: attemptOf({ workers: [worker("a"), worker("b", { confinement: confinement("b", "afw-worker-b", "another-attempt") })] }) },
      "not bound to this attempt's challenge");
    failed({ opened: true, attempt: attemptOf({ workers: [worker("a"), worker("b", { runId: "run-z" })] }) }, "issued for another assignment");
    failed({ opened: true, attempt: attemptOf({ workers: [worker("a"), worker("b", { workerIdentity: "afw-worker-z" })] }) }, "not its issued account");
    failed({ opened: true, attempt: attemptOf({}, true) }, "not live");
    const tampered = { ...attemptOf(), runStore: "elsewhere" } as ProbeAttempt;
    failed({ opened: true, attempt: tampered }, "handoff digest");
    failed({ opened: false, state: "busy", reason: "lease held" }, "not opened (busy)");
    failed({ opened: false, state: "unsupported", prerequisites: [], reason: "x" }, "provisioning-vocabulary prerequisites");
    // With the DEFAULT check, an establishment the real launcher never issued is refused.
    const verdict = verifyProbeAttempt(request, { opened: true, attempt: attemptOf() });
    expect(verdict).toMatchObject({ verified: false, state: "failed", reason: "a worker's establishment was not issued by the real launcher (or its lease was released)" });
  });
  test("an honest unsupported answer carries its vocabulary prerequisites", () => {
    expect(verifyProbeAttempt(request, { opened: false, state: "unsupported", prerequisites: ["os.worker-accounts"], reason: "no accounts" }))
      .toEqual({ verified: false, state: "unsupported", prerequisites: ["os.worker-accounts"], reason: "no accounts" });
  });
});
