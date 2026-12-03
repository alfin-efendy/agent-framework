// The detached-client proof for one creator (spec 8.4; plan phase-1-wave-6-7 W6-DETACH).
//
// Real processes over the real OS-local transport, a real kill, and the model as the
// only double:
//
//   1. an isolated PRODUCTION service (`afw daemon` through `main(argv, serviceOptions)`,
//      host authority from a real `afw control-init`) with the operator's recording
//      driver pre-registered behind the public `claude-cli` id;
//   2. the creator — the `afw` executable, the COMMITTED installed MCP server, or a
//      library-embedded process — creates two runs; the private (id, capability) pair
//      reaches this proof (the trusted launcher) only on the creator's inherited private
//      pipe, and the proof run's single dispatch is HELD open by the recording driver;
//   3. the pair is handed to a FRESH second client on ITS inherited private pipe, and the
//      second client acknowledges it there (its own receipt frame naming the run) while
//      the creator is still alive; only then is the creator KILLED while alive and
//      observed dead by SIGKILL (spec 8.4 "hand them to a fresh second client and
//      disconnect the creator process"; plan W6-DETACH step 3 "then kill the creator").
//      The one-shot `afw run` verb, which returns as soon as creation is acknowledged
//      (spec 8.2), is parked at `process.exit` by an exit-time hold so the kill finds it
//      alive — a natural exit fails the leg;
//   4. the negative controls run against the still-held run (the id alone, another
//      run's capability or pair, the removed owner-token path, client-selected test
//      drivers), then the second client is released: holding only the pair, it reads the
//      card, waits on the result while receiving progress, stops the run and reads the
//      terminal outcome through the creator's own surface.
//
// The observations become the leg's artifact; the leg passes only when THE verifier
// (`verifyDetachedArtifact`) accepts the persisted artifact. Every captured process
// stream, every file of the isolated run state and the artifact itself are scanned for
// the bearer values (host proof and both capabilities), which exist only in memory here.

import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { isRunId } from "@afw/schemas";
import { createOsLocalTransport, RunRegistry, type OsLocalTransport, type RunHandoff } from "@afw/workflow";
import {
  bytesDigest,
  CLIENT_TEST_DRIVER,
  committedMcpLaunch,
  DETACHED_PROOF_FORMAT,
  detachedArtifactPath,
  INSTALLED_MCP,
  mechanismOf,
  OPERATOR_ONLY_DRIVER,
  readCommittedTree,
  readCommittedTreeId,
  sameLaunch,
  SERVICE_DRIVER,
  type ControlOp,
  type DetachedCreator,
  type DetachedMilestone,
  type DetachedNegative,
  type DetachedProofArtifact,
  type DetachedTestDriverRefusal,
} from "./artifact.ts";
import { probeNegatives } from "./ipc-probe.ts";
import { HELD_SCRIPT } from "./library-client.ts";
import { McpStdioClient } from "./mcp-client.ts";
import { ChildPool, delay, isolatedEnv, poll, spawnPlain, spawnPrivate, type TrackedChild } from "./process.ts";
import {
  DISPATCH_EVENTS_FILE, MOUNTED_FAMILY_FILE, OPERATOR_DIR, type DispatchEvent, type MountedFamilyReport,
} from "./service.ts";

/** What the proof needs from its caller (a subset of the Phase-1 context; no provisioning). */
export interface DetachedProofContext {
  /** The physical external work root: evidence is written under it, scratch state under `<workRoot>/tmp`. */
  readonly workRoot: string;
  readonly repoRoot: string;
  /** The clean revision the artifact binds (and the committed install root is read at). */
  readonly revision: string;
  readonly signal?: AbortSignal;
}

/** The entries the proof launches; the defaults are the shipped ones (overridden only by self-tests of a single step). */
export interface DetachedEntries {
  readonly cli: string;
  readonly daemon: string;
  readonly library: string;
  readonly second: string;
  /** The exit-time hold preloaded into the CLI creator ("" runs it without one: self-test laundering only). */
  readonly exitHold: string;
}
// The leg run (`runDetachedProof`) always uses `defaultEntries`; only the self-test's
// single-step laundering and mutation checks construct a session with other entries.

export function defaultEntries(repoRoot: string): DetachedEntries {
  const here = path.join(repoRoot, "tests", "acceptance", "detached");
  return {
    cli: path.join(repoRoot, "packages", "cli", "src", "cli.ts"),
    daemon: path.join(here, "daemon.ts"),
    library: path.join(here, "library-client.ts"),
    second: path.join(here, "second-client.ts"),
    exitHold: path.join(here, "exit-hold.ts"),
  };
}

export interface DetachedProofResult {
  readonly artifact: DetachedProofArtifact;
  /** The artifact's path relative to the work root. */
  readonly artifactPath: string;
  /** Whether every child was reaped and the scratch state removed. */
  readonly cleanedUp: boolean;
}

const STEP_MS = 30_000;
const CREATOR_LETTER: Readonly<Record<DetachedCreator, string>> = { cli: "c", mcp: "m", library: "l" };

function isPair(value: unknown): value is RunHandoff {
  const pair = value as { runId?: unknown; runCapability?: unknown } | null;
  return isRunId(pair?.runId) && typeof pair?.runCapability === "string" && /^[a-f0-9]{64}$/.test(pair.runCapability);
}

/** The typed refusal code the `afw` executable printed (`error: <code>: ...`), or "". */
export function cliErrorCode(stderr: string): string {
  return /^error: ([a-z0-9][a-z0-9_-]*):/m.exec(stderr)?.[1] ?? "";
}

/** Remove a directory tree, clearing read-only bits (git objects on Windows) on a retry. */
export function removeTree(dir: string): boolean {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      const walk = (p: string) => {
        try {
          const st = statSync(p);
          chmodSync(p, st.isDirectory() ? 0o777 : 0o666);
          if (st.isDirectory()) for (const name of readdirSync(p)) walk(path.join(p, name));
        } catch { /* best effort */ }
      };
      walk(dir);
    }
    if (!existsSync(dir)) return true;
    Bun.sleepSync(150 * (attempt + 1));
  }
  return !existsSync(dir);
}

/** One proof session: an isolated work root, its service and every process of the leg. */
export class ProofSession {
  readonly creator: DetachedCreator;
  readonly ctx: DetachedProofContext;
  readonly entries: DetachedEntries;
  readonly scratch: string;
  /** The isolated work root every child runs under (its own registry, control address and run state). */
  readonly root: string;
  readonly pool = new ChildPool();
  readonly env: Record<string, string>;
  readonly bun = process.execPath;
  readonly timeline: DetachedMilestone[] = [];
  readonly negatives: DetachedNegative[] = [];
  readonly testDrivers: DetachedTestDriverRefusal[] = [];
  /** Bearer values seen by this proof (in memory only), for the leak scan. */
  readonly secrets = new Set<string>();
  hostProof = "";
  address = "";
  mounted: MountedFamilyReport | undefined;
  transport: OsLocalTransport | undefined;

  constructor(creator: DetachedCreator, ctx: DetachedProofContext, entries: DetachedEntries = defaultEntries(ctx.repoRoot)) {
    this.creator = creator;
    this.ctx = ctx;
    this.entries = entries;
    const tmp = path.join(ctx.workRoot, "tmp");
    mkdirSync(tmp, { recursive: true });
    this.scratch = mkdtempSync(path.join(tmp, `d${CREATOR_LETTER[creator]}-`));
    this.root = path.join(this.scratch, "r");
    mkdirSync(this.root, { recursive: true });
    this.env = isolatedEnv(this.root);
  }

  mark(milestone: DetachedMilestone): void {
    this.timeline.push(milestone);
  }

  checkAbort(): void {
    if (this.ctx.signal?.aborted) throw new Error("the detached-client proof was aborted");
  }

  // ---- the isolated service ---------------------------------------------------------

  /** The real `afw control-init`: the host proof arrives only on the private pipe. */
  async controlInit(): Promise<void> {
    const child = spawnPrivate(this.pool, "control-init", [this.bun, "--no-env-file", this.entries.cli, "control-init"],
      { cwd: this.root, env: this.env });
    const exit = await child.waitExit(STEP_MS);
    const proof = (child.received[0] as { hostProof?: unknown } | undefined)?.hostProof;
    if (exit.code !== 0 || typeof proof !== "string" || !proof) throw new Error("afw control-init did not deliver a private host proof");
    this.hostProof = proof;
    this.secrets.add(proof);
  }

  /** Start the isolated production service and wait for its published address and mounted family. */
  async startService(): Promise<TrackedChild> {
    const service = spawnPlain(this.pool, "service", [this.bun, "--no-env-file", this.entries.daemon], { cwd: this.root, env: this.env });
    const addressFile = path.join(this.root, "control", "daemon.addr");
    this.address = await poll(async () => {
      if (!service.alive) {
        // Report its stderr only once drained (its last lines may still be in the pipe at exit).
        await service.waitExit(STEP_MS).catch(() => undefined);
        throw new Error(`the isolated service exited: ${service.stderr.trim().slice(0, 400)}`);
      }
      try { return readFileSync(addressFile, "utf8").trim() || undefined; } catch { return undefined; }
    }, STEP_MS, "the isolated service's published address");
    this.mounted = JSON.parse(readFileSync(path.join(this.root, OPERATOR_DIR, MOUNTED_FAMILY_FILE), "utf8")) as MountedFamilyReport;
    this.transport = createOsLocalTransport();
    this.mark("service-ready");
    return service;
  }

  /** The operator-side driver lifecycle events. */
  events(): DispatchEvent[] {
    const text = readFileSync(path.join(this.root, OPERATOR_DIR, DISPATCH_EVENTS_FILE), "utf8");
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as DispatchEvent);
  }

  async counts(): Promise<{ readonly runs: number; readonly dispatches: number }> {
    return {
      runs: (await new RunRegistry(this.root).list()).length,
      dispatches: this.events().filter((e) => e.event === "dispatch").length,
    };
  }

  /** The proof run's dispatch, held open (dispatched and never cancelled), or undefined. */
  heldDispatch(runId: string): DispatchEvent | undefined {
    const events = this.events();
    const dispatches = events.filter((e) => e.event === "dispatch" && e.runId === runId);
    if (dispatches.length !== 1) return undefined;
    return events.some((e) => e.event === "cancel" && e.opId === dispatches[0]!.opId) ? undefined : dispatches[0];
  }

  /** Raw dial to the published address over an authenticated same-user OS-local connection (no host proof). */
  dialService = () => this.transport!.connect({ address: this.address });
  /** The same, with the host attested by the private `control-init` proof (same-user trusted control). */
  dialAttested = () => this.transport!.connect({ address: this.address }, { hostProof: this.hostProof });

  pairFrom(child: TrackedChild, runId?: string): RunHandoff {
    const pair = child.received.filter(isPair).find((p) => runId === undefined || p.runId === runId);
    if (!pair) throw new Error(`${child.label} delivered no private pair${runId ? ` for ${runId}` : ""}`);
    this.secrets.add(pair.runCapability);
    return pair;
  }

  // ---- the `afw` executable -----------------------------------------------------------

  cli(label: string, args: readonly string[], input: Readonly<Record<string, string>>): TrackedChild {
    return spawnPrivate(this.pool, label, [this.bun, "--no-env-file", this.entries.cli, ...args], { cwd: this.root, env: this.env }, input);
  }

  async cliOnce(label: string, args: readonly string[], input: Readonly<Record<string, string>>) {
    const child = this.cli(label, args, input);
    const exit = await child.waitExit(STEP_MS);
    return { child, code: exit.code, stdout: child.stdout, stderr: child.stderr };
  }

  // ---- the installed MCP server -------------------------------------------------------

  installRoot = "";
  launch: { command: string; args: string[]; cwd: string } | undefined;
  serverDigest = "";
  treeId = "";

  /**
   * Materialize the WHOLE committed install root at the revision (every file from its
   * git tree, never the possibly-regenerating working copy) and read its committed
   * launch entry, exactly as an installed harness would launch it.
   */
  materializeInstall(): void {
    this.treeId = readCommittedTreeId(this.ctx.revision, INSTALLED_MCP.root, this.ctx.repoRoot);
    this.launch = committedMcpLaunch(this.ctx.revision, this.ctx.repoRoot);
    if (this.launch.command !== "bun") throw new Error("the committed MCP launch entry does not run bun");
    this.installRoot = path.join(this.scratch, "i", path.basename(INSTALLED_MCP.root));
    for (const file of readCommittedTree(this.ctx.revision, INSTALLED_MCP.root, this.ctx.repoRoot)) {
      const target = path.join(this.installRoot, ...file.path.split("/"));
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, file.bytes);
    }
    this.serverDigest = bytesDigest(readFileSync(path.join(this.installRoot, ...INSTALLED_MCP.server.split("/"))));
  }

  mcp(label: string, input: Readonly<Record<string, string>>): { child: TrackedChild; client: McpStdioClient } {
    const launch = this.launch!;
    const child = spawnPrivate(this.pool, label, [this.bun, ...launch.args],
      { cwd: path.resolve(this.installRoot, launch.cwd), env: this.env }, input);
    return { child, client: new McpStdioClient(child) };
  }

  // ---- the library ---------------------------------------------------------------------

  library(label: string, args: readonly string[], input: Readonly<Record<string, string>>): TrackedChild {
    return spawnPrivate(this.pool, label, [this.bun, "--no-env-file", this.entries.library, ...args], { cwd: this.root, env: this.env }, input);
  }

  // ---- teardown ------------------------------------------------------------------------

  async dispose(): Promise<boolean> {
    await this.pool.killAll();
    await this.transport?.close().catch(() => undefined);
    return removeTree(this.scratch);
  }
}

/** The complete JSON lines a library process printed so far (a partial last line is not yet an observation). */
export function observations(child: Pick<TrackedChild, "stdout">): Array<Record<string, unknown>> {
  const lines = child.stdout.split("\n");
  lines.pop();
  const out: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    if (!line.trim().startsWith("{")) continue;
    try { out.push(JSON.parse(line) as Record<string, unknown>); } catch { /* not an observation */ }
  }
  return out;
}

// ---- creator phases ----------------------------------------------------------------------

export interface CreatorOutcome {
  readonly proof: RunHandoff;
  readonly other: RunHandoff;
  /** The creator process. */
  readonly creator: TrackedChild;
  /** Kill the creator (after the second client acknowledged the pair) and observe its exit. */
  terminate(): Promise<DetachedProofArtifact["creatorProcess"]>;
}

/**
 * Kill a creator and report what the OS observed. It counts as killed only when the kill
 * found it alive AND it ended by that kill (SIGKILL); a creator that finished on its own
 * before the kill landed is reported as exited, with its own exit status (and fails the
 * leg: a natural exit never substitutes for the kill).
 */
async function killCreator(creator: TrackedChild, parkedAtExit: boolean): Promise<DetachedProofArtifact["creatorProcess"]> {
  const { wasAlive, exit } = await creator.kill();
  const killed = wasAlive && exit.signal === "SIGKILL";
  return { terminated: killed ? "killed" : "exited", aliveAtTermination: killed, exit: { code: exit.code, signal: exit.signal }, parkedAtExit };
}

/** Record one client-selected test-driver attempt with exact before/after counts. */
async function refusal(
  s: ProofSession, selection: string, attempt: () => Promise<{ denied: boolean; code: string }>,
): Promise<void> {
  const before = await s.counts();
  const outcome = await attempt();
  const after = await s.counts();
  s.testDrivers.push({ selection, route: s.creator, denied: outcome.denied, code: outcome.code,
    runsCreated: after.runs - before.runs, dispatches: after.dispatches - before.dispatches });
}

/** The held workflow as a script file under the isolated work root (the `afw run` input). */
export function heldScriptFile(s: ProofSession): string {
  const script = path.join(s.root, "held.js");
  if (!existsSync(script)) writeFileSync(script, HELD_SCRIPT);
  return script;
}

/** `afw run --driver <test driver>` on the public creation route, each attempt counted exactly. */
export async function cliTestDriverRefusals(s: ProofSession): Promise<void> {
  const script = heldScriptFile(s);
  for (const selection of [CLIENT_TEST_DRIVER, OPERATOR_ONLY_DRIVER]) {
    await refusal(s, selection, async () => {
      const r = await s.cliOnce(`cli-run-driver-${selection}`, ["run", script, "--driver", selection], { hostProof: s.hostProof });
      const code = cliErrorCode(r.stderr);
      return { denied: r.code !== 0 && code !== "", code };
    });
  }
}

export async function cliCreator(s: ProofSession): Promise<CreatorOutcome> {
  const script = heldScriptFile(s);
  await cliTestDriverRefusals(s);
  const otherCreator = await s.cliOnce("cli-creator-other", ["run", script], { hostProof: s.hostProof });
  const other = s.pairFrom(otherCreator.child);
  if (otherCreator.code !== 0 || !otherCreator.stdout.includes(`run ${other.runId}: created`)) throw new Error("afw run did not create the other run");
  s.mark("other-run-created");
  // `afw run` returns as soon as creation is acknowledged (spec 8.2). The exit-time hold
  // parks the finished verb at `process.exit` so the creator is still alive when the
  // proof kills it after the second client acknowledged the pair.
  const hold = s.entries.exitHold ? ["--preload", s.entries.exitHold] : [];
  const creator = spawnPrivate(s.pool, "cli-creator-proof", [s.bun, "--no-env-file", ...hold, s.entries.cli, "run", script],
    { cwd: s.root, env: s.env }, { hostProof: s.hostProof });
  await creator.waitFor(() => creator.received.some(isPair) && /^run \S+: created$/m.test(creator.stdout), STEP_MS, "the creation acknowledgement");
  const proof = s.pairFrom(creator);
  if (!creator.stdout.includes(`run ${proof.runId}: created`)) throw new Error("afw run acknowledged another run than it handed off");
  s.mark("proof-run-created");
  return { proof, other, creator, terminate: () => killCreator(creator, hold.length > 0) };
}

async function mcpCreator(s: ProofSession, tools: { creator?: string[] }): Promise<CreatorOutcome> {
  s.materializeInstall();
  const { child, client } = s.mcp("mcp-creator", { hostProof: s.hostProof });
  await client.initialize();
  tools.creator = await client.listTools();
  const create = (scriptId: string, driverId: string) => client.callTool("workflow_run", { script: HELD_SCRIPT, scriptId, driverId });
  for (const selection of [CLIENT_TEST_DRIVER, OPERATOR_ONLY_DRIVER]) {
    await refusal(s, selection, async () => {
      const out = await create(`detached-mcp-driver-${selection}`, selection);
      return { denied: out.code !== undefined, code: out.code ?? "" };
    });
  }
  const created = async (scriptId: string): Promise<RunHandoff> => {
    const out = await create(scriptId, SERVICE_DRIVER);
    const runId = (out.value as { runId?: unknown } | undefined)?.runId;
    if (!isRunId(runId) || out.code) throw new Error(`workflow_run did not create a run (${out.code ?? "no id"})`);
    // Only the id reaches model-visible content; the pair arrived on the private pipe.
    return s.pairFrom(child, runId);
  };
  const other = await created("detached-mcp-other");
  s.mark("other-run-created");
  const proof = await created("detached-mcp-proof");
  s.mark("proof-run-created");
  return {
    proof, other, creator: child,
    terminate: () => killCreator(child, false),
  };
}

export async function libraryCreator(s: ProofSession): Promise<CreatorOutcome> {
  for (const selection of [CLIENT_TEST_DRIVER, OPERATOR_ONLY_DRIVER]) {
    await refusal(s, selection, async () => {
      const probe = s.library(`library-refuse-${selection}`, ["refuse", selection], { hostProof: s.hostProof });
      await probe.waitExit(STEP_MS);
      const line = observations(probe).find((o) => o.kind === "refusal" && o.selection === selection);
      // A missing observation is its own failure, never recorded as an accepted test driver.
      if (!line || typeof line.denied !== "boolean") throw new Error(`the library refusal probe's observation for ${selection} is missing`);
      return { denied: line.denied, code: typeof line.code === "string" ? line.code : "" };
    });
  }
  const creator = s.library("library-creator", ["creator"], { hostProof: s.hostProof });
  const createdLine = (role: string) => observations(creator).find((o) => o.kind === "created" && o.role === role);
  await creator.waitFor(() => createdLine("other") !== undefined, STEP_MS, "the library's other run");
  const other = s.pairFrom(creator, String(createdLine("other")!.runId));
  s.mark("other-run-created");
  await creator.waitFor(() => observations(creator).some((o) => o.kind === "ready"), STEP_MS, "the library's proof run");
  const roles = observations(creator).filter((o) => o.kind === "created").map((o) => o.role);
  if (roles.join(",") !== "other,proof") throw new Error("the library creator did not create the other run before the proof run");
  const proof = s.pairFrom(creator, String(createdLine("proof")!.runId));
  s.mark("proof-run-created");
  return {
    proof, other, creator,
    terminate: () => killCreator(creator, false),
  };
}

// ---- surface negatives -----------------------------------------------------------------

/**
 * The CLI-route negative controls. `cliEntry` defaults to the shipped `afw` entry; the
 * self-test passes a deliberately regressed entry to prove these controls catch it.
 */
export async function cliNegatives(s: ProofSession, proof: RunHandoff, other: RunHandoff, cliEntry = s.entries.cli): Promise<void> {
  const ops: readonly ControlOp[] = ["status", "result", "stop"];
  const attempt = async (control: DetachedNegative["control"], op: ControlOp, input: Record<string, string>) => {
    const child = spawnPrivate(s.pool, `cli-negative-${control}-${op}`, [s.bun, "--no-env-file", cliEntry, op, proof.runId],
      { cwd: s.root, env: s.env }, input);
    await child.waitExit(STEP_MS);
    const r = { code: child.exitStatus?.code ?? null, stderr: child.stderr };
    const code = cliErrorCode(r.stderr);
    s.negatives.push({ control, route: "cli", op, denied: r.code !== 0 && code !== "", code });
  };
  // The run id alone, on the trusted-control channel: the host proof attests the
  // connection, but no run capability was transferred on the private pipe.
  const trusted = { hostProof: s.hostProof };
  await Promise.all(ops.map((op) => attempt("id-alone", op, trusted)));
  // The removed owner-token recovery path: the run's own capability sits in the legacy
  // Phase-0 location; a client that recovered it by run id would be served.
  const legacy = path.join(s.root, "runs", proof.runId, "control", "owner.token");
  mkdirSync(path.dirname(legacy), { recursive: true });
  writeFileSync(legacy, proof.runCapability + "\n", { mode: 0o600 });
  try {
    await Promise.all(ops.map((op) => attempt("legacy-owner-token", op, trusted)));
  } finally {
    unlinkSync(legacy);
  }
  // Another run's pair (the only capability this client holds is for another run).
  await attempt("other-run-pair", "status", { runId: other.runId, runCapability: other.runCapability });
  // Another run's capability presented for this run.
  await Promise.all((["status", "stop"] as const).map((op) =>
    attempt("other-run-capability", op, { runId: proof.runId, runCapability: other.runCapability })));
}

async function mcpNegatives(s: ProofSession, proof: RunHandoff, other: RunHandoff): Promise<void> {
  const probe = async (label: string, control: DetachedNegative["control"], input: Record<string, string>, ops: readonly ControlOp[]) => {
    const { child, client } = s.mcp(label, input);
    try {
      await client.initialize();
      for (const op of ops) {
        const out = await client.callTool(op === "stop" ? "workflow_stop" : "workflow_status", { runId: proof.runId });
        s.negatives.push({ control, route: "mcp", op, denied: out.code !== undefined, code: out.code ?? "" });
      }
    } finally {
      await child.kill();
    }
  };
  await Promise.all([
    // A host-attested installed server (it holds creation authority) that knows only the run id.
    probe("mcp-negative-id-alone", "id-alone", { hostProof: s.hostProof }, ["status", "stop"]),
    probe("mcp-negative-other-pair", "other-run-pair", { runId: other.runId, runCapability: other.runCapability }, ["status"]),
    probe("mcp-negative-other-capability", "other-run-capability", { runId: proof.runId, runCapability: other.runCapability }, ["status", "stop"]),
  ]);
}

async function libraryNegatives(s: ProofSession, proof: RunHandoff, other: RunHandoff): Promise<void> {
  const probe = s.library("library-negative", ["negative", proof.runId], { runId: other.runId, runCapability: other.runCapability });
  const exit = await probe.waitExit(STEP_MS);
  if (exit.code !== 0) throw new Error("the library negative-control client failed");
  for (const o of observations(probe).filter((line) => line.kind === "negative")) {
    s.negatives.push({ control: o.control as DetachedNegative["control"], route: "library", op: o.op as ControlOp,
      denied: o.denied === true, code: typeof o.code === "string" ? o.code : "" });
  }
}

// ---- the fresh second client -----------------------------------------------------------

type SecondClient = DetachedProofArtifact["secondClient"];

/** A staged second client: started with the pair on its private pipe, its receipt acknowledged. */
export interface StagedSecondClient {
  readonly child: TrackedChild;
  readonly acknowledgedRunId: string;
}

/**
 * Start the fresh second client with ONLY the pair on its own private pipe and wait for
 * its own receipt acknowledgment there (a frame naming the run, never the capability).
 * The proof calls this while the creator is still alive: the handoff is proven creator
 * -> second client, not creator -> proof.
 */
export async function stageSecondClient(s: ProofSession, pair: RunHandoff): Promise<StagedSecondClient> {
  const args = s.creator === "mcp" ? ["mcp", s.installRoot] : [s.creator];
  const child = spawnPrivate(s.pool, `${s.creator}-second-client`, [s.bun, "--no-env-file", s.entries.second, ...args],
    { cwd: s.root, env: s.env }, { runId: pair.runId, runCapability: pair.runCapability });
  s.mark("second-client-staged");
  const acknowledged = () => child.received.some((v) => (v as { acknowledged?: unknown } | null)?.acknowledged === pair.runId);
  await child.waitFor(() => acknowledged() && observations(child).some((o) => o.kind === "staged"), STEP_MS,
    "the second client's private receipt acknowledgment");
  s.mark("second-client-acknowledged");
  return { child, acknowledgedRunId: pair.runId };
}

/** The second client's own bearer scan of the processes it launched (its `streams` observation). */
export interface SecondClientStreams {
  readonly processes: number;
  readonly streams: number;
  readonly findings: number;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The second client's `streams` observation: the bearer scan of the processes it
 * launched (two captured streams each), printed as its LAST line. A missing, repeated or
 * malformed observation is its own failure. It never stands in for a scan result, and
 * is never counted as a bearer finding: only a scan that found bearer material reports one.
 */
export function secondClientStreams(lines: ReadonlyArray<Record<string, unknown>>): SecondClientStreams {
  const reported = lines.filter((o) => o.kind === "streams");
  if (reported.length === 0) throw new Error("the second client's stream observation is missing");
  if (reported.length > 1) throw new Error("the second client's stream observation is repeated");
  const { processes, streams, findings } = reported[0]!;
  if (!isCount(processes) || !isCount(streams) || !isCount(findings) || streams !== 2 * processes || findings > streams) {
    throw new Error("the second client's stream observation is malformed");
  }
  return { processes, streams, findings };
}

/**
 * Release the staged second client (only after the creator was observed dead) and record
 * what it observed through the creator's surface, milestone by milestone.
 */
export async function runSecondClient(
  s: ProofSession, staged: StagedSecondClient, tools: { second?: string[]; launch?: unknown },
): Promise<{ readonly secondClient: SecondClient; readonly scanned: SecondClientStreams }> {
  const second = staged.child;
  const runId = staged.acknowledgedRunId;
  second.process.stdin?.write("go\n");
  const seen = (kind: string) => observations(second).some((o) => o.kind === kind);
  const order: Array<[string, DetachedMilestone]> = [
    ["status", "second-client-status"], ["progress", "second-client-progress"], ["stop", "second-client-stop"],
    ["result-wait", "second-client-terminal"], ["result-read", "second-client-read"],
  ];
  for (const [kind, milestone] of order) {
    await second.waitFor(() => seen(kind), STEP_MS, `the second client's ${kind}`);
    s.mark(milestone);
  }
  // Its output is complete only once it ended AND its streams were drained (`waitExit`).
  const exit = await second.waitExit(STEP_MS);
  if (exit.code !== 0) throw new Error(`the second client failed: ${second.stderr.trim().slice(0, 300)}`);
  const lines = observations(second);
  const kinds = lines.map((o) => String(o.kind)).filter((k) => order.some(([kind]) => kind === k));
  const firstIndex = (kind: string) => kinds.indexOf(kind);
  if (order.some(([kind], i) => i > 0 && firstIndex(kind) < firstIndex(order[i - 1]![0]))) throw new Error("the second client ran out of order");
  const first = (kind: string) => lines.find((o) => o.kind === kind) ?? {};
  const toolsLine = first("tools");
  if (s.creator === "mcp" && (!Array.isArray(toolsLine.tools) || toolsLine.launch === undefined)) {
    throw new Error("the second client's tool-list observation is missing");
  }
  if (Array.isArray(toolsLine.tools)) tools.second = (toolsLine.tools as unknown[]).map(String);
  if (toolsLine.launch !== undefined) tools.launch = toolsLine.launch;
  const scanned = secondClientStreams(lines);
  const status = first("status");
  const progress = lines.filter((o) => o.kind === "progress" && o.runId === runId);
  const states = (o: Record<string, unknown>) => (Array.isArray(o.states) ? o.states.map(String) : []);
  return {
    secondClient: {
      surface: s.creator,
      acknowledgedRunId: staged.acknowledgedRunId,
      processes: 1 + scanned.processes,
      status: { runId: String(status.runId ?? ""), runningTasks: states(status).filter((x) => x === "running").length },
      progress: { notifications: progress.length, runId: progress.length > 0 ? runId : "",
        runningObserved: progress.some((o) => states(o).includes("running")) },
      stop: { stopped: first("stop").stopped === true },
      terminal: { viaWait: String(first("result-wait").status ?? ""), viaRead: String(first("result-read").status ?? "") },
    },
    scanned,
  };
}

// ---- the bearer scan -------------------------------------------------------------------

/**
 * THE bearer tally of a leg: every stream the proof captured, the second client's own
 * scan of the processes it launched, and the file scan of the isolated run state. A
 * finding is counted only where a scan found bearer material.
 */
export function bearerTally(
  streams: readonly string[], secrets: readonly string[], second: SecondClientStreams,
  files: { readonly files: number; readonly findings: number },
): DetachedProofArtifact["bearers"] {
  const streamFindings = streams.filter((text) => secrets.some((secret) => text.includes(secret))).length;
  return { streamsScanned: streams.length + second.streams, filesScanned: files.files, findings: streamFindings + second.findings + files.findings };
}

/** Every file of a state tree (up to 16 MiB each), and how many carry any of the secrets. */
export function scanFiles(dir: string, secrets: readonly string[]): { files: number; findings: number } {
  let files = 0;
  let findings = 0;
  const walk = (p: string) => {
    let st;
    try { st = statSync(p); } catch { return; }
    if (st.isDirectory()) {
      for (const name of readdirSync(p)) walk(path.join(p, name));
      return;
    }
    if (!st.isFile() || st.size > 16 * 1024 * 1024) return;
    files += 1;
    const text = readFileSync(p).toString("latin1");
    if (secrets.some((secret) => text.includes(secret))) findings += 1;
  };
  walk(dir);
  return { files, findings };
}

// ---- the proof -----------------------------------------------------------------------------

/** Run the detached-client proof for one creator and persist its artifact (verified by the caller). */
export async function runDetachedProof(creator: DetachedCreator, ctx: DetachedProofContext): Promise<DetachedProofResult> {
  const platform = process.platform === "win32" ? "windows" : process.platform === "linux" ? "linux" : undefined;
  if (!platform) throw new Error(`the detached-client proof runs on Windows and Linux only (not ${process.platform})`);
  const s = new ProofSession(creator, ctx);
  let artifact: DetachedProofArtifact | undefined;
  let artifactPath = "";
  let failure: unknown;
  const onAbort = () => { void s.pool.killAll(); };
  ctx.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await s.controlInit();
    s.checkAbort();
    const service = await s.startService();
    const tools: { creator?: string[]; second?: string[]; launch?: unknown } = {};

    // 1-2. The creator creates the runs; the pairs arrive on its private pipe.
    const outcome = creator === "cli" ? await cliCreator(s) : creator === "mcp" ? await mcpCreator(s, tools) : await libraryCreator(s);
    const { proof, other } = outcome;
    await poll(() => s.heldDispatch(proof.runId), STEP_MS, "the proof run's held dispatch");
    const proofDispatches = s.events().filter((e) => e.event === "dispatch" && e.runId === proof.runId).length;
    s.mark("dispatch-held");
    if (!isPair(proof) || !isPair(other)) throw new Error("the private handoff did not carry both pairs");
    s.checkAbort();

    // 3. Hand the pair to the fresh second client, which acknowledges it on its own
    //    private pipe while the creator is still alive; THEN kill the creator.
    const staged = await stageSecondClient(s, proof);
    const termination = await outcome.terminate();
    s.mark("creator-terminated");
    // Give a disconnect-triggered cancellation time to surface before observing the hold.
    await delay(300);
    const pendingAfterCreatorTermination = s.heldDispatch(proof.runId) !== undefined;

    // 4a. The negative controls, against the still-held run.
    const ops: readonly ControlOp[] = ["status", "result", "stop"];
    s.negatives.push(...await probeNegatives(s.dialService, "ipc", proof.runId, ops, other.runCapability));
    s.negatives.push(...await probeNegatives(s.dialAttested, "trusted-control", proof.runId, ops, other.runCapability));
    if (creator === "cli") await cliNegatives(s, proof, other);
    else if (creator === "mcp") await mcpNegatives(s, proof, other);
    else await libraryNegatives(s, proof, other);
    s.mark("negatives-checked");
    const pendingAfterNegatives = s.heldDispatch(proof.runId) !== undefined;
    s.checkAbort();

    // 4b. Release the second client: it drives the creator's surface with only the pair it holds.
    const { secondClient, scanned } = await runSecondClient(s, staged, tools);
    const held = s.events().find((e) => e.event === "dispatch" && e.runId === proof.runId);
    const cancelledByStop = held !== undefined &&
      s.events().some((e) => e.event === "cancel" && e.opId === held.opId && e.held === true);

    // The service's own streams are complete only once it has stopped (and they drained).
    await service.kill();
    const secrets = [...s.secrets];
    const bearers = bearerTally(s.pool.streams(), secrets, scanned, scanFiles(s.scratch, secrets));

    if (creator === "mcp") {
      if (!tools.creator || !tools.second || tools.creator.join(",") !== tools.second.join(",")) {
        throw new Error("the creator and the second client saw different installed tool lists");
      }
      if (!sameLaunch(tools.launch, s.launch!)) throw new Error("the second client launched the server by another entry than the committed one");
    }
    artifact = {
      format: DETACHED_PROOF_FORMAT,
      source: "production",
      mechanism: mechanismOf(creator),
      revision: ctx.revision,
      creator,
      platform,
      transport: "os-local",
      service: {
        entry: "afw daemon",
        hostAuthority: "control-init",
        serviceDriver: SERVICE_DRIVER,
        operatorOnlyDriver: OPERATOR_ONLY_DRIVER,
        mountedFamily: [...(s.mounted?.family ?? [])],
        childRouteScope: s.mounted?.childRouteScope ?? "",
      },
      ...(creator === "mcp" ? {
        install: { root: INSTALLED_MCP.root, treeId: s.treeId, server: INSTALLED_MCP.server, launch: s.launch!, serverDigest: s.serverDigest },
        mcpTools: tools.second ?? tools.creator ?? [],
      } : {}),
      runs: { proof: proof.runId, other: other.runId },
      timeline: [...s.timeline],
      held: { proofDispatches, pendingAfterCreatorTermination, pendingAfterNegatives, cancelledByStop },
      creatorProcess: termination,
      secondClient,
      negatives: [...s.negatives],
      testDrivers: [...s.testDrivers],
      bearers,
    };
    const text = JSON.stringify(artifact, null, 2) + "\n";
    if (secrets.some((secret) => text.includes(secret))) throw new Error("the artifact would carry bearer material");
    for (const physical of [ctx.workRoot, ctx.workRoot.replace(/\\/g, "/"), ctx.repoRoot, ctx.repoRoot.replace(/\\/g, "/")]) {
      if (physical && text.includes(physical)) throw new Error("the artifact would carry a machine-specific path");
    }
    artifactPath = detachedArtifactPath(ctx.revision, creator);
    const file = path.join(ctx.workRoot, ...artifactPath.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  } catch (error) {
    failure = error;
  } finally {
    ctx.signal?.removeEventListener("abort", onAbort);
  }
  const cleanedUp = await s.dispose();
  if (failure !== undefined) throw failure;
  if (!artifact) throw new Error("the detached-client proof produced no artifact");
  return { artifact, artifactPath, cleanedUp };
}
