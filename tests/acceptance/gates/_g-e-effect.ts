import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { type CheckerReceipt } from "@afw/workflow";
import { minimalHostEnv } from "../lib/env.ts";
import { GIT_AUTHOR, HermeticGitRunner } from "../lib/git.ts";

export const EFFECT_BYTES = "alpha\nbeta\ngamma\n";
export const ARTIFACT_PATH = "effect-artifact.txt";

export function checkArtifact(worktree: string, checkerPath: string, privateDir: string, lines: number) {
  const env = minimalHostEnv(privateDir);
  const inputPath = path.join(privateDir, "effect-result.json");
  const artifact = path.join(worktree, ARTIFACT_PATH);
  writeFileSync(inputPath, JSON.stringify({ lines }), "utf8");
  const checked = spawnSync("node", [checkerPath, "--input", inputPath, "--artifact", artifact], {
    cwd: privateDir, env, encoding: "utf8", windowsHide: true, timeout: 15_000,
  });
  if (checked.status === null || checked.error) throw new Error("the installed line-count checker did not exit");
  return { code: checked.status, receipt: JSON.parse(checked.stdout.trim()) as CheckerReceipt };
}

/** The installed checker reads its input from private scratch, leaving a clean checkout after the commit. */
export async function commitCheckedArtifact(
  git: HermeticGitRunner, worktree: string, checkerPath: string, privateDir: string,
) {
  writeFileSync(path.join(worktree, ARTIFACT_PATH), EFFECT_BYTES, "utf8");
  const { code, receipt: checkerReceipt } = checkArtifact(worktree, checkerPath, privateDir, 3);
  if (code !== 0) throw new Error("the installed line-count checker rejected the controlled artifact");

  async function run(args: string[]) {
    const result = await git.run(args, worktree);
    if (result.code !== 0) throw new Error(`effect fixture git ${args[0]} failed (${result.code})`);
    return result.stdout.trim();
  }
  await run(["add", "--", ARTIFACT_PATH]);
  await run(["-c", `user.name=${GIT_AUTHOR.name}`, "-c", `user.email=${GIT_AUTHOR.email}`,
    "commit", "--no-gpg-sign", "-m", "afw checked effect"]);
  const commit = await run(["rev-parse", "HEAD"]);
  const branch = await run(["symbolic-ref", "--short", "HEAD"]);
  return { branch, commit, checkerReceipt, backendHandle: `backend-${commit.slice(0, 16)}`, artifactPath: ARTIFACT_PATH };
}
