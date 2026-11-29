#!/usr/bin/env bun
// The executable `afw` CLI entry (spec section 9.4).
//
// Wires the real dependencies — the work-root contract, the drivers (the `fake`
// driver plus the `claude-cli` and `acp-generic` drivers over real transports),
// the git-backed worktree runner, the trusted on-disk project policy and the
// `@afw/build` delegate — and runs the CLI core. The core itself is tested
// offline with the `fake` driver and a git test double; this entry is the real
// wiring the Windows acceptance runner exercises.

import { readFileSync } from "node:fs";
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
import { Cli } from "./runner.ts";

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

/** Load the operator-provisioned verifier from trusted repository metadata. */
function readControlCredentialDigest(root: string): string | undefined {
  try {
    return readFileSync(path.join(root, ".git", "afw-control.sha256"), "utf8").trim();
  } catch {
    return undefined;
  }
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
  // The presentation value is scoped to this receiver and must not reach a
  // driver, launcher or git subprocess through inheritance.
  const credential = process.env.AFW_CONTROL_CREDENTIAL;
  delete process.env.AFW_CONTROL_CREDENTIAL;
  const worker = process.env.AFW_PARENT_RUN_ID !== undefined || process.env.AFW_CHILD_CREDENTIAL !== undefined;

  const env = bootstrapEnv();
  // Use the repository-root resolver (physical path, correct on Windows) rather
  // than a file URL's pathname, which prefixes a drive letter with a slash.
  const root = repoRoot();
  const controlCredentialDigest = worker || !credential ? undefined : readControlCredentialDigest(root);
  const cli = new Cli({
    workRoot: env.workRoot,
    repoDir: root,
    // Worker hints can narrow the route. This process has no connection to
    // the supervisor that issued the worker credential.
    ...(worker ? { callerChannel: "child-worker", childReceiverAvailable: false } : {}),
    ...(controlCredentialDigest === undefined ? {} : { controlCredentialDigest }),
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
  const result = await cli.exec(process.argv.slice(2), credential);
  process.exit(result.code);
}

await main();
