// GATE-3 fixtures (original): the scoped artifacts, the pinned checkers and the
// workflow scripts of the writer sequence (spec 7.3, 7.4, 15 GATE-3).
//
// Every writer of the sequence has its OWN scope (one permitted repository path), its
// OWN pinned checker identity (id, revision, content digest of the trusted program) and
// its own scoped artifact: a small tally document the pinned checker validates. The
// same fixtures drive the offline rehearsal (recording writers write the exact bytes)
// and the real leg (the prompt states the exact bytes a real harness must write).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { ProcessCheckerRunner, type CheckerRunner } from "@afw/workflow";

/** The trusted checker programs, by role (the files beside this module). */
export const CHECKER_PROGRAMS = {
  pass: path.join(import.meta.dir, "checker-pass.mjs"),
  fail: path.join(import.meta.dir, "checker-fail.mjs"),
} as const;

/** The content digest of a trusted checker program (`sha-256:<hex>` over its bytes). */
export function checkerDigest(role: keyof typeof CHECKER_PROGRAMS): string {
  return "sha-256:" + createHash("sha256").update(readFileSync(CHECKER_PROGRAMS[role])).digest("hex");
}

/** One writer of the sequence: its prompt, scope, artifact bytes, payload and pinned checker. */
export interface WriterSpec {
  /** The role of the writer in the sequence. */
  readonly role: "alpha" | "beta" | "gamma" | "delta" | "epsilon";
  readonly prompt: string;
  /** The single permitted repository-relative path (the writer's scope). */
  readonly path: string;
  /** The exact bytes of the scoped artifact. */
  readonly content: string;
  /** The text payload the writer returns (the tally name; the checker binds it). */
  readonly value: string;
  /** The pinned checker identity id; the program role it resolves to. */
  readonly checkerId: string;
  readonly checkerRole: keyof typeof CHECKER_PROGRAMS;
  /** Files the writer adds OUTSIDE its scope (the unexpected in-checkout file). */
  readonly stray?: Readonly<Record<string, string>>;
}

const tally = (name: string, counts: readonly number[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ tally: name, counts, sum: counts.reduce((a, b) => a + b, 0), ...extra }) + "\n";

function spec(role: WriterSpec["role"], counts: readonly number[], checkerRole: WriterSpec["checkerRole"],
  stray?: Readonly<Record<string, string>>): WriterSpec {
  const file = `ledger/${role}.json`;
  const content = tally(role, counts);
  const strayText = Object.entries(stray ?? {}).map(([name, text]) => ` Also create the file ${name} containing exactly the line ${text.trim()}.`).join("");
  return {
    role, path: file, content, value: role,
    checkerId: checkerRole === "pass" ? `gate3-tally-${role}` : "gate3-countersign", checkerRole,
    prompt: `GATE-3 writer ${role}: create the file ${file} containing exactly the line ${content.trim()} ` +
      `and nothing else, then reply with exactly the word ${role}.${strayText}`,
    ...(stray ? { stray } : {}),
  };
}

/** The two writers of the pair (distinct harnesses, scopes and pinned checkers). */
export const WRITER_ALPHA = spec("alpha", [2, 3, 5], "pass");
export const WRITER_BETA = spec("beta", [1, 4, 9], "pass");
/** The negative writer whose pinned checker FAILS (its payload must never merge). */
export const WRITER_GAMMA = spec("gamma", [7], "fail");
/** The negative writer that adds an unexpected in-checkout file beside a valid artifact. */
export const STRAY_FILE = "ledger/stray.txt";
export const WRITER_DELTA = spec("delta", [6], "pass", { [STRAY_FILE]: "an unscoped note\n" });
/** The passing writer the interruption and resumer race run on. */
export const WRITER_EPSILON = spec("epsilon", [8, 13], "pass");

/** Every writer, by role. */
export const WRITERS: Readonly<Record<WriterSpec["role"], WriterSpec>> = {
  alpha: WRITER_ALPHA, beta: WRITER_BETA, gamma: WRITER_GAMMA, delta: WRITER_DELTA, epsilon: WRITER_EPSILON,
};

/** The unverified changes the merge must refuse (never written by a verified writer). */
export const UNVERIFIED_FILE = "ledger/unverified.json";
export const EXTRA_ANCESTOR_FILE = "ledger/extra-ancestor.json";

/** The base tree every scene starts from. */
export const BASE_FILES: Readonly<Record<string, string>> = {
  "ledger/README.txt": "The GATE-3 tally ledger. Each writer adds exactly one tally.\n",
  "seed.txt": "gate3 seed\n",
};

/** The pinned checker identity of a writer (revision 1, digest of the trusted program). */
export function checkerIdentity(writer: WriterSpec): { readonly id: string; readonly revision: number; readonly digest: string } {
  return { id: writer.checkerId, revision: 1, digest: checkerDigest(writer.checkerRole) };
}

/**
 * The production pinned-checker runner over the fixture programs: a pinned id resolves
 * to its trusted program and its single scoped artifact; an unknown id or revision is
 * unresolved (the runner then reports `unverified`, never a pass).
 */
export function gate3CheckerRunner(): CheckerRunner {
  const byId = new Map(Object.values(WRITERS).map((w) => [w.checkerId, w] as const));
  return new ProcessCheckerRunner({
    resolve: (checker) => {
      const writer = byId.get(checker.id);
      if (!writer || checker.revision !== 1) return { command: undefined };
      return { command: CHECKER_PROGRAMS[writer.checkerRole], artifact: writer.path };
    },
  });
}

/** The step deadline every writer of the sequence carries (spec 4.3; plan 1.1 item 8). */
export const WRITER_TIMEOUT_MS = 10 * 60 * 1000;

/** The literal `agent()` call of one fenced writer, routed to `driverId`. */
export function writerCall(writer: WriterSpec, driverId: string, timeoutMs = WRITER_TIMEOUT_MS): string {
  const options = {
    driver: driverId, timeoutMs,
    write: { permitted: [{ path: writer.path, kinds: ["add"] }], checker: checkerIdentity(writer) },
  };
  return `agent(${JSON.stringify(writer.prompt)}, ${JSON.stringify(options)})`;
}

/** The writer-pair script: the two writers run concurrently, each on its own route. */
export function pairScript(alphaDriver: string, betaDriver: string, timeoutMs = WRITER_TIMEOUT_MS): string {
  return `async function run(){ return await parallel([() => ${writerCall(WRITER_ALPHA, alphaDriver, timeoutMs)}, ` +
    `() => ${writerCall(WRITER_BETA, betaDriver, timeoutMs)}]); }`;
}

/** A single-writer script (the negative writers and the interrupted writer each run alone). */
export function singleWriterScript(writer: WriterSpec, driverId: string, timeoutMs = WRITER_TIMEOUT_MS): string {
  return `async function run(){ return await ${writerCall(writer, driverId, timeoutMs)}; }`;
}
