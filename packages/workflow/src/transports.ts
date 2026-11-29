// Real, process-backed transports (spec sections 9.1, 9.6).
//
// These are the production implementations the executable CLI wires: a `git`
// runner for the worktree manager and a `claude` CLI transport for the native
// driver. They are NOT exercised by the offline unit tests — those use the
// `fake` driver, the scripted transports and the git test double. The real
// harness and git execution are proven on the designated Windows acceptance
// runner (T11). They live in this package because it declares `execa`.

import { execa } from "execa";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import type { ErrorEnvelope } from "@afw/schemas";
import type { GitRunner, GitResult } from "./worktree.ts";
import type { ClaudeTransport } from "./drivers/claude-cli.ts";
import type { DispatchRequest } from "./drivers/types.ts";
import type { ConfinementApplier } from "./execution-boundary.ts";

/**
 * A DISTINCT, typed launcher-side refusal: the real launcher would not (or could
 * not) confine a worker, so it refuses to spawn rather than run one unconfined. It
 * is deliberately NOT an ordinary `Error`: the supervisor recognises it and carries
 * it through the SAME run-level fail-closed rejection path as its own boundary
 * refusal, so a refused spawn can never be swallowed (e.g. caught in the sandbox)
 * into a reported completion (review T11 finding B1 + non-blocking launch refusal).
 */
export class TransportBoundaryError extends Error {
  readonly envelope: ErrorEnvelope;
  constructor(envelope: ErrorEnvelope) {
    super(envelope.message);
    this.name = "TransportBoundaryError";
    this.envelope = envelope;
  }
}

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
  /** This transport performs a REAL OS process launch. */
  readonly launch = "os-process" as const;
  private readonly command: string;
  /**
   * The provisioned OS-confinement applier, present ONLY on the designated Windows
   * acceptance runner (task T11). Off that runner it is absent, so the launcher
   * cannot apply the envelope and refuses to spawn — the native restricted path
   * stays fail-closed (finding B1).
   */
  private readonly applier?: ConfinementApplier;

  constructor(command = "claude", opts: { applier?: ConfinementApplier } = {}) {
    this.command = command;
    if (opts.applier) this.applier = opts.applier;
  }

  async run(
    args: readonly string[],
    req: DispatchRequest,
  ): Promise<{ stdout: string; code: number }> {
    // Backstop 1 — an unconfined request: a restricted worker is spawned ONLY under
    // a verified OS-confinement descriptor (the Windows Job Object under a separate
    // low-privilege account, the worktree as the only writable root, default-deny
    // egress). The supervisor populates it only when a boundary with
    // `confinement: "os-enforced"` is established. Absent (or not OS-enforced) the
    // launcher refuses rather than run a worker unconfined — the fail-closed
    // backstop even for a caller that reaches the launcher outside the supervisor
    // gate (spec section 9.6, review T11 finding B1).
    if (!req.confinement || req.confinement.osEnforced !== true) {
      throw new TransportBoundaryError(
        makeErrorEnvelope({
          code: "launcher-unconfined-refused",
          message:
            "the real claude launcher refuses to spawn a worker without a verified OS-confinement " +
            "descriptor (the restricted Windows Job Object under a separate low-privilege account " +
            "with the worktree as the only writable root and default-deny egress); it will not run " +
            "a restricted worker unconfined",
          remediation:
            "dispatch only under a verified OS-confined boundary established by the supervisor " +
            "(spec section 9.6, task T11)",
          retriable: false,
        }),
      );
    }
    // Backstop 2 — the descriptor REQUESTS OS confinement, but applying the real OS
    // envelope (the restricted account + Job Object + NTFS ACL + default-deny
    // egress) to the child is provisioned ONLY on the designated Windows runner
    // (T11). Off that runner there is no applier, so the launcher CANNOT apply the
    // envelope and refuses to spawn rather than run a worker it only CLAIMS to
    // confine. The descriptor is a request, never a promise the launcher already
    // fulfilled; an `osEnforced` flag nothing applies never yields an unconfined
    // worker (finding B1). This leg is `unsupported` until T11 provisions the
    // applier, never a silent unconfined launch.
    if (!this.applier) {
      throw new TransportBoundaryError(
        makeErrorEnvelope({
          code: "launcher-confinement-unsupported",
          message:
            "the real claude launcher cannot APPLY the OS-confinement envelope on this host: the " +
            "restricted low-privilege account and Windows Job Object are provisioned only on the " +
            "designated Windows acceptance runner (task T11). It refuses to spawn rather than run a " +
            "worker it cannot actually confine — the restricted native launch is unsupported here, " +
            "never run unconfined",
          remediation:
            "run on the provisioned Windows acceptance runner (T11), where the launcher is given a " +
            "ConfinementApplier that establishes the account / Job Object / ACL / egress before the " +
            "worker starts",
          retriable: false,
        }),
      );
    }
    // Apply the verified OS envelope to the child BEFORE any worker code runs; a
    // failure here throws (fail closed) and no worker is spawned.
    this.applier.applyBeforeLaunch(req.confinement);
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
