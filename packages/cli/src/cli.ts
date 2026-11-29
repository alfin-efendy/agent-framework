#!/usr/bin/env bun
// The executable `afw` CLI entry (spec section 9.4).
//
// Wires the real dependencies — the work-root contract, the drivers (the `fake`
// driver plus the `claude-cli` and `acp-generic` drivers over real transports),
// the git-backed worktree runner, the trusted on-disk project policy and the
// `@afw/build` delegate — and runs the CLI core. The core itself is tested
// offline with the `fake` driver and a git test double; this entry is the real
// wiring the Windows acceptance runner exercises.

import * as path from "node:path";
import {
  FakeDriver,
  ClaudeCliDriver,
  AcpGenericDriver,
  RealGitRunner,
  RealClaudeTransport,
  ACP_TRANSPORT_UNIMPLEMENTED_REASON,
  type AcpTransport,
  type Grant,
} from "@afw/workflow";
import { bootstrapEnv, repoRoot } from "../../../scripts/env-bootstrap.ts";
import { Cli, type CallerChannel } from "./runner.ts";

/**
 * The real ACP transport (to a live `opencode acp` session) is itself UNIMPLEMENTED in
 * the shipping entry (review acceptance-r3 #10): it is wired and proven only on the
 * designated Windows acceptance runner (T11). Off that runner the standalone entry has
 * no ACP transport, so every method is an EXPLICIT honest deferral carrying the one
 * shared reason constant (`ACP_TRANSPORT_UNIMPLEMENTED_REASON`), exactly like the
 * OS-confinement deferral — never a vague "unavailable". SUITES reflects this exact
 * cause in the acp-live unsupported leg.
 */
const unimplementedAcpTransport: AcpTransport = {
  async sessionNew() {
    throw new Error(ACP_TRANSPORT_UNIMPLEMENTED_REASON);
  },
  async toolsList() {
    throw new Error(ACP_TRANSPORT_UNIMPLEMENTED_REASON);
  },
  async prompt() {
    throw new Error(ACP_TRANSPORT_UNIMPLEMENTED_REASON);
  },
};

/**
 * Select the control channel this invocation speaks on from its LAUNCH CONTEXT, not by
 * granting trusted-control to every invocation (review runtime-r3 #5). A parent-bound
 * worker is spawned by the supervisor with the parent-run marker (`AFW_PARENT_RUN_ID`)
 * injected into its environment; such an invocation routes through the `child-worker`
 * child-creation endpoint (where a missing/invalid credential is refused at the
 * receiver, and no owner-token lookup is granted). A genuine same-OS-user invocation
 * carries no parent-run marker and is `trusted-control`. (A confined worker that strips
 * its injected marker to appear trusted is prevented by the OS boundary itself, which
 * is honestly deferred in Phase 0; the receiver-side credential check and owner-token
 * restriction still fail-close every worker control verb.)
 */
function resolveCallerChannel(env: Record<string, string | undefined>): CallerChannel {
  return env["AFW_PARENT_RUN_ID"] !== undefined ? "child-worker" : "trusted-control";
}

/**
 * The trusted project policy is ALWAYS the on-disk `afw.policy.yaml` under the
 * repository root. A run requires it: the path is handed to the supervisor, which
 * reads it (fail-closed if missing/malformed). Write authority is never
 * substituted for a missing policy.
 */
function resolveProjectPolicy(root: string): Grant | string {
  return path.join(root, "afw.policy.yaml");
}

async function main(): Promise<void> {
  const env = bootstrapEnv();
  // Use the repository-root resolver (physical path, correct on Windows) rather
  // than a file URL's pathname, which prefixes a drive letter with a slash.
  const root = repoRoot();
  const cli = new Cli({
    workRoot: env.workRoot,
    repoDir: root,
    // The channel is selected from the LAUNCH CONTEXT, not granted to every invocation
    // (review runtime-r3 #5): a same-OS-user invocation (no parent-run marker) is
    // `trusted-control` with `--grant` as its own authority; a parent-bound worker
    // (carrying the injected parent-run marker) is `child-worker` and reaches the
    // supervisor through the child-creation endpoint, authenticated at the receiver,
    // never as a fresh top-level caller (section 9.4).
    callerChannel: resolveCallerChannel(process.env),
    projectPolicy: resolveProjectPolicy(root),
    drivers: {
      fake: new FakeDriver(),
      "claude-cli": new ClaudeCliDriver(new RealClaudeTransport()),
      "acp-generic": new AcpGenericDriver(unimplementedAcpTransport),
    },
    gitRunner: new RealGitRunner(),
    defaultDriverId: "claude-cli",
    sourceDir: path.join(root, "plugins", "afw"),
    targetsDir: path.join(root, "targets"),
    tempDir: env.dirs.tmp,
  });
  const result = await cli.exec(process.argv.slice(2));
  process.exit(result.code);
}

await main();
