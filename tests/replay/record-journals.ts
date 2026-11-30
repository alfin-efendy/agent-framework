// Record strict-prefix replay cases under the external work root. Same-run resumes
// consume the origin's journal, worktree binding, capability and receipt in place.
// The reference copies replace the private checkout path and capability digest.
// Both copies retain the dispatched base commit and complete effect receipt.

import { FakeDriver } from "../../packages/workflow/src/drivers/fake.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { JournalRecord } from "@afw/schemas";
import {
  Journal,
  Supervisor,
  workspaceWriteGrant,
  type AgentDriver,
  type CheckerReceipt,
} from "@afw/workflow";
import { commitCheckedArtifact } from "../acceptance/gates/_g-e-effect.ts";
import { freshDir } from "../acceptance/lib/env.ts";
import { HermeticGitRunner, initDisposableRepo } from "../acceptance/lib/git.ts";

export const FIXED_RUNID = "run-0001";

const TWO_STEP =
  "async function run(){ const a = await agent('one'); const b = await agent('two'); return [a,b]; }";
export const WRITER_READER_RECORDED =
  "async function run(){ const w = await agent('writer-v1'); const r = await agent('reader'); return [w,r]; }";
export const WRITER_READER_CHANGED =
  "async function run(){ const w = await agent('writer-v2'); const r = await agent('reader'); return [w,r]; }";
const EFFECT_SCRIPT =
  "async function run(){ const a = await agent('first'); const b = await agent('effect'); return [a,b]; }";
const checkerPath = fileURLToPath(new URL("../../targets/portable/afw/packs/proof/line-count/check.mjs", import.meta.url));

export function journalsRoot(): string {
  return fileURLToPath(new URL("./journals", import.meta.url));
}

interface OpReceipt {
  readonly opId: string;
  readonly callIdentity: string;
  readonly branch: string;
  readonly commit: string;
  readonly checkerReceipt: CheckerReceipt;
  readonly backendHandle: string;
  readonly artifactPath: string;
  readonly value: unknown;
}

function portableRecords(records: JournalRecord[]): JournalRecord[] {
  return records.map(record => {
    if (record.kind === "run-open") return { ...record, runCapabilityDigest: "__AFW_RUN_CAPABILITY_DIGEST__" };
    if (record.kind !== "dispatch") return record;
    const worktree = record.worktree;
    if (!worktree) throw new Error("the recorded dispatch is missing its worktree binding");
    return { ...record, worktree: { ...worktree, path: "__AFW_WORKTREE__" } };
  });
}

type CaseName = "interrupted" | "interrupted-old" | "full" | "effect-before" | "effect-after";

export function writerReaderDriver(counterPath: string): FakeDriver {
  let written: string | undefined;
  return new FakeDriver({
    counterPath,
    defaultResponse({ prompt }) {
      if (prompt === "writer-v1" || prompt === "writer-v2") {
        written = prompt === "writer-v1" ? "v1" : "v2";
        return { kind: "value", value: `written-${written}` };
      }
      if (prompt === "reader" && written !== undefined) {
        return { kind: "value", value: `read-of-${written}` };
      }
      throw new Error("the writer-reader fixture requires a writer dispatch before its reader");
    },
  });
}

export async function recordCase(name: CaseName) {
  const workRoot = freshDir("replay-record", name);
  const git = new HermeticGitRunner(path.join(workRoot, "git-private"));
  const { repoDir } = await initDisposableRepo(path.join(workRoot, "repo"), git);
  const isEffect = name === "effect-before" || name === "effect-after";
  const counterPath = path.join(workRoot, "origin-dispatches.log");
  const fake = name === "full" ? writerReaderDriver(counterPath) : new FakeDriver({
    counterPath,
    responses: {
      first: { kind: "value", value: "A" },
      effect: { kind: "value", value: "B" },
    },
  });
  const driver: AgentDriver = {
    id: fake.id,
    version: name === "interrupted-old" ? "9.9.9" : fake.version,
    launch: fake.launch,
    capability: ctx => fake.capability(ctx),
    cancel: opId => fake.cancel(opId),
    async dispatch(req) {
      const result = await fake.dispatch(req);
      if (req.prompt !== "effect") return result;
      const evidence = await commitCheckedArtifact(git, req.worktree.path, checkerPath, workRoot);
      return { ...result, ...evidence, sideEffect: "written" };
    },
  };
  const supervisor = new Supervisor({
    workRoot,
    repoDir,
    drivers: { fake: driver },
    gitRunner: git,
  });
  const when = name === "effect-after" ? "after-receipt" : "before-receipt";
  const result = await supervisor.run({
    runId: FIXED_RUNID,
    script: name === "full" ? WRITER_READER_RECORDED : isEffect ? EFFECT_SCRIPT : TWO_STEP,
    scriptId: name === "full" ? "writer-reader" : isEffect ? "effecting" : "two-step",
    args: null,
    driverId: "fake",
    callerGrant: workspaceWriteGrant(),
    ...(name === "interrupted" || name === "interrupted-old" ? { faultAfterSettleFlush: 1 } : {}),
    ...(isEffect ? { faultOnEffect: { callIdentity: "call-1", when } } : {}),
  }, workspaceWriteGrant());
  const runDir = path.join(workRoot, "runs", FIXED_RUNID);
  const journal = new Journal(path.join(runDir, "journal.jsonl")).readAll();
  const receiptPath = path.join(runDir, "receipts", `${FIXED_RUNID}-call-1.json`);
  const receipt: OpReceipt | undefined = existsSync(receiptPath)
    ? JSON.parse(readFileSync(receiptPath, "utf8"))
    : undefined;
  return {
    records: portableRecords(journal),
    request: JSON.parse(readFileSync(path.join(runDir, "request.json"), "utf8")) as unknown,
    receipt,
    dispatchedOpIds: fake.dispatchedOpIds(),
    workRoot, repoDir, git, status: result.status, capabilityToken: result.capabilityToken,
  };
}

export function toJsonl(records: JournalRecord[]): string {
  return records.map(record => JSON.stringify(record)).join("\n") + "\n";
}

/** Change the first recorded driver version in the changed-writer negative reference. */
export function tamperDriverVersion(records: JournalRecord[]): JournalRecord[] {
  return records.map(record => record.kind === "dispatch" && record.callIdentity === "call-0"
    ? { ...record, driverVersion: "9.9.9" } : record);
}

async function writeFixtures(): Promise<void> {
  for (const [name, relativeDir] of [
    ["interrupted", "zero-repeat-dispatch/good"], ["interrupted-old", "zero-repeat-dispatch/bad"],
    ["full", "changed-writer/good"], ["effect-before", "crash-after-effect/before"],
    ["effect-after", "crash-after-effect"],
  ] as const) {
    const result = await recordCase(name);
    const dir = path.join(journalsRoot(), relativeDir);
    writeCase(dir, result.records, result.request);
    if (name === "full") {
      writeCase(path.join(journalsRoot(), "changed-writer/bad"), tamperDriverVersion(result.records), result.request);
    }
    if (name === "effect-after") {
      if (!result.receipt) throw new Error("the after-receipt fault produced no receipt");
      writeFileSync(path.join(dir, "receipt.json"), JSON.stringify(result.receipt, null, 2) + "\n");
    }
  }
}

function writeCase(dir: string, records: JournalRecord[], request: unknown): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "journal.jsonl"), toJsonl(records));
  writeFileSync(path.join(dir, "request.json"), JSON.stringify(request, null, 2) + "\n");
}

if (import.meta.main) await writeFixtures();
