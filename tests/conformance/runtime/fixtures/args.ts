// Subject 5.G — Args (spec section 5).
//
// F9 checks that admitted args reach the script VERBATIM on start AND resume with the
// SAME durable args identity; that credential-bearing input is refused with
// `credential-bearing-input` BEFORE run creation on BOTH the top-level and child
// creation routes (no run-open, hash or resumable request, and the seeded value never
// appears in a diagnostic); and that with admitted-safe args but a seeded secret in
// PRIOR worker evidence, only the safe projection reaches a downstream recording model.

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual, envelopeCode } from "./_assert.ts";
import { journalOf, makeFakeHarness, recordsOfKind } from "../_harness.ts";
import { HoldDriver, makeSupervisor, WRITE } from "../_support.ts";
import { SupervisorIpcServer, createInProcessServer } from "@afw/workflow";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as path from "node:path";

const ARGS = { n: 7, tags: ["a", "b"], nested: { k: "v" } };
const SECRET = "synthetic-credential-marker-not-a-real-value";
// The same seeded shape is submitted at BOTH the top-level and child-creation receivers,
// so the two refusals are compared on identical input (not different shapes).
const SEEDED_ARGS = { nested: { token: SECRET } };
/** The durable args identity exactly as the run-open records it: sha256 over the args JSON. */
function argsIdentityOf(args: unknown): string {
  return createHash("sha256").update(JSON.stringify(args ?? null), "utf8").digest("hex");
}

// --- The safe projection at every receiver, on delivery AND on replay ---------------
//
// Admitted-safe args, but a PRIOR worker returns evidence carrying the seeded secret.
// The run then delivers that evidence to a downstream recording model and to a
// recording REVIEWER on a distinct driver, logs it, and returns it to the host. Each
// receiver must observe EXACTLY the safe projection (`prior:[redacted]`) — the reviewer
// and downstream prompts on the wire, the host's authenticated result relay (value and
// log lines) and the progress cards streamed to the waiting host. The SAME run is then
// replayed through an authenticated revised-script resume: the cached worker evidence is
// delivered again to fresh reviewer and downstream calls and to the host, and every
// receiver again observes only the exact projection (zero occurrences of the seed).

const PROJECTED = "prior:[redacted]";
const RECEIVER_SCRIPT = (tag: string) =>
  "async function run(){ const a = await agent('w1'); log('evidence', a);" +
  ` const r = await agent('review${tag}:' + a, { driver: 'reviewer' });` +
  ` const d = await agent('deliver${tag}:' + a); return { evidence: a, review: r, delivered: d }; }`;

interface ReceiverEvidence {
  readonly startReviewer: string[];
  readonly startDownstream: string[];
  readonly startHostValue: unknown;
  readonly startHostLogs: unknown;
  readonly startCards: number;
  readonly replayStatus: string;
  readonly replayReviewer: string[];
  readonly replayDownstream: string[];
  readonly replayHostValue: unknown;
  readonly replayHostLogs: unknown;
  readonly workerDispatches: number;
  /** The prior worker dispatched once; the replay reuses its cached evidence. */
  readonly priorWorkerDispatches: number;
  readonly seedOccurrences: number;
}

async function receiverProjection(seedKnown: boolean): Promise<ReceiverEvidence> {
  const downstream: string[] = [];
  const reviewed: string[] = [];
  const worker = new FakeDriver({
    responses: { w1: { kind: "value", value: `prior:${SECRET}` } },
    defaultResponse: (req) => { downstream.push(req.prompt); return { kind: "value", value: "delivered" }; },
  });
  const reviewer = new FakeDriver({ defaultResponse: (req) => { reviewed.push(req.prompt); return { kind: "value", value: "reviewed" }; } });
  const { supervisor, workRoot } = makeSupervisor("f9-receivers", { fake: worker, reviewer }, seedKnown ? { credentialSeeds: [SECRET] } : {});
  const cards: unknown[] = [];
  const { runId, capabilityToken, completion } = await supervisor.createDetachedRun(
    { script: RECEIVER_SCRIPT(""), scriptId: "f9-receivers", args: ARGS, driverId: "fake" },
    WRITE,
    { ceiling: WRITE, deliver: async () => {} },
  );
  // The host's authenticated WAITING read over the control channel: the streamed progress
  // cards, then the final value and log relay.
  const server = new SupervisorIpcServer(supervisor, WRITE);
  const ipc = createInProcessServer({ authenticate: server.authenticator() });
  await server.listen(ipc);
  const host = ipc.openClient({ session: { currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 1_000_000 }) } });
  await host.connect();
  const reply = await host.request(
    { protocol: "afw-ipc/1", id: "host-wait", op: "result", params: { runId, wait: true } },
    { runCapability: capabilityToken },
    (note) => cards.push(note.card),
  );
  await host.close();
  await ipc.close();
  await completion;
  const start = (reply.ok ? reply.result : {}) as { value?: unknown; logs?: unknown };
  const startReviewer = [...reviewed];
  const startDownstream = [...downstream];
  // Replay of the SAME run with a revised script: the cached worker evidence is delivered
  // again to fresh reviewer and downstream calls.
  const replay = await supervisor.resume(runId, capabilityToken, WRITE, { revisedScript: RECEIVER_SCRIPT("-replay") });
  const replayRead = await supervisor.result(runId, capabilityToken, { readerGrant: WRITE });
  const everything = JSON.stringify([reviewed, downstream, start, replayRead, cards, replay.value]) +
    readFileSync(path.join(workRoot, "runs", runId, "journal.jsonl"), "utf8");
  return {
    startReviewer,
    startDownstream,
    startHostValue: start.value,
    startHostLogs: start.logs,
    startCards: cards.length,
    replayStatus: replay.status,
    replayReviewer: reviewed.slice(startReviewer.length),
    replayDownstream: downstream.slice(startDownstream.length),
    replayHostValue: replayRead.value,
    replayHostLogs: replayRead.logs,
    workerDispatches: [...downstream, ...reviewed].length,
    priorWorkerDispatches: recordsOfKind(journalOf(workRoot, runId), "dispatch").filter((d) => d.prompt === "w1").length,
    seedOccurrences: everything.split(SECRET).length - 1,
  };
}

function projectionHolds(e: ReceiverEvidence): boolean {
  const value = { evidence: PROJECTED, review: "reviewed", delivered: "delivered" };
  return JSON.stringify(e.startReviewer) === JSON.stringify([`review:${PROJECTED}`]) &&
    JSON.stringify(e.startDownstream) === JSON.stringify([`deliver:${PROJECTED}`]) &&
    JSON.stringify(e.startHostValue) === JSON.stringify(value) &&
    JSON.stringify(e.startHostLogs) === JSON.stringify([["evidence", PROJECTED]]) &&
    e.replayStatus === "completed" &&
    JSON.stringify(e.replayReviewer) === JSON.stringify([`review-replay:${PROJECTED}`]) &&
    JSON.stringify(e.replayDownstream) === JSON.stringify([`deliver-replay:${PROJECTED}`]) &&
    JSON.stringify(e.replayHostValue) === JSON.stringify(value) &&
    JSON.stringify(e.replayHostLogs) === JSON.stringify([["evidence", PROJECTED]]) &&
    e.priorWorkerDispatches === 1 && e.seedOccurrences === 0;
}


interface F9Evidence {
  readonly topLevelRefused: string | undefined;
  readonly startVerbatim: boolean;
  readonly resumeVerbatim: boolean;
  readonly argsIdentityStable: boolean;
  readonly childSafeVerbatim: boolean;
  readonly childSeededRefused: string | undefined;
  readonly noRunOpenOnRefusal: boolean;
  readonly diagClean: boolean;
  readonly receivers: ReceiverEvidence;
}

async function runF9(seedKnown: boolean): Promise<F9Evidence> {
  // Top-level credential-bearing args: refused before run creation (only when the
  // supervisor knows the seed; an unknown non-entropy marker is admitted — the control).
  const refusal = makeFakeHarness("f9-top", {}, seedKnown ? { credentialSeeds: [SECRET] } : {});
  let topLevelRefused: string | undefined;
  let diag = "";
  try {
    const r = await refusal.supervisor.run(
      { script: "async function run(a){ return a; }", scriptId: "f9-top", args: SEEDED_ARGS, driverId: "fake", callerGrant: WRITE },
      WRITE,
    );
    topLevelRefused = r.status === "failed" ? r.error : undefined;
  } catch (error) {
    topLevelRefused = envelopeCode(error);
    diag = error instanceof Error ? error.message : String(error);
  }
  const noRunOpenOnRefusal = !existsSync(path.join(refusal.workRoot, "runs", "run-0001", "journal.jsonl"));

  // Safe nested args: verbatim on start, verbatim on resume, SAME durable args identity.
  const safe = makeFakeHarness("f9-safe");
  const start = await safe.supervisor.run(
    { script: "async function run(a){ return a; }", scriptId: "f9-safe", args: ARGS, driverId: "fake", callerGrant: WRITE },
    WRITE,
  );
  const startOpen = recordsOfKind(journalOf(safe.workRoot, start.runId), "run-open")[0]!;
  const resumed = await safe.supervisor.resume(start.runId, start.capabilityToken, WRITE);
  const resumeOpen = recordsOfKind(journalOf(safe.workRoot, start.runId), "run-open")[0]!;
  // The replay identity is verified INDEPENDENTLY: the recorded run-open identity is the
  // actual digest of ARGS (not merely equal to itself), the recorded args are verbatim
  // ARGS, and BOTH the start and the resume delivered the verbatim args — so the resumed
  // run demonstrably reused the same admitted args (same durable identity), not a stale or
  // re-derived one.
  const expectedArgsIdentity = argsIdentityOf(ARGS);

  // Child-creation route: safe args verbatim; seeded child args refused credential-bearing-input.
  // A credential creates a child only while its parent EXECUTES (the active-parent rule),
  // so the parent holds a live dispatch while both children are requested.
  const parentHold = new HoldDriver("hold-parent");
  const childHarness = makeFakeHarness("f9-child", {}, { credentialSeeds: [SECRET], drivers: { fake: new FakeDriver(), "hold-parent": parentHold } });
  const parentRun = childHarness.supervisor.run(
    { script: "async function run(){ return await agent('hold'); }", scriptId: "f9-parent", args: null, driverId: "hold-parent", callerGrant: WRITE },
    WRITE,
  );
  await parentHold.whenDispatched();
  const parent = { runId: (await childHarness.supervisor.runRegistry().list()).map((entry) => entry.runId)
    .find((id) => childHarness.supervisor.activeOpIds(id).length > 0)! };
  const childCred = childHarness.supervisor.childCredentialOf(parent.runId)!;
  const childSafe = await childHarness.supervisor.createChildRun(childCred.token, { script: "async function run(a){ return a; }", scriptId: "f9-child-safe", args: ARGS, driverId: "fake" }, WRITE);
  const childCred2 = childHarness.supervisor.childCredentialOf(parent.runId)!;
  let childSeededRefused: string | undefined;
  try {
    await childHarness.supervisor.createChildRun(childCred2.token, { script: "async function run(a){ return a; }", scriptId: "f9-child-seeded", args: SEEDED_ARGS, driverId: "fake" }, WRITE);
  } catch (error) {
    childSeededRefused = envelopeCode(error);
  }
  parentHold.releaseWith(1);
  await parentRun;

  // The exact safe projection at every receiver, on delivery and on replay.
  const receivers = await receiverProjection(seedKnown);

  return {
    topLevelRefused,
    startVerbatim: JSON.stringify(start.value) === JSON.stringify(ARGS),
    resumeVerbatim: JSON.stringify(resumed.value) === JSON.stringify(ARGS),
    argsIdentityStable:
      startOpen.argsIdentity === expectedArgsIdentity &&
      resumeOpen.argsIdentity === expectedArgsIdentity &&
      JSON.stringify(startOpen.args) === JSON.stringify(ARGS) &&
      JSON.stringify(start.value) === JSON.stringify(ARGS) &&
      JSON.stringify(resumed.value) === JSON.stringify(ARGS),
    childSafeVerbatim: JSON.stringify(childSafe.value) === JSON.stringify(ARGS),
    childSeededRefused,
    noRunOpenOnRefusal,
    diagClean: !diag.includes(SECRET),
    receivers,
  };
}

export const f9: Fixture = defineFixture<F9Evidence>({
  id: "F9",
  subject: "5.G",
  title: "admitted args reach the script verbatim on start AND resume with a stable args identity; credential-bearing input is refused before run creation on the top-level AND child routes; a seeded secret in prior worker evidence reaches a downstream model only as the safe projection",
  guarantee: (e) => e.topLevelRefused === "credential-bearing-input" && e.startVerbatim && e.resumeVerbatim && e.argsIdentityStable &&
    projectionHolds(e.receivers),
  good: () => runF9(true),
  // Bad: without the seed registered, the non-entropy marker is admitted (not refused).
  bad: () => runF9(false),
  expected: async () => {
    const e = await runF9(true);
    assertStrictEqual(e.topLevelRefused, "credential-bearing-input", "F9 top-level credential-bearing args are refused before run creation");
    assert(e.noRunOpenOnRefusal, "F9 the refusal creates no run-open/hash");
    assert(e.diagClean, "F9 the refusal diagnostic excludes the seeded value");
    assert(e.startVerbatim, "F9 safe args reach the script verbatim on start");
    assert(e.resumeVerbatim, "F9 safe args reach the script verbatim on resume");
    assert(e.argsIdentityStable, "F9 the durable args identity is stable across start and resume");
    assert(e.childSafeVerbatim, "F9 safe args reach a child-created run verbatim");
    assertStrictEqual(e.childSeededRefused, "credential-bearing-input", "F9 seeded child args are refused on the child-creation route");
    const r = e.receivers;
    assertEqual(r.startReviewer, [`review:${PROJECTED}`], "F9 the recording reviewer receives exactly the safe projection on delivery");
    assertEqual(r.startDownstream, [`deliver:${PROJECTED}`], "F9 the recording downstream model receives exactly the safe projection on delivery");
    assertEqual(r.startHostValue, { evidence: PROJECTED, review: "reviewed", delivered: "delivered" }, "F9 the host's authenticated result relay carries exactly the safe projection");
    assertEqual(r.startHostLogs, [["evidence", PROJECTED]], "F9 the host's log relay carries exactly the safe projection");
    assert(r.startCards > 0, "F9 the waiting host received progress cards (each checked seed-free below)");
    assertStrictEqual(r.replayStatus, "completed", "F9 the authenticated revised-script replay of the same run completes");
    assertEqual(r.replayReviewer, [`review-replay:${PROJECTED}`], "F9 on replay the reviewer receives exactly the safe projection of the cached evidence");
    assertEqual(r.replayDownstream, [`deliver-replay:${PROJECTED}`], "F9 on replay the downstream model receives exactly the safe projection of the cached evidence");
    assertEqual(r.replayHostValue, { evidence: PROJECTED, review: "reviewed", delivered: "delivered" }, "F9 on replay the host's result relay carries exactly the safe projection");
    assertEqual(r.replayHostLogs, [["evidence", PROJECTED]], "F9 on replay the host's log relay carries exactly the safe projection");
    assertStrictEqual(r.priorWorkerDispatches, 1, "F9 the replay reuses the cached prior evidence (one prior-worker dispatch)");
    assertStrictEqual(r.seedOccurrences, 0, "F9 the seeded value appears nowhere: no prompt, relay, card, replay value or journal record");
  },
});
