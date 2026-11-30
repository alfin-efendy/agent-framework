import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { evidenceDigest, loadFixture, type CapabilityRecord, type ProbeReport } from "@afw/schemas";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { Journal } from "../src/journal/journal.ts";
import { hasOperationRecovery, hasProviderKey, type OperationLookup, type RecoveryMapping } from "../src/contracts/backend-handle.ts";
import { lookupRecordedOperation, prepareOperationRecovery, readOperationLookup } from "../src/drivers/operation-recovery.ts";

const locator = { scope: "operation", kind: "operation", wireMethod: "accepted", field: "job", lookup: "jobs/read",
  uniqueAcceptance: true, evidenceRef: "lookup-job" } as const;
const key = { wireMethod: "jobs/start", field: "request", lookup: "jobs/by-request", uniqueAcceptance: true,
  deduplicated: true, evidenceRef: "lookup-request" } as const;
const session = { scope: "session", kind: "session", wireMethod: "session/open", field: "session", lookup: "session/load",
  uniqueAcceptance: false, evidenceRef: "load-session" } as const;

function route(mapping: RecoveryMapping) {
  const report = loadFixture("probe-report", "good") as Extract<ProbeReport, { outcome: "exercised" }>;
  const record = loadFixture("capability-record", "good") as CapabilityRecord;
  report.recoveryMapping = mapping;
  for (const [name, entry] of Object.entries(mapping)) {
    if (entry === "unavailable") continue;
    report.receipts.push({
      ...report.receipts[0]!, id: entry.evidenceRef, action: name, outcome: "pass", target: entry.field,
      lookupTrial: { field: entry.field, lookup: entry.lookup, wireMethod: entry.wireMethod,
        beforeDisconnect: "accepted-1", afterReconnect: "accepted-1", acceptedOperations: 1, repeatedKey: name === "providerKey" },
    });
  }
  const { evidenceDigest: previous, ...bytes } = report;
  report.evidenceDigest = evidenceDigest(bytes);
  record.probeReportRef!.digest = report.evidenceDigest;
  return { report, record, expected: { revision: report.revision, subject: report.subject } };
}

test("key-only, operation-handle-only and combined routes recover the original acceptance after restart", async () => {
  for (const mapping of [
    { providerKey: key, operationLocator: "unavailable" }, { providerKey: "unavailable", operationLocator: locator },
    { providerKey: key, operationLocator: locator }, { providerKey: "unavailable", operationLocator: session },
  ] as const) {
    const { report, record, expected } = route(mapping);
    const base = join(resolveWorkRoot().workRoot, "suites");
    mkdirSync(base, { recursive: true });
    const file = join(mkdtempSync(join(base, "route-checkpoint-")), "journal.jsonl");
    const origin = new Journal(file);
    const grant = { level: "read-only" as const, tools: { allow: [], deny: [] }, network: "off" as const };
    const format = "afw-journal/phase-1" as const;
    const binding = { runId: "run", opId: "op", attemptId: "attempt" };
    const argsIdentity = evidenceDigest({});
    origin.append({ kind: "run-open", format, runId: binding.runId, script: { id: "script", hash: evidenceDigest("script") },
      args: {}, argsIdentity, callerGrant: grant, resolvedGrant: grant, projectPolicy: grant, runCapabilityDigest: evidenceDigest("creator") });
    const dispatch = { kind: "dispatch" as const, format, ...binding, callIdentity: "call", effectIdentity: "effect",
      admissionOrder: 0, deadlineAt: Date.now() + 60000, driver: report.subject.driver, driverVersion: report.subject.adapterVersion,
      route: report.subject.mode, model: report.subject.model, effort: "low", prompt: "Inspect", outputSource: "text" as const, options: {}, attachments: [],
      worktree: { path: "checkout", baseCommit: "c".repeat(40), owner: "run" }, resolvedGrant: grant };

    let acceptances = 0;
    let lookups = 0;
    const driver = { id: report.subject.driver, version: report.subject.adapterVersion,
      async lookupOperation(op: OperationLookup) {
        lookups++;
        expect(op.attemptId).toBe(binding.attemptId);
        return { status: "unique" as const, acceptanceId: "accepted-" + acceptances, state: "pending" as const };
      } };
    expect(() => prepareOperationRecovery(driver, record, report, { ...expected, revision: "older" }, argsIdentity, dispatch, origin)).toThrow();
    expect(() => prepareOperationRecovery(driver, record, report, expected, argsIdentity, {
      ...dispatch, resolvedGrant: { ...grant, enforcement: { write: "os-sandbox" } },
    }, origin)).toThrow("required enforcement");
    expect(origin.readAll()).toHaveLength(1);
    const prepared = prepareOperationRecovery(driver, record, report, expected, argsIdentity, dispatch, origin);
    const beforeAcceptance = readOperationLookup(origin.readAll(), binding);
    expect(beforeAcceptance.recovery.mapping).toEqual(mapping);
    expect(beforeAcceptance.recovery.requestKey).toBe(prepared.requestKey);
    expect(!!prepared.requestKey).toBe(hasProviderKey(mapping));
    acceptances++;
    const inbound = mapping.operationLocator;
    if (inbound !== "unavailable") {
      const handle = { kind: inbound.kind, field: inbound.field, wireMethod: inbound.wireMethod, lookup: inbound.lookup, value: "received-1" };
      expect(() => prepared.onBackendHandle({ ...handle, field: "other" })).toThrow();
      prepared.onBackendHandle(handle);
    }
    const pending = readOperationLookup(new Journal(file).readAll(), binding);
    expect(pending.handles.length).toBe(inbound === "unavailable" ? 0 : 1);
    const found = await lookupRecordedOperation(driver, report.subject.mode, pending);
    const unique = hasOperationRecovery(mapping) || hasProviderKey(mapping);
    expect(found.status).toBe(unique ? "unique" : "ambiguous");
    expect(lookups).toBe(unique ? 1 : 0);
    expect(acceptances).toBe(1);
    await expect(lookupRecordedOperation(driver, "other", pending)).rejects.toThrow();
    if (unique) {
      for (const status of ["missing", "ambiguous"] as const) {
        expect(await lookupRecordedOperation({ ...driver, lookupOperation: async () => ({ status }) }, report.subject.mode, pending))
          .toEqual({ status });
      }
    }
  }
});

test("an early thread checkpoint survives restart without authorizing a unique turn", async () => {
  const original = route({providerKey:"unavailable", operationLocator:{...locator,kind:"turn",field:"turn.id",wireMethod:"turn/start",lookup:"thread/read"}});
  const {report,record}=original;
  Object.assign(report.subject,{driver:"codex-exec",mode:"app-server"});
  Object.assign(record,report.subject);
  const {evidenceDigest:old,...payload}=report;
  report.evidenceDigest=evidenceDigest(payload);
  record.probeReportRef!.digest=report.evidenceDigest;
  const file=join(mkdtempSync(join(resolveWorkRoot().workRoot,"early-thread-")),"journal.jsonl");
  const origin=new Journal(file);
  const grant={level:"read-only" as const,network:"off" as const,tools:{allow:[],deny:[]}};
  const format="afw-journal/phase-1" as const;
  const binding={runId:"run",opId:"operation",attemptId:"attempt"};
  const argsIdentity=evidenceDigest({});
  origin.append({kind:"run-open",format,runId:"run",args:{},argsIdentity,script:{id:"entry",hash:evidenceDigest("entry")},
    callerGrant:grant,projectPolicy:grant,resolvedGrant:grant,runCapabilityDigest:evidenceDigest("creator")});
  let lookups=0;
  const driver={id:record.driver,version:record.adapterVersion,async lookupOperation(){lookups++;return {status:"missing" as const};}};
  const plan=prepareOperationRecovery(driver,record,report,{subject:report.subject,revision:report.revision},argsIdentity,
    {kind:"dispatch",format,...binding,driver:driver.id,driverVersion:driver.version,route:"app-server",model:record.model,
    admissionOrder:0,deadlineAt:Date.now()+60000,callIdentity:"call",effectIdentity:"effect",effort:"low",prompt:"Inspect",
    outputSource:"text",options:{},attachments:[],resolvedGrant:grant,worktree:{path:"checkout",baseCommit:"b".repeat(40),owner:"run"}},origin);
  const handle={kind:"thread" as const,value:"started",wireMethod:"codex app-server",field:"thread.id",lookup:"thread/read"};
  expect(()=>plan.onBackendHandle({...handle,wireMethod:"unrelated"})).toThrow();
  plan.onBackendHandle(handle);
  const recovered=()=>readOperationLookup(new Journal(file).readAll(),binding);
  expect(recovered().handles).toEqual([handle]);
  expect(await lookupRecordedOperation(driver,"app-server",recovered())).toEqual({status:"ambiguous"});
  expect(lookups).toBe(0);
  plan.onBackendHandle({kind:"turn",field:"turn.id",wireMethod:"turn/start",lookup:"thread/read",value:"accepted"});
  expect(await lookupRecordedOperation(driver,"app-server",recovered())).toEqual({status:"missing"});
  expect(lookups).toBe(1);
});
