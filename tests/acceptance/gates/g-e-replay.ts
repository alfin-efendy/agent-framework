// G-E exercises public run/resume across process death in disposable Git repositories.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Journal, recordsOfKind, type CheckerReceipt } from "@afw/workflow";
import { freshDir, minimalHostEnv } from "../lib/env.ts";
import { HermeticGitRunner, initDisposableRepo } from "../lib/git.ts";
import { confinedWorkerUnsupported, fail, gateResult, pass, type GateContext, type Leg } from "../lib/types.ts";
import { ARTIFACT_PATH, EFFECT_BYTES, checkArtifact } from "./_g-e-effect.ts";

type Stage = "settled" | "before-receipt" | "after-receipt";
interface Fixture {
  root: string;
  runId: string;
  repoDir: string;
  git: HermeticGitRunner;
  checkerPath: string;
}
interface ResumeOutcome {
  status: string;
  code?: string;
  value?: unknown;
  blockedOps?: string[];
}
interface Receipt {
  opId: string;
  callIdentity: string;
  branch: string;
  commit: string;
  backendHandle: string;
  artifactPath?: string;
  checkerReceipt: CheckerReceipt;
  value: unknown;
}

async function fixture(ctx: GateContext, runId: string): Promise<Fixture> {
  const root = freshDir("g-e", runId);
  const git = new HermeticGitRunner(path.join(root, "git-parent"));
  const { repoDir } = await initDisposableRepo(path.join(root, "repo"), git);
  const checkerPath = path.join(ctx.repoRoot, "targets", "portable", "afw", "packs", "proof", "line-count", "check.mjs");
  return { root, runId, repoDir, git, checkerPath };
}

function runDir(f: Fixture) {
  return path.join(f.root, "runs", f.runId);
}

function journal(f: Fixture) {
  return new Journal(path.join(runDir(f), "journal.jsonl")).readAll();
}

function op(f: Fixture, index: number) {
  return f.runId + "-call-" + index;
}

function dispatches(f: Fixture, role: string) {
  const file = path.join(f.root, role + ".dispatches");
  return existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n") : [];
}

/** The pinned Bun reports a parent-issued SIGKILL as (null, SIGKILL) on both supported hosts. */
export function confirmKill(child: ChildProcess, timeoutMs: number): Promise<{ confirmed: boolean; forced: boolean }> {
  return new Promise(resolve => {
    let delivered = false;
    function finish(confirmed: boolean, forced: boolean) {
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve({ confirmed, forced });
    }
    function onExit(code: number | null, signal: NodeJS.Signals | null) {
      finish(delivered, delivered && code === null && signal === "SIGKILL");
    }
    const timer = setTimeout(() => finish(false, false), timeoutMs);
    child.once("exit", onExit);
    try {
      delivered = child.kill("SIGKILL");
      if (!delivered) finish(false, false);
    } catch {
      finish(false, false);
    }
  });
}

/** Check the entire pre-resume prefix and absence of a report before any recovery changes it. */
export function isSpecCrashState(root: string, runId: string, stage: Stage = "settled") {
  const dir = path.join(root, "runs", runId);
  const records = new Journal(path.join(dir, "journal.jsonl")).readAll();
  const [opened, first, settled, second] = records;
  const effectPending = stage !== "settled";
  const reportPresent = existsSync(path.join(dir, "report.json"));
  const ok = records.length === (effectPending ? 4 : 3) &&
    opened?.kind === "run-open" && opened.runId === runId &&
    first?.kind === "dispatch" && first.callIdentity === "call-0" && first.opId === runId + "-call-0" &&
    settled?.kind === "settle" && settled.opId === first.opId && settled.value === "fake:one" &&
    settled.sideEffect === "none" && settled.settlementOrder === 0 && !Object.hasOwn(settled, "failure") &&
    (!effectPending || (second?.kind === "dispatch" && second.callIdentity === "call-1" && second.opId === runId + "-call-1")) &&
    !reportPresent;
  return { ok, detail: `journal kinds [${records.map(r => r.kind)}], report present ${reportPresent}` };
}

/** Only the fixture's private cwd, system executable paths and external work root reach a child. */
function start(f: Fixture, role: string, stage?: Stage) {
  const cwd = path.join(f.root, "process-" + role);
  mkdirSync(cwd, { recursive: true });
  const env = minimalHostEnv(cwd, { AFW_WORK_ROOT: f.root });
  const args = stage ? ["_g-e-origin.ts", f.root, f.runId, stage, f.checkerPath] :
    ["_g-e-resume.ts", f.root, f.runId, role];
  const child = spawn(process.execPath, ["--no-env-file", path.join(import.meta.dir, args[0]!), ...args.slice(1)], {
    cwd, env, stdio: ["ignore", "ignore", "inherit"], windowsHide: true, timeout: 70_000, killSignal: "SIGKILL",
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once("error", () => resolve({ code: null, signal: null }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  return { child, role, exited };
}
type Client = ReturnType<typeof start>;

async function stop(client: Client) {
  if (client.child.exitCode === null && client.child.signalCode === null) client.child.kill("SIGKILL");
  await client.exited;
}

async function waitUntil(ready: () => boolean, label: string, clients: Client[]) {
  const until = Date.now() + 35_000;
  while (!ready()) {
    if (Date.now() >= until || clients.some(({ child }) => child.exitCode !== null || child.signalCode !== null)) {
      throw new Error(label + " was not reached");
    }
    await Bun.sleep(10);
  }
}

async function requireHeld(f: Fixture, client: Client, stage: string) {
  const file = path.join(f.root, client.role + ".held");
  await waitUntil(() => {
    if (!existsSync(file)) return false;
    try {
      const marker = JSON.parse(readFileSync(file, "utf8"));
      return marker.stage === stage && marker.runId === f.runId;
    } catch (error) {
      if (error instanceof SyntaxError) return false;
      throw error;
    }
  }, stage, [client]);
}

async function killHeld(client: Client) {
  const observed = await confirmKill(client.child, 10_000);
  assert(observed.confirmed && observed.forced, client.role + " did not have confirmed SIGKILL delivery and exit");
}

function receiptPath(f: Fixture) {
  return path.join(runDir(f), "receipts", op(f, 1) + ".json");
}

async function crash(f: Fixture, stage: Stage) {
  const child = start(f, "origin", stage);
  try {
    await requireHeld(f, child, stage);
    await killHeld(child);
  } finally {
    await stop(child);
  }
  const state = isSpecCrashState(f.root, f.runId, stage);
  assert(state.ok, stage + " " + state.detail);
  assert.deepEqual(dispatches(f, "origin"), stage === "settled" ? [op(f, 0)] : [op(f, 0), op(f, 1)]);
  assert.equal(existsSync(receiptPath(f)), stage === "after-receipt", stage + " receipt presence");
}

async function outcome(f: Fixture, client: Client): Promise<ResumeOutcome> {
  const exit = await client.exited;
  assert.deepEqual(exit, { code: 0, signal: null }, client.role + " exit");
  return JSON.parse(readFileSync(path.join(f.root, client.role + ".result"), "utf8"));
}

async function resume(f: Fixture, role: string) {
  const client = start(f, role);
  try {
    return await outcome(f, client);
  } finally {
    await stop(client);
  }
}

/** Release the winning resumer only after its competitor has recorded a lock refusal. */
async function race(f: Fixture) {
  const clients = [start(f, "a"), start(f, "b")];
  try {
    const file = (role: string, suffix: string) => path.join(f.root, role + "." + suffix);
    await waitUntil(() => clients.every(c => existsSync(file(c.role, "ready"))), "both resumers ready", clients);
    writeFileSync(path.join(f.root, "go"), "");
    const until = Date.now() + 35_000;
    while (!(clients.some(c => existsSync(file(c.role, "held"))) && clients.some(c => existsSync(file(c.role, "result"))))) {
      assert(Date.now() < until && !clients.every(c => c.child.exitCode !== null || c.child.signalCode !== null),
        "the contenders did not produce a held owner and a refusal");
      await Bun.sleep(10);
    }
    const winner = clients.find(c => existsSync(file(c.role, "held")))!;
    const loser = clients.find(c => c !== winner)!;
    await requireHeld(f, winner, winner.role);
    assert.deepEqual(await outcome(f, loser), { status: "rejected", code: "run-locked" });
    assert.deepEqual(dispatches(f, loser.role), []);
    assert.deepEqual(dispatches(f, winner.role), []);
    writeFileSync(file(winner.role, "release"), "");
    const result = await outcome(f, winner);
    assert.equal(result.status, "completed");
    assert.deepEqual(result.value, ["fake:one", "fake:two"]);
    assert.deepEqual(dispatches(f, winner.role), [op(f, 1)]);
    assert.deepEqual(recordsOfKind(journal(f), "dispatch").map(r => [r.callIdentity, r.opId]),
      [["call-0", op(f, 0)], ["call-1", op(f, 1)]]);
  } finally {
    await Promise.all(clients.map(stop));
  }
}

async function killLockHolder(f: Fixture, role: string, checkContention: boolean) {
  const client = start(f, role);
  try {
    await requireHeld(f, client, role);
    if (checkContention) {
      const challenger = "contend-" + role;
      assert.deepEqual(await resume(f, challenger), { status: "rejected", code: "run-locked" });
      assert.deepEqual(dispatches(f, challenger), []);
    }
    await killHeld(client);
    assert.deepEqual(dispatches(f, role), []);
    assert(isSpecCrashState(f.root, f.runId).ok, role + " changed the journal before dispatch");
  } finally {
    await stop(client);
  }
}

async function staleLock(ctx: GateContext) {
  const f = await fixture(ctx, "ge-owner");
  await crash(f, "settled");
  await killLockHolder(f, "owner", true);
  await race(f);

  const legacy = await fixture(ctx, "ge-reclaim");
  await crash(legacy, "settled");
  await killLockHolder(legacy, "legacy-owner", true);
  await killLockHolder(legacy, "legacy-reclaimer", false);
  const sentinel = path.join(runDir(legacy), "run.lock.reclaim");
  assert.equal(readFileSync(sentinel).length, 0, "legacy death must leave its exclusive sentinel");
  await killLockHolder(legacy, "recovering", true);
  await race(legacy);
}

const digest = "sha-256:" + createHash("sha256").update(EFFECT_BYTES).digest("hex");
const checkedValue = ["fake:one", { lines: 3 }];

async function retainedEvidence(f: Fixture, r: Receipt) {
  assert.equal(r.opId, op(f, 1));
  assert.equal(r.callIdentity, "call-1");
  assert.equal(r.branch, "afw/" + f.runId + "/main");
  assert.match(r.commit, /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
  assert.equal(r.artifactPath, ARTIFACT_PATH);
  assert.deepEqual(r.value, checkedValue[1]);
  assert.equal(r.backendHandle, "backend-" + r.commit.slice(0, 16));
  assert.deepEqual(r.checkerReceipt, { outcome: "pass", evidenceLevel: "verified", revision: 1, digest });
  const type = await f.git.run(["cat-file", "-t", r.commit], f.repoDir);
  assert.equal(type.code, 0);
  assert.equal(type.stdout.trim(), "commit");
  const tip = await f.git.run(["show-ref", "--hash", "--verify", "refs/heads/" + r.branch], f.repoDir);
  assert.equal(tip.code, 0);
  assert.equal(tip.stdout.trim(), r.commit);
  const blob = await f.git.run(["cat-file", "blob", r.commit + ":" + ARTIFACT_PATH], f.repoDir);
  assert.equal(blob.code, 0);
  assert(blob.stdoutBytes && Buffer.from(blob.stdoutBytes).equals(Buffer.from(EFFECT_BYTES)), "committed blob bytes");
}

function readReceipt(f: Fixture): Receipt {
  return JSON.parse(readFileSync(receiptPath(f), "utf8"));
}

function requireNoRedispatch(f: Fixture, role: string) {
  assert.deepEqual(dispatches(f, role), []);
  assert.deepEqual(recordsOfKind(journal(f), "dispatch").map(r => r.opId), [op(f, 0), op(f, 1)]);
}

async function mustBlock(f: Fixture) {
  const result = await resume(f, "resume");
  assert.equal(result.status, "blocked", f.runId + " resume");
  assert.deepEqual(result.blockedOps, [op(f, 1)]);
  assert.deepEqual(recordsOfKind(journal(f), "reconcile").map(r => [r.opId, r.resolution]), [[op(f, 1), "blocked"]]);
  requireNoRedispatch(f, "resume");
}

function checkoutPath(f: Fixture) {
  return recordsOfKind(journal(f), "dispatch")[1]!.worktree.path;
}

async function effectRecovery(ctx: GateContext) {
  const f = await fixture(ctx, "ge-after");
  await crash(f, "after-receipt");
  const receipt = readReceipt(f);
  await retainedEvidence(f, receipt);
  const checkout = checkoutPath(f);
  const clean = await f.git.run(["status", "--porcelain", "--untracked-files=all"], checkout);
  assert.equal(clean.code, 0);
  assert.equal(clean.stdout, "", "pre-resume worktree must be clean");
  const first = await resume(f, "first");
  assert.equal(first.status, "completed");
  assert.deepEqual(first.value, checkedValue);
  requireNoRedispatch(f, "first");
  const reconciliation = recordsOfKind(journal(f), "reconcile");
  assert.equal(reconciliation.length, 1);
  const [done] = reconciliation;
  assert.equal(done!.opId, op(f, 1));
  assert.equal(done!.resolution, "done");
  assert.deepEqual(done!.receipt, { branch: receipt.branch, commit: receipt.commit, checkerReceipt: receipt.checkerReceipt });
  assert.equal(done!.backendHandle, receipt.backendHandle);
  assert.equal(existsSync(checkout), false, "ordinary completion must remove the clean checkout");
  await retainedEvidence(f, receipt);

  // A subsequent edit to the original pending receipt must not replace the accepted value.
  writeFileSync(receiptPath(f), JSON.stringify({ ...receipt, value: { lines: 99 } }));
  const second = await resume(f, "second");
  assert.equal(second.status, "completed");
  assert.deepEqual(second.value, first.value);
  // Require the fresh runtime itself to read the accepted blob after cleanup.
  const blobReads = readFileSync(path.join(f.root, "second.blobs"), "utf8").trimEnd().split("\n")
    .map(line => JSON.parse(line) as { object: string; digest: string });
  assert(blobReads.some(read => read.object === receipt.commit + ":" + ARTIFACT_PATH && read.digest === digest),
    "the second resumer did not verify the retained committed bytes");
  assert.deepEqual(recordsOfKind(journal(f), "reconcile"), reconciliation);
  assert.equal(existsSync(checkout), false, "cached resume recreated the checkout");
  requireNoRedispatch(f, "second");

  const before = await fixture(ctx, "ge-before");
  await crash(before, "before-receipt");
  // The effect already exists on the assigned branch, even though its receipt is absent.
  const committed = await before.git.run(["cat-file", "blob", "refs/heads/afw/ge-before/main:" + ARTIFACT_PATH], before.repoDir);
  assert.equal(committed.code, 0);
  assert(committed.stdoutBytes && Buffer.from(committed.stdoutBytes).equals(Buffer.from(EFFECT_BYTES)));
  await mustBlock(before);
}

async function mismatches(ctx: GateContext) {
  for (const fault of ["wrong-digest", "failed-checker", "missing-artifact", "branch-alias"] as const) {
    const f = await fixture(ctx, "ge-" + fault);
    await crash(f, "after-receipt");
    const r = readReceipt(f);
    await retainedEvidence(f, r);
    if (fault === "failed-checker") {
      const failed = checkArtifact(checkoutPath(f), f.checkerPath, path.join(f.root, "failed-check"), 4);
      assert.notEqual(failed.code, 0);
      assert.equal(failed.receipt.outcome, "fail");
      assert.equal(failed.receipt.digest, digest);
      r.checkerReceipt = failed.receipt;
    } else if (fault === "branch-alias") {
      // Give HEAD the very same commit in both the linked checkout and the retained
      // repo. An object-id equality check alone would accept this unassigned ref.
      assert.equal((await f.git.run(["checkout", "--detach", r.commit], f.repoDir)).code, 0);
      assert.equal((await f.git.run(["rev-parse", "HEAD"], f.repoDir)).stdout.trim(), r.commit);
      r.branch = "HEAD";
    } else {
      r.checkerReceipt = { ...r.checkerReceipt, digest: "sha-256:" + "0".repeat(64) };
      if (fault === "missing-artifact") delete r.artifactPath;
    }
    writeFileSync(receiptPath(f), JSON.stringify(r));
    await mustBlock(f);
  }
}

async function leg(name: string, run: () => Promise<void>, evidence: string): Promise<Leg> {
  try {
    await run();
    return pass(name, evidence);
  } catch (error) {
    return fail(name, error instanceof Error ? error.message : String(error));
  }
}

const gate = {
  id: "G-E" as const,
  title: "interrupted run replays with one owner and exactly one dispatch of each operation",
  async run(ctx: GateContext) {
    const legs = [
      await leg("deterministic", async () => {
        const f = await fixture(ctx, "ge-det");
        await crash(f, "settled");
        await race(f);
      }, "Confirmed SIGKILL at the exact call-0 settlement prefix. Two resumers raced, one dispatched call-1 and recovered the expected result."),
      await leg("stale-lock", () => staleLock(ctx),
        "A live lock-owning resumer excluded a competitor and was killed before dispatch. Recovery also survived a legacy reclaimer death and a second death inside current reclamation. Each final race had one dispatching owner."),
      await leg("crash-after-effect", () => effectRecovery(ctx),
        "The origin was killed on each side of receipt persistence. With a receipt, two fresh resumers returned the validated count with zero dispatch. Git retained the checked bytes and branch after ordinary clean-worktree removal. Without a receipt the committed effect blocked."),
      await leg("mismatched-receipts", () => mismatches(ctx),
        "A wrong digest, a failed installed checker receipt, a missing artifact identity with a wrong digest, and an aliased branch at the same commit each blocked with zero dispatch."),
      confinedWorkerUnsupported("real-lane", "An end-to-end replay through an OS-confined harness worker requires the restricted worker launcher."),
    ];
    return gateResult("G-E", gate.title, legs);
  },
};

export default gate;
