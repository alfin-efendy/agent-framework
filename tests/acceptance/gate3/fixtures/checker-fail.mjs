// GATE-3 fixture checker: the FAILING pinned countersign checker (original; spec 7.4).
//
// Same runner contract as `checker-pass.mjs`. It applies the tally rules AND requires
// a countersignature (`"countersigned": true`) that only a trusted review step may
// attach to a tally. A writer can never produce one, so a writer pinned to this
// checker always leaves a failed candidate: the assigned ref stays at its base, no
// receipt is issued and the candidate is never merge-eligible (spec 7.4, GATE-3
// negative writers).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const REVISION = 1;

function argument(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const bytes = readFileSync(argument("--artifact"));
const digest = "sha-256:" + createHash("sha256").update(bytes).digest("hex");

const problems = [];
let tally;
try {
  tally = JSON.parse(bytes.toString("utf8"));
} catch {
  problems.push("the artifact is not JSON");
}
if (tally && typeof tally === "object") {
  if (!Array.isArray(tally.counts) || tally.sum !== tally.counts.reduce((a, b) => a + b, 0)) problems.push("the sum is not exact");
  if (tally.countersigned !== true) problems.push("the tally carries no trusted countersignature");
}

const outcome = problems.length === 0 ? "pass" : "fail";
process.stdout.write(JSON.stringify({ outcome, evidenceLevel: "verified", revision: REVISION, digest, checker: "gate3-countersign", problems }));
process.exitCode = outcome === "pass" ? 0 : 1;
