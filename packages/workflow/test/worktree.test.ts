// The worktree manager (spec section 9.6), exercised with the git test double AND
// a temporary REAL git repository under the external work root: it creates a
// worktree with `git worktree add -b` (never `-B`) cut from the trusted base,
// records ownership and the base commit before dispatch, verifies at settlement
// that only paths under the worktree changed, and removes ONLY verified-clean
// worktrees (a dirty worktree is never force-removed). The real `git`-backed
// runner is also the one used on the Windows acceptance runner (T11).

import { RecordingGitRunner } from "./support/git-runner.ts";
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { freshWorkRoot, suitesRoot, syntheticPath } from "./helpers.ts";
import { WorktreeManager, RealGitRunner } from "../src/index.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

function gitAvailable(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
const HAVE_GIT = gitAvailable();

describe("worktree manager (git double)", () => {
  test("creates with `git worktree add -b`, never `-B`, and records ownership + base commit", async () => {
    const git = new RecordingGitRunner("a".repeat(40));
    const manager = new WorktreeManager(git);
    const workRoot = freshWorkRoot("worktree");
    const created = await manager.create({
      runId: "run-1",
      task: "main",
      repoDir: workRoot,
      worktreesRoot: path.join(workRoot, "worktrees"),
      owner: "run-1",
    });
    expect(created.binding.owner).toBe("run-1");
    expect(created.binding.baseCommit).toBe("a".repeat(40));
    expect(existsSync(created.binding.path)).toBe(true);

    const addCall = git.calls.find((c) => c[0] === "worktree" && c[1] === "add");
    expect(addCall).toBeDefined();
    expect(addCall!).toContain("-b");
    expect(addCall!).not.toContain("-B");
  });

  test("the test double refuses any command that uses -B (force-move)", async () => {
    const git = new RecordingGitRunner();
    const result = await git.run(["worktree", "add", "-B", "branch", syntheticPath("p"), "HEAD"], syntheticPath("repo"));
    expect(result.code).not.toBe(0);
  });

  test("remove() removes a clean worktree but refuses a dirty one (never force)", async () => {
    const git = new RecordingGitRunner("a".repeat(40));
    const manager = new WorktreeManager(git);
    const workRoot = freshWorkRoot("worktree-clean");
    const clean = await manager.create({ runId: "run-c", task: "main", repoDir: workRoot, worktreesRoot: path.join(workRoot, "worktrees"), owner: "run-c" });
    expect(await manager.remove(workRoot, clean.binding.path)).toBe(true);
    expect(existsSync(clean.binding.path)).toBe(false);

    const dirty = await manager.create({ runId: "run-d", task: "main", repoDir: workRoot, worktreesRoot: path.join(workRoot, "worktrees"), owner: "run-d" });
    git.markDirty(dirty.binding.path);
    expect(await manager.remove(workRoot, dirty.binding.path)).toBe(false);
    expect(existsSync(dirty.binding.path)).toBe(true); // uncommitted work preserved
  });

  test("assertWritesConfined flags only paths outside the worktree", () => {
    const worktree = syntheticPath("worktrees", "run-1", "main");
    const offending = WorktreeManager.assertWritesConfined(worktree, [
      path.join(worktree, "src", "a.ts"),
      path.join(worktree, "nested", "b.ts"),
      syntheticPath("elsewhere", "sentinel.txt"),
      syntheticPath("worktrees", "run-1", "other", "c.ts"),
    ]);
    expect(offending).toEqual([
      syntheticPath("elsewhere", "sentinel.txt"),
      syntheticPath("worktrees", "run-1", "other", "c.ts"),
    ]);
  });

  test("a single-component task is required (no traversal)", async () => {
    const manager = new WorktreeManager(new RecordingGitRunner());
    await expect(
      manager.create({ runId: "run-1", task: "../escape", repoDir: syntheticPath("repo"), worktreesRoot: syntheticPath("wt"), owner: "run-1" }),
    ).rejects.toThrow(/single path component/);
  });
});

describe.skipIf(!HAVE_GIT)("worktree manager (temporary real git repository)", () => {
  function initRepo(): { repoDir: string; head: string } {
    const repoDir = mkdtempSync(path.join(suitesRoot(), "real-git-"));
    const run = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, stdio: "ignore" });
    run("init", "-b", "main");
    run("config", "user.email", "test@example.invalid");
    run("config", "user.name", "afw test");
    run("config", "commit.gpgsign", "false");
    writeFileSync(path.join(repoDir, "README.md"), "base\n", "utf8");
    run("add", "README.md");
    run("commit", "-m", "base");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir }).toString().trim();
    return { repoDir, head };
  }

  // Plain: 666 / 577 / 598 ms on Windows, 73 ms on WSL2; spawns processes.
  test("cuts a fresh worktree from the trusted base with -b, and removes only when clean", async () => {
    const { repoDir, head } = initRepo();
    const manager = new WorktreeManager(new RealGitRunner());
    const worktreesRoot = mkdtempSync(path.join(suitesRoot(), "real-wt-"));
    const created = await manager.create({ runId: "run-1", task: "main", repoDir, worktreesRoot, owner: "run-1" });
    expect(created.binding.baseCommit).toBe(head); // cut from the trusted base
    expect(created.branch).toBe("afw/run-1/main");
    expect(existsSync(created.binding.path)).toBe(true);

    // Dirty the worktree: an untracked file keeps it dirty, so remove() refuses.
    writeFileSync(path.join(created.binding.path, "scratch.txt"), "wip\n", "utf8");
    expect(await manager.isClean(created.binding.path)).toBe(false);
    expect(await manager.remove(repoDir, created.binding.path)).toBe(false);
    expect(existsSync(created.binding.path)).toBe(true);

    // Clean it, then remove() succeeds.
    execFileSync("git", ["clean", "-fd"], { cwd: created.binding.path, stdio: "ignore" });
    expect(await manager.isClean(created.binding.path)).toBe(true);
    expect(await manager.remove(repoDir, created.binding.path)).toBe(true);
    expect(existsSync(created.binding.path)).toBe(false);
  }, BUDGET_30_S);

  // Plain: 1882 / 1537 / 1553 ms on Windows, 130 ms on WSL2; spawns processes.
  test("reopens retained Git objects after removal and reattaches the assigned branch on demand", async () => {
    const { repoDir } = initRepo();
    const manager = new WorktreeManager(new RealGitRunner());
    const worktreesRoot = mkdtempSync(path.join(suitesRoot(), "real-wt-"));
    const options = { runId: "run-1", task: "main", repoDir, worktreesRoot, owner: "run-1" };
    const created = await manager.create(options);
    expect((await manager.reopen(created, options)).checkoutPresent).toBe(true);
    expect(await manager.remove(repoDir, created.binding.path)).toBe(true);
    expect((await manager.reopen(created, options)).checkoutPresent).toBe(false);
    expect(existsSync(created.binding.path)).toBe(false);

    await manager.restore(created, options);
    expect((await manager.reopen(created, options)).checkoutPresent).toBe(true);
    expect(await manager.remove(repoDir, created.binding.path)).toBe(true);
  }, 30_000);

  // Plain: 744 / 588 / 643 ms on Windows, 64 ms on WSL2; spawns processes.
  test("surfaces Git errors when a clean worktree cannot be removed", async () => {
    const { repoDir } = initRepo();
    const manager = new WorktreeManager(new RealGitRunner());
    const worktreesRoot = mkdtempSync(path.join(suitesRoot(), "real-wt-"));
    const created = await manager.create({ runId: "run-1", task: "main", repoDir, worktreesRoot, owner: "run-1" });
    const checkout = created.binding.path;
    execFileSync("git", ["worktree", "lock", checkout], { cwd: repoDir, stdio: "ignore" });
    expect(await manager.isClean(checkout)).toBe(true);
    await expect(manager.remove(repoDir, checkout)).rejects.toThrow(/git worktree remove failed/);
    expect(existsSync(checkout)).toBe(true);
    execFileSync("git", ["worktree", "unlock", checkout], { cwd: repoDir, stdio: "ignore" });
    expect(await manager.remove(repoDir, checkout)).toBe(true);
  }, 30_000);

  // Plain: 772 / 573 / 607 ms on Windows, 62 ms on WSL2; spawns processes.
  test("settlement-time confinement reads the actual changed paths and confirms containment", async () => {
    const { repoDir } = initRepo();
    const manager = new WorktreeManager(new RealGitRunner());
    const worktreesRoot = mkdtempSync(path.join(suitesRoot(), "real-wt-"));
    const created = await manager.create({ runId: "run-1", task: "main", repoDir, worktreesRoot, owner: "run-1" });
    const checkout = created.binding.path;

    // A clean worktree has no changed paths and is trivially confined.
    expect(await manager.changedPaths(checkout)).toEqual([]);
    expect((await manager.assertSettlementConfined(checkout)).confined).toBe(false);

    // A new and a renamed file are both reported, as absolute paths under the worktree.
    writeFileSync(path.join(checkout, "created.txt"), "new\n", "utf8");
    execFileSync("git", ["mv", "README.md", "RENAMED.md"], { cwd: checkout, stdio: "ignore" });
    execFileSync("git", ["add", "-A"], { cwd: checkout, stdio: "ignore" });
    const changed = await manager.changedPaths(checkout);
    const relative = changed.map((abs) => path.relative(checkout, abs).replaceAll("\\", "/")).sort();
    expect(relative).toContain("created.txt");
    expect(relative).toContain("RENAMED.md");
    for (const abs of changed) expect(path.isAbsolute(abs)).toBe(true);

    const peer = path.join(repoDir, "peer.txt");
    writeFileSync(peer, "initial");
    const before = readFileSync(peer);
    const monitor = { observedWrites: async () => readFileSync(peer).equals(before) ? changed : [...changed, peer] };
    writeFileSync(peer, "peer change");
    const observed = await manager.assertSettlementConfined(checkout, monitor);
    expect(observed.confined).toBe(false);
    expect(observed.offending).toContain(peer);
    const settlement = await manager.assertSettlementConfined(checkout, { observedWrites: async () => changed });
    expect(settlement.confined).toBe(true);
    expect(settlement.offending).toEqual([]);
  }, 30_000);

  // Plain: 1356 / 1014 / 1048 ms on Windows, 89 ms on WSL2; spawns processes.
  test("rejects an altered binding or a different checkout at the recorded path", async () => {
    const { repoDir } = initRepo();
    const manager = new WorktreeManager(new RealGitRunner());
    const worktreesRoot = mkdtempSync(path.join(suitesRoot(), "real-wt-"));
    const options = { runId: "run-1", task: "main", repoDir, worktreesRoot, owner: "run-1" };
    const created = await manager.create(options);
    const checkout = created.binding.path;
    const nested = path.join(checkout, "nested");
    mkdirSync(nested);
    await expect(manager.reopen({ ...created, binding: { ...created.binding, path: nested } }, options))
      .rejects.toThrow("assigned run, checkout path and branch");
    await expect(manager.reopen({ ...created, branch: "main" }, options))
      .rejects.toThrow("assigned run, checkout path and branch");
    await expect(manager.reopen({ ...created, binding: { ...created.binding, baseCommit: "HEAD" } }, options))
      .rejects.toThrow("recorded worktree base");

    execFileSync("git", ["switch", "--detach", "HEAD"], { cwd: checkout, stdio: "ignore" });
    await expect(manager.reopen(created, options)).rejects.toThrow("different branch");
    expect(await manager.remove(repoDir, checkout)).toBe(true);

    mkdirSync(checkout);
    execFileSync("git", ["init", "-b", created.branch], { cwd: checkout, stdio: "ignore" });
    await expect(manager.reopen(created, options)).rejects.toThrow("different Git repository");
  }, 30_000);
});
