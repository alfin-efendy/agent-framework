#!/usr/bin/env node
// Deterministic checker for sample/line-count. Follows the one fixed CLI
// contract: `node <script> --input <json> --artifact <path>`. It recounts the
// artifact's lines and compares to the reported `lines`, printing a receipt
// `{ outcome, evidenceLevel, revision, digest }` and exiting non-zero on a
// mismatch. `--self-test` runs a known-good and a known-bad case.
//
// A model's completion claim is never evidence; only this receipt is.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REVISION = 1;

function countLines(text) {
  if (text.length === 0) return 0;
  const matches = text.match(/\n/g);
  const newlines = matches ? matches.length : 0;
  return text.endsWith("\n") ? newlines : newlines + 1;
}

function digestOf(text) {
  return "sha256:" + createHash("sha256").update(text, "utf8").digest("hex");
}

function evaluate(inputJson, artifactPath) {
  const input = JSON.parse(inputJson);
  const text = readFileSync(artifactPath, "utf8");
  const actual = countLines(text);
  const reported = input && typeof input.lines === "number" ? input.lines : null;
  const ok = reported === actual;
  return {
    outcome: ok ? "pass" : "fail",
    evidenceLevel: ok ? "verified" : "failed",
    revision: REVISION,
    digest: digestOf(text),
    actual,
    reported,
  };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--input") out.input = argv[++i];
    else if (argv[i] === "--artifact") out.artifact = argv[++i];
    else if (argv[i] === "--self-test") out.selfTest = true;
  }
  return out;
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), "afw-linecount-"));
  try {
    const artifact = join(dir, "artifact.txt");
    writeFileSync(artifact, "a\nb\nc\n", "utf8");
    const good = evaluate(JSON.stringify({ lines: 3 }), artifact);
    const bad = evaluate(JSON.stringify({ lines: 99 }), artifact);
    if (good.outcome !== "pass") throw new Error("self-test: known-good did not pass");
    if (bad.outcome !== "fail") throw new Error("self-test: known-bad did not fail");
    process.stdout.write(
      JSON.stringify({ outcome: "pass", evidenceLevel: "verified", revision: REVISION, digest: good.digest }) + "\n",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.selfTest) {
    selfTest();
    return;
  }
  if (!args.input || !args.artifact) {
    process.stderr.write("usage: check.mjs --input <json> --artifact <path> | --self-test\n");
    process.exit(2);
  }
  const receipt = evaluate(args.input, args.artifact);
  process.stdout.write(JSON.stringify(receipt) + "\n");
  process.exit(receipt.outcome === "pass" ? 0 : 1);
}

main();
