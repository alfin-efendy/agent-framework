// The proof/line-count deterministic checker.
//
// One fixed CLI contract (shared across every afw checker):
//   node check.mjs --input <json> --artifact <path>
// It reads the recorded result `{ "lines": <integer> }` from <json>, recomputes
// the line count from the artifact at <path>, validates the recorded result
// against the declared output contract, compares the counts, prints a one-line
// receipt `{ outcome, evidenceLevel, revision, digest }` to stdout, and exits
// non-zero on any mismatch or error. A model's claimed count is never accepted;
// only the recomputed count is evidence.
//
// Even when the recorded result cannot be parsed or violates the output
// contract, a single FAILED receipt carrying the artifact digest is emitted on
// stdout (with a diagnostic on stderr and a non-zero exit), so a malformed claim
// still produces a receipt rather than a bare error.
//
// `--self-test` generates a known-good and a known-bad fixture under the external
// work root, runs the comparison on each, and exits zero only when the good
// fixture verifies and the bad fixture fails. No fixture is committed; each is
// created at run time and removed.

import { readFileSync, mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

/** The playbook revision this checker is bound to (matches playbook.afw.yaml). */
const REVISION = 1;

// The declared output contract, mirroring `output` in playbook.afw.yaml. The
// recorded result is validated against it in full before any count can be
// trusted; the conformance test asserts this stays in step with the manifest.
const OUTPUT_CONTRACT = {
  type: "object",
  additionalProperties: false,
  required: ["lines"],
  properties: {
    lines: { type: "integer", minimum: 0 },
  },
};

/**
 * Count the lines in `text`. A line is a run terminated by a line feed (`\n`); a
 * final line without a trailing line feed still counts. A carriage return (`\r`)
 * is ignored wherever it appears -- before a line feed (so a CRLF file counts the
 * same as its LF form) and standing alone (so a lone `\r` starts no new line) --
 * which keeps the count identical on Windows and Linux. An empty string is 0.
 */
export function countLines(text) {
  if (text.length === 0) return 0;
  const newlines = (text.match(/\n/g) || []).length;
  return text.endsWith("\n") ? newlines : newlines + 1;
}

/** `sha-256:<hex>` over the given bytes. */
export function digestOf(bytes) {
  return "sha-256:" + createHash("sha256").update(bytes).digest("hex");
}

/**
 * Validate `value` against the small JSON-Schema subset the output contract uses
 * (object/integer types, `required`, `additionalProperties: false`, `minimum`).
 * Returns an array of human-readable errors; empty when the value conforms.
 */
export function validateAgainstContract(value, schema = OUTPUT_CONTRACT, path = "") {
  const errors = [];
  const label = path || "result";
  if (schema.type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      errors.push(`${label} must be an object`);
      return errors;
    }
    const props = schema.properties || {};
    for (const key of schema.required || []) {
      if (!(key in value)) errors.push(`${path}${key} is required`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) errors.push(`${path}${key} is not an allowed property`);
      }
    }
    for (const [key, sub] of Object.entries(props)) {
      if (key in value) errors.push(...validateAgainstContract(value[key], sub, `${path}${key}.`));
    }
  } else if (schema.type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      errors.push(`${label} must be an integer`);
    } else if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${label} must be >= ${schema.minimum}`);
    }
  } else if (schema.type === "number") {
    if (typeof value !== "number") errors.push(`${label} must be a number`);
  } else if (schema.type === "string") {
    if (typeof value !== "string") errors.push(`${label} must be a string`);
  }
  return errors;
}

/**
 * Recompute the line count from the artifact and check the recorded result. The
 * artifact is read and digested first, so a receipt can always carry the digest
 * even when the recorded result is malformed or violates the output contract.
 * Returns `{ pass, receipt, detail }`; `receipt` follows the shared
 * checker-receipt shape.
 */
export function check({ inputPath, artifactPath }) {
  const bytes = readFileSync(artifactPath);
  const digest = digestOf(bytes);
  const actual = countLines(bytes.toString("utf8"));

  let recorded;
  let parseError;
  try {
    recorded = JSON.parse(readFileSync(inputPath, "utf8"));
  } catch (err) {
    parseError = err instanceof Error ? err.message : String(err);
  }

  const contractErrors = parseError === undefined ? validateAgainstContract(recorded) : [];
  const claimed = parseError === undefined && recorded != null ? recorded.lines : undefined;
  const pass =
    parseError === undefined &&
    contractErrors.length === 0 &&
    Number.isInteger(claimed) &&
    claimed === actual;

  const receipt = {
    outcome: pass ? "pass" : "fail",
    evidenceLevel: pass ? "verified" : "failed",
    revision: REVISION,
    digest,
  };
  return { pass, receipt, detail: { claimed, actual, parseError, contractErrors } };
}

/** Parse `--input`, `--artifact` and `--self-test` from argv. */
function parseArgs(argv) {
  const args = { selfTest: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--self-test") args.selfTest = true;
    else if (flag === "--input") args.inputPath = argv[(i += 1)];
    else if (flag === "--artifact") args.artifactPath = argv[(i += 1)];
  }
  return args;
}

/**
 * A writable scratch base under the validated external work root. The work root
 * is REQUIRED: there is no OS-temp fallback, so generated self-test state never
 * lands on the system drive (AGENTS.md). Throws when it is unset or unusable.
 */
function scratchBase() {
  const root = process.env.AFW_WORK_ROOT;
  if (!root || root.length === 0) {
    throw new Error(
      "AFW_WORK_ROOT is required for the checker self-test scratch space, but it is not set.",
    );
  }
  if (!isAbsolute(root)) {
    throw new Error(`AFW_WORK_ROOT must be an absolute path, but got: ${root}`);
  }
  const base = join(root, "tmp", "afw-line-count");
  mkdirSync(base, { recursive: true });
  return base;
}

/**
 * Generate a known-good and a known-bad fixture, run the comparison on each, and
 * return whether the good one verifies and the bad one fails.
 */
export function selfTest() {
  const dir = mkdtempSync(join(scratchBase(), "afw-line-count-"));
  try {
    const artifact = join(dir, "artifact.txt");
    // Three lines, the last without a trailing newline.
    writeFileSync(artifact, "alpha\nbeta\ngamma", "utf8");

    const goodInput = join(dir, "good.json");
    writeFileSync(goodInput, JSON.stringify({ lines: 3 }), "utf8");
    const good = check({ inputPath: goodInput, artifactPath: artifact });

    const badInput = join(dir, "bad.json");
    writeFileSync(badInput, JSON.stringify({ lines: 99 }), "utf8");
    const bad = check({ inputPath: badInput, artifactPath: artifact });

    // A standalone carriage return starts no new line: "alpha\rbeta" is one line.
    const crArtifact = join(dir, "cr.txt");
    writeFileSync(crArtifact, "alpha\rbeta", "utf8");
    const crInput = join(dir, "cr.json");
    writeFileSync(crInput, JSON.stringify({ lines: 1 }), "utf8");
    const cr = check({ inputPath: crInput, artifactPath: crArtifact });

    const ok = good.pass === true && bad.pass === false && cr.pass === true;
    return {
      ok,
      good: good.receipt,
      bad: bad.receipt,
      cr: cr.receipt,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fail(message) {
  process.stderr.write(`proof/line-count checker: ${message}\n`);
  process.exit(2);
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.selfTest) {
    let result;
    try {
      result = selfTest();
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
      return;
    }
    process.stdout.write(JSON.stringify(result) + "\n");
    process.exit(result.ok ? 0 : 1);
  }

  if (!args.inputPath) fail("missing --input <json>");
  if (!args.artifactPath) fail("missing --artifact <path>");

  let result;
  try {
    result = check({ inputPath: args.inputPath, artifactPath: args.artifactPath });
  } catch (err) {
    // The artifact itself could not be read/digested: no receipt is possible.
    fail(err instanceof Error ? err.message : String(err));
    return;
  }

  // A malformed or contract-violating recorded result still yields one FAILED
  // receipt (with the artifact digest) on stdout; the diagnostic goes to stderr
  // and the exit status is non-zero.
  if (result.detail.parseError !== undefined) {
    process.stderr.write(
      `proof/line-count checker: recorded result is not valid JSON: ${result.detail.parseError}\n`,
    );
  } else if (result.detail.contractErrors.length > 0) {
    process.stderr.write(
      `proof/line-count checker: recorded result violates the output contract: ${result.detail.contractErrors.join("; ")}\n`,
    );
  }

  process.stdout.write(JSON.stringify(result.receipt) + "\n");
  process.exit(result.pass ? 0 : 1);
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
