import { execa } from "execa";
import type { GitRunner, GitResult } from "./worktree.ts";
export { TransportBoundaryError } from "./boundary/refusal.ts";
export { RealClaudeTransport } from "./drivers/native-wire.ts";

/** A `git`-backed runner for the worktree manager. */
export class RealGitRunner implements GitRunner {
  async run(args: readonly string[], cwd: string): Promise<GitResult> {
    const result = await execa("git", ["--no-replace-objects", ...args], {
      cwd,
      reject: false,
      encoding: "buffer",
      stripFinalNewline: false,
    });
    return {
      stdout: Buffer.from(result.stdout ?? []).toString("utf8").replace(/\r?\n$/, ""),
      stderr: Buffer.from(result.stderr ?? []).toString("utf8").replace(/\r?\n$/, ""),
      ...(result.stdout === undefined ? {} : { stdoutBytes: result.stdout }),
      code: typeof result.exitCode === "number" ? result.exitCode : 1,
    };
  }
}
