// Real, process-backed transports (spec sections 9.1, 9.6).
//
// These are the production implementations the executable CLI wires: a `git`
// runner for the worktree manager and a `claude` CLI transport for the native
// driver. They are NOT exercised by the offline unit tests — those use the
// `fake` driver, the scripted transports and the git test double. The real
// harness and git execution are proven on the designated Windows acceptance
// runner (T11). They live in this package because it declares `execa`.

import { execa } from "execa";
import type { GitRunner, GitResult } from "./worktree.ts";
import type { ClaudeTransport } from "./drivers/claude-cli.ts";
import type { DispatchRequest } from "./drivers/types.ts";

/** A `git`-backed runner for the worktree manager. */
export class RealGitRunner implements GitRunner {
  async run(args: readonly string[], cwd: string): Promise<GitResult> {
    const result = await execa("git", [...args], { cwd, reject: false });
    return {
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      code: typeof result.exitCode === "number" ? result.exitCode : 1,
    };
  }
}

/** A `claude`-CLI-backed transport for the native driver. */
export class RealClaudeTransport implements ClaudeTransport {
  private readonly command: string;

  constructor(command = "claude") {
    this.command = command;
  }

  async run(
    args: readonly string[],
    req: DispatchRequest,
  ): Promise<{ stdout: string; code: number }> {
    // The parent-bound child credential is injected into the WORKER process
    // environment only (never into the sandboxed script), so a worker that starts
    // a child run can authenticate at the child-creation endpoint (section 9.4).
    const result = await execa(this.command, [...args], {
      cwd: req.worktree.path,
      reject: false,
      ...(req.workerEnv ? { env: { ...process.env, ...req.workerEnv } } : {}),
    });
    return {
      stdout: result.stdout ?? "",
      code: typeof result.exitCode === "number" ? result.exitCode : 1,
    };
  }
}
