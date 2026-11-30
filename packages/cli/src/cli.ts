#!/usr/bin/env bun
// The executable `afw` CLI entry (spec section 9.4).
//
// Wires the real dependencies — the work-root contract, the drivers (the `fake`
// driver plus the `claude-cli` and `acp-generic` drivers over real transports),
// the git-backed worktree runner, the trusted on-disk project policy and the
// `@afw/build` delegate — and runs the CLI core. The core itself is tested
// offline with the `fake` driver and a git test double; this entry is the real
// wiring the Windows acceptance runner exercises.

import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  FakeDriver,
  ClaudeCliDriver,
  AcpGenericDriver,
  RealGitRunner,
  RealClaudeTransport,
  digestToken,
  ACP_TRANSPORT_UNIMPLEMENTED_REASON,
  type AcpTransport,
  type Grant,
} from "@afw/workflow";
import { bootstrapEnv, repoRoot } from "../../../scripts/env-bootstrap.ts";
import { Cli, CONTROL_SETUP_GUIDANCE } from "./runner.ts";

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
function readControlCredentialDigest(verifier: string): string | undefined {
  try {
    return readFileSync(verifier, "utf8").trim();
  } catch {
    return undefined;
  }
}

/** Provision once, before the first authenticated run can issue a child credential. */
function controlInit(verifier: string, worker: boolean): number {
  if (worker) {
    process.stderr.write("error: control-unauthorized: a worker cannot initialize operator control\n");
    return 1;
  }
  const secret = randomBytes(32).toString("hex");
  try {
    writeFileSync(verifier, `${digestToken(secret)}\n`, { flag: "wx", mode: 0o600 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    process.stderr.write(code === "EEXIST"
      ? "error: control is already initialized. Present the original credential via AFW_CONTROL_CREDENTIAL.\n"
      : `error: could not create the control verifier (${code}). Run setup in the writable primary checkout.\n`);
    return 1;
  }
  // Keep stdout suitable for direct capture into the operator's shell environment.
  process.stderr.write("Keep the credential private and present it via AFW_CONTROL_CREDENTIAL. It is issued only once.\n");
  process.stdout.write(`${secret}\n`);
  return 0;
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
  const verifier = path.join(root, ".git", "afw-control.sha256");
  const argv = process.argv.slice(2);
  if (argv[0] === "control-init") {
    if (argv.length !== 1) {
      process.stderr.write(`Usage: afw control-init\n${CONTROL_SETUP_GUIDANCE}\n`);
      process.exitCode = 2;
    } else {
      process.exitCode = controlInit(verifier, worker);
    }
    return;
  }
  const controlCredentialDigest = worker || !credential ? undefined : readControlCredentialDigest(verifier);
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
  const result = await cli.exec(argv, credential);
  process.exit(result.code);
}

await main();
