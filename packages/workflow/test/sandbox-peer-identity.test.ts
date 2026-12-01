// The cross-model `peer` option is journaled and part of the call's input identity
// (spec sections 6.1 and 11; plan phase-1-wave-6-7 section 4, W6-XMV deliverable 1).
//
// The sandbox admits a well-formed `peer` label verbatim into the call's options; the
// supervisor journals those options on the dispatch record and hashes them into the
// input identity. So two runs that differ ONLY in the declared peer (both admitted,
// both resolving to the same peer family) produce dispatch records with different
// input digests, and each record names its own peer.
// Supervisor-composed: it exercises the `SupervisorOptions.modelFamilyResolver` option (landed with W6-WIRE).

import { expect, test } from "bun:test";
import { join } from "node:path";
import { Journal } from "../src/journal/journal.ts";
import { createModelFamilyResolver } from "../src/routing/index.ts";
import { makeHarness, readOnlyGrant } from "./helpers.ts";

const resolver = createModelFamilyResolver({
  models: { "model-a-1": "anthropic", "model-o-1": "openai", "model-o-2": "openai" },
  profiles: { producer: { model: "model-a-1" }, "reviewer-one": { model: "model-o-1" }, "reviewer-two": { model: "model-o-2" } },
});

async function dispatchRecordFor(peer: string) {
  const { supervisor, workRoot } = makeHarness(`peer-identity-${peer}`, {
    defaultResponse: (req) => ({ kind: "value", value: { result: "r" }, observedModel: req.model }),
  }, { modelFamilyResolver: resolver });
  const result = await supervisor.run({
    script: `async function run(){ return await agent('produce', { profile: 'producer', peer: '${peer}', schema: { type: 'object' } }); }`,
    scriptId: "peer-identity", args: null, driverId: "fake", callerGrant: readOnlyGrant(),
    profiles: { producer: { model: "model-a-1" } },
  }, readOnlyGrant());
  expect(result.status).toBe("completed");
  const records = new Journal(join(workRoot, "runs", result.runId, "journal.jsonl")).readAll();
  const dispatches = records.filter((record) => record.kind === "dispatch") as unknown as { options: Record<string, unknown>; inputDigest: string; model: string }[];
  expect(dispatches).toHaveLength(1);
  return dispatches[0]!;
}

test("the admitted peer label is journaled on the dispatch record and changes the input identity", async () => {
  const one = await dispatchRecordFor("reviewer-one");
  const two = await dispatchRecordFor("reviewer-two");
  expect([one.options["peer"], two.options["peer"]]).toEqual(["reviewer-one", "reviewer-two"]);
  expect([one.model, two.model]).toEqual(["model-a-1", "model-a-1"]);
  expect(typeof one.inputDigest).toBe("string");
  expect(one.inputDigest).not.toBe(two.inputDigest);
});
