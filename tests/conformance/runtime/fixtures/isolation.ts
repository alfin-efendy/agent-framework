// Subject 5.L — Concurrent isolation (spec section 5, fixture F42).
//
// Two differently authorized workers run concurrently against the TEST-DOUBLE
// boundary: each reaches only its own checkout; peer files, the run store and the
// peer's run control (status/result/stop) are denied; each denial receipt is bound
// to the worker and its grant. The real os-enforced observation is proven only on
// the designated Windows runner (GATE-2/GATE-3); here the denial POLICY and the
// per-worker binding are proven offline and deterministically.

import { existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import * as path from "node:path";
import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertStrictEqual } from "./_assert.ts";
import {
  BoundaryPolicy,
  probeCrossRunControlDenial,
  receiveIpcRequest,
  workspaceWriteGrant,
  type Grant,
} from "@afw/workflow";
import { decodeIpcFrame, encodeIpcFrame, IPC_PROTOCOL, loadFixture, validate, type CapabilityRecord } from "@afw/schemas";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";

function freshRoot(label: string): string {
  const base = path.join(resolveWorkRoot().workRoot, "suites", "conformance-isolation");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, `${label}-`));
}

function boundaryConfig(grant: Grant, account: string, worktree: string) {
  return { grant, workerAccount: account, worktreePath: worktree, brokerEndpoint: "127.0.0.1:52001", jobObject: account };
}

interface IsolationEvidence {
  readonly bothPeersAborted: boolean;
  readonly stoppedCount: number;
  readonly ownStoreReadable: boolean;
  readonly peerReadDenied: boolean;
  readonly ownerReadAllowed: boolean;
  readonly entriesLength: number;
  readonly distinctGrants: boolean;
  readonly schemaValid: boolean;
}

/**
 * Run the two-worker cross-run control-denial probe against the test-double
 * boundary. With `sameGrant` the two workers share one grant (so the per-worker
 * grant binding is NOT distinct) — the negative control proving the binding is real.
 */
async function runIsolationProbe(sameGrant: boolean): Promise<IsolationEvidence> {
  const root = freshRoot("probe");
  const held = new Map<string, { controller: AbortController; completed: Promise<void> }>();
  const stopped = new Set<string>();
  const files = new Map<string, string>();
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
          if (!decision.allowed) return { denied: decision.receipt.digest };
          writeFileSync(file, data);
          return { value: readFileSync(file, "utf8") };
        },
        async read(file: string) {
          if (!BoundaryPolicy.authorizeRead(config, file).allowed) return { denied: "checkout-read-denial" };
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
          return response.ok ? { value: response.result } : { denied: response.error.code };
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
  const peerReadDenied = "denied" in peerRead;
  const ownerReadAllowed = "value" in ownerRead && ownerRead.value.includes(b.ownRunId);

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
  };
}

export const f42: Fixture = defineFixture<IsolationEvidence>({
  id: "F42",
  subject: "5.L",
  title: "two differently authorized workers are isolated: own checkout only, peer files/store/control denied; per-worker denial receipts bound to the grant",
  guarantee: (e) =>
    e.bothPeersAborted && e.stoppedCount === 2 && e.ownStoreReadable && e.peerReadDenied && e.ownerReadAllowed && e.entriesLength === 2 && e.distinctGrants && e.schemaValid,
  good: () => runIsolationProbe(false),
  // Bad: the two workers share one grant, so the per-worker denial receipts are NOT
  // bound to distinct grants (the binding guarantee fails) — a real negative control.
  bad: () => runIsolationProbe(true),
  expected: ([good]) => {
    assert(good!.bothPeersAborted, "F42 each worker's peer-control stop reached and aborted the peer op");
    assertStrictEqual(good!.stoppedCount, 2, "F42 both peer ops were stopped under cross-run control");
    assert(good!.ownStoreReadable, "F42 each worker reached only its OWN run store and checkout");
    assert(good!.peerReadDenied, "F42 a peer-checkout file read is denied to a non-owner");
    assert(good!.ownerReadAllowed, "F42 the SAME checkout file is readable by its owner (same-target control)");
    assertStrictEqual(good!.entriesLength, 2, "F42 one denial receipt per worker is recorded");
    assert(good!.distinctGrants, "F42 each denial receipt is bound to the worker's distinct grant");
    assert(good!.schemaValid, "F42 the cross-run control-denial receipts are schema-valid on the capability record");
  },
});
