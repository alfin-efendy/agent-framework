#!/usr/bin/env bun
// The executable `afw` CLI entry (spec section 9.4).
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  RealGitRunner,
  RunRegistry,
  digestToken,
  createOsLocalTransport,
  isModelFamily,
  MODEL_FAMILIES,
  productionRouteResolver,
  readProjectPolicy,
  type ModelFamily,
  type WorkflowDaemonOptions,
} from "@afw/workflow";
// The Windows confinement composition is imported from its own module (never through the
// workflow barrel); `createWindowsBoundary()` is its only production construction.
import { createWindowsBoundary } from "../../workflow/src/boundary/windows/index.ts";
import { SUPERVISOR_OBSERVER_AUTHORITY } from "../../workflow/src/boundary/windows/bootstrap-runner.ts";
import { buildAcpPeers, FALLBACK_ACP_PEERS } from "./acp-transport.ts";
import { bootstrapEnv, repoRoot } from "../../../scripts/env-bootstrap.ts";
import { Cli, parseArgs } from "./runner.ts";
import { readDaemonAddress } from "../../../scripts/daemon-address.ts";
import { inheritedPrivateControl, type PrivateControl, type PrivateControlInput } from "../../../scripts/private-control.ts";
import { OsControlDialer } from "./os-dialer.ts";
import { localHostAuthority, startDetachedService, verifierPath } from "./service.ts";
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

/** Provision a host integration proof over the inherited private channel. */
async function controlInit(verifier: string, worker: boolean, pipe: PrivateControl | undefined): Promise<number> {
  if (worker) {
    process.stderr.write("error: control-unauthorized: a worker cannot initialize operator control\n");
    return 1;
  }
  if (!pipe?.available()) {
    process.stderr.write("error: private-handoff-unavailable: designate an inherited private control pipe\n");
    return 1;
  }
  const secret = randomBytes(32).toString("hex");
  mkdirSync(path.dirname(verifier), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(verifier, digestToken(secret) + "\n", { flag: "wx", mode: 0o600 });
  } catch (err) {
    process.stderr.write((err as NodeJS.ErrnoException).code === "EEXIST"
      ? "error: control-already-initialized: present the existing proof using the private pipe\n"
      : "error: control-verifier-unavailable: verify the service work root is writable\n");
    return 1;
  }
  try {
    await pipe.deliver({ hostProof: secret });
  } catch {
    unlinkSync(verifier);
    process.stderr.write("error: private-handoff-undelivered: receipt of the host proof could not be verified\n");
    return 1;
  }
  return 0;
}

/** The format of the operator's trusted model table (model id → family). */
export const MODEL_TABLE_FORMAT = "afw-model-families/1" as const;

/** Where the operator records the trusted model table: outside the repository, under the work root. */
export function operatorModelTablePath(workRoot: string): string {
  return path.join(workRoot, "runner", "model-families.json");
}

/**
 * Read the operator's trusted model table (`{ "format": "afw-model-families/1",
 * "models": { "<model id>": "<family>" } }`, spec 11): the authoritative source of a
 * model's family for the runtime's cross-model admission, the runtime-minted review
 * receipt and the gate's review decision. Absent: an empty table, so every observed model
 * resolves to an unknown family (a cross-model pair and an independent review are then
 * refused, never assumed). Malformed, or naming a family outside the closed vocabulary:
 * throws (fail closed). Holds model ids and family names only, never a credential.
 */
export function readOperatorModelTable(workRoot: string): Readonly<Record<string, ModelFamily>> {
  const file = operatorModelTablePath(workRoot);
  if (!existsSync(file)) return Object.freeze({});
  const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the operator model table is not a JSON object");
  const record = raw as Record<string, unknown>;
  if (record.format !== MODEL_TABLE_FORMAT || Object.keys(record).some((key) => key !== "format" && key !== "models")) {
    throw new Error(`the operator model table must be { "format": "${MODEL_TABLE_FORMAT}", "models": { ... } }`);
  }
  const models = record.models;
  if (models === null || typeof models !== "object" || Array.isArray(models)) throw new Error("the operator model table carries no models object");
  const table: Record<string, ModelFamily> = {};
  for (const [model, family] of Object.entries(models as Record<string, unknown>)) {
    if (!model.trim() || typeof family !== "string" || !isModelFamily(family)) {
      throw new Error(`the operator model table maps ${JSON.stringify(model)} to an unknown family (known: ${MODEL_FAMILIES.join(", ")})`);
    }
    table[model] = family;
  }
  return Object.freeze(table);
}

/** The format of the operator's generic ACP peer selection. */
export const ACP_GENERIC_PEER_FORMAT = "afw-acp-generic-peer/1" as const;

/** Where the operator names the generic ACP client's peer: outside the repository, under the work root. */
export function operatorAcpGenericPeerPath(workRoot: string): string {
  return path.join(workRoot, "runner", "acp-generic-peer.json");
}

/**
 * Read the operator's generic ACP peer (`{ "format": "afw-acp-generic-peer/1", "peer":
 * "<shipped named peer>" }`, spec 3.2): the one named peer the generic ACP client drives —
 * one of the shipped fallback peers (`FALLBACK_ACP_PEERS`). Absent: undefined (no peer is
 * configured, so every `route.acp-generic.<peer>.peer` item stays missing). Malformed, or
 * naming a peer the composition does not ship: throws (fail closed). Holds a peer name only.
 */
export function readOperatorAcpGenericPeer(workRoot: string): keyof typeof FALLBACK_ACP_PEERS | undefined {
  const file = operatorAcpGenericPeerPath(workRoot);
  if (!existsSync(file)) return undefined;
  const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the operator's generic ACP peer is not a JSON object");
  const record = raw as Record<string, unknown>;
  if (record.format !== ACP_GENERIC_PEER_FORMAT || Object.keys(record).some((key) => key !== "format" && key !== "peer")) {
    throw new Error(`the operator's generic ACP peer must be { "format": "${ACP_GENERIC_PEER_FORMAT}", "peer": "<name>" }`);
  }
  const peer = record.peer;
  if (typeof peer !== "string" || !Object.hasOwn(FALLBACK_ACP_PEERS, peer)) {
    throw new Error(`the operator's generic ACP peer names an unknown peer (known: ${Object.keys(FALLBACK_ACP_PEERS).join(", ")})`);
  }
  return peer as keyof typeof FALLBACK_ACP_PEERS;
}

/**
 * The production daemon's confined-execution composition (spec 7.2, 11, Decision 5; plan
 * phase-1-wave-6-7 section 8): ONE real Windows boundary whose launcher every production
 * transport, the real ACP peers and the supervisor's confined dispatch open through, its
 * broker principal resolver, the trusted production route resolver, and the trusted
 * model-family configuration (the operator's model table; the daemon adds the committed
 * pins of the repository). On an unprovisioned runner (or off Windows) the launcher
 * refuses with the exact provisioning prerequisites, so a real worker is never launched
 * unconfined. Used only when the executable entry runs the daemon; a trusted offline
 * composition that calls `main(argv, serviceOptions)` supplies its own options instead.
 */
function productionDaemonOptions(workRoot: string): Partial<WorkflowDaemonOptions> {
  const boundary = createWindowsBoundary({ workRoot, observer: { ...SUPERVISOR_OBSERVER_AUTHORITY } });
  return {
    launcher: boundary.launcher,
    brokerPeer: boundary.brokerPeer,
    acpPeers: (() => {
      const generic = readOperatorAcpGenericPeer(workRoot);
      return buildAcpPeers({ launcher: boundary.launcher, receiptRoot: path.join(workRoot, "acp-receipts"), ...(generic ? { generic } : {}) });
    })(),
    routeResolver: productionRouteResolver(),
    modelRouting: { models: readOperatorModelTable(workRoot) },
  };
}

/** The executable and trusted offline service composition share this entry. */
export async function main(
  argv = process.argv.slice(2),
  serviceOptions?: Partial<WorkflowDaemonOptions>,
): Promise<number> {
  delete process.env.AFW_CONTROL_CREDENTIAL;
  const worker = process.env.AFW_PARENT_RUN_ID !== undefined || process.env.AFW_CHILD_CREDENTIAL !== undefined;
  const env = bootstrapEnv();
  const root = repoRoot();
  const projectPolicy = path.join(root, "afw.policy.yaml");
  const pipe = worker ? undefined : inheritedPrivateControl();
  if (argv[0] === "control-init") {
    if (argv.length !== 1) {
      process.stderr.write("Usage: afw control-init\n");
      return 2;
    }
    return controlInit(verifierPath(env.workRoot), worker, pipe);
  }
  if (argv[0] === "daemon") {
    const { flags, positionals } = parseArgs(argv);
    if (worker || positionals.length || Object.entries(flags).some(([key, value]) =>
      (key !== "project-policy" && key !== "host-policy") || typeof value !== "string")) {
      process.stderr.write("error: daemon-configuration: use afw daemon [--project-policy path] [--host-policy path]\n");
      return 1;
    }
    try {
      const hostPolicy = typeof flags["host-policy"] === "string" ? readProjectPolicy(flags["host-policy"]) : undefined;
      // The trusted seam: the executable entry injects the production composition; a
      // trusted offline composition passes its own service options and nothing is implied.
      const composition = serviceOptions ?? productionDaemonOptions(env.workRoot);
      const daemon = await startDetachedService({
        workRoot: env.workRoot, repoDir: root, defaultDriverId: "claude-cli",
        projectPolicy: typeof flags["project-policy"] === "string" ? flags["project-policy"] : projectPolicy,
        ...(hostPolicy ? localHostAuthority(env.workRoot, hostPolicy) : {}),
        ...composition,
      });
      await new Promise<void>((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
      });
      await daemon.close();
      return 0;
    } catch {
      process.stderr.write("error: daemon-unavailable: the detached supervisor could not start\n");
      return 1;
    }
  }
  const controls = ["run", "status", "result", "stop", "resume", "answer", "approve", "watch"];
  let input: PrivateControlInput = {};
  if (pipe && argv[0] !== undefined && controls.includes(argv[0])) {
    try { input = await pipe.input(); }
    catch {
      process.stderr.write("error: private-control-unavailable: private input could not be read\n");
      return 1;
    }
  }
  const registry = new RunRegistry(env.workRoot);
  const transport = createOsLocalTransport();
  const cli = new Cli({
    workRoot: env.workRoot,
    repoDir: root,
    ...(worker ? { callerChannel: "child-worker", childReceiverAvailable: false } : {}),
    projectPolicy,
    drivers: {},
    gitRunner: new RealGitRunner(),
    defaultDriverId: "claude-cli",
    sourceDir: path.join(root, "plugins", "afw"),
    targetsDir: path.join(root, "targets"),
    tempDir: env.dirs.tmp,
    dialer: new OsControlDialer({
      transport, registry, creationAddress: () => readDaemonAddress(env.workRoot),
      requirePrivateDescriptor: true,
      ...(input.hostProof ? { hostProof: input.hostProof } : {}),
      ...(pipe ? { privateDescriptor: (pair) => pipe.deliver(pair), verifyPrivateDescriptor: () => pipe.available() } : {}),
    }),
    capabilityProvider: (runId) => input.runId === runId ? input.runCapability : undefined,
    gcRegistry: registry,
    retentionMs: Number(process.env.AFW_GC_RETENTION_MS ?? 14 * 24 * 60 * 60 * 1000),
    doctorInventory: buildDoctorInventory(env.dirs.homes),
  });
  try { return (await cli.exec(argv)).code; }
  finally { await transport.close(); }
}

if (import.meta.main) process.exit(await main());
