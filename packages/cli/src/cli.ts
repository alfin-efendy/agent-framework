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
  type AcpTransport,
  type Grant,
} from "@afw/workflow";
import { bootstrapEnv, repoRoot } from "../../../scripts/env-bootstrap.ts";
import { Cli } from "./runner.ts";

/** The real ACP transport is proven on the Windows runner (T11); fail closed off it. */
const unavailableAcpTransport: AcpTransport = {
  async sessionNew() {
    throw new Error(
      "the real ACP transport to `opencode acp` is exercised on the designated Windows " +
        "acceptance runner (T11); it is not available in this standalone entry.",
    );
  },
  async toolsList() {
    throw new Error("real ACP transport unavailable off the acceptance runner");
  },
  async prompt() {
    throw new Error("real ACP transport unavailable off the acceptance runner");
  },
};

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
    projectPolicy: resolveProjectPolicy(root),
    drivers: {
      fake: new FakeDriver(),
      "claude-cli": new ClaudeCliDriver(new RealClaudeTransport()),
      "acp-generic": new AcpGenericDriver(unavailableAcpTransport),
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
