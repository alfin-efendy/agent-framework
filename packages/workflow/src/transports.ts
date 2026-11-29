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
import { CONFINEMENT_UNIMPLEMENTED_REASON } from "./capability.ts";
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

/** A `claude`-CLI-backed transport for the native driver. */
export class RealClaudeTransport implements ClaudeTransport {
  /** This transport performs a REAL OS process launch. */
  readonly launch = "os-process" as const;
  private readonly command: string;
  /**
   * A DOCUMENTED EXTENSION SEAM only. In Phase 0 there is NO `ConfinementApplier`
   * implementation and this launcher never calls one: real OS confinement is
   * unimplemented (`CONFINEMENT_UNIMPLEMENTED_REASON`), so the launcher refuses to
   * spawn on ANY host — provisioned or not. Accepting the seam here keeps the API
   * stable for the deferred launcher without letting a no-op/test applier EVER
   * produce a running worker (review T11 finding B1; core principle "no faked
   * guarantee"). It is deliberately inert.
   */
  private readonly applier?: ConfinementApplier;

  constructor(command = "claude", opts: { applier?: ConfinementApplier } = {}) {
    this.command = command;
    if (opts.applier) this.applier = opts.applier;
  }

  /** The configured launcher command (kept for diagnostics; never spawned in Phase 0). */
  commandName(): string {
    return this.command;
  }

  async run(
    _args: readonly string[],
    req: DispatchRequest,
  ): Promise<{ stdout: string; code: number }> {
    // Backstop 1 — an unconfined request: a restricted worker would be spawned ONLY
    // under a verified OS-confinement descriptor. Absent (or not OS-enforced) the
    // launcher refuses — the fail-closed backstop even for a caller that reaches the
    // launcher outside the supervisor gate (spec section 9.6, review T11 finding B1).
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
    // Backstop 2 — UNCONDITIONAL fail-closed refusal. Even with an `osEnforced`
    // descriptor AND an applier present, the launcher does NOT spawn: real OS
    // confinement is UNIMPLEMENTED in Phase 0. There is no launcher that owns
    // process creation under the Windows Job Object + restricted low-privilege
    // account, so there is nothing to apply and nothing to observe. A no-op / test
    // applier must never be able to produce a running worker — on ANY host,
    // provisioned or not — so this refusal is independent of the applier. The
    // refusal is a TYPED run-level refusal (`TransportBoundaryError`), never an
    // ordinary error the sandbox could turn into a catchable guest rejection a
    // workflow rides to `completed` (findings B1, #2/#4; core principle "no faked
    // guarantee"). The applier seam is inert and is intentionally never invoked, so
    // a THROWING applier cannot leak an untyped error out of this transport.
    throw new TransportBoundaryError(
      makeErrorEnvelope({
        code: "launcher-confinement-unimplemented",
        message:
          "the real claude launcher refuses to spawn a restricted worker: " +
          CONFINEMENT_UNIMPLEMENTED_REASON +
          ". It will not run a worker it cannot actually confine, and it never applies a no-op/test " +
          "applier to fake confinement — the restricted native launch is unsupported-unimplemented, " +
          "never run unconfined",
        remediation:
          "the confined-worker leg is deferred; it becomes supportable only once the Windows Job " +
          "Object + restricted-account launcher that owns process creation is implemented and " +
          "provisioned (spec section 9.6, task T11)",
        retriable: false,
      }),
    );
  }
}
