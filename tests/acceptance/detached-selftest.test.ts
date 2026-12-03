// The detached-client proof self-test (spec 8.4, 15 GATE-3; plan phase-1-wave-6-7
// W6-DETACH): offline, on Windows and Linux, with real processes.
//
//   1. Each creator's GATE-3 leg (`detached-client-cli`, `-mcp`, `-library`) RUNS FOR
//      REAL through its leg provider — the isolated production service, the creator
//      process, its kill, the negative controls and the fresh second client — and must
//      pass with the MECHANISM evidence the contract requires, accepted by the injected
//      verifier AND by the contract's own finalize check (`gate3LegArtifactError`). The
//      provider is handed a context that records every field it reads: it reads no
//      provisioning snapshot or declaration (it needs none).
//   2. THE verifier rejects every known-bad variation of each real artifact — including a
//      second-client acknowledgment after the creator's kill, a natural exit in place of
//      the kill, and a launch entry other than the exact committed one.
//   3. Each runtime guard behind a negative control is removed in a deliberately
//      regressed entry (`detached/mutants/`), and the control catches it; the same step
//      against the shipped entry is denied.
//   4. The handoff and the kill cannot be laundered with real processes: a CLI creator
//      left to exit on its own, and a second client handed the pair only after the
//      creator died, each fail the leg.
//   5. A broken leg FAILS (never `unsupported`), its reason carries no physical path, and
//      every process and scratch directory is cleaned up.
//   6. A child's last observation is never lost to a busy reader or to an exit with a
//      write still pending; a MISSING observation fails with its own reason — never as a
//      bearer finding or an accepted test driver; and a real bearer leak still fails as one.
//
// Run with: bun test '--path-ignore-patterns=**/node_modules/**' ./tests/acceptance/detached-selftest.test.ts

import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { evidenceDigest, gate3LegArtifactError, isGate3ArtifactPath } from "@afw/schemas";
import { repoRoot, resolveWorkRoot } from "../../scripts/env-bootstrap.ts";
import {
  EMPTY_PROVISIONING_DECLARATION,
  gate3EvidenceContextOf,
  gate3EvidenceErrors,
  normalizeLeg,
  REQUIRED_LEG_EVIDENCE,
  REQUIRED_REAL_LEGS,
  type Phase1Context,
  type Phase1Leg,
} from "./lib/phase1.ts";
import {
  CHILD_CREATION_TOOL,
  CLIENT_TEST_DRIVER,
  committedFromGit,
  committedMcpLaunch,
  DETACHED_MILESTONES,
  detachedArtifactPath,
  MOUNTED_WORKFLOW_FAMILY,
  requiredNegatives,
  verifyDetachedArtifact,
  type CommittedReader,
  type DetachedCreator,
  type DetachedNegative,
  type DetachedProofArtifact,
} from "./detached/artifact.ts";
import {
  DETACHED_CLIENT_LEG_ARTIFACT_VERIFIERS,
  DETACHED_CLIENT_LEG_PROVIDERS,
  DETACHED_CREATORS,
  detachedClientLeg,
  mechanismOf,
} from "./detached/index.ts";
import {
  bearerTally,
  cliCreator,
  cliNegatives,
  cliTestDriverRefusals,
  defaultEntries,
  libraryCreator,
  observations,
  ProofSession,
  removeTree,
  runSecondClient,
  scanFiles,
  secondClientStreams,
  stageSecondClient,
} from "./detached/proof.ts";
import { probeNegatives } from "./detached/ipc-probe.ts";
import { ChildPool, isolatedEnv, poll, spawnPrivate } from "./detached/process.ts";

const REPO = repoRoot();
const REVISION = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).trim();
const WORK = resolveWorkRoot().workRoot;
mkdirSync(path.join(WORK, "tmp"), { recursive: true });
/** The self-test's own evidence root (never the real `<AFW_WORK_ROOT>/suites` tree), removed at the end. */
const EVIDENCE = mkdtempSync(path.join(WORK, "tmp", "ds-"));
const MUTANTS = path.join(REPO, "tests", "acceptance", "detached", "mutants");
const LEG_MS = 150_000;
// The budget of one bad-variation sweep (each mutation re-verifies the artifact). The MCP
// creator's sweep is the slowest: 3.0 s and 3.7 s measured idle on the shared Windows
// runner, 5.67 s under load (over bun's 5 s default). At least three times the slowest.
const BAD_VARIATION_MS = 20_000;

afterAll(() => {
  expect(removeTree(EVIDENCE)).toBe(true);
});

/** The real artifacts, by creator, captured from the real legs below. */
const real = new Map<DetachedCreator, DetachedProofArtifact>();

/** A Phase-1 context that records every field read; only the four leg fields exist. */
function recordingContext(): { readonly ctx: Phase1Context; readonly read: Set<string> } {
  const read = new Set<string>();
  const fields: Record<string, unknown> = { workRoot: EVIDENCE, repoRoot: REPO, revision: REVISION };
  const ctx = new Proxy(fields, {
    get(target, key) {
      if (typeof key === "string") read.add(key);
      return target[key as string];
    },
  }) as unknown as Phase1Context;
  return { ctx, read };
}

function readArtifact(relative: string): unknown {
  return JSON.parse(readFileSync(path.join(EVIDENCE, ...relative.split("/")), "utf8"));
}

function scratchLeftovers(): string[] {
  const tmp = path.join(EVIDENCE, "tmp");
  return existsSync(tmp) ? readdirSync(tmp) : [];
}

describe("each creator's detached-client leg runs for real and passes (spec 8.4)", () => {
  for (const creator of DETACHED_CREATORS) {
    const name = mechanismOf(creator);
    test(`${name}: a real pending dispatch survives its killed creator and a fresh second client drives it`, async () => {
      expect(REQUIRED_REAL_LEGS as readonly string[]).toContain(name);
      const provider = DETACHED_CLIENT_LEG_PROVIDERS.find((p) => p.name === name)!;
      expect({ gate: provider.gate, kind: provider.kind }).toEqual({ gate: "GATE-3", kind: "real" });

      const { ctx, read } = recordingContext();
      const legs = await provider.provide(ctx);
      expect(legs).toHaveLength(1);
      const leg = legs[0]!;
      expect(leg.reason).toBeUndefined();
      expect({ name: leg.name, kind: leg.kind, outcome: leg.outcome }).toEqual({ name, kind: "real", outcome: "pass" });
      // The provider reads only the four leg fields: no provisioning snapshot or declaration.
      expect([...read].sort().every((key) => ["repoRoot", "revision", "signal", "workRoot"].includes(key))).toBe(true);
      expect(read.has("provisioning") || read.has("declaration")).toBe(false);

      // Exactly the MECHANISM evidence REQUIRED_LEG_EVIDENCE asks for.
      expect(REQUIRED_LEG_EVIDENCE[name]).toEqual({ artifact: true, confinement: false, probeRoutes: 0, pairing: "none" });
      expect(leg.evidence).toHaveLength(1);
      const evidence = leg.evidence![0]!;
      expect(evidence.kind).toBe("artifact");
      if (evidence.kind !== "artifact") throw new Error("unreachable");
      expect(evidence).toMatchObject({ mechanism: name, source: "production", path: detachedArtifactPath(REVISION, creator) });
      expect(isGate3ArtifactPath(evidence.path, REVISION)).toBe(true);

      const artifact = readArtifact(evidence.path) as DetachedProofArtifact;
      expect(evidenceDigest(artifact)).toBe(evidence.digest);
      expect(artifact).toMatchObject({ revision: REVISION, creator, mechanism: name, source: "production", transport: "os-local" });
      expect(artifact.timeline).toEqual([...DETACHED_MILESTONES]);
      expect(artifact.service.mountedFamily).toEqual([...MOUNTED_WORKFLOW_FAMILY]);
      expect(artifact.held).toEqual({ proofDispatches: 1, pendingAfterCreatorTermination: true, pendingAfterNegatives: true, cancelledByStop: true });
      expect(artifact.secondClient.status.runId).toBe(artifact.runs.proof);
      expect(artifact.secondClient.progress.notifications).toBeGreaterThan(0);
      expect(artifact.secondClient.stop.stopped).toBe(true);
      expect(artifact.secondClient.terminal.viaRead).toBe(artifact.secondClient.terminal.viaWait);
      expect(artifact.negatives.every((n) => n.denied)).toBe(true);
      expect(artifact.negatives).toHaveLength(requiredNegatives(creator).length);
      expect(artifact.testDrivers.every((t) => t.denied && t.runsCreated === 0 && t.dispatches === 0)).toBe(true);
      expect(artifact.bearers.findings).toBe(0);
      if (creator === "mcp") {
        expect(artifact.mcpTools!.filter((t) => t.startsWith("workflow_")).sort()).toEqual([...MOUNTED_WORKFLOW_FAMILY, CHILD_CREATION_TOOL].sort());
        // The exact committed launch entry (argv in order and a portable cwd).
        expect(artifact.install!.launch).toEqual(committedMcpLaunch(REVISION));
      }
      // RB-M06: the handoff is creator -> second client. The second client acknowledged the
      // proof run's pair on its own private pipe BEFORE the creator was killed, and every
      // creator — the one-shot CLI verb included — was killed while alive (SIGKILL).
      const at = (m: string) => artifact.timeline.indexOf(m as never);
      expect(at("second-client-staged")).toBeLessThan(at("second-client-acknowledged"));
      expect(at("second-client-acknowledged")).toBeLessThan(at("creator-terminated"));
      expect(at("creator-terminated")).toBeLessThan(at("second-client-status"));
      expect(artifact.secondClient.acknowledgedRunId).toBe(artifact.runs.proof);
      expect(artifact.secondClient.surface).toBe(creator);
      expect(artifact.creatorProcess).toEqual({
        terminated: "killed", aliveAtTermination: true, exit: { code: null, signal: "SIGKILL" }, parkedAtExit: creator === "cli",
      });

      // The injected verifier and the contract's own finalize check both accept the leg.
      expect(DETACHED_CLIENT_LEG_ARTIFACT_VERIFIERS[name](artifact, { revision: REVISION, leg: name, routes: [] })).toBeUndefined();
      expect(gate3LegArtifactError(leg, REVISION, new Map(), {
        artifact: (p) => (p === evidence.path ? readArtifact(p) : undefined),
        verifiers: DETACHED_CLIENT_LEG_ARTIFACT_VERIFIERS,
      })).toBeUndefined();
      expect(normalizeLeg(leg).outcome).toBe("pass");
      // No bearer value and no physical path in the persisted artifact.
      const text = readFileSync(path.join(EVIDENCE, ...evidence.path.split("/")), "utf8");
      expect(text.includes(WORK) || text.includes(WORK.replace(/\\/g, "/")) || text.includes(REPO)).toBe(false);
      // Every child process was reaped and the scratch state removed.
      expect(scratchLeftovers()).toEqual([]);
      real.set(creator, artifact);
    }, LEG_MS);
  }
});

type Mutation = readonly [label: string, mutate: (a: Record<string, any>) => void];

function negativeMutations(creator: DetachedCreator): Mutation[] {
  const out: Mutation[] = [];
  const find = (a: Record<string, any>, n: Pick<DetachedNegative, "control" | "route" | "op">) =>
    (a.negatives as DetachedNegative[]).findIndex((x) => x.control === n.control && x.route === n.route && x.op === n.op);
  for (const required of requiredNegatives(creator)) {
    const tag = `${required.control} on ${required.route} ${required.op}`;
    out.push([`${tag} not denied`, (a) => { a.negatives[find(a, required)] = { ...a.negatives[find(a, required)], denied: false, code: "" }; }]);
    out.push([`${tag} not denied (code kept)`, (a) => { a.negatives[find(a, required)].denied = false; }]);
    out.push([`${tag} missing`, (a) => { a.negatives.splice(find(a, required), 1); }]);
    out.push([`${tag} refused with another code`, (a) => { a.negatives[find(a, required)].code = required.code === "unauthorized" ? "no-run-capability" : "unauthorized"; }]);
  }
  out.push(["a negative control repeated", (a) => { a.negatives.push({ ...a.negatives[0] }); }]);
  return out;
}

const COMMON_MUTATIONS: Mutation[] = [
  ["another format", (a) => { a.format = "afw-detached-client-proof/0"; }],
  ["a rehearsal source", (a) => { a.source = "rehearsal"; }],
  ["another revision", (a) => { a.revision = "0".repeat(40); }],
  ["an in-process transport", (a) => { a.transport = "in-process"; }],
  ["a service without the control-init host authority", (a) => { a.service.hostAuthority = "self-asserted"; }],
  ["a service with a client-selected driver", (a) => { a.service.serviceDriver = "fake"; }],
  ["six mounted workflow tools", (a) => { a.service.mountedFamily = [...a.service.mountedFamily, "workflow_extra"]; }],
  ["four mounted workflow tools", (a) => { a.service.mountedFamily = a.service.mountedFamily.filter((t: string) => t !== "workflow_guide"); }],
  ["a child route mounted as top-level", (a) => { a.service.childRouteScope = "top-level"; }],
  ["one run", (a) => { a.runs.other = a.runs.proof; }],
  ["the second client before the creator was terminated", (a) => {
    const t = a.timeline as string[];
    const i = t.indexOf("creator-terminated");
    const j = t.indexOf("second-client-status");
    [t[i], t[j]] = [t[j]!, t[i]!];
  }],
  ["no held dispatch", (a) => { a.held.proofDispatches = 0; }],
  ["two dispatches", (a) => { a.held.proofDispatches = 2; }],
  ["the dispatch released with the creator", (a) => { a.held.pendingAfterCreatorTermination = false; }],
  ["the dispatch released by a negative control", (a) => { a.held.pendingAfterNegatives = false; }],
  ["the stop never reaching the held dispatch", (a) => { a.held.cancelledByStop = false; }],
  ["a creator that was not terminated", (a) => { a.creatorProcess.terminated = "running"; }],
  ["a killed creator that was not alive", (a) => { a.creatorProcess = { ...a.creatorProcess, aliveAtTermination: false }; }],
  ["a killed creator that ended cleanly", (a) => { a.creatorProcess = { ...a.creatorProcess, exit: { code: 0, signal: null } }; }],
  ["a creator without its exit status", (a) => { delete a.creatorProcess.exit; }],
  ["a natural exit substituted for the kill", (a) => {
    a.creatorProcess = { ...a.creatorProcess, terminated: "exited", aliveAtTermination: false, exit: { code: 0, signal: null } };
  }],
  ["an exited creator whose verb failed", (a) => {
    a.creatorProcess = { ...a.creatorProcess, terminated: "exited", aliveAtTermination: false, exit: { code: 1, signal: null } };
  }],
  ["the exit-time hold claimed for the wrong creator", (a) => { a.creatorProcess.parkedAtExit = !a.creatorProcess.parkedAtExit; }],
  ["the second client acknowledged the pair only after the creator was killed", (a) => {
    const t = a.timeline as string[];
    const ack = t.indexOf("second-client-acknowledged");
    const staged = t.indexOf("second-client-staged");
    const killed = t.indexOf("creator-terminated");
    t.splice(killed + 1, 0, "second-client-staged", "second-client-acknowledged");
    t.splice(ack, 1);
    t.splice(staged, 1);
  }],
  ["the handoff credited to the proof (no second-client acknowledgment)", (a) => {
    a.timeline = (a.timeline as string[]).filter((m) => m !== "second-client-staged" && m !== "second-client-acknowledged");
  }],
  ["the second client acknowledged another run", (a) => { a.secondClient.acknowledgedRunId = a.runs.other; }],
  ["no second-client acknowledgment recorded", (a) => { delete a.secondClient.acknowledgedRunId; }],
  ["a second client on another surface", (a) => { a.secondClient.surface = a.creator === "cli" ? "mcp" : "cli"; }],
  ["no second client", (a) => { a.secondClient.processes = 0; }],
  ["a card of another run", (a) => { a.secondClient.status.runId = a.runs.other; }],
  ["a card without the running operation", (a) => { a.secondClient.status.runningTasks = 0; }],
  ["no progress on the waiting result", (a) => { a.secondClient.progress.notifications = 0; }],
  ["progress without the running operation", (a) => { a.secondClient.progress.runningObserved = false; }],
  ["a stop that did not stop", (a) => { a.secondClient.stop.stopped = false; }],
  ["a running terminal outcome", (a) => { a.secondClient.terminal = { viaWait: "running", viaRead: "running" }; }],
  ["two different terminal outcomes", (a) => { a.secondClient.terminal.viaRead = a.secondClient.terminal.viaWait === "completed" ? "failed" : "completed"; }],
  ["a client-selected test driver accepted", (a) => { a.testDrivers[0] = { ...a.testDrivers[0], denied: false, code: "" }; }],
  ["a client-selected test driver accepted (code kept)", (a) => { a.testDrivers[1].denied = false; }],
  ["a refused test driver that still created a run", (a) => { a.testDrivers[1].runsCreated = 1; }],
  ["a refused test driver that still dispatched", (a) => { a.testDrivers[0].dispatches = 1; }],
  ["a test-driver refusal with another code", (a) => { a.testDrivers[0].code = "driver-ineligible"; }],
  ["a test-driver selection never tried", (a) => { a.testDrivers.pop(); }],
  ["a bearer leak", (a) => { a.bearers.findings = 1; }],
  ["an empty bearer scan", (a) => { a.bearers.streamsScanned = 0; }],
];

const MCP_MUTATIONS: Mutation[] = [
  ["another committed tree", (a) => { a.install.treeId = "0".repeat(40); }],
  ["another server than the committed one", (a) => { a.install.serverDigest = "sha-256:" + "0".repeat(64); }],
  ["no install record", (a) => { delete a.install; }],
  ["an extra workflow tool on the installed server", (a) => { a.mcpTools = [...a.mcpTools, "workflow_extra"]; }],
  ["a missing workflow tool on the installed server", (a) => { a.mcpTools = a.mcpTools.filter((t: string) => t !== "workflow_stop"); }],
  // RB-N01: the committed tree and server digests stay correct; only the launch differs.
  ["an extra argument after the committed argv", (a) => { a.install.launch = { ...a.install.launch, args: [...a.install.launch.args, "--inspect"] }; }],
  ["a flag before the committed argv", (a) => { a.install.launch = { ...a.install.launch, args: ["--smol", ...a.install.launch.args] }; }],
  ["another server path in the argv", (a) => { a.install.launch = { ...a.install.launch, args: ["mcp/other.mjs", "mcp/server.mjs"] }; }],
  ["the argv reordered", (a) => { a.install.launch = { ...a.install.launch, args: [...a.install.launch.args, "x"].reverse() }; }],
  ["a parent-directory cwd", (a) => { a.install.launch = { ...a.install.launch, cwd: ".." }; }],
  ["an absolute cwd", (a) => { a.install.launch = { ...a.install.launch, cwd: "/opt/afw" }; }],
  ["a drive-letter cwd", (a) => { a.install.launch = { ...a.install.launch, cwd: "D:/afw" }; }],
  ["another relative cwd", (a) => { a.install.launch = { ...a.install.launch, cwd: "mcp" }; }],
  ["another command", (a) => { a.install.launch = { ...a.install.launch, command: "node" }; }],
  ["an extra launch field", (a) => { a.install.launch = { ...a.install.launch, env: { X: "1" } }; }],
];

describe("THE detached-client verifier rejects every known-bad variation of each real artifact", () => {
  for (const creator of DETACHED_CREATORS) {
    const name = mechanismOf(creator);
    test(`${name}: each bad variation is rejected with a reason`, () => {
      const base = real.get(creator);
      if (!base) throw new Error(`the real ${name} leg did not produce an artifact`);
      const context = { revision: REVISION, leg: name, routes: [] };
      expect(verifyDetachedArtifact(base, context)).toBeUndefined();
      const mutations: Mutation[] = [...COMMON_MUTATIONS, ...negativeMutations(creator)];
      if (creator === "mcp") mutations.push(...MCP_MUTATIONS);
      else {
        mutations.push(["an install record on a non-MCP creator", (a) => { a.install = real.get("mcp")?.install ?? {}; }]);
      }
      const accepted: string[] = [];
      for (const [label, mutate] of mutations) {
        const bad = structuredClone(base) as unknown as Record<string, any>;
        mutate(bad);
        if (verifyDetachedArtifact(bad, context) === undefined) accepted.push(label);
      }
      expect(accepted).toEqual([]);
      expect(mutations.length).toBeGreaterThan(40);
      // Bound to its own leg and to no probe route.
      const other = DETACHED_CREATORS.find((c) => c !== creator)!;
      expect(verifyDetachedArtifact(base, { ...context, leg: mechanismOf(other) })).toBeDefined();
      expect(verifyDetachedArtifact(base, { ...context, routes: [{}] })).toBeDefined();
      expect(verifyDetachedArtifact(null, context)).toBeDefined();
    }, BAD_VARIATION_MS);
  }

  test("an unreadable committed install fails the MCP artifact closed", () => {
    const base = real.get("mcp");
    if (!base) throw new Error("the real MCP leg did not produce an artifact");
    const unreadable: CommittedReader = { fileDigest: () => undefined, treeId: () => undefined, mcpLaunch: () => undefined };
    // The committed tree and server read correctly, but the launch entry differs from the recorded one.
    const otherLaunch: CommittedReader = { ...committedFromGit, mcpLaunch: () => ({ command: "bun", args: ["mcp/server.mjs", "--x"], cwd: "." }) };
    expect(verifyDetachedArtifact(base, { revision: REVISION, leg: "detached-client-mcp" }, otherLaunch)).toContain("exact committed launch entry");
    expect(verifyDetachedArtifact(base, { revision: REVISION, leg: "detached-client-mcp" }, unreadable)).toBeDefined();
    expect(verifyDetachedArtifact(base, { revision: REVISION, leg: "detached-client-mcp" }, committedFromGit)).toBeUndefined();
  });

  test("the contract's finalize check refuses a tampered or misplaced artifact", () => {
    const base = real.get("cli");
    if (!base) throw new Error("the real CLI leg did not produce an artifact");
    const pathOk = detachedArtifactPath(REVISION, "cli");
    const leg = (evidencePath: string, digest: string): Phase1Leg => ({
      name: "detached-client-cli", kind: "real", outcome: "pass",
      evidence: [{ kind: "artifact", mechanism: "detached-client-cli", path: evidencePath, digest, source: "production" }],
    });
    const tampered = { ...structuredClone(base), negatives: base.negatives.map((n, i) => (i === 0 ? { ...n, denied: false } : n)) };
    const reader = (artifact: unknown) => ({ artifact: (p: string) => (p === pathOk ? artifact : undefined), verifiers: DETACHED_CLIENT_LEG_ARTIFACT_VERIFIERS });
    expect(gate3LegArtifactError(leg(pathOk, evidenceDigest(base)), REVISION, new Map(), reader(base))).toBeUndefined();
    // The digest no longer binds the bytes.
    expect(gate3LegArtifactError(leg(pathOk, evidenceDigest(base)), REVISION, new Map(), reader(tampered))).toBeDefined();
    // Re-digested, the verifier still refuses the broken control.
    expect(gate3LegArtifactError(leg(pathOk, evidenceDigest(tampered)), REVISION, new Map(), reader(tampered))).toContain("not denied");
    // Outside the revision's GATE-3 evidence directory.
    expect(gate3LegArtifactError(leg(`suites/gate-3/${"0".repeat(40)}/detached/client-cli.json`, evidenceDigest(base)), REVISION, new Map(), reader(base))).toBeDefined();
    // Without the injected verifier the leg fails closed.
    expect(gate3LegArtifactError(leg(pathOk, evidenceDigest(base)), REVISION, new Map(), { artifact: () => base, verifiers: {} })).toBeDefined();
  });
});

/** A session over an isolated service started from `daemonEntry`, with the host proof provisioned. */
async function serviceSession(creator: DetachedCreator, daemonEntry?: string): Promise<ProofSession> {
  const entries = { ...defaultEntries(REPO), ...(daemonEntry ? { daemon: daemonEntry } : {}) };
  const session = new ProofSession(creator, { workRoot: EVIDENCE, repoRoot: REPO, revision: REVISION }, entries);
  await session.controlInit();
  await session.startService();
  return session;
}

describe("each negative control catches its guard being removed (revert -> the control fails)", () => {
  test("the CLI never recovers an owner capability by run id: a legacy owner-token reader is caught", async () => {
    const s = await serviceSession("cli");
    try {
      const outcome = await cliCreator(s);
      await poll(() => s.heldDispatch(outcome.proof.runId), 30_000, "the held dispatch");
      // The shipped entry: denied.
      await cliNegatives(s, outcome.proof, outcome.other);
      const shipped = s.negatives.filter((n) => n.control === "legacy-owner-token");
      expect(shipped.length).toBe(3);
      expect(shipped.every((n) => n.denied && n.code === "no-run-capability")).toBe(true);
      // The regressed entry: the same control is NOT denied.
      s.negatives.length = 0;
      await cliNegatives(s, outcome.proof, outcome.other, path.join(MUTANTS, "owner-token-cli.ts"));
      const regressed = s.negatives.filter((n) => n.control === "legacy-owner-token");
      expect(regressed.length).toBe(3);
      expect(regressed.filter((n) => !n.denied).length).toBeGreaterThan(0);
      // ...and THE verifier fails the leg on it.
      const base = real.get("cli");
      if (base) {
        const broken = { ...structuredClone(base), negatives: base.negatives.map((n) =>
          n.control === "legacy-owner-token" ? regressed.find((r) => r.op === n.op)! : n) };
        expect(verifyDetachedArtifact(broken, { revision: REVISION, leg: "detached-client-cli" })).toContain("legacy-owner-token");
      }
    } finally {
      expect(await s.dispose()).toBe(true);
    }
  }, LEG_MS);

  test("the receiver never recovers owner authority from a run id: a recovering transport is caught", async () => {
    const shipped = await serviceSession("cli");
    try {
      const outcome = await cliCreator(shipped);
      await poll(() => shipped.heldDispatch(outcome.proof.runId), 30_000, "the held dispatch");
      const denied = [
        ...await probeNegatives(shipped.dialService, "ipc", outcome.proof.runId, ["status", "result"], outcome.other.runCapability),
        ...await probeNegatives(shipped.dialAttested, "trusted-control", outcome.proof.runId, ["status", "result"], outcome.other.runCapability),
      ];
      expect(denied).toHaveLength(8);
      expect(denied.every((n) => n.denied && n.code === "unauthorized")).toBe(true);
    } finally {
      expect(await shipped.dispose()).toBe(true);
    }
    const s = await serviceSession("cli", path.join(MUTANTS, "recovering-daemon.ts"));
    try {
      const outcome = await cliCreator(s);
      await poll(() => s.heldDispatch(outcome.proof.runId), 30_000, "the held dispatch");
      const regressed = [
        ...await probeNegatives(s.dialService, "ipc", outcome.proof.runId, ["status", "result"], outcome.other.runCapability),
        ...await probeNegatives(s.dialAttested, "trusted-control", outcome.proof.runId, ["status", "result"], outcome.other.runCapability),
      ];
      expect(regressed).toHaveLength(8);
      expect(regressed.every((n) => !n.denied)).toBe(true);
      const base = real.get("library");
      if (base) {
        const broken = { ...structuredClone(base), negatives: base.negatives.map((n) =>
          regressed.find((r) => r.route === n.route && r.control === n.control && r.op === n.op) ?? n) };
        expect(verifyDetachedArtifact(broken, { revision: REVISION, leg: "detached-client-library" })).toContain("not denied");
      }
    } finally {
      expect(await s.dispose()).toBe(true);
    }
  }, LEG_MS);

  test("a client-selected test driver is refused only while the public allow-list stands: an open service is caught", async () => {
    const s = await serviceSession("cli", path.join(MUTANTS, "open-driver-daemon.ts"));
    try {
      await cliTestDriverRefusals(s);
      const fake = s.testDrivers.find((t) => t.selection === "fake")!;
      expect(fake.denied).toBe(false);
      expect(fake.runsCreated).toBe(1);
      const base = real.get("cli");
      if (base) {
        const broken = { ...structuredClone(base), testDrivers: [...s.testDrivers] };
        expect(verifyDetachedArtifact(broken, { revision: REVISION, leg: "detached-client-cli" })).toBeDefined();
      }
    } finally {
      expect(await s.dispose()).toBe(true);
    }
  }, LEG_MS);
});

describe("the handoff and the kill cannot be laundered (RB-M06)", () => {
  test("a natural exit is not the kill: the CLI creator run without its exit-time hold ends on its own and fails the leg", async () => {
    const s = new ProofSession("cli", { workRoot: EVIDENCE, repoRoot: REPO, revision: REVISION }, { ...defaultEntries(REPO), exitHold: "" });
    try {
      await s.controlInit();
      await s.startService();
      const outcome = await cliCreator(s);
      await poll(() => s.heldDispatch(outcome.proof.runId), 30_000, "the held dispatch");
      await stageSecondClient(s, outcome.proof);
      // Without the hold, `afw run` exits by itself once creation is acknowledged.
      await outcome.creator.waitExit(30_000);
      const natural = await outcome.terminate();
      expect(natural).toEqual({ terminated: "exited", aliveAtTermination: false, exit: { code: 0, signal: null }, parkedAtExit: false });
      const base = real.get("cli");
      if (!base) throw new Error("the real CLI leg did not produce an artifact");
      expect(verifyDetachedArtifact({ ...structuredClone(base), creatorProcess: natural }, { revision: REVISION, leg: "detached-client-cli" }))
        .toContain("not killed while alive");
    } finally {
      expect(await s.dispose()).toBe(true);
    }
  }, LEG_MS);

  test("a second client handed the pair only after the creator died fails the leg", async () => {
    const s = new ProofSession("library", { workRoot: EVIDENCE, repoRoot: REPO, revision: REVISION });
    try {
      await s.controlInit();
      await s.startService();
      const outcome = await libraryCreator(s);
      await poll(() => s.heldDispatch(outcome.proof.runId), 30_000, "the held dispatch");
      s.mark("dispatch-held");
      // THE LAUNDERING: the creator is killed first, the second client receives the pair after.
      const termination = await outcome.terminate();
      s.mark("creator-terminated");
      const staged = await stageSecondClient(s, outcome.proof);
      expect(staged.acknowledgedRunId).toBe(outcome.proof.runId);
      expect(s.timeline.indexOf("creator-terminated")).toBeLessThan(s.timeline.indexOf("second-client-acknowledged"));
      const base = real.get("library");
      if (!base) throw new Error("the real library leg did not produce an artifact");
      const rest = DETACHED_MILESTONES.slice(DETACHED_MILESTONES.indexOf("negatives-checked"));
      const laundered = { ...structuredClone(base), creatorProcess: termination, timeline: [...s.timeline, ...rest] };
      expect(verifyDetachedArtifact(laundered, { revision: REVISION, leg: "detached-client-library" })).toContain("milestones");
      // The same observations in the proven order are accepted.
      expect(verifyDetachedArtifact({ ...laundered, timeline: [...DETACHED_MILESTONES] }, { revision: REVISION, leg: "detached-client-library" }))
        .toBeUndefined();
    } finally {
      expect(await s.dispose()).toBe(true);
    }
  }, LEG_MS);
});

describe("a broken detached-client leg fails, never withholds, and cleans up", () => {
  test("an unreadable committed install fails the MCP leg with a redacted reason", async () => {
    const leg = await detachedClientLeg("mcp", { workRoot: EVIDENCE, repoRoot: REPO, revision: "f".repeat(40) });
    expect(leg.kind).toBe("real");
    expect(leg.outcome).toBe("fail");
    expect(leg.reason).toContain("the detached-client proof failed");
    expect(leg.reason!.includes(WORK) || leg.reason!.includes(WORK.replace(/\\/g, "/"))).toBe(false);
    expect(leg.reason!.includes(REPO) || leg.reason!.includes(REPO.replace(/\\/g, "/"))).toBe(false);
    expect(leg.prerequisites).toBeUndefined();
    expect(normalizeLeg(leg).outcome).toBe("fail");
    expect(scratchLeftovers()).toEqual([]);
  }, LEG_MS);

  test("an unsupported detached-client leg is reclassified as a failure by the contract", () => {
    // These legs need no provisioning: no vocabulary item can withhold them.
    const withheld = normalizeLeg({ name: "detached-client-cli", kind: "real", outcome: "unsupported", reason: "no daemon" });
    expect(withheld.outcome).toBe("fail");
  });
});

// Under machine load the CLI leg once failed as "bearer material appeared" with no bearer
// anywhere: the second client's LAST line (its stream observation) was read on its `exit`,
// before the pipe had been drained, and the missing observation was counted as a finding.
describe("a child's last observation is never lost, and a missing one is never a bearer finding", () => {
  const BEARER_REASON = "bearer material appeared in a process stream, a log or run state";
  const KINDS = ["staged", "status", "progress", "stop", "result-wait", "result-read"] as const;
  /** How long the busy reader stays blocked after the child's marker (it exits right after it). */
  const EXIT_MARGIN_MS = 500;
  /** The limit of each step the two short tests below wait for (a child's last line or its exit). */
  const STEP_MS = 10_000;
  // Their budgets are at least three times the slowest duration measured under load AND
  // above the sum of the step limits each can wait, so a stuck child fails on its own step.
  // The busy-reader test: Windows 1 089 / 1 093 / 1 088 ms alone, 1 086 / 1 102 / 1 094 ms
  // beside a second `bun test packages`, 1 244 / 1 244 / 1 237 ms beside it plus 16
  // CPU-bound processes; WSL2 ext4 1 044 / 1 043 / 1 042, 1 040 / 1 045 / 1 040 and
  // 1 109 / 1 119 / 1 123 ms. Five steps and two exit margins.
  const BUSY_READER_MS = 60_000;
  // The flush test: Windows 157 / 165 / 145, 150 / 153 / 149 and 468 / 345 / 296 ms; WSL2
  // 90 / 88 / 81, 84 / 87 / 83 and 184 / 154 / 227 ms. Two steps.
  const FLUSH_MS = 30_000;
  const moduleUrl = (relative: string) => pathToFileURL(path.join(REPO, ...relative.split("/"))).href;

  /**
   * A child shaped like the second client: its observations, its final `streams` line, a
   * marker file, then `end` (its exit) at once. `prelude` runs before the observations.
   */
  function lastLineChild(dir: string, name: string, end: string, prelude = ""): { script: string; marker: string } {
    const marker = path.join(dir, `${name}.ending`);
    const script = path.join(dir, `${name}.ts`);
    writeFileSync(script, [
      'import { writeFileSync } from "node:fs";',
      prelude,
      'const say = (o: Record<string, unknown>) => process.stdout.write(JSON.stringify(o) + "\\n");',
      `for (const kind of ${JSON.stringify(KINDS)}) say({ kind });`,
      'say({ kind: "streams", processes: 4, streams: 8, findings: 0 });',
      `writeFileSync(${JSON.stringify(marker)}, "");`,
      end,
    ].join("\n"));
    return { script, marker };
  }

  /**
   * Keep THIS event loop from running — a reader that is busy or descheduled under machine
   * load — until the child wrote its last line, and past its exit (it exits right after the
   * marker). Its output is then waiting in the pipe when the loop runs again, with its
   * `exit` pending beside it; on Windows, Bun dispatches that `exit` first.
   */
  function busyUntilEnded(marker: string): void {
    const deadline = Date.now() + STEP_MS;
    while (!existsSync(marker)) {
      if (Date.now() > deadline) throw new Error("the child never reached its last line");
      Bun.sleepSync(5);
    }
    Bun.sleepSync(EXIT_MARGIN_MS);
  }

  test("a reader that was busy while a child wrote its last line and exited still reads that line", async () => {
    const dir = mkdtempSync(path.join(WORK, "tmp", "rl-"));
    const pool = new ChildPool();
    try {
      // Read once it ended, as the proof reads the second client's observations.
      const a = lastLineChild(dir, "after-exit", "process.exit(0);");
      const first = spawnPrivate(pool, "last-line-after-exit", [process.execPath, "--no-env-file", a.script], { cwd: dir, env: isolatedEnv(dir) });
      busyUntilEnded(a.marker);
      expect(await first.waitExit(STEP_MS)).toEqual({ code: 0, signal: null });
      expect(observations(first).map((o) => o.kind)).toEqual([...KINDS, "streams"]);
      // Wait for the last line, as the proof waits for each milestone: never "exited before" it.
      const b = lastLineChild(dir, "wait-for", "process.exit(0);");
      const second = spawnPrivate(pool, "last-line-wait-for", [process.execPath, "--no-env-file", b.script], { cwd: dir, env: isolatedEnv(dir) });
      busyUntilEnded(b.marker);
      await second.waitFor(() => observations(second).some((o) => o.kind === "streams"), STEP_MS, "the last line");
      expect(await second.waitExit(STEP_MS)).toEqual({ code: 0, signal: null });
      expect(observations(second).map((o) => o.kind)).toEqual([...KINDS, "streams"]);
    } finally {
      await pool.killAll();
      expect(removeTree(dir)).toBe(true);
    }
  }, BUSY_READER_MS);

  test("a child entry exits only once its last observation was flushed", async () => {
    // A stdout whose writes complete asynchronously and in order: each chunk is written
    // (and its callback run) on a later turn, so a write can still be pending at the exit.
    const asyncStdout = [
      "const realWrite = process.stdout.write.bind(process.stdout) as (chunk: string, done?: () => void) => boolean;",
      "const queue: Array<[string, (() => void) | undefined]> = [];",
      "process.stdout.write = ((chunk: unknown, a?: unknown, b?: unknown) => {",
      '  const done = (typeof a === "function" ? a : typeof b === "function" ? b : undefined) as (() => void) | undefined;',
      "  if (queue.push([String(chunk), done]) === 1) setTimeout(() => { for (const [text, cb] of queue.splice(0)) realWrite(text, cb); }, 50);",
      "  return true;",
      "}) as typeof process.stdout.write;",
    ].join("\n");
    const dir = mkdtempSync(path.join(WORK, "tmp", "fl-"));
    const pool = new ChildPool();
    try {
      const run = async (name: string, end: string, prelude: string): Promise<unknown[]> => {
        const { script } = lastLineChild(dir, name, end, prelude);
        const child = spawnPrivate(pool, name, [process.execPath, "--no-env-file", script], { cwd: dir, env: isolatedEnv(dir) });
        expect(await child.waitExit(STEP_MS)).toEqual({ code: 0, signal: null });
        return observations(child).map((o) => o.kind);
      };
      // The hazard is real with this stdout: `process.exit` straight after the writes drops them.
      expect(await run("plain-exit", "process.exit(0);", asyncStdout)).toEqual([]);
      // `exitFlushed` — how every child entry of the proof exits — ends only once they were written.
      const flushed = `import { exitFlushed } from ${JSON.stringify(moduleUrl("tests/acceptance/detached/process.ts"))};\n${asyncStdout}`;
      expect(await run("flushed-exit", "exitFlushed(0);", flushed)).toEqual([...KINDS, "streams"]);
    } finally {
      await pool.killAll();
      expect(removeTree(dir)).toBe(true);
    }
  }, FLUSH_MS);

  test("only a well-formed stream observation is a scan result; anything else fails with its own reason", () => {
    const ok = { kind: "streams", processes: 4, streams: 8, findings: 0 };
    const lines: Array<Record<string, unknown>> = KINDS.map((kind) => ({ kind }));
    expect(secondClientStreams([...lines, ok])).toEqual({ processes: 4, streams: 8, findings: 0 });
    expect(secondClientStreams([...lines, { ...ok, findings: 2 }])).toEqual({ processes: 4, streams: 8, findings: 2 });
    const reason = (observed: Array<Record<string, unknown>>): string => {
      try { secondClientStreams(observed); return ""; } catch (error) { return error instanceof Error ? error.message : String(error); }
    };
    const reasons = [reason(lines), reason([...lines, ok, ok])];
    expect(reasons).toEqual(["the second client's stream observation is missing", "the second client's stream observation is repeated"]);
    for (const bad of [{ findings: undefined }, { findings: "0" }, { findings: null }, { findings: 0.5 }, { findings: -1 },
      { processes: "4" }, { streams: 7 }, { findings: 9 }]) {
      const why = reason([...lines, { ...ok, ...bad }]);
      expect(why).toBe("the second client's stream observation is malformed");
      reasons.push(why);
    }
    expect(reasons.some((why) => why.includes("bearer"))).toBe(false);
  });

  test("THE verifier names a malformed record as such: never a bearer finding, an undenied control or an accepted driver", () => {
    const base = real.get("cli");
    if (!base) throw new Error("the real CLI leg did not produce an artifact");
    const context = { revision: REVISION, leg: "detached-client-cli", routes: [] };
    const reason = (mutate: (a: Record<string, any>) => void): string | undefined => {
      const bad = structuredClone(base) as unknown as Record<string, any>;
      mutate(bad);
      return verifyDetachedArtifact(bad, context);
    };
    const MALFORMED_COUNT = "the bearer scan's finding count is missing or malformed";
    expect(reason((a) => { delete a.bearers.findings; })).toBe(MALFORMED_COUNT);
    expect(reason((a) => { a.bearers.findings = "0"; })).toBe(MALFORMED_COUNT);
    expect(reason((a) => { a.bearers.findings = -1; })).toBe(MALFORMED_COUNT);
    expect(reason((a) => { a.bearers.findings = 1; })).toBe(BEARER_REASON);
    expect(reason((a) => { delete a.negatives[0].denied; })).toBe("a negative control record is malformed");
    expect(reason((a) => { a.negatives[0] = null; })).toBe("a negative control record is malformed");
    expect(reason((a) => { a.negatives[0].denied = false; })).toContain("a negative control was not denied");
    expect(reason((a) => { delete a.testDrivers[0].denied; })).toBe("a test-driver refusal record is malformed");
    expect(reason((a) => { a.testDrivers[0].denied = false; })).toContain("was not refused");
  });

  test("a missing stream observation fails with its own reason; a real leak still fails as bearer material", async () => {
    const base = real.get("library");
    if (!base) throw new Error("the real library leg did not produce an artifact");
    const context = { revision: REVISION, leg: "detached-client-library", routes: [] };
    // The regressed second client (`mutants/silent-second-client.ts`) drops ONLY its final
    // stream observation; it drives the whole surface and exits cleanly.
    const s = new ProofSession("library", { workRoot: EVIDENCE, repoRoot: REPO, revision: REVISION },
      { ...defaultEntries(REPO), second: path.join(MUTANTS, "silent-second-client.ts") });
    try {
      await s.controlInit();
      await s.startService();
      const outcome = await libraryCreator(s);
      await poll(() => s.heldDispatch(outcome.proof.runId), 30_000, "the held dispatch");
      const staged = await stageSecondClient(s, outcome.proof);
      await outcome.terminate();
      const failure = await runSecondClient(s, staged, {})
        .then(() => "", (error: unknown) => (error instanceof Error ? error.message : String(error)));
      // The proof fails on it (the leg's reason is "the detached-client proof failed: <this>").
      expect(failure).toBe("the second client's stream observation is missing");
      expect(failure).not.toContain("bearer");
      const kinds = observations(staged.child).map((o) => o.kind);
      expect(kinds).toContain("result-read");
      expect(kinds).not.toContain("streams");
      expect(staged.child.exitStatus).toEqual({ code: 0, signal: null });

      // The same session's real scan, with no leak: clean, and THE verifier accepts it.
      const secrets = [...s.secrets];
      const noLaunches = { processes: 0, streams: 0, findings: 0 };
      const clean = bearerTally(s.pool.streams(), secrets, noLaunches, scanFiles(s.scratch, secrets));
      expect(clean.findings).toBe(0);
      expect(verifyDetachedArtifact({ ...structuredClone(base), bearers: clean }, context)).toBeUndefined();
      // A leak the second client's own scan found in a process it launched is a finding.
      const reported = bearerTally(s.pool.streams(), secrets, { processes: 4, streams: 8, findings: 1 }, scanFiles(s.scratch, secrets));
      expect(verifyDetachedArtifact({ ...structuredClone(base), bearers: reported }, context)).toBe(BEARER_REASON);
      // A REAL leak: a process prints the run capability it received on its private pipe.
      const leaker = path.join(s.scratch, "leaker.ts");
      writeFileSync(leaker, [
        `import { inheritedPrivateControl } from ${JSON.stringify(moduleUrl("scripts/private-control.ts"))};`,
        `import { exitFlushed } from ${JSON.stringify(moduleUrl("tests/acceptance/detached/process.ts"))};`,
        "const input = await inheritedPrivateControl()!.input();",
        "process.stdout.write(`leaked ${input.runCapability}\\n`);",
        "exitFlushed(0);",
      ].join("\n"));
      const leak = spawnPrivate(s.pool, "leaker", [s.bun, "--no-env-file", leaker], { cwd: s.root, env: s.env },
        { runId: outcome.proof.runId, runCapability: outcome.proof.runCapability });
      expect(await leak.waitExit(30_000)).toEqual({ code: 0, signal: null });
      const leaked = bearerTally(s.pool.streams(), secrets, noLaunches, scanFiles(s.scratch, secrets));
      expect(leaked.findings).toBe(1);
      expect(verifyDetachedArtifact({ ...structuredClone(base), bearers: leaked }, context)).toBe(BEARER_REASON);
    } finally {
      expect(await s.dispose()).toBe(true);
    }
  }, LEG_MS);

  test("a missing refusal observation fails with its own reason, never as an accepted test driver", async () => {
    // The regressed library client (`mutants/silent-library-client.ts`) drops ONLY its
    // refusal observation; the service still refuses the selection.
    const s = new ProofSession("library", { workRoot: EVIDENCE, repoRoot: REPO, revision: REVISION },
      { ...defaultEntries(REPO), library: path.join(MUTANTS, "silent-library-client.ts") });
    try {
      await s.controlInit();
      await s.startService();
      const failure = await libraryCreator(s)
        .then(() => "", (error: unknown) => (error instanceof Error ? error.message : String(error)));
      expect(failure).toBe(`the library refusal probe's observation for ${CLIENT_TEST_DRIVER} is missing`);
      // No "not refused" record stands in for the missing observation.
      expect(s.testDrivers).toEqual([]);
    } finally {
      expect(await s.dispose()).toBe(true);
    }
  }, LEG_MS);
});

// LAST, and the only place this suite touches a GATE-3 evidence context: THE GATE-3
// evidence rule (`gate3EvidenceErrors`, re-exported by `lib/phase1.ts`) over a context
// built by the contract's own `gate3EvidenceContextOf` from the contract's
// `EMPTY_PROVISIONING_DECLARATION` and no exercised route — nothing declared, nothing
// probed. No provisioning snapshot is built or consulted, and the standalone aggregation
// path (`gate3EvidenceContextFromSummary` / `aggregatePhase1` for GATE-3) is not used.
describe("the detached legs satisfy THE GATE-3 evidence rule with nothing declared or probed", () => {
  test("each real detached leg's evidence is backed; a stripped or foreign evidence list is not", () => {
    const context = gate3EvidenceContextOf({ revision: REVISION, declaration: EMPTY_PROVISIONING_DECLARATION, routes: [] });
    for (const creator of DETACHED_CREATORS) {
      const artifact = real.get(creator);
      if (!artifact) throw new Error(`the real ${mechanismOf(creator)} leg did not produce an artifact`);
      const evidence = { kind: "artifact" as const, mechanism: mechanismOf(creator), path: detachedArtifactPath(REVISION, creator),
        digest: evidenceDigest(artifact), source: "production" as const };
      const leg = { name: mechanismOf(creator), kind: "real" as const, outcome: "pass" as const, evidence: [evidence] };
      expect(gate3EvidenceErrors([leg], context).size).toBe(0);
      expect(gate3EvidenceErrors([{ ...leg, evidence: [] }], context).size).toBe(1);
      const other = mechanismOf(DETACHED_CREATORS.find((c) => c !== creator)!);
      expect(gate3EvidenceErrors([{ ...leg, evidence: [{ ...evidence, mechanism: other }] }], context).size).toBe(1);
    }
  });
});
