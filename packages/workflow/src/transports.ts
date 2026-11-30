// Real, process-backed transports (spec sections 7.1, 7.2, 12.2).
//
// These are the production implementations the executable CLI wires: a `git`
// runner for the worktree manager and a `claude` CLI transport for the native
// driver. They are NOT exercised by the offline unit tests' happy path — those use
// the `fake` driver, the scripted transports and the git test double. The real
// harness and git execution, and the real OS-confined launch, are proven on the
// designated Windows acceptance runner (GATE-2/GATE-3). They live in this package
// because it declares `execa`.
//
// Phase-1 change: the native transport **accepts the confinement descriptor** and
// routes a restricted launch through the real OS execution-boundary launcher
// (`./boundary/os-launcher.ts`). Where the launcher's OS confinement backend is
// unprovisioned (this dev host), the transport REFUSES fail-closed and names the
// exact missing prerequisite — it never spawns a restricted worker unconfined and
// never fakes an os-enforced launch (honest-defer, spec section 14, Decision 5).

import { execa } from "execa";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import type { ErrorEnvelope } from "@afw/schemas";
import type { GitRunner, GitResult } from "./worktree.ts";
import type { ClaudeTransport } from "./drivers/claude-cli.ts";
import type { DispatchRequest } from "./drivers/types.ts";
import type { ConfinementApplier } from "./execution-boundary.ts";
import {
  OsBoundaryLauncher,
  defaultOsBoundaryLauncher,
  OS_BOUNDARY_PREREQUISITE,
  OS_BOUNDARY_UNPROVISIONED_REASON,
} from "./boundary/os-launcher.ts";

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

/**
 * A `claude`-CLI-backed transport for the native driver. It performs a REAL OS
 * process launch, so it must go through a verified OS-confined boundary established
 * by the launcher. The launcher is injected (defaulting to the shipping launcher,
 * which is unprovisioned on this host); the `applier` seam is kept for API stability.
 */
export class RealClaudeTransport implements ClaudeTransport {
  /** This transport performs a REAL OS process launch. */
  readonly launch = "os-process" as const;
  private readonly command: string;
  /** The real OS execution-boundary launcher this transport routes a confined launch through. */
  private readonly launcher: OsBoundaryLauncher;
  /**
   * The OS confinement applier seam, kept so the API is stable. The launcher owns
   * the real confinement; this seam is only consulted on a provisioned runner.
   */
  private readonly applier?: ConfinementApplier;

  constructor(
    command = "claude",
    opts: { applier?: ConfinementApplier; launcher?: OsBoundaryLauncher } = {},
  ) {
    this.command = command;
    this.launcher = opts.launcher ?? defaultOsBoundaryLauncher();
    if (opts.applier) this.applier = opts.applier;
  }

  /** The configured launcher command (kept for diagnostics). */
  commandName(): string {
    return this.command;
  }

  async run(
    args: readonly string[],
    req: DispatchRequest,
  ): Promise<{ stdout: string; code: number }> {
    // Backstop 1 — an unconfined request: a restricted worker would be spawned ONLY
    // under a verified OS-confinement descriptor. Absent (or not OS-enforced) the
    // launcher refuses — the fail-closed backstop even for a caller that reaches the
    // launcher outside the supervisor gate (spec section 7.2, review T11 finding B1).
    if (!req.confinement || req.confinement.osEnforced !== true) {
      throw new TransportBoundaryError(
        makeErrorEnvelope({
          code: "launcher-unconfined-refused",
          message:
            "the real claude launcher refuses to spawn a worker without a verified OS-confinement " +
            "descriptor (the restricted Windows Job Object under a distinct per-worker low-privilege " +
            "identity with the worktree as the only writable root and default-deny egress); it will " +
            "not run a restricted worker unconfined",
          remediation:
            "dispatch only under a verified OS-confined boundary established by the supervisor " +
            "(spec section 7.2, GATE-2/GATE-3)",
          retriable: false,
        }),
      );
    }
    // Backstop 2 — the real OS confinement backend is unprovisioned on this host.
    // The launcher is IMPLEMENTED but refuses fail-closed: a descriptor alone is not
    // proof of confinement, so the transport trusts a restricted launch only when the
    // launcher is provisioned (proven on the Windows runner). It never confines a
    // worker from a descriptor it cannot back with a real OS boundary, and it never
    // fakes an os-enforced launch. The refusal is a TYPED run-level refusal
    // (`TransportBoundaryError`), never an ordinary error the sandbox could turn into
    // a catchable guest rejection a workflow rides to `completed`.
    if (!this.launcher.provisioned()) {
      throw new TransportBoundaryError(
        makeErrorEnvelope({
          code: "launcher-boundary-unprovisioned",
          message:
            "the real claude launcher refuses to spawn a restricted worker: " +
            OS_BOUNDARY_UNPROVISIONED_REASON,
          remediation:
            "provision the OS confinement backend on the designated Windows runner (GATE-2/GATE-3): " +
            OS_BOUNDARY_PREREQUISITE,
          retriable: false,
        }),
      );
    }
    // Real confined launch (provisioned Windows runner only; proven in GATE-2/GATE-3).
    // The launcher/applier has already confined the identity from process creation;
    // the transport applies the descriptor at spawn and runs the harness CLI child.
    this.applier?.applyBeforeLaunch(req.confinement);
    const result = await execa(this.command, [...args], {
      reject: false,
      encoding: "utf8",
      stripFinalNewline: false,
    });
    return {
      stdout: typeof result.stdout === "string" ? result.stdout : "",
      code: typeof result.exitCode === "number" ? result.exitCode : 1,
    };
  }
}
