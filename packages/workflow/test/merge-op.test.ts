// The explicit merge (spec 7.3 step 5; plan phase-1-wave-6-7 section 4, W6-WIRE
// deliverable 4): two fenced writers of ONE run publish verified commits through the
// live loop (real git), then the merge is driven through the supervisor, the IPC
// `merge` operation and the CLI `afw merge`. It accepts EXACTLY the verified ids and
// refuses, each with its typed code and the destination untouched: an unverified id,
// an extra ancestor (a later tip built on a verified commit), a moved destination, a
// different integration base, and a caller without receiver-derived write authority.

import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { Cli } from "../../cli/src/runner.ts";
import { SupervisorIpcServer } from "../src/supervisor/ipc-server.ts";
import { createInProcessServer } from "../src/ipc/index.ts";
import { readOnlyGrant, type Grant } from "../src/index.ts";
import {
  HAVE_GIT, SpawnGitRunner, makeWriterRun, revList, show, digest, WRITER_GRANT, type WriterRun,
} from "../../../tests/fixtures/git-double/writer-run.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_90_S = 90_000;

const write = (prompt: string, file: string) =>
  `await agent(${JSON.stringify(prompt)}, ${JSON.stringify({ write: { permitted: [{ path: file, kinds: ["add"] }],
    checker: { id: "check-answer", revision: 1, digest: digest("checker") } } })})`;
const TWO_WRITERS = `async function run(){ const a = ${write("write-a", "a.txt")}; const b = ${write("write-b", "b.txt")}; return [a, b]; }`;

interface Scene {
  readonly run: WriterRun;
  readonly runId: string;
  readonly token: string;
  readonly a: string;
  readonly b: string;
}

async function twoWriterScene(label: string): Promise<Scene> {
  const run = makeWriterRun(label, { writers: {
    "write-a": { files: { "a.txt": "A\n" }, value: "a" },
    "write-b": { files: { "b.txt": "B\n" }, value: "b" },
  } });
  const result = await run.supervisor.run({ script: TWO_WRITERS, scriptId: label, args: null, driverId: "writer",
    callerGrant: WRITER_GRANT }, WRITER_GRANT);
  expect(result.status).toBe("completed");
  const set = run.supervisor.verifiedMergeSet(result.runId, result.capabilityToken);
  const a = set.byOp[`${result.runId}-call-0`]!;
  const b = set.byOp[`${result.runId}-call-1`]!;
  expect(set.commits).toHaveLength(2);
  return { run, runId: result.runId, token: result.capabilityToken, a, b };
}

/** A rogue commit made with trusted git directly (never verified by the supervisor). */
function rogueCommit(run: WriterRun, parent: string, file: string): string {
  // Build a tree = parent's tree + one extra file, in a private index.
  const indexEnv = path.join(run.workRoot, `rogue-${Date.now()}-${Math.random().toString(16).slice(2)}.idx`);
  const env = { GIT_INDEX_FILE: indexEnv } as NodeJS.ProcessEnv;
  const git = (args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: run.repo, env: { ...process.env, ...env, GIT_AUTHOR_NAME: "rogue", GIT_AUTHOR_EMAIL: "r@afw.local",
      GIT_COMMITTER_NAME: "rogue", GIT_COMMITTER_EMAIL: "r@afw.local" }, stdin: new TextEncoder().encode("rogue\n") });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  git(["read-tree", parent]);
  const oid = git(["hash-object", "-w", "--stdin"]);
  git(["update-index", "--add", "--cacheinfo", `100644,${oid},${file}`]);
  const newTree = git(["write-tree"]);
  return git(["commit-tree", newTree, "-p", parent, "-m", "rogue"]);
}

const refTip = (run: WriterRun, ref: string) => {
  try { return run.git(["rev-parse", "--verify", "--quiet", ref]); } catch { return ""; }
};

describe("the supervisor merge accepts exactly the verified ids", () => {
  // Plain: 7532 / 6797 / 6998 ms on Windows, 501 ms on WSL2; spawns processes.
  test.if(HAVE_GIT)("two verified commits of one run merge into the destination: introduced commits and the full tree are exactly theirs", async () => {
    const s = await twoWriterScene("merge-exact");
    const merged = await s.run.supervisor.merge(s.runId, s.token,
      { commitIds: [s.a, s.b], destination: "integration", expectedIntegrationBase: s.run.base }, { writerGrant: WRITER_GRANT });
    expect(merged.merged).toBe(true);
    if (!merged.merged) return;
    expect(merged.destination).toBe("refs/heads/integration");
    expect(refTip(s.run, "refs/heads/integration")).toBe(merged.commit);
    // Newly introduced commits are exactly the two verified ids (plus the merge commit itself).
    expect(revList(s.run.repo, `${s.run.base}..${merged.commit}`).filter((c) => c !== merged.commit).sort()).toEqual([s.a, s.b].sort());
    expect(s.run.git(["ls-tree", "-r", "--name-only", merged.commit])).toBe("a.txt\nb.txt\nseed.txt");
    expect(show(s.run.repo, "integration:a.txt")).toBe("A");
    expect(show(s.run.repo, "integration:b.txt")).toBe("B");
  }, 90_000);

  // Plain: 7865 / 7462 / 7635 ms on Windows, 573 ms on WSL2; spawns processes.
  test.if(HAVE_GIT)("an unverified id, an extra ancestor and a different base are each refused merge-unverified; the destination never moves", async () => {
    const s = await twoWriterScene("merge-unverified");
    const rogue = rogueCommit(s.run, s.run.base, "rogue.txt");
    const laterTip = rogueCommit(s.run, s.a, "extra.txt"); // has the verified `a` as an ancestor
    const attempt = (commitIds: string[], base = s.run.base) => s.run.supervisor.merge(s.runId, s.token,
      { commitIds, destination: "integration", expectedIntegrationBase: base }, { writerGrant: WRITER_GRANT });
    for (const ids of [[rogue], [s.a, rogue], [laterTip], [s.a, laterTip]]) {
      expect(await attempt(ids)).toMatchObject({ merged: false, code: "merge-unverified" });
    }
    expect(await attempt([s.a, s.b], rogue)).toMatchObject({ merged: false, code: "merge-unverified" });
    expect(refTip(s.run, "refs/heads/integration")).toBe("");
  }, BUDGET_90_S);

  // Plain: 7437 / 7086 / 7445 ms on Windows, 548 ms on WSL2; spawns processes.
  test.if(HAVE_GIT)("eligibility comes from the run's verified merge set: a published commit whose assigned ref moved is refused", async () => {
    const s = await twoWriterScene("merge-ref-moved");
    // Move writer b's ASSIGNED ref away from its receipted commit. Its receipt and
    // publication rows still exist, but it is no longer in the verified merge set.
    const dispatch = s.run.commitJournal(s.runId, `${s.runId}-call-1`).readAll().find((row) => row.kind === "dispatch") as
      { assignment?: { branch: string } } | undefined;
    s.run.git(["update-ref", `refs/heads/${dispatch!.assignment!.branch}`, rogueCommit(s.run, s.run.base, "moved.txt")]);
    expect(s.run.supervisor.verifiedMergeSet(s.runId, s.token).commits).toEqual([s.a]);
    expect(await s.run.supervisor.merge(s.runId, s.token, { commitIds: [s.a, s.b], destination: "integration",
      expectedIntegrationBase: s.run.base }, { writerGrant: WRITER_GRANT })).toMatchObject({ merged: false, code: "merge-unverified" });
    expect(refTip(s.run, "refs/heads/integration")).toBe("");
    // The still-verified commit alone merges.
    expect(await s.run.supervisor.merge(s.runId, s.token, { commitIds: [s.a], destination: "integration",
      expectedIntegrationBase: s.run.base }, { writerGrant: WRITER_GRANT })).toMatchObject({ merged: true });
  }, BUDGET_90_S);

  // Plain: 6872 / 7109 / 6925 ms on Windows, 517 ms on WSL2; spawns processes.
  test.if(HAVE_GIT)("a moved destination is refused merge-destination-moved by the conditional update", async () => {
    const s = await twoWriterScene("merge-moved");
    const elsewhere = rogueCommit(s.run, s.run.base, "moved.txt");
    s.run.git(["update-ref", "refs/heads/integration", elsewhere]);
    const reply = await s.run.supervisor.merge(s.runId, s.token,
      { commitIds: [s.a, s.b], destination: "integration", expectedIntegrationBase: s.run.base }, { writerGrant: WRITER_GRANT });
    expect(reply).toMatchObject({ merged: false, code: "merge-destination-moved" });
    expect(refTip(s.run, "refs/heads/integration")).toBe(elsewhere);
  }, BUDGET_90_S);

  // Plain: 4972 / 5031 / 5131 ms on Windows, 393 ms on WSL2; spawns processes.
  test.if(HAVE_GIT)("a caller without receiver-derived write authority is refused grant-denied; a wrong capability is unauthorized", async () => {
    const s = await twoWriterScene("merge-grant");
    const request = { commitIds: [s.a, s.b], destination: "integration", expectedIntegrationBase: s.run.base };
    expect(await s.run.supervisor.merge(s.runId, s.token, request, { writerGrant: readOnlyGrant() }))
      .toMatchObject({ merged: false, code: "grant-denied" });
    expect(await s.run.supervisor.merge(s.runId, s.token, request)).toMatchObject({ merged: false, code: "grant-denied" });
    await expect(s.run.supervisor.merge(s.runId, "0".repeat(64), request, { writerGrant: WRITER_GRANT }))
      .rejects.toMatchObject({ envelope: { code: "unauthorized" } });
    expect(refTip(s.run, "refs/heads/integration")).toBe("");
  }, 60_000);
});

describe("the IPC merge operation and the CLI afw merge", () => {
  async function served(s: Scene) {
    const server = new SupervisorIpcServer(s.run.supervisor, WRITER_GRANT);
    const ipc = createInProcessServer({ authenticate: server.authenticator() });
    await server.listen(ipc);
    const session = (grant: Grant) => ({ currentGrant: () => ({ grant, expiresAt: Date.now() + 1_000_000 }) });
    return { ipc, session };
  }

  // Plain: 7002 / 6844 / 6863 ms on Windows, 508 ms on WSL2; spawns processes.
  test.if(HAVE_GIT)("IPC merge: a sessionless connection is grant-denied; the host session merges exactly the two ids", async () => {
    const s = await twoWriterScene("merge-ipc");
    const { ipc, session } = await served(s);
    const params = { runId: s.runId, commitIds: [s.a, s.b], destination: "integration", expectedIntegrationBase: s.run.base };
    const sessionless = ipc.openClient({});
    await sessionless.connect();
    const denied = await sessionless.request({ protocol: "afw-ipc/1", id: "m0", op: "merge", params }, { runCapability: s.token });
    expect(denied.ok && denied.result).toMatchObject({ merged: false, code: "grant-denied" });
    const malformed = await sessionless.request({ protocol: "afw-ipc/1", id: "m1", op: "merge",
      params: { ...params, commitIds: ["integration"] } }, { runCapability: s.token });
    expect(malformed.ok).toBe(false);
    await sessionless.close();
    const host = ipc.openClient({ session: session(WRITER_GRANT) });
    await host.connect();
    const merged = await host.request({ protocol: "afw-ipc/1", id: "m2", op: "merge", params }, { runCapability: s.token });
    expect(merged.ok && merged.result).toMatchObject({ merged: true, destination: "refs/heads/integration" });
    // Without the capability the merge is unauthorized at the receiver.
    const noCap = await host.request({ protocol: "afw-ipc/1", id: "m3", op: "merge", params }, {});
    expect(noCap.ok).toBe(false);
    await host.close();
    await ipc.close();
  }, BUDGET_90_S);

  // Plain: 7873 / 7504 / 7645 ms on Windows, 561 ms on WSL2; spawns processes.
  test.if(HAVE_GIT)("afw merge <run> --commit <id> --commit <id> --into <ref> merges exactly the named ids", async () => {
    const s = await twoWriterScene("merge-cli");
    const { ipc, session } = await served(s);
    s.run.git(["update-ref", "refs/heads/integration", s.run.base]);
    const lines: string[] = [];
    const errors: string[] = [];
    const cli = new Cli({
      workRoot: s.run.workRoot, repoDir: s.run.repo, projectPolicy: WRITER_GRANT, drivers: {}, gitRunner: new SpawnGitRunner(),
      dialer: {
        dialCreate: async () => { throw new Error("merge dials an existing run"); },
        dialRun: async () => { const client = ipc.openClient({ session: session(WRITER_GRANT) }); await client.connect(); return client; },
      },
      capabilityProvider: (id) => (id === s.runId ? s.token : undefined),
      stdout: (line) => lines.push(line), stderr: (line) => errors.push(line),
    });
    const usage = await cli.exec(["merge", s.runId, "--into", "integration"]);
    expect(usage.code).toBe(2);
    const refused = await cli.exec(["merge", s.runId, "--commit", s.a, "--commit", s.a.replace(/^./, s.a[0] === "a" ? "b" : "a"), "--into", "integration"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("merge-unverified");
    const res = await cli.exec(["merge", s.runId, "--commit", s.a, "--commit", s.b, "--into", "integration"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("merged 2 verified commit(s) into refs/heads/integration");
    const tip = refTip(s.run, "refs/heads/integration");
    expect(revList(s.run.repo, `${s.run.base}..${tip}`).filter((c) => c !== tip).sort()).toEqual([s.a, s.b].sort());
    await ipc.close();
  }, BUDGET_90_S);
});
