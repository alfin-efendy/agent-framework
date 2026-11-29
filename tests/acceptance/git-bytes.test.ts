import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { freshDir } from "./lib/env.ts";
import { GIT_AUTHOR, HermeticGitRunner, initDisposableRepo } from "./lib/git.ts";

test("a committed blob preserves binary bytes and its final newlines", async () => {
  const dir = freshDir("git-bytes", "test");
  const git = new HermeticGitRunner(dir);
  const { repoDir } = await initDisposableRepo(path.join(dir, "repo"), git);
  const bytes = Buffer.from([0xff, 0x00, 0x0d, 0x0a, 0x0a]);
  writeFileSync(path.join(repoDir, "sample.bin"), bytes);
  expect((await git.run(["add", "sample.bin"], repoDir)).code).toBe(0);
  const commit = await git.run(["-c", `user.name=${GIT_AUTHOR.name}`, "-c", `user.email=${GIT_AUTHOR.email}`, "commit", "-m", "sample"], repoDir);
  expect(commit.code).toBe(0);
  const blob = await git.run(["cat-file", "blob", "HEAD:sample.bin"], repoDir);
  expect(blob.code).toBe(0);
  expect(blob.stdoutBytes).toEqual(bytes);
});
