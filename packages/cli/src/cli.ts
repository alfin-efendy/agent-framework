#!/usr/bin/env bun
// The executable `afw` CLI entry (spec section 9.4).
//
// Wires the real dependencies — the work-root contract, the drivers (the `fake`
// driver plus the `claude-cli` and `acp-generic` drivers over real transports),
// the git-backed worktree runner, the trusted on-disk project policy and the
// `@afw/build` delegate — and runs the CLI core. The core itself is tested
// offline with the `fake` driver and a git test double; this entry is the real
// wiring the Windows acceptance runner exercises.

import { FakeDriver } from "../../workflow/src/drivers/fake.ts";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  ClaudeCliDriver,
  AcpGenericDriver,
  RealGitRunner,
  RealClaudeTransport,
  RunRegistry,
  digestToken,
  type Grant,
} from "@afw/workflow";
import { bootstrapEnv, repoRoot } from "../../../scripts/env-bootstrap.ts";
import { Cli, CONTROL_SETUP_GUIDANCE } from "./runner.ts";
import { OpenCodeAcpTransport } from "./acp-transport.ts";
import {
  DefaultDoctorInventory,
  type DoctorFs,
  type DoctorInventory,
  type HarnessDescriptor,
  type VersionProbe,
} from "./doctor.ts";

/** The target harnesses doctor inventories, keyed by driver id (program design 10). */
const DOCTOR_HARNESS_IDS = [
  "claude-cli",
  "codex",
  "agy",
  "opencode",
  "hermes",
  "pi",
  "copilot",
  "acp-generic",
] as const;

/**
 * Build the read-only doctor inventory. Harness homes are the per-harness isolated
 * homes under the work root (BYOK). The inventory records only where a credential
 * COMES FROM (the presence of a config indicator), never the secret — the declared
 * credential paths are passed in solely so the file-access discipline keeps away
 * from them; they are never opened.
 */
function buildDoctorInventory(homesRoot: string): DoctorInventory {
  const fs: DoctorFs = {
    exists: (p) => existsSync(p),
    // The default inventory never calls readText on a credential path; provided for completeness.
    readText: (p) => readFileSync(p, "utf8"),
    list: (p) => {
      try {
        return readdirSync(p);
      } catch {
        return [];
      }
    },
  };
  const version: VersionProbe = (executable) => {
    try {
      const result = Bun.spawnSync([executable, "--version"], { stdout: "pipe", stderr: "ignore" });
      if (result.exitCode !== 0) return undefined;
      const line = result.stdout.toString().trim().split("\n")[0]?.trim();
      return line || undefined;
    } catch {
      return undefined;
    }
  };
  const harnesses: HarnessDescriptor[] = DOCTOR_HARNESS_IDS.map((id) => {
    const home = path.join(homesRoot, id);
    return {
      id,
      executable: id === "claude-cli" ? "claude" : id === "acp-generic" ? "opencode" : id,
      home,
      // The source indicators are non-secret config markers; the credential store is
      // listed only so the inventory keeps away from it (it is never opened or statted).
      // The two transports every target harness can carry authority on are the API key
      // (env presence) and the interactive OAuth/config login (config presence).
      transports: [
        { transport: "api", sourceEnvVar: `${id.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase()}_API_KEY`,
          sourceConfigPath: path.join(home, "config.json") },
        { transport: "oauth", sourceConfigPath: path.join(home, "oauth.json") },
      ],
      credentialPaths: [path.join(home, "auth"), path.join(home, "credentials.json")],
      pluginsDir: path.join(home, "plugins"),
    };
  });
  // Executable availability is established independently of the isolated home: a
  // prepared home with no binary is NOT installed, and an available binary with a
  // fresh home still is. `Bun.which` resolves the executable on PATH without reading
  // any file under the home.
  const executableAvailable = (executable: string): boolean => {
    try {
      return Bun.which(executable) !== null;
    } catch {
      return false;
    }
  };
  return new DefaultDoctorInventory({ harnesses, fs, version, env: process.env, executableAvailable });
}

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
      "acp-generic": new AcpGenericDriver(new OpenCodeAcpTransport(env.dirs.runs)),
    },
    gitRunner: new RealGitRunner(),
    defaultDriverId: "claude-cli",
    sourceDir: path.join(root, "plugins", "afw"),
    targetsDir: path.join(root, "targets"),
    tempDir: env.dirs.tmp,
    // Read-only inventory (`afw doctor`) and run-ownership-protocol collection
    // (`afw gc`): neither needs the detached daemon. The detached-supervisor IPC
    // dialer that reroutes run/status/result/stop/resume/answer/approve/watch over
    // authenticated IPC is the shipped `OsControlDialer` (`./os-dialer.ts`), dialing a
    // daemon composed via `createWorkflowDaemon` on `createOsLocalTransport` (both proven
    // cross-process in `packages/cli/test/os-dialer.test.ts` and
    // `packages/workflow/test/os-local-detached.test.ts`). Wiring it in here is the
    // detached-service assembly: (1) an `afw daemon` service command that composes the
    // daemon on the OS transport and publishes its control address; (2) injecting
    // `{ dialer: new OsControlDialer({ transport, creationAddress, registry, hostEvidence }) }`
    // here so the control verbs reroute to that daemon; both need the operator's BYOK
    // host-integration ceiling (a resolved grant for the attested host evidence) and are
    // exercised only on the Windows acceptance runner. Until that assembly lands the
    // control verbs use the retained in-process path.
    gcRegistry: new RunRegistry(env.workRoot),
    retentionMs: Number(process.env.AFW_GC_RETENTION_MS ?? 14 * 24 * 60 * 60 * 1000),
    doctorInventory: buildDoctorInventory(env.dirs.homes),
  });
  const result = await cli.exec(argv, credential);
  process.exit(result.code);
}

await main();
