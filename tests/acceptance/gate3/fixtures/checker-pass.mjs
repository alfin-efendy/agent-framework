// GATE-3 fixture checker: the PASSING pinned tally checker (original; spec 7.4).
//
// The trusted supervisor runs this program from trusted material against a read-only
// copy of the immutable candidate (`node --permission --allow-fs-read=<view>`), with
// the verified payload and the scoped artifact. It is self-contained (it is copied
// into a scratch directory before it runs), imports only Node built-ins and prints
// the checker contract report `{ outcome, evidenceLevel, revision, digest }`.
//
// The scoped artifact is a tally document `{ "tally": <name>, "counts": [<int>...],
// "sum": <int> }`. It passes when the tally names the writer's verified payload, every
// count is a non-negative integer and the sum is exact.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const REVISION = 1;

function argument(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const artifactPath = argument("--artifact");
const inputPath = argument("--input");
const bytes = readFileSync(artifactPath);
const digest = "sha-256:" + createHash("sha256").update(bytes).digest("hex");

const problems = [];
let tally;
try {
  tally = JSON.parse(bytes.toString("utf8"));
} catch {
  problems.push("the artifact is not JSON");
}
let payload;
try {
  payload = JSON.parse(readFileSync(inputPath, "utf8"));
} catch {
  problems.push("the payload is not JSON");
}
if (tally && typeof tally === "object") {
  if (typeof tally.tally !== "string" || tally.tally.length === 0) problems.push("the tally has no name");
  if (payload !== tally.tally) problems.push("the tally does not name the verified payload");
  if (!Array.isArray(tally.counts) || tally.counts.length === 0 ||
      !tally.counts.every((n) => Number.isInteger(n) && n >= 0)) problems.push("the counts are not non-negative integers");
  else if (tally.sum !== tally.counts.reduce((a, b) => a + b, 0)) problems.push("the sum is not exact");
}

const outcome = problems.length === 0 ? "pass" : "fail";
process.stdout.write(JSON.stringify({ outcome, evidenceLevel: "verified", revision: REVISION, digest, checker: "gate3-tally", problems }));
process.exitCode = outcome === "pass" ? 0 : 1;
