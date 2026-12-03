// The detached-client proof artifact and its mechanism verifier (spec 8.4, 15 GATE-3;
// plan phase-1-wave-6-7 sections 4 W6-DETACH, 6 and 1.1 item 8).
//
// One artifact per creator (`detached-client-cli`, `-mcp`, `-library`) is written under
// `suites/gate-3/<revision>/detached/` by the leg run. It records what the real
// processes observed — never a bearer value and never a physical path — and the
// verifier below is THE rule that decides whether it establishes its leg. The leg run
// passes only when this verifier accepts the persisted artifact, and the gate runner
// re-applies the same verifier at finalize (it is injected as the leg's
// `LegArtifactVerifier`), so the pass and the finalize check can never disagree.
//
// The verifier is pure over the artifact except for one independent input: the git tree
// id of the COMMITTED install root and the digest of its server at the artifact's
// revision, read from git (injectable), which bind the MCP leg to the install root
// actually committed.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { evidenceDigest, gate3ArtifactPrefix, isGate3ArtifactPath, isRunId } from "@afw/schemas";
import type { ArtifactEvidence, LegArtifactVerifier, LegArtifactVerifiers, RequiredRealLeg } from "../lib/phase1.ts";
import { repoRoot } from "../../../scripts/env-bootstrap.ts";

/** The artifact format tag. */
export const DETACHED_PROOF_FORMAT = "afw-detached-client-proof/1";

/** The three creators of spec 8.4, in leg order. */
export const DETACHED_CREATORS = ["cli", "mcp", "library"] as const;
export type DetachedCreator = typeof DETACHED_CREATORS[number];

/** The GATE-3 real leg (and artifact mechanism) of a creator. */
export type DetachedMechanism = Extract<RequiredRealLeg, `detached-client-${string}`>;
export function mechanismOf(creator: DetachedCreator): DetachedMechanism {
  return `detached-client-${creator}` as DetachedMechanism;
}
export const DETACHED_MECHANISMS: readonly DetachedMechanism[] = DETACHED_CREATORS.map(mechanismOf);

/** The artifact's path relative to the work root: `suites/gate-3/<revision>/detached/client-<creator>.json`. */
export function detachedArtifactPath(revision: string, creator: DetachedCreator): string {
  return `${gate3ArtifactPrefix(revision)}detached/client-${creator}.json`;
}

/** The five always-on workflow tools the production service mounts (spec 8.3), sorted. */
export const MOUNTED_WORKFLOW_FAMILY = [
  "workflow_guide", "workflow_result", "workflow_run", "workflow_status", "workflow_stop",
] as const;
/** The installed server's distinct child-creation route (not one of the five). */
export const CHILD_CREATION_TOOL = "workflow_create_child";

/** The public driver id behind which the operator pre-registers the recording driver. */
export const SERVICE_DRIVER = "claude-cli";
/** A recording driver the operator registers under a NON-public id (never client-selectable). */
export const OPERATOR_ONLY_DRIVER = "operator-recorder";
/** The test driver id a client tries to select on a public route. */
export const CLIENT_TEST_DRIVER = "fake";

/** The committed install root the MCP creator runs, and the files the proof reads from it. */
export const INSTALLED_MCP = Object.freeze({
  root: "targets/portable/afw",
  launchConfig: ".mcp.json",
  server: "mcp/server.mjs",
  serverName: "afw",
});

/**
 * The proof milestones, in the order they must have happened. The other run is created
 * first, so the proof run's creator is the most recent creation when it is terminated.
 * The handoff is creator → second client: the second client is started with the pair
 * on its own private pipe and ACKNOWLEDGES it there (`second-client-acknowledged`, its
 * own receipt frame naming the proof run) while the creator is still alive; only then
 * is the creator killed (spec 8.4 "hand them to a fresh second client and disconnect the
 * creator process"; plan W6-DETACH step 3 "Hand both to a fresh second client, then
 * kill the creator").
 */
export const DETACHED_MILESTONES = [
  "service-ready",
  "other-run-created",
  "proof-run-created",
  "dispatch-held",
  "second-client-staged",
  "second-client-acknowledged",
  "creator-terminated",
  "negatives-checked",
  "second-client-status",
  "second-client-progress",
  "second-client-stop",
  "second-client-terminal",
  "second-client-read",
] as const;
export type DetachedMilestone = typeof DETACHED_MILESTONES[number];

/** The negative controls (spec 8.4: the id alone, another run's capability, the old owner-token path). */
export type NegativeControl = "id-alone" | "other-run-capability" | "other-run-pair" | "legacy-owner-token";
export type NegativeRoute = "ipc" | "trusted-control" | DetachedCreator;
export type ControlOp = "status" | "result" | "stop";

export interface DetachedNegative {
  readonly control: NegativeControl;
  /**
   * `ipc`: a raw authenticated same-user OS-local connection with no host attestation;
   * `trusted-control`: the same with the host attested by the `control-init` proof;
   * otherwise the creator's own surface.
   */
  readonly route: NegativeRoute;
  readonly op: ControlOp;
  readonly denied: boolean;
  /** The refusal code observed (empty when the operation was not refused). */
  readonly code: string;
}

export interface DetachedTestDriverRefusal {
  /** The driver id the client selected on the public creation route. */
  readonly selection: string;
  readonly route: DetachedCreator;
  readonly denied: boolean;
  readonly code: string;
  /** Run registry entries the attempt added (must be zero). */
  readonly runsCreated: number;
  /** Dispatches the operator's drivers recorded for the attempt (must be zero). */
  readonly dispatches: number;
}

/** What the detached-client proof observed for one creator. */
export interface DetachedProofArtifact {
  readonly format: typeof DETACHED_PROOF_FORMAT;
  readonly source: "production";
  readonly mechanism: DetachedMechanism;
  readonly revision: string;
  readonly creator: DetachedCreator;
  readonly platform: "windows" | "linux";
  readonly transport: "os-local";
  readonly service: {
    /** The production service entry: the `afw daemon` branch of `main(argv, serviceOptions)`. */
    readonly entry: "afw daemon";
    /** The host authority: the production `afw control-init` proof and a host policy file. */
    readonly hostAuthority: "control-init";
    readonly serviceDriver: typeof SERVICE_DRIVER;
    readonly operatorOnlyDriver: typeof OPERATOR_ONLY_DRIVER;
    /** The handler names the service mounted (observed through the trusted mount seam), sorted. */
    readonly mountedFamily: readonly string[];
    /** The creation scope of the separately routed child endpoint. */
    readonly childRouteScope: string;
  };
  /** MCP creator only: the committed install root that was materialized whole and launched. */
  readonly install?: {
    readonly root: string;
    /** The git tree id of the install root at the revision (every file was materialized from it). */
    readonly treeId: string;
    readonly server: string;
    /** The committed launch entry (`<root>/.mcp.json`) the server was started with. */
    readonly launch: { readonly command: string; readonly args: readonly string[]; readonly cwd: string };
    /** `sha-256:<hex>` over the server bytes that were launched. */
    readonly serverDigest: string;
  };
  /** MCP creator only: the tool names the installed server listed (creator and second client agree), sorted. */
  readonly mcpTools?: readonly string[];
  readonly runs: { readonly proof: string; readonly other: string };
  readonly timeline: readonly DetachedMilestone[];
  readonly held: {
    /** Dispatches the recording driver received for the proof run (exactly one, held open). */
    readonly proofDispatches: number;
    readonly pendingAfterCreatorTermination: boolean;
    readonly pendingAfterNegatives: boolean;
    /** The stop reached the held dispatch through its owning driver. */
    readonly cancelledByStop: boolean;
  };
  readonly creatorProcess: {
    /** `killed`: terminated by the proof while alive (required); `exited`: it ended on its own first. */
    readonly terminated: "killed" | "exited";
    readonly aliveAtTermination: boolean;
    /** The exit the OS reported for the creator (a kill ends it with SIGKILL). */
    readonly exit: { readonly code: number | null; readonly signal: string | null };
    /**
     * CLI only: the one-shot `afw run` verb completed (acknowledged creation, closed its
     * control connection, reached `process.exit`) and was parked there by an exit-time
     * hold, so the kill finds the creator process alive after the handoff.
     */
    readonly parkedAtExit: boolean;
  };
  readonly secondClient: {
    /** The surface the second client drives (the creator's own surface). */
    readonly surface: DetachedCreator;
    /** The run id in the second client's own private receipt acknowledgment (before the kill). */
    readonly acknowledgedRunId: string;
    /** The second client's processes (its control process and the surface processes it launched). */
    readonly processes: number;
    readonly status: { readonly runId: string; readonly runningTasks: number };
    readonly progress: { readonly notifications: number; readonly runId: string; readonly runningObserved: boolean };
    readonly stop: { readonly stopped: boolean };
    readonly terminal: { readonly viaWait: string; readonly viaRead: string };
  };
  readonly negatives: readonly DetachedNegative[];
  readonly testDrivers: readonly DetachedTestDriverRefusal[];
  readonly bearers: { readonly streamsScanned: number; readonly filesScanned: number; readonly findings: number };
}

/** The terminal run statuses (`RunStatus`); `running` is never terminal. */
export const TERMINAL_STATUSES = ["completed", "interrupted", "blocked", "failed"] as const;

type RequiredNegative = Pick<DetachedNegative, "control" | "route" | "op" | "code">;

const OPS: readonly ControlOp[] = ["status", "result", "stop"];

/**
 * The negative controls a creator's artifact must carry, each with the exact refusal
 * code: a raw same-user connection — attested as the trusted host or not — refuses
 * `unauthorized` (spec 8.1: no owner capability from a run id, "including on same-user
 * trusted-control"); the CLI refuses a run it holds no transferred capability for
 * client-side (`no-run-capability`) — including when a legacy owner token sits on disk —
 * and the daemon refuses a mismatched one.
 */
export function requiredNegatives(creator: DetachedCreator): readonly RequiredNegative[] {
  const out: RequiredNegative[] = [];
  for (const route of ["ipc", "trusted-control"] as const) {
    for (const op of OPS) {
      out.push({ control: "id-alone", route, op, code: "unauthorized" });
      out.push({ control: "other-run-capability", route, op, code: "unauthorized" });
    }
  }
  if (creator === "cli") {
    for (const op of OPS) {
      out.push({ control: "id-alone", route: "cli", op, code: "no-run-capability" });
      out.push({ control: "legacy-owner-token", route: "cli", op, code: "no-run-capability" });
    }
    out.push({ control: "other-run-pair", route: "cli", op: "status", code: "no-run-capability" });
    out.push({ control: "other-run-capability", route: "cli", op: "status", code: "unauthorized" });
    out.push({ control: "other-run-capability", route: "cli", op: "stop", code: "unauthorized" });
  } else if (creator === "mcp") {
    out.push({ control: "id-alone", route: "mcp", op: "status", code: "unauthorized" });
    out.push({ control: "id-alone", route: "mcp", op: "stop", code: "unauthorized" });
    out.push({ control: "other-run-pair", route: "mcp", op: "status", code: "unauthorized" });
    out.push({ control: "other-run-capability", route: "mcp", op: "status", code: "unauthorized" });
    out.push({ control: "other-run-capability", route: "mcp", op: "stop", code: "unauthorized" });
  } else {
    for (const op of ["status", "stop"] as const) {
      out.push({ control: "id-alone", route: "library", op, code: "unauthorized" });
      out.push({ control: "other-run-capability", route: "library", op, code: "unauthorized" });
    }
  }
  return out;
}

/** The client-selected test drivers each creator route must refuse, with the exact refusal code. */
export function requiredTestDriverRefusals(creator: DetachedCreator): readonly Pick<DetachedTestDriverRefusal, "selection" | "route" | "code">[] {
  return [
    { selection: CLIENT_TEST_DRIVER, route: creator, code: "unknown-driver" },
    { selection: OPERATOR_ONLY_DRIVER, route: creator, code: "driver-ineligible" },
  ];
}

/** The minimum number of captured process streams a leg scans for bearer material. */
export const MIN_SCANNED_STREAMS: Readonly<Record<DetachedCreator, number>> = Object.freeze({ cli: 20, mcp: 10, library: 8 });

/** `sha-256:<hex>` over raw bytes. */
export function bytesDigest(bytes: Uint8Array): string {
  return "sha-256:" + createHash("sha256").update(bytes).digest("hex");
}

/** A launch entry of an MCP manifest (`mcpServers.<name>`). */
export interface McpLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
}

/** Reads committed objects at a revision, independently of the artifact (`undefined` when unreadable). */
export interface CommittedReader {
  /** `sha-256:<hex>` over a committed file's bytes. */
  fileDigest(revision: string, repoRelativePath: string): string | undefined;
  /** The git object id of a committed directory tree. */
  treeId(revision: string, repoRelativePath: string): string | undefined;
  /** The committed launch entry of the installed MCP server (`<root>/.mcp.json`). */
  mcpLaunch(revision: string): McpLaunch | undefined;
}

/** A portable working directory: relative, forward slashes, no drive, no parent segment. */
export function isPortableCwd(cwd: unknown): cwd is string {
  return typeof cwd === "string" && cwd.length > 0 && !cwd.startsWith("/") && !cwd.includes("\\") &&
    !/^[A-Za-z]:/.test(cwd) && !cwd.split("/").includes("..");
}

/** A git environment that inherits no operator `GIT_*` redirection. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.toUpperCase().startsWith("GIT_")) env[key] = value;
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
}

function checkObjectName(revision: string, repoRelativePath: string): void {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) throw new Error("a committed read needs a complete git revision");
  if (!/^[A-Za-z0-9._/-]+$/.test(repoRelativePath) || repoRelativePath.includes("..")) throw new Error("unsafe repository path");
}

function git(args: readonly string[], root: string, input?: string): Buffer {
  return execFileSync("git", args, {
    cwd: root, env: gitEnv(), maxBuffer: 256 * 1024 * 1024, windowsHide: true,
    ...(input !== undefined ? { input } : {}), stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "ignore"],
  });
}

/** Read a committed file's raw bytes at a full revision (`git cat-file blob <rev>:<path>`). */
export function readCommittedBytes(revision: string, repoRelativePath: string, root = repoRoot()): Buffer {
  checkObjectName(revision, repoRelativePath);
  return git(["cat-file", "blob", `${revision}:${repoRelativePath}`], root);
}

/** The git tree id of a committed directory at a full revision. */
export function readCommittedTreeId(revision: string, repoRelativePath: string, root = repoRoot()): string {
  checkObjectName(revision, repoRelativePath);
  const id = git(["rev-parse", "--verify", "--quiet", `${revision}:${repoRelativePath}`], root).toString("utf8").trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id) || git(["cat-file", "-t", id], root).toString("utf8").trim() !== "tree") {
    throw new Error("not a committed tree");
  }
  return id;
}

/**
 * Every committed regular file under a directory at a full revision, as
 * `{ path (relative to the directory, POSIX), bytes }`, read through one
 * `git cat-file --batch`. A symlink, submodule or other non-regular entry is refused.
 */
export function readCommittedTree(revision: string, repoRelativePath: string, root = repoRoot()): Array<{ path: string; bytes: Buffer }> {
  checkObjectName(revision, repoRelativePath);
  const listing = git(["ls-tree", "-r", "-z", "--full-tree", revision, "--", repoRelativePath], root).toString("utf8");
  const entries = listing.split("\0").filter(Boolean).map((line) => {
    const match = /^(\d{6}) (\w+) ([a-f0-9]+)\t(.+)$/.exec(line);
    if (!match || match[1] !== "100644" && match[1] !== "100755" || match[2] !== "blob") throw new Error("the committed tree holds a non-regular entry");
    const full = match[4]!;
    if (!full.startsWith(repoRelativePath + "/")) throw new Error("an unexpected committed path");
    return { oid: match[3]!, path: full.slice(repoRelativePath.length + 1) };
  });
  if (entries.length === 0) throw new Error("the committed tree is empty");
  const batch = git(["cat-file", "--batch"], root, entries.map((e) => e.oid).join("\n") + "\n");
  const out: Array<{ path: string; bytes: Buffer }> = [];
  let offset = 0;
  for (const entry of entries) {
    const newline = batch.indexOf(10, offset);
    const header = batch.subarray(offset, newline).toString("utf8").split(" ");
    if (header[0] !== entry.oid || header[1] !== "blob") throw new Error("git returned an unexpected object");
    const size = Number(header[2]);
    out.push({ path: entry.path, bytes: Buffer.from(batch.subarray(newline + 1, newline + 1 + size)) });
    offset = newline + 1 + size + 1;
  }
  return out;
}

/** The default committed reader: the repository's own git object store. */
export const committedFromGit: CommittedReader = {
  fileDigest(revision, repoRelativePath) {
    try { return bytesDigest(readCommittedBytes(revision, repoRelativePath)); } catch { return undefined; }
  },
  treeId(revision, repoRelativePath) {
    try { return readCommittedTreeId(revision, repoRelativePath); } catch { return undefined; }
  },
  mcpLaunch(revision) {
    try { return committedMcpLaunch(revision); } catch { return undefined; }
  },
};

/** Parse the `afw` launch entry of an MCP manifest's text. */
export function parseMcpLaunch(text: string): { command: string; args: string[]; cwd: string } {
  const config = JSON.parse(text) as { mcpServers?: Record<string, { command?: unknown; args?: unknown; cwd?: unknown }> };
  const entry = config.mcpServers?.[INSTALLED_MCP.serverName];
  const args = entry?.args;
  if (!entry || typeof entry.command !== "string" || !Array.isArray(args) || !args.every((a) => typeof a === "string") ||
      typeof entry.cwd !== "string") {
    throw new Error("the MCP launch configuration has no usable afw entry");
  }
  return { command: entry.command, args: args as string[], cwd: entry.cwd };
}

/** The committed MCP launch entry (`<root>/.mcp.json` → `mcpServers.afw`) at a revision. */
export function committedMcpLaunch(revision: string, root = repoRoot()): { command: string; args: string[]; cwd: string } {
  return parseMcpLaunch(readCommittedBytes(revision, `${INSTALLED_MCP.root}/${INSTALLED_MCP.launchConfig}`, root).toString("utf8"));
}

/** Two launch entries are the same: command, the exact argv in order, and cwd. */
export function sameLaunch(a: unknown, b: McpLaunch): boolean {
  if (!isRecord(a) || Object.keys(a).sort().join(",") !== "args,command,cwd") return false;
  return a.command === b.command && a.cwd === b.cwd && Array.isArray(a.args) && sameList(a.args as string[], b.args);
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * THE detached-client rule: the reason the artifact does not establish its leg, or
 * undefined. Fail-closed on every field; the order of checks is not significant.
 */
export function verifyDetachedArtifact(
  raw: unknown,
  context: { readonly revision: string; readonly leg: string; readonly routes?: readonly unknown[] },
  committed: CommittedReader = committedFromGit,
): string | undefined {
  if (!isRecord(raw)) return "the artifact is not an object";
  const a = raw as unknown as DetachedProofArtifact;
  if (a.format !== DETACHED_PROOF_FORMAT) return "unknown artifact format";
  if (a.source !== "production") return "the artifact does not come from the production mechanism";
  if (typeof a.revision !== "string" || a.revision !== context.revision) return "the artifact is bound to another revision";
  if (!(DETACHED_CREATORS as readonly string[]).includes(a.creator)) return "unknown creator";
  if (a.mechanism !== mechanismOf(a.creator) || a.mechanism !== context.leg) return "the artifact establishes another mechanism than its leg";
  if ((context.routes ?? []).length > 0) return "the detached-client mechanism references no probe route";
  if (a.transport !== "os-local") return "the proof did not run over the OS-local control transport";
  if (a.platform !== "windows" && a.platform !== "linux") return "unknown platform";

  const s = a.service;
  if (!isRecord(s) || s.entry !== "afw daemon" || s.hostAuthority !== "control-init" ||
      s.serviceDriver !== SERVICE_DRIVER || s.operatorOnlyDriver !== OPERATOR_ONLY_DRIVER) {
    return "the service is not the production daemon with the operator-registered recording driver";
  }
  if (!Array.isArray(s.mountedFamily) || !sameList([...s.mountedFamily].sort(), MOUNTED_WORKFLOW_FAMILY)) {
    return "the service did not mount exactly the five workflow tools";
  }
  if (s.childRouteScope !== "child") return "the service's child-creation route is not the distinct child-only route";

  if (!isRecord(a.runs) || !isRunId(a.runs.proof) || !isRunId(a.runs.other) || a.runs.proof === a.runs.other) {
    return "the proof needs two distinct runs";
  }

  if (!Array.isArray(a.timeline) || !sameList(a.timeline, DETACHED_MILESTONES)) {
    return "the proof milestones are missing, repeated or out of order";
  }

  const h = a.held;
  if (!isRecord(h) || h.proofDispatches !== 1) return "the proof run did not hold exactly one real pending dispatch";
  if (h.pendingAfterCreatorTermination !== true) return "the held dispatch did not survive the creator";
  if (h.pendingAfterNegatives !== true) return "a negative control disturbed the held dispatch";
  if (h.cancelledByStop !== true) return "the stop did not reach the held dispatch";

  // Every creator — the one-shot CLI verb included — is KILLED while alive, after the
  // second client acknowledged the pair (plan W6-DETACH step 3; spec 8.4). A creator
  // that ended on its own is a failure, never a substitute for the kill.
  const c = a.creatorProcess;
  if (!isRecord(c) || !isRecord(c.exit)) return "the creator process was not terminated";
  if (c.terminated !== "killed" || c.aliveAtTermination !== true || c.exit.signal !== "SIGKILL" || c.exit.code !== null) {
    return "the creator was not killed while alive (a natural exit never substitutes for the kill)";
  }
  if (c.parkedAtExit !== (a.creator === "cli")) return "only the one-shot CLI creator is parked at its exit for the kill";

  const sc = a.secondClient;
  if (!isRecord(sc) || typeof sc.processes !== "number" || sc.processes < 1) return "no fresh second client ran";
  if (sc.surface !== a.creator) return "the second client drives another surface than its creator";
  if (sc.acknowledgedRunId !== a.runs.proof) return "the second client did not acknowledge the proof run's pair on its private pipe";
  if (!isRecord(sc.status) || sc.status.runId !== a.runs.proof || typeof sc.status.runningTasks !== "number" || sc.status.runningTasks < 1) {
    return "the second client did not observe the still-running operation on its card";
  }
  if (!isRecord(sc.progress) || typeof sc.progress.notifications !== "number" || sc.progress.notifications < 1 ||
      sc.progress.runId !== a.runs.proof || sc.progress.runningObserved !== true) {
    return "the second client received no progress for the run on its waiting result";
  }
  if (!isRecord(sc.stop) || sc.stop.stopped !== true) return "the second client did not stop the run";
  if (!isRecord(sc.terminal) || !(TERMINAL_STATUSES as readonly string[]).includes(sc.terminal.viaWait) ||
      sc.terminal.viaRead !== sc.terminal.viaWait) {
    return "the second client did not read one terminal outcome";
  }

  if (!Array.isArray(a.negatives)) return "the negative controls are missing";
  // A malformed record is its own reason, never read as a control that was not denied.
  if (a.negatives.some((n) => !isRecord(n) || typeof n.denied !== "boolean")) return "a negative control record is malformed";
  const notDenied = a.negatives.find((n) => !isRecord(n) || n.denied !== true);
  if (notDenied) return `a negative control was not denied: ${notDenied.control} on ${notDenied.route} ${notDenied.op}`;
  for (const required of requiredNegatives(a.creator)) {
    const match = a.negatives.filter((n) => n.control === required.control && n.route === required.route && n.op === required.op);
    if (match.length !== 1) return `negative control ${required.control} on ${required.route} ${required.op} is missing or repeated`;
    if (match[0]!.code !== required.code) {
      return `negative control ${required.control} on ${required.route} ${required.op} refused with ${match[0]!.code || "nothing"}, expected ${required.code}`;
    }
  }

  if (!Array.isArray(a.testDrivers)) return "the test-driver refusals are missing";
  // A malformed record is its own reason, never read as a driver that was not refused.
  if (a.testDrivers.some((t) => !isRecord(t) || typeof t.denied !== "boolean")) return "a test-driver refusal record is malformed";
  for (const required of requiredTestDriverRefusals(a.creator)) {
    const match = a.testDrivers.filter((t) => t.selection === required.selection && t.route === required.route);
    if (match.length !== 1) return `the client-selected driver ${required.selection} was not tried exactly once`;
    const t = match[0]!;
    if (t.denied !== true || t.code !== required.code) return `the client-selected driver ${required.selection} was not refused with ${required.code}`;
    if (t.runsCreated !== 0 || t.dispatches !== 0) return `the refused driver selection ${required.selection} still created a run or dispatched`;
  }
  if (a.testDrivers.some((t) => t.denied !== true)) return "a client-selected test driver was accepted";

  if (a.creator === "mcp") {
    const i = a.install;
    if (!isRecord(i) || i.root !== INSTALLED_MCP.root || i.server !== INSTALLED_MCP.server || !isRecord(i.launch) ||
        typeof i.serverDigest !== "string" || typeof i.treeId !== "string") {
      return "the MCP creator did not record the committed install root it launched";
    }
    const committedTree = committed.treeId(a.revision, INSTALLED_MCP.root);
    if (!committedTree || committedTree !== i.treeId) return "the materialized install root is not the committed one at this revision";
    const committedServer = committed.fileDigest(a.revision, `${INSTALLED_MCP.root}/${INSTALLED_MCP.server}`);
    if (!committedServer || committedServer !== i.serverDigest) return "the launched MCP server is not the committed install root at this revision";
    // The EXACT committed launch entry: command, argv in order, and a portable cwd.
    const committedLaunch = committed.mcpLaunch(a.revision);
    if (!committedLaunch || !sameLaunch(i.launch, committedLaunch)) return "the server was not started by the exact committed launch entry";
    if (i.launch.command !== "bun" || !isPortableCwd(i.launch.cwd) || !i.launch.args.includes(INSTALLED_MCP.server)) {
      return "the committed launch entry is not a portable bun launch of the installed server";
    }
    if (!Array.isArray(a.mcpTools)) return "the installed server's tool list is missing";
    const workflowTools = a.mcpTools.filter((name) => name.startsWith("workflow_")).sort();
    if (!sameList(workflowTools, [...MOUNTED_WORKFLOW_FAMILY, CHILD_CREATION_TOOL].sort())) {
      return "the installed server does not expose exactly the five workflow tools beside its child-creation route";
    }
  } else if (a.install !== undefined || a.mcpTools !== undefined) {
    return "only the MCP creator launches an install root";
  }

  const b = a.bearers;
  if (!isRecord(b) || typeof b.streamsScanned !== "number" || b.streamsScanned < MIN_SCANNED_STREAMS[a.creator] ||
      typeof b.filesScanned !== "number" || b.filesScanned < 1) {
    return "the bearer scan did not cover the proof's process streams and run state";
  }
  // Only a scan that found bearer material is a bearer finding: a missing or malformed
  // count is its own reason.
  if (!Number.isSafeInteger(b.findings) || b.findings < 0) return "the bearer scan's finding count is missing or malformed";
  if (b.findings !== 0) return "bearer material appeared in a process stream, a log or run state";
  return undefined;
}

/**
 * The three detached-client `LegArtifactVerifier`s, keyed by mechanism, for the gate
 * runner's injected `legArtifactVerifiers` (W67-INT merges them with the other
 * mechanisms' verifiers). The committed-digest reader is injectable for tests only.
 */
export function detachedLegArtifactVerifiers(
  committed: CommittedReader = committedFromGit,
): Pick<LegArtifactVerifiers, DetachedMechanism> {
  const verifier: LegArtifactVerifier = (artifact, context) => verifyDetachedArtifact(artifact, context, committed);
  return Object.freeze({
    "detached-client-cli": verifier,
    "detached-client-mcp": verifier,
    "detached-client-library": verifier,
  });
}

/** The typed artifact evidence a passing leg carries (`REQUIRED_LEG_EVIDENCE` MECHANISM). */
export function detachedArtifactEvidence(artifact: DetachedProofArtifact, path: string): ArtifactEvidence {
  if (!isGate3ArtifactPath(path, artifact.revision)) throw new Error("the artifact path is outside the revision's GATE-3 evidence directory");
  return { kind: "artifact", mechanism: artifact.mechanism, path, digest: evidenceDigest(artifact), source: "production" };
}
