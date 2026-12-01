// Subject 5.G — Args (spec section 5).
//
// F9 checks that admitted args reach the script VERBATIM and are recorded in the
// run-open record, and that credential-bearing input is refused with
// `credential-bearing-input` BEFORE run creation (no run-open, hash, model payload
// or resumable request), both top-level and nested as child args.

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertExcludes, envelopeCode } from "./_assert.ts";
import { makeFakeHarness, recordsOfKind, runFake, type Ref } from "../_harness.ts";
import { WRITE } from "../_support.ts";
import { existsSync } from "node:fs";
import * as path from "node:path";

const ARGS = { n: 7, tags: ["a", "b"], nested: { k: "v" } };

export const f9: Fixture = defineFixture<Ref>({
  id: "F9",
  subject: "5.G",
  title: "admitted args reach the script verbatim and are recorded in run-open; credential-bearing input is refused before run creation",
  guarantee: (r) =>
    JSON.stringify(r.result.value) === JSON.stringify(ARGS) &&
    JSON.stringify(recordsOfKind(r.records, "run-open")[0]!.args) === JSON.stringify(ARGS),
  good: () => runFake("f9-good", "async function run(a){ return a; }", {}, ARGS),
  // Bad: the script returns something other than the verbatim args.
  bad: () => runFake("f9-bad", "async function run(a){ return { different: true }; }", {}, ARGS),
  expected: async ([good]) => {
    assertEqual(good!.result.value, ARGS, "F9 safe args reach the script verbatim");
    assertEqual(recordsOfKind(good!.records, "run-open")[0]!.args, ARGS, "F9 run-open records the admitted args");

    // A seeded synthetic credential in the args is refused BEFORE run creation.
    const secret = "synthetic-credential-marker-not-a-real-value";
    for (const [label, payload] of [
      ["top-level", secret],
      ["nested child args", { child: { token: secret } }],
    ] as const) {
      const harness = makeFakeHarness(`f9-cred-${label.replace(/\s+/g, "-")}`, {}, { credentialSeeds: [secret] });
      let code: string | undefined;
      let message = "";
      try {
        await harness.supervisor.run(
          { script: "async function run(a){ return a; }", scriptId: "f9-cred", args: payload, driverId: "fake", callerGrant: WRITE },
          WRITE,
        );
      } catch (error) {
        code = envelopeCode(error);
        message = error instanceof Error ? error.message : String(error);
      }
      assertEqual(code, "credential-bearing-input", `F9 ${label} credential input is refused`);
      // The refusal creates no run-open (the run directory is never populated) ...
      assert(!existsSync(path.join(harness.workRoot, "runs", "run-0001", "journal.jsonl")), `F9 ${label} refusal writes no run-open`);
      // ... and the seeded value never appears in the diagnostic.
      assertExcludes(message, secret, `F9 ${label} refusal diagnostic excludes the seeded value`);
    }
  },
});
