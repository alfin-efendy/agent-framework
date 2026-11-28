// The recorder for the committed replay journals (spec sections 9.5, 12; plan
// T10). It runs the committed `@afw/workflow` supervisor to the exact fault points
// the replay cases need and captures the resulting append-only journal, so the
// fixtures under `tests/replay/journals/` are genuine recordings — not hand-authored
// artifacts. Several inherently per-run values are replaced with stable placeholders
// so the committed files are portable and byte-deterministic:
//
//   - the machine-specific worktree path     -> `__AFW_WORKTREE__`
//   - the random run-capability digest        -> `__AFW_RUN_CAPABILITY_DIGEST__`
//   - the real (non-deterministic) effect     -> `__AFW_EFFECT_COMMIT__`,
//     commit SHA, derived backend handle and     `__AFW_BACKEND_HANDLE__`,
//     derived checker digest                     `__AFW_CHECKER_DIGEST__`
//
// None of these is read on replay: strict-prefix replay keys cache hits on the
// recorded worktree *base commit* (a fixed constant here), the driver id/version
// and the resolved execution inputs — never the worktree path or the effect SHA —
// and resume authenticates against a capability minted fresh at test time, never
// the digest stored in the journal. The reconcile reads the receipt's (sanitized)
// commit/branch/handle only to record them, never to re-verify against Git. So the
// placeholders leave replay behaviour unchanged while keeping the committed tree
// free of machine paths, one-time digests and non-deterministic SHAs.
//
// The crash-after-effect cases are NOT hand-waved: an offline worker (the fake
// driver's effecting response) initialises a real, temporary Git repository in the
// bound worktree and commits an OBSERVABLE change there, and the recorder verifies
// that real commit and — for the after-receipt fault — that the supervisor's
// durable, operation-bound receipt points at it. Nothing here is a model and
// nothing reaches the network.
//
// `record-journals.ts` is BOTH the generator (run it to (re)write the fixtures) and
// the oracle the replay self-test re-runs to prove each committed fixture still
// equals a fresh recording from the current runtime. Run as:
//   bun tests/replay/record-journals.ts            (writes the fixtures)

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  FakeDriver,
  RecordingGitRunner,
  Supervisor,
  Journal,
  workspaceWriteGrant,
  type FakeResponse,
} from "@afw/workflow";
import type { JournalRecord } from "@afw/schemas";
import { resolveWorkRoot } from "../../scripts/env-bootstrap.ts";

/** The stable worktree-path placeholder (no machine-specific path is committed). */
export const SANITIZED_WORKTREE = "__AFW_WORKTREE__";
/** The stable run-capability-digest placeholder (no one-time digest is committed). */
export const SANITIZED_DIGEST = "__AFW_RUN_CAPABILITY_DIGEST__";
/** The stable effect-commit placeholder (no non-deterministic SHA is committed). */
export const SANITIZED_COMMIT = "__AFW_EFFECT_COMMIT__";
/** The stable backend-handle placeholder (derived from the SHA, so non-deterministic). */
export const SANITIZED_BACKEND = "__AFW_BACKEND_HANDLE__";
/** The stable checker-digest placeholder (derived from the SHA, so non-deterministic). */
export const SANITIZED_CHECKER_DIGEST = "__AFW_CHECKER_DIGEST__";
/** The fixed worktree base commit recorded in every fixture (deterministic). */
export const FIXED_HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
/** The fixed run id every fixture is recorded under. */
export const FIXED_RUNID = "run-0001";

/** The two-step sequential workflow the zero-repeat case records. */
export const TWO_STEP =
  "async function run(){ const a = await agent('one'); const b = await agent('two'); return [a,b]; }";

/** The writer→reader workflow the changed-writer case records (writer FIRST). */
export const WRITER_READER_RECORDED =
  "async function run(){ const w = await agent('writer-v1'); const r = await agent('reader'); return [w,r]; }";
/** The same workflow with ONLY the writer changed; the reader is byte-identical. */
export const WRITER_READER_CHANGED =
  "async function run(){ const w = await agent('writer-v2'); const r = await agent('reader'); return [w,r]; }";

/** The two-step effecting workflow the crash cases record: a plain call then an effect. */
export const EFFECT_SCRIPT =
  "async function run(){ const a = await agent('first'); const b = await agent('effect'); return [a,b]; }";

/** The branch the offline worker renames its effect commit onto (deterministic). */
const EFFECT_BRANCH = "afw-effect";
/** The observable file the offline worker commits. */
const OBSERVABLE_FILE = "effect.txt";
/** The observable file's committed content. */
const OBSERVABLE_CONTENT = "the observable change committed by the offline worker\n";
/** A fixed commit date so re-recording is stable within a machine (SHA is sanitized anyway). */
const FIXED_GIT_DATE = "2024-01-02T03:04:05 +0000";

/** The directory the committed journal fixtures live under. */
export function journalsRoot(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "journals");
}

/** A throwaway work root under the suite area (resolved through the validated bootstrap). */
function freshRecordingRoot(label: string): string {
  const base = path.join(resolveWorkRoot().workRoot, "suites", "replay-record");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, `${label}-`));
}

/** Run one git command synchronously (hermetic env) and return trimmed stdout, throwing on failure. */
function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: FIXED_GIT_DATE,
      GIT_COMMITTER_DATE: FIXED_GIT_DATE,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (code ${result.status ?? "signal"}): ${result.stderr || result.stdout || ""}`,
    );
  }
  return (result.stdout ?? "").trim();
}

/**
 * The offline worker: initialise a real, temporary Git repository in the bound
 * worktree and commit an OBSERVABLE change there, returning the real commit SHA and
 * a deterministic branch name. This is a genuine commit, not a literal.
 */
function commitObservableEffect(worktreePath: string): { commit: string; branch: string } {
  git(["init", "-q"], worktreePath);
  git(["config", "user.email", "worker@afw.local"], worktreePath);
  git(["config", "user.name", "AFW Worker"], worktreePath);
  git(["config", "commit.gpgsign", "false"], worktreePath);
  git(["config", "core.autocrlf", "false"], worktreePath);
  writeFileSync(path.join(worktreePath, OBSERVABLE_FILE), OBSERVABLE_CONTENT);
  git(["add", OBSERVABLE_FILE], worktreePath);
  git(["commit", "-q", "-m", "worker: commit the observable effect"], worktreePath);
  // Rename the branch to a deterministic name regardless of the default (the SHA is
  // independent of the branch name).
  git(["branch", "-M", EFFECT_BRANCH], worktreePath);
  return { commit: git(["rev-parse", "HEAD"], worktreePath), branch: EFFECT_BRANCH };
}

/** Verify a real commit exists in the worktree and carries the observable change. */
function effectIsObservable(worktreePath: string, commit: string): boolean {
  const objectType = git(["cat-file", "-t", commit], worktreePath);
  const committedContent = git(["show", `${commit}:${OBSERVABLE_FILE}`], worktreePath);
  return objectType === "commit" && committedContent.trim() === OBSERVABLE_CONTENT.trim();
}

/** The durable operation-bound receipt shape the supervisor persists on disk. */
interface RawOpReceipt {
  readonly opId: string;
  readonly callIdentity: string;
  readonly branch: string;
  readonly commit: string;
  readonly checkerReceipt: { outcome: string; evidenceLevel: string; revision: number; digest: string };
  readonly backendHandle: string;
  readonly value: unknown;
}

/** Replace the per-run worktree path and capability digest with their placeholders. */
function sanitize(records: JournalRecord[]): JournalRecord[] {
  return records.map((r) => {
    if (r.kind === "run-open") {
      return { ...r, runCapabilityDigest: SANITIZED_DIGEST } as JournalRecord;
    }
    if (r.kind === "dispatch") {
      return { ...r, worktree: { ...r.worktree, path: SANITIZED_WORKTREE } } as JournalRecord;
    }
    return r;
  });
}

/** Replace the non-deterministic effect SHA, backend handle and checker digest with placeholders. */
function sanitizeReceipt(receipt: RawOpReceipt): RawOpReceipt {
  return {
    ...receipt,
    commit: SANITIZED_COMMIT,
    backendHandle: SANITIZED_BACKEND,
    checkerReceipt: { ...receipt.checkerReceipt, digest: SANITIZED_CHECKER_DIGEST },
  };
}

/** The observable, verified facts of a crash-after-effect recording. */
export interface EffectFacts {
  readonly realCommit: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly observable: boolean;
  /** The RAW (unsanitized) receipt the supervisor persisted, when one was produced. */
  readonly rawReceipt?: RawOpReceipt;
}

/** One recorded case: the sanitized journal, the persisted request, an optional receipt. */
export interface RecordedCase {
  readonly records: JournalRecord[];
  readonly request: unknown;
  /** The sanitized operation-bound receipt, for the cases that persist one. */
  readonly receipt?: unknown;
  /** The op ids the ORIGINAL run actually dispatched to the driver (its dispatch log). */
  readonly dispatchedOpIds: string[];
  /** The verified effect facts, for the crash-after-effect cases. */
  readonly effect?: EffectFacts;
}

/** The scenarios the replay suite records. */
export type CaseName = "interrupted" | "full" | "effect-before" | "effect-after";

/**
 * Drive the committed supervisor to a case's fault point and capture the journal.
 * Deterministic (modulo the real, sanitized effect SHA): a fixed run id, a fixed
 * worktree base, the counting fake driver and scripted responses, so re-recording
 * yields byte-identical sanitized output.
 */
export async function recordCase(name: CaseName): Promise<RecordedCase & { workRoot: string }> {
  const workRoot = freshRecordingRoot(name);
  const counterPath = path.join(workRoot, "counter.log");
  const isEffect = name === "effect-before" || name === "effect-after";

  const responses: Record<string, FakeResponse> =
    name === "full"
      ? { "writer-v1": { kind: "value", value: "written-v1" }, reader: { kind: "value", value: "read-of-v1" } }
      : isEffect
        ? { first: { kind: "value", value: "A" } }
        : {};

  // For the effect cases the fake driver's effecting response IS the offline worker:
  // it commits a real observable change in the bound worktree and returns the real
  // commit SHA, with a backend handle and checker digest DERIVED from that commit
  // (not literals), so the supervisor verifies real evidence before acknowledgement.
  const defaultResponse = isEffect
    ? (req: { prompt: string; worktree: { path: string } }): FakeResponse => {
        if (req.prompt !== "effect") return { kind: "value", value: `fake:${req.prompt}` };
        const { commit, branch } = commitObservableEffect(req.worktree.path);
        return {
          kind: "value",
          value: "B",
          sideEffect: "written",
          branch,
          commit,
          checkerReceipt: { outcome: "pass", evidenceLevel: "verified", revision: 1, digest: `checker:${commit}` },
          backendHandle: `backend:${commit}`,
        };
      }
    : undefined;

  const driver = new FakeDriver({ counterPath, responses, ...(defaultResponse ? { defaultResponse } : {}) });
  const supervisor = new Supervisor({
    workRoot,
    drivers: { fake: driver },
    gitRunner: new RecordingGitRunner(FIXED_HEAD),
    hostOS: process.platform === "win32" ? "windows" : "linux",
  });

  const script =
    name === "full" ? WRITER_READER_RECORDED : isEffect ? EFFECT_SCRIPT : TWO_STEP;
  const base = {
    script,
    scriptId: name === "full" ? "writer-reader" : isEffect ? "effecting" : "two-step",
    args: null,
    driverId: "fake" as const,
    callerGrant: workspaceWriteGrant(),
    runId: FIXED_RUNID,
  };
  await supervisor.run(
    name === "interrupted"
      ? { ...base, faultAfterSettleFlush: 1 }
      : name === "effect-before"
        ? { ...base, faultOnEffect: { callIdentity: "call-1" as const, when: "before-receipt" as const } }
        : name === "effect-after"
          ? { ...base, faultOnEffect: { callIdentity: "call-1" as const, when: "after-receipt" as const } }
          : base,
    workspaceWriteGrant(),
  );

  const runDir = path.join(workRoot, "runs", FIXED_RUNID);
  const records = sanitize(new Journal(path.join(runDir, "journal.jsonl")).readAll());
  const request = JSON.parse(readFileSync(path.join(runDir, "request.json"), "utf8"));
  const dispatchedOpIds = driver.dispatchedOpIds();

  if (!isEffect) {
    return { records, request, dispatchedOpIds, workRoot };
  }

  // Verify the REAL committed effect and the operation-bound receipt the supervisor
  // produced at THIS fault point — never a receipt the test supplied.
  const worktreePath = path.join(workRoot, "worktrees", FIXED_RUNID, "main");
  const realCommit = git(["rev-parse", "HEAD"], worktreePath);
  const observable = effectIsObservable(worktreePath, realCommit);
  if (!observable) {
    throw new Error("the offline worker did not commit the observable effect into the worktree");
  }
  const receiptPath = path.join(runDir, "receipts", `${FIXED_RUNID}-call-1.json`);
  const rawReceipt: RawOpReceipt | undefined = existsSync(receiptPath)
    ? (JSON.parse(readFileSync(receiptPath, "utf8")) as RawOpReceipt)
    : undefined;

  if (name === "effect-after") {
    if (!rawReceipt) throw new Error("the after-receipt recording persisted no operation-bound receipt");
    if (rawReceipt.commit !== realCommit) {
      throw new Error("the persisted receipt does not point at the real worker commit");
    }
    if (rawReceipt.callIdentity !== "call-1" || rawReceipt.opId !== `${FIXED_RUNID}-call-1`) {
      throw new Error("the persisted receipt is not bound to the effecting operation call-1");
    }
  } else if (rawReceipt) {
    throw new Error("the before-receipt recording must persist NO receipt (the fault fires first)");
  }

  const effect: EffectFacts = {
    realCommit,
    branch: EFFECT_BRANCH,
    worktreePath,
    observable,
    ...(rawReceipt ? { rawReceipt } : {}),
  };
  return {
    records,
    request,
    ...(rawReceipt ? { receipt: sanitizeReceipt(rawReceipt) } : {}),
    dispatchedOpIds,
    effect,
    workRoot,
  };
}

/** Serialize sanitized records as append-only JSONL (one record per line). */
export function toJsonl(records: JournalRecord[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

/** Tamper the first dispatch's driver version, so its cached settle can never be reused. */
export function tamperDriverVersion(records: JournalRecord[]): JournalRecord[] {
  return records.map((r) =>
    r.kind === "dispatch" && r.callIdentity === "call-0"
      ? ({ ...r, driverVersion: "9.9.9" } as JournalRecord)
      : r,
  );
}

/** (Re)write every committed fixture under `tests/replay/journals/`. */
async function writeFixtures(): Promise<void> {
  const root = journalsRoot();

  const interrupted = await recordCase("interrupted");
  writeCase(path.join(root, "zero-repeat-dispatch", "good"), interrupted.records, interrupted.request);
  writeCase(
    path.join(root, "zero-repeat-dispatch", "bad"),
    tamperDriverVersion(interrupted.records),
    interrupted.request,
  );

  const full = await recordCase("full");
  writeCase(path.join(root, "changed-writer", "good"), full.records, full.request);
  writeCase(path.join(root, "changed-writer", "bad"), tamperDriverVersion(full.records), full.request);

  // The after-receipt case stays at the flat `crash-after-effect/` path (its
  // journal + operation-bound receipt); the before-receipt case is a sibling
  // `before/` recording that genuinely persists no receipt.
  const after = await recordCase("effect-after");
  const afterDir = path.join(root, "crash-after-effect");
  writeCase(afterDir, after.records, after.request);
  writeFileSync(path.join(afterDir, "receipt.json"), JSON.stringify(after.receipt, null, 2) + "\n");

  const before = await recordCase("effect-before");
  writeCase(path.join(root, "crash-after-effect", "before"), before.records, before.request);

  process.stdout.write(`wrote replay fixtures under ${root}\n`);
}

function writeCase(dir: string, records: JournalRecord[], request: unknown): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "journal.jsonl"), toJsonl(records));
  writeFileSync(path.join(dir, "request.json"), JSON.stringify(request, null, 2) + "\n");
}

if (import.meta.main) {
  await writeFixtures();
}
