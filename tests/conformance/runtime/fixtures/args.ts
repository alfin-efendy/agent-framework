// Subject 5.G — Args (spec section 5).
//
// F9 checks that admitted args reach the script VERBATIM on start AND resume with the
// SAME durable args identity; that credential-bearing input is refused with
// `credential-bearing-input` BEFORE run creation on BOTH the top-level and child
// creation routes (no run-open, hash or resumable request, and the seeded value never
// appears in a diagnostic); and that with admitted-safe args but a seeded secret in
// PRIOR worker evidence, only the safe projection reaches a downstream recording model.

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertStrictEqual, envelopeCode } from "./_assert.ts";
import { journalOf, makeFakeHarness, recordsOfKind } from "../_harness.ts";
import { makeSupervisor, WRITE } from "../_support.ts";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import { existsSync } from "node:fs";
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

interface F9Evidence {
  readonly topLevelRefused: string | undefined;
  readonly startVerbatim: boolean;
  readonly resumeVerbatim: boolean;
  readonly argsIdentityStable: boolean;
  readonly childSafeVerbatim: boolean;
  readonly childSeededRefused: string | undefined;
  readonly noRunOpenOnRefusal: boolean;
  readonly diagClean: boolean;
  readonly downstreamClean: boolean;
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
  const childHarness = makeFakeHarness("f9-child", {}, { credentialSeeds: [SECRET] });
  const parent = await childHarness.supervisor.run(
    { script: "async function run(){ return 1; }", scriptId: "f9-parent", args: null, driverId: "fake", callerGrant: WRITE },
    WRITE,
  );
  const childCred = childHarness.supervisor.childCredentialOf(parent.runId)!;
  const childSafe = await childHarness.supervisor.createChildRun(childCred.token, { script: "async function run(a){ return a; }", scriptId: "f9-child-safe", args: ARGS, driverId: "fake" }, WRITE);
  const childCred2 = childHarness.supervisor.childCredentialOf(parent.runId)!;
  let childSeededRefused: string | undefined;
  try {
    await childHarness.supervisor.createChildRun(childCred2.token, { script: "async function run(a){ return a; }", scriptId: "f9-child-seeded", args: SEEDED_ARGS, driverId: "fake" }, WRITE);
  } catch (error) {
    childSeededRefused = envelopeCode(error);
  }

  // Downstream delivery: a prior worker returns evidence containing the seeded secret;
  // the next (recording) model receives only the safe projection (the secret scrubbed).
  const seen: string[] = [];
  const driver = new FakeDriver({
    responses: { w1: { kind: "value", value: `prior:${SECRET}` } },
    defaultResponse: (req) => { seen.push(req.prompt); return { kind: "value", value: "ok" }; },
  });
  const { supervisor: downstream } = makeSupervisor("f9-downstream", { fake: driver }, { credentialSeeds: [SECRET] });
  await downstream.run(
    { script: "async function run(){ const a = await agent('w1'); return await agent('deliver:'+a); }", scriptId: "f9-downstream", args: null, driverId: "fake", callerGrant: WRITE },
    WRITE,
  );
  const downstreamPrompt = seen.find((p) => p.startsWith("deliver:")) ?? "";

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
    downstreamClean: downstreamPrompt.length > 0 && !downstreamPrompt.includes(SECRET),
  };
}

export const f9: Fixture = defineFixture<F9Evidence>({
  id: "F9",
  subject: "5.G",
  title: "admitted args reach the script verbatim on start AND resume with a stable args identity; credential-bearing input is refused before run creation on the top-level AND child routes; a seeded secret in prior worker evidence reaches a downstream model only as the safe projection",
  guarantee: (e) => e.topLevelRefused === "credential-bearing-input" && e.startVerbatim && e.resumeVerbatim && e.argsIdentityStable,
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
    assert(e.downstreamClean, "F9 a seeded secret in prior worker evidence reaches a downstream model only as the safe (scrubbed) projection");
  },
});
