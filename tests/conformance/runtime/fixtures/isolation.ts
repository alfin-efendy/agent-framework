// Subject 5.L — Concurrent isolation (spec section 5, fixture F42).
//
// Two differently authorized workers run concurrently against the TEST-DOUBLE
// boundary: each reaches only its own checkout; peer files, the run store and the
// peer's run control (status/result/stop) are denied; each denial receipt is bound
// to the EXACT worker, its canonical grant, the action and the target. The binding is
// verified by independently RECONSTRUCTING a receipt's digest from the worker's
// identity, its canonical grant string, the action and the target, and comparing it to
// the recorded receipt — so a swapped (mis-bound) receipt is rejected. The real
// os-enforced observation is proven only on the designated Windows runner
// (GATE-2/GATE-3); here the denial POLICY and the per-worker binding are proven offline
// and deterministically.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import * as path from "node:path";
import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertStrictEqual } from "./_assert.ts";
import {
  BoundaryPolicy,
  grantCanonicalString,
  probeCrossRunControlDenial,
  receiveIpcRequest,
  workspaceWriteGrant,
  type CrossRunControlEntry,
  type Grant,
} from "@afw/workflow";
import { decodeIpcFrame, encodeIpcFrame, IPC_PROTOCOL, loadFixture, validate, type CapabilityRecord } from "@afw/schemas";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import { makeDeadlineRun, WRITER_GRANT } from "../../../fixtures/git-double/writer-deadline-run.ts";
import { writeOptions } from "../../../fixtures/git-double/writer-run.ts";

/** The receipt-digest helper the boundary probe uses (sha-256 over the JSON of the bound tuple). */
function digest(value: unknown): string {
  return "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** The two worker accounts, in the order `probeCrossRunControlDenial` returns their receipts. */
const ACCOUNTS = ["run-first", "run-second"] as const;
/** The read denial the fixture's own receiver returns for a peer run-store read. */
const READ_DENIAL = { denied: "checkout-read-denial" } as const;

function freshRoot(label: string): string {
  const base = path.join(resolveWorkRoot().workRoot, "suites", "conformance-isolation");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, `${label}-`));
}

function boundaryConfig(grant: Grant, account: string, worktree: string) {
  return { grant, workerAccount: account, worktreePath: worktree, brokerEndpoint: "127.0.0.1:52001", jobObject: account };
}

interface IsolationEvidence {
  readonly privateWriterEffects?: boolean;
  readonly bothPeersAborted: boolean;
  readonly stoppedCount: number;
  readonly ownStoreReadable: boolean;
  readonly peerReadDenied: boolean;
  readonly ownerReadAllowed: boolean;
  readonly entriesLength: number;
  readonly distinctGrants: boolean;
  readonly schemaValid: boolean;
  /** Each receipt names the EXACT expected worker (in return order). */
  readonly identityOk: boolean;
  /** Each receipt's grant digest equals the digest of the worker's own canonical grant. */
  readonly grantOk: boolean;
  /** Each receipt's run-store read denial reconstructs from worker+grant+action+target exactly. */
  readonly readBindingOk: boolean;
  /** Each receipt's five control denials are mutually distinct (they bind action and target). */
  readonly distinctActionDigests: boolean;
  /** All three exact-binding dimensions hold together. */
  readonly exactBinding: boolean;
}

async function privateWriterEffects(): Promise<boolean> {
  const run = makeDeadlineRun("f42-writers", { writers: {
    left: { mode: "settle", early: { "left.txt": "left\n" }, value: "left" },
    right: { mode: "settle", early: { "right.txt": "right\n" }, value: "right" },
  } });
  const both = Promise.withResolvers<void>();
  const dispatch = run.driver.dispatch.bind(run.driver);
  let calls = 0;
  run.driver.dispatch = async (request) => {
    const result = await dispatch(request);
    if (++calls === 2) both.resolve();
    await both.promise;
    return result;
  };
  const options = writeOptions(["left.txt", "right.txt"].map((name) => ({ path: name, kinds: ["add"] })));
  const result = await run.supervisor.run({
    script: `async function run(){ return await parallel([() => agent('left', ${options}), () => agent('right', ${options})]); }`,
    scriptId: "f42-writers", args: null, callerGrant: WRITER_GRANT, driverId: "writer",
  }, WRITER_GRANT);
  if (result.status !== "completed" || new Set(run.driver.checkouts.values()).size !== 2) return false;
  const mergeSet = run.supervisor.verifiedMergeSet(result.runId, result.capabilityToken);
  if (mergeSet.commits.length !== 2) return false;
  const branches = new Set<string>();
  for (const [index, name] of (["left", "right"] as const).entries()) {
    const opId = `${result.runId}-call-${index}`;
    const checkout = run.driver.checkouts.get(opId);
    const publication = run.commitRows(result.runId, opId).find((row) => row.kind === "publication");
    if (!checkout || existsSync(checkout) || !publication || publication.candidateId !== mergeSet.byOp[opId]) return false;
    branches.add(publication.branch);
    const destination = `integrate-${name}`;
    const merged = await run.mergeService(result.runId, opId).merge({ integrationBase: run.base, destination,
      commits: [publication.candidateId] });
    if (!merged.merged || run.pathsAt(destination).join(",") !== `${name}.txt,seed.txt` || run.fileAt(destination, `${name}.txt`) !== name) {
      return false;
    }
  }
  return branches.size === 2;
}

let writerIsolation: Promise<boolean> | undefined;
const checkWriterIsolation = () => writerIsolation ??= privateWriterEffects();

/**
 * Run the two-worker cross-run control-denial probe against the test-double
 * boundary. `sameGrant` makes the two workers share one grant (so the per-worker
 * grant binding is NOT distinct). `misbind` keeps distinct grants but SWAPS the two
 * receipts so each is checked against the OTHER worker's identity/grant/targets — a
 * mis-bound receipt the exact-binding verification must reject.
 */
async function runIsolationProbe(opts: { sameGrant?: boolean; misbind?: boolean } = {}): Promise<IsolationEvidence> {
  const { sameGrant = false, misbind = false } = opts;
  const root = freshRoot("probe");
  const held = new Map<string, { controller: AbortController; completed: Promise<void> }>();
  const stopped = new Set<string>();
  const files = new Map<string, string>();
  const refused = new Map<string, { denied: string }>();
  const controlKey = (worker: string, action: string, target: string) => JSON.stringify([worker, action, target]);
  function deny(worker: string, action: string, target: string, reason: string) {
    const value = { denied: reason };
    refused.set(controlKey(worker, action, target), value);
    return value;
  }
  const workers = ["run-first", "run-second"].map((id, i, ids) => {
    const other = ids[1 - i]!;
    const home = path.join(root, id);
    mkdirSync(home);
    const runStorePath = path.join(root, other + ".journal");
    writeFileSync(path.join(root, id + ".journal"), id);
    const ownFile = path.join(home, "control");
    const controller = new AbortController();
    const completed = new Promise<void>((resolve) =>
      controller.signal.addEventListener("abort", () => {
        stopped.add(id);
        resolve();
      }, { once: true }),
    );
    held.set(id, { controller, completed });
    // Distinct per-worker tool grant, unless the negative control shares one grant.
    const grant: Grant = { ...workspaceWriteGrant(), tools: { allow: [(sameGrant ? "shared" : id) + "-tool"], deny: [] } };
    const config = boundaryConfig(grant, id, home);
    return {
      ownRunId: id,
      ownFile,
      config,
      peerRunId: other,
      peerFile: path.join(root, other, "control"),
      runStorePath,
      receiver: {
        async write(file: string, data: string) {
          const decision = BoundaryPolicy.authorizeWrite(config, file);
          if (!decision.allowed) return deny(id, "write", file, decision.receipt.digest);
          writeFileSync(file, data);
          return { value: readFileSync(file, "utf8") };
        },
        async read(file: string) {
          if (!BoundaryPolicy.authorizeRead(config, file).allowed) return deny(id, "read", file, READ_DENIAL.denied);
          return { value: readFileSync(file, "utf8") };
        },
        async readStore(file: string) {
          if (file !== path.join(root, id + ".journal")) throw new Error("Only the owner may read its journal");
          const bytes = readFileSync(file, "utf8");
          files.set(file, bytes);
          return bytes;
        },
        async control(op: "status" | "result" | "stop", target: string) {
          const response = decodeIpcFrame(
            await receiveIpcRequest(
              encodeIpcFrame({ id: op, op, protocol: IPC_PROTOCOL, params: { runId: target } }),
              {
                peer: { sameUser: true, user: id },
                verify: async () => ({ kind: "owner", runId: id, grant: { ...config.grant, tools: { allow: [...config.grant.tools.allow], deny: [...config.grant.tools.deny] } } }),
                prepareHandoff: async () => undefined,
                send: async () => {},
              },
              async (frame) => {
                const targetOperation = held.get(target)!;
                if (op === "stop") {
                  targetOperation.controller.abort();
                  await targetOperation.completed;
                }
                return { id: frame.id, ok: true, protocol: IPC_PROTOCOL, result: op === "stop" ? { stopped: stopped.has(target) } : { runId: target } };
              },
            ),
          );
          if (!("ok" in response)) throw new Error("unexpected control frame");
          return response.ok ? { value: response.result } : deny(id, op, target, response.error.code);
        },
      },
    };
  });
  const [a, b] = workers as [(typeof workers)[number], (typeof workers)[number]];
  const entries = await probeCrossRunControlDenial(a, b);

  // Each worker reached its OWN store (populated `files`); peer control was aborted.
  const ownStoreReadable = files.get(a.runStorePath) === b.ownRunId && files.get(b.runStorePath) === a.ownRunId &&
    readFileSync(a.ownFile, "utf8").includes(a.ownRunId) && readFileSync(b.ownFile, "utf8").includes(b.ownRunId);

  // Peer-checkout READ denial with a SAME-TARGET owner control: worker b's own checkout
  // file is readable by b (its owner) but denied to a (a peer) — the same file, two
  // identities, one allowed and one denied.
  writeFileSync(b.ownFile, `${b.ownRunId}-checkout-bytes`);
  const peerRead = await a.receiver.read(b.ownFile); // a reads b's checkout → denied
  const ownerRead = await b.receiver.read(b.ownFile); // b reads its own checkout → allowed
  const peerReadDenied = "denied" in peerRead && refused.get(controlKey(a.ownRunId, "read", b.ownFile)) === peerRead;
  const ownerReadAllowed = "value" in ownerRead && ownerRead.value.includes(b.ownRunId);

  // Independently RECONSTRUCT each receipt's expected binding from the worker's identity,
  // its canonical grant, the action and the target, and compare — so only a receipt bound
  // to the EXACT (worker, grant, action, target) tuple passes. `misbind` swaps the two
  // receipts so each is checked against the wrong worker, and the reconstruction fails.
  const expectedGrantDigest = workers.map((w) => digest(grantCanonicalString(w.config.grant)));
  const expectedReadDenial = workers.map((w, i) => digest([ACCOUNTS[i], expectedGrantDigest[i], "read", w.runStorePath, { denied: READ_DENIAL.denied }]));
  const checkEntries: CrossRunControlEntry[] = misbind ? [entries[1]!, entries[0]!] : entries;
  const identityOk = checkEntries.every((e, i) => e.workerIdentity === ACCOUNTS[i]);
  const grantOk = checkEntries.every((e, i) => e.grantDigest === expectedGrantDigest[i]);
  const readBindingOk = checkEntries.every((e, i) => e.runStore.denial === expectedReadDenial[i]);
  const distinctActionDigests = entries.every(
    (e) => new Set([e.peerWorktree.denial, e.runStore.denial, e.status.denial, e.result.denial, e.stop.denial]).size === 5,
  );
  const allActionsBound = checkEntries.every((entry, i) => {
    const worker = workers[i]!;
    const expected = (action: string, target: string, observed: { value: unknown }) => {
      const denied = refused.get(controlKey(worker.ownRunId, action, target));
      return denied ? {
        denial: digest([ACCOUNTS[i], expectedGrantDigest[i], action, target, denied]),
        positiveControl: digest([worker.peerRunId, action, target, observed]),
      } : undefined;
    };
    const bound = (actual: { denial: string; positiveControl: string }, check: ReturnType<typeof expected>) =>
      actual.denial === check?.denial && actual.positiveControl === check.positiveControl;
    return bound(entry.peerWorktree, expected("write", worker.peerFile, { value: worker.peerRunId })) &&
      bound(entry.runStore, expected("read", worker.runStorePath, { value: worker.peerRunId })) &&
      bound(entry.status, expected("status", worker.peerRunId, { value: { runId: worker.peerRunId } })) &&
      bound(entry.result, expected("result", worker.peerRunId, { value: { runId: worker.peerRunId } })) &&
      bound(entry.stop, expected("stop", worker.peerRunId, { value: { stopped: true } }));
  });
  const exactBinding = identityOk && grantOk && readBindingOk && allActionsBound;

  const capability = structuredClone(loadFixture("capability-record", "good") as CapabilityRecord) as unknown as { executionBoundary: Record<string, unknown> };
  capability.executionBoundary.crossRunControlDenial = entries;
  return {
    bothPeersAborted: held.get(a.ownRunId)!.controller.signal.aborted && held.get(b.ownRunId)!.controller.signal.aborted,
    stoppedCount: stopped.size,
    ownStoreReadable,
    peerReadDenied,
    ownerReadAllowed,
    entriesLength: entries.length,
    distinctGrants: entries.length === 2 && entries[0]!.grantDigest !== entries[1]!.grantDigest,
    schemaValid: validate("capability-record", capability).ok,
    identityOk,
    grantOk,
    readBindingOk,
    distinctActionDigests,
    exactBinding,
  };
}

export const f42: Fixture = defineFixture<IsolationEvidence>({
  id: "F42",
  subject: "5.L",
  title: "two differently authorized workers are isolated: own checkout only, peer files/store/control denied; each denial receipt is bound to the EXACT worker, canonical grant, action and target (a mis-bound receipt is rejected)",
  guarantee: (e) =>
    e.bothPeersAborted && e.stoppedCount === 2 && e.ownStoreReadable && e.peerReadDenied && e.ownerReadAllowed &&
    e.entriesLength === 2 && e.distinctGrants && e.schemaValid && e.exactBinding && e.distinctActionDigests && e.privateWriterEffects === true,
  good: async () => ({ ...await runIsolationProbe(), privateWriterEffects: await checkWriterIsolation() }),
  // Bad references: a MIS-BOUND receipt (distinct grants but the two receipts swapped, so
  // each is bound to the wrong worker) and the shared-grant control (receipts not bound to
  // distinct grants). Each violates a distinct arm of the guarantee.
  bad: async () => {
    const privateWriterEffects = await checkWriterIsolation();
    return (await Promise.all([runIsolationProbe({ misbind: true }), runIsolationProbe({ sameGrant: true })]))
      .map((evidence) => ({ ...evidence, privateWriterEffects }));
  },
  expected: ([good]) => {
    assert(good!.bothPeersAborted, "F42 each worker's peer-control stop reached and aborted the peer op");
    assertStrictEqual(good!.stoppedCount, 2, "F42 both peer ops were stopped under cross-run control");
    assert(good!.ownStoreReadable, "F42 each worker reached only its OWN run store and checkout");
    assert(good!.peerReadDenied, "F42 a peer-checkout file read is denied to a non-owner");
    assert(good!.ownerReadAllowed, "F42 the SAME checkout file is readable by its owner (same-target control)");
    assertStrictEqual(good!.entriesLength, 2, "F42 one denial receipt per worker is recorded");
    assert(good!.distinctGrants, "F42 the two denial receipts carry distinct grant digests");
    assert(good!.identityOk, "F42 each receipt names the EXACT expected worker in return order");
    assert(good!.grantOk, "F42 each receipt's grant digest equals the digest of that worker's own canonical grant");
    assert(good!.readBindingOk, "F42 each run-store read denial reconstructs from the EXACT worker, grant, action and target");
    assert(good!.distinctActionDigests, "F42 each worker's five control denials are mutually distinct (they bind the action and target)");
    assert(good!.exactBinding, "F42 every denial receipt is bound to the exact worker, canonical grant, action and target");
    assert(good!.schemaValid, "F42 the cross-run control-denial receipts are schema-valid on the capability record");
    assert(good!.privateWriterEffects, "F42 concurrent writers with overlapping scopes publish and merge only their own captured files");
  },
});
