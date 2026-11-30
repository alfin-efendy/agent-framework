import { routeContext } from "./support/route-evidence.ts";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { evidenceDigest } from "@afw/schemas";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { Journal } from "../src/journal/journal.ts";
import { WorkerBroker, type BrokerAuthority } from "../src/contracts/broker.ts";
import { ResultToolSession, RESULT_TOOL_NAME } from "../src/structured/result-tool.ts";
import { readOnlyGrant } from "../src/permissions/grant.ts";
import { AcpGenericDriver } from "../src/drivers/acp-generic.ts";

const scope = { runId: "run", stepId: "step", attemptId: "first" };
const owner: BrokerAuthority = { ...scope, workerId: "worker", grant: readOnlyGrant() };
function fixture() {
  const connection = {};
  const peers = new Map<object, BrokerAuthority>([[connection, owner]]);
  const broker = new WorkerBroker("localhost:43210", owner, ["agent", "result-tool", "question"], peer => peers.get(peer as object));
  return { broker, peers, connection };
}

test("broker invokes its owning session, supplies the receiver grant, and revokes stale mounts", async () => {
  const { broker, peers, connection } = fixture();
  const session = new ResultToolSession(scope, { type: "integer" });
  const mount = await session.mount(broker);
  const envelope = { ...scope, result: 42 };
  const impostor = {};
  peers.set(impostor, { ...owner, workerId: "peer" });
  await expect(broker.invoke(impostor, mount.name, envelope)).rejects.toThrow("denied");
  peers.set(impostor, { ...owner, attemptId: "older" });
  await expect(broker.invoke(impostor, mount.name, envelope)).rejects.toThrow("denied");
  peers.set(impostor, { ...owner, grant: { ...owner.grant, network: "on" } });
  await expect(broker.invoke(impostor, mount.name, envelope)).rejects.toThrow("denied");
  expect(await broker.invoke(connection, mount.name, { ...envelope, attemptId: "old" })).toMatchObject({ accepted: false });
  expect(await broker.invoke(connection, mount.name, { ...scope, result: "wrong" })).toMatchObject({ accepted: false, code: "result-invalid" });
  expect(session.receipt()).toBeUndefined();
  expect(await broker.invoke(connection, mount.name, envelope)).toMatchObject({ accepted: true, result: 42 });
  expect(session.receipt()?.attemptId).toBe(scope.attemptId);
  await mount.unmount();
  await expect(broker.invoke(connection, mount.name, envelope)).rejects.toThrow("denied");
  for (const kind of ["question", "agent"] as const) {
    const callback = await broker.mount({ kind, name: kind, scope, inputSchema: {},
      invoke: (input, authority) => ({ input, grant: authority.grant }) });
    expect(await broker.invoke(connection, callback.name, "request")).toEqual({ input: "request", grant: owner.grant });
  }
  broker.close();
  await expect(broker.invoke(connection, "question", "request")).rejects.toThrow("denied");
});

test("ACP uses the mounted broker receipt and removes the tool at settlement", async () => {
  const { broker, connection } = fixture();
  const driver = new AcpGenericDriver({
    launch: "scripted", route:"acp-peer",
    async sessionNew(descriptor) {
      if (!descriptor) throw new Error("Missing injection");
      expect(descriptor.endpoint).toBe(broker.endpoint);
      return { sessionId: "session", reportedTools: [descriptor.name] };
    },
    async toolsList() { return broker.list(connection).map(tool => tool.name); },
    async setConfigOption(_session, want) { return { applied:true, ...want }; },
    async prompt(sessionId) {
      await broker.invoke(connection, RESULT_TOOL_NAME, { ...scope, result: "7" });
      return { kind: "text", text: "finished", sessionId, turnId:"accepted-turn" };
    },
  });
  const settlement = await driver.dispatch({ ...scope, opId: "op", callIdentity: "call", prompt: "count", model: "fixture", effort: "low",
    schema: { type: "integer" }, grant: owner.grant, worktree: { path: "checkout", baseCommit: "base", owner: owner.workerId },
    interaction: "autonomous", timeoutMs: 1000, attachments: [], options: {} },
  { ...routeContext("acp-generic","acp-peer","tool","fixture","low"), broker });
  expect(settlement).toMatchObject({ outcome: "value", value: 7, resultToolReceipt: { attemptId: scope.attemptId } });
  const base = join(resolveWorkRoot().workRoot, "suites");
  mkdirSync(base, { recursive: true });
  const filepath = join(mkdtempSync(join(base, "broker-settlement-")), "journal.jsonl");
  const journal = new Journal(filepath);
  const format = "afw-journal/phase-1" as const;
  const argsIdentity = evidenceDigest({});
  const grant = readOnlyGrant();
  journal.append({ format, kind: "run-open", runId: scope.runId, args: {}, argsIdentity,
    script: { id: "script", hash: evidenceDigest("script") }, runCapabilityDigest: evidenceDigest("run"),
    resolvedGrant: grant, callerGrant: grant, projectPolicy: grant });
  const dispatch = { format, kind: "dispatch", runId: scope.runId, opId: settlement.opId, attemptId: scope.attemptId,
    driver: driver.id, driverVersion: driver.version, route: "recording", model: "fixture", effort: "low", prompt: "count",
    outputSource: "result-tool" as const, options: { schema: { type: "integer" } }, attachments: [], worktree: { path: "checkout", owner: "worker", baseCommit: "c".repeat(40) },
    resolvedGrant: grant, callIdentity: "call", effectIdentity: "effect", admissionOrder: 0, deadlineAt: Date.now() + 60000 };
  journal.append({ ...dispatch, inputDigest: Journal.inputDigest(argsIdentity, dispatch) });
  const row = { kind: "settle", format, runId: scope.runId, opId: settlement.opId, attemptId: scope.attemptId, value: settlement.value,
    resultToolReceipt: settlement.resultToolReceipt, outputSource: settlement.outputSource, settlementOrder: 0,
    sideEffect: settlement.sideEffect, usage: settlement.usage };
  journal.append(row);
  expect<unknown>(new Journal(filepath).readAll().at(-1)).toEqual(row);
  await expect(broker.invoke(connection, RESULT_TOOL_NAME, { ...scope, result: 9 })).rejects.toThrow("denied");
});

test("the session retains the validated bytes when a submitter or reader mutates its copy", () => {
  const schema = { type: "object", required: ["count"], properties: { count: { type: "integer" } } };
  const session = new ResultToolSession(scope, schema);
  const original = { count: 4 };
  const result = session.submit({ ...scope, result: original });
  expect(result.accepted).toBe(true);
  const receipt = session.receipt()!;
  original.count = 9;
  if (result.accepted) (result.result as typeof original).count = 2;
  expect(session.result()).toEqual({ count: 4 });
  expect(session.receipt()).toBe(receipt);
});

test("an asynchronous author schema fails before the broker can accept any submission", () => {
  expect(() => new ResultToolSession(scope, { $async: true, type: "integer" })).toThrow();
});
