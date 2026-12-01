// The Codex portable-route decision (spec 16.3: the native Codex emitter is
// conditional on the PINNED Codex rejecting the portable route).
//
// The decision rests on evidence, never on a claim:
//   1. The install runner installs the committed portable root into the PINNED Codex
//      through the portable install route (`installs/codex.ts`), reads the host's own
//      view of the installed plugin, runs the hook trust step and lists the host's
//      connected MCP servers. It writes its OWN execution record (the install-run
//      record): the observations, the expectations derived from the committed root,
//      and a digest over both.
//   2. The conformance result is DERIVED from that record by a pure function: each
//      test is a predicate over the recorded observations, so the tally is never
//      authored by the producer.
//   3. The decision (`portable-accepted` iff every test passed) references the
//      conformance result by suite and digest.
//   4. The install-run reader verifies a record (format, digest, revision, route)
//      and independently re-derives the conformance digest from its observations;
//      only a match yields the witness receipt `verifyCodexPortableDecision` needs.
//
// Without a pinned Codex version no decision can exist: the outcome is an honest
// `unsupported` naming `harness.codex.version-pinned`, never `not-applicable`. An
// absent Codex, or an installed version other than the pin, is `unsupported` on
// `harness.codex.installed`.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CODEX_CONFORMANCE_FORMAT,
  CODEX_DECISION_FORMAT,
  CODEX_PORTABLE_INSTALL_ROUTE,
  evidenceDigest,
  parseCodexPortableConformance,
  parseCodexPortableDecision,
  type CodexInstallRunReader,
  type CodexPortableConformance,
  type CodexPortableDecision,
  type Phase1Pins,
  type ProvisioningItemId,
} from "@afw/schemas";
import { CodexAppServer } from "./harness/codex-app-server.ts";
import { harnessBaseEnv, isolatedHarnessHome } from "./harness/env.ts";
import { parseVersion, resolveCommand, runProcess } from "./harness/process.ts";
import { installIntoCodex, stageCodexMarketplace, trustCodexPluginHooks } from "./installs/codex.ts";

/** The named conformance suite the decision rests on. */
export const CODEX_PORTABLE_SUITE = "codex-portable-install-conformance";
/** The install runner's own execution-record format. */
export const CODEX_INSTALL_RUN_FORMAT = "afw-codex-install-run/1" as const;

/** What the committed portable root promises the host will load. */
export interface CodexPortableExpectations {
  readonly pluginId: string;
  /** Plugin-qualified skill names (`<plugin>:<entrypoint>`). */
  readonly skills: readonly string[];
  /** Declared MCP server ids. */
  readonly mcpServers: readonly string[];
  /** A tool the connected server must list (the reachability probe). */
  readonly probeTool: string;
}

/** What the host reported during one install run. */
export interface CodexInstallObservations {
  readonly marketplaceAdded: boolean;
  readonly pluginInstalled: boolean;
  readonly plugin: {
    readonly installed: boolean;
    readonly enabled: boolean;
    readonly skills: readonly string[];
    readonly mcpServers: readonly string[];
    readonly hooks: readonly { readonly key: string; readonly eventName: string }[];
  } | null;
  readonly trust: { readonly status: "trusted" | "failed"; readonly hooks: readonly { readonly key: string; readonly after: string }[] } | null;
  readonly connectedServers: readonly { readonly name: string; readonly tools: readonly string[] }[];
}

/** The install runner's own execution record. */
export interface CodexInstallRunRecord {
  readonly format: typeof CODEX_INSTALL_RUN_FORMAT;
  readonly runId: string;
  readonly revision: string;
  readonly codexVersion: string;
  readonly installRoute: typeof CODEX_PORTABLE_INSTALL_ROUTE;
  readonly suite: typeof CODEX_PORTABLE_SUITE;
  readonly expectations: CodexPortableExpectations;
  readonly observations: CodexInstallObservations;
  /** `evidenceDigest` over every other field. */
  readonly recordDigest: string;
}

/** One conformance test: its name and the predicate over the recorded run. */
interface ConformanceTest {
  readonly name: string;
  readonly holds: (expected: CodexPortableExpectations, observed: CodexInstallObservations) => boolean;
}

/** The conformance suite: every test is a predicate over the recorded observations. */
export const CODEX_PORTABLE_TESTS: readonly ConformanceTest[] = [
  { name: "installs-through-the-marketplace", holds: (_e, o) => o.marketplaceAdded && o.pluginInstalled },
  { name: "plugin-installed-and-enabled", holds: (_e, o) => o.plugin !== null && o.plugin.installed && o.plugin.enabled },
  { name: "skills-discovered", holds: (e, o) => o.plugin !== null && e.skills.every((s) => o.plugin!.skills.includes(s)) },
  { name: "mcp-server-declared", holds: (e, o) => o.plugin !== null && e.mcpServers.every((s) => o.plugin!.mcpServers.includes(s)) },
  {
    name: "mcp-server-connected",
    holds: (e, o) => e.mcpServers.every((s) => o.connectedServers.some((c) => c.name === s && c.tools.includes(e.probeTool))),
  },
  { name: "hook-registered", holds: (_e, o) => o.plugin !== null && o.plugin.hooks.some((h) => h.eventName === "preToolUse") },
  { name: "hook-trusted-and-enabled", holds: (_e, o) => o.trust !== null && o.trust.status === "trusted" && o.trust.hooks.length > 0 },
];

/** Stamp a value with `evidenceDigest` over its other fields under `field`. */
function stamp<T extends object, K extends string>(value: T, field: K): T & Record<K, string> {
  return { ...value, [field]: evidenceDigest(value) } as T & Record<K, string>;
}

/** Per-test outcomes of a recorded run (pure). */
export function codexPortableTestOutcomes(record: Pick<CodexInstallRunRecord, "expectations" | "observations">): { name: string; passed: boolean }[] {
  return CODEX_PORTABLE_TESTS.map((test) => ({ name: test.name, passed: test.holds(record.expectations, record.observations) }));
}

/** Derive the conformance result from a recorded run (pure; the tally is computed, never authored). */
export function conformanceFromRun(record: CodexInstallRunRecord): CodexPortableConformance {
  const outcomes = codexPortableTestOutcomes(record);
  const passed = outcomes.filter((o) => o.passed).length;
  const failed = outcomes.length - passed;
  return stamp({
    format: CODEX_CONFORMANCE_FORMAT,
    revision: record.revision,
    codexVersion: record.codexVersion,
    installRoute: CODEX_PORTABLE_INSTALL_ROUTE,
    suite: record.suite,
    outcome: failed === 0 && passed > 0 ? "accepted" as const : "rejected" as const,
    tests: { passed, failed },
  }, "resultDigest") as CodexPortableConformance;
}

/** The decision a conformance result supports (pure). */
export function decisionFromConformance(conformance: CodexPortableConformance): CodexPortableDecision {
  return stamp({
    format: CODEX_DECISION_FORMAT,
    revision: conformance.revision,
    codexVersion: conformance.codexVersion,
    decision: conformance.outcome === "accepted" ? "portable-accepted" as const : "portable-rejected" as const,
    evidence: { suite: conformance.suite, digest: conformance.resultDigest },
  }, "decisionDigest") as CodexPortableDecision;
}

/** Parse an install-run record strictly and recompute its digest (throws on any defect). */
export function parseCodexInstallRun(raw: unknown): CodexInstallRunRecord {
  const v = raw as Record<string, unknown> | null;
  const keys = ["format", "runId", "revision", "codexVersion", "installRoute", "suite", "expectations", "observations", "recordDigest"];
  if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).sort().join() !== [...keys].sort().join()) {
    throw new Error("malformed codex install-run record");
  }
  if (v.format !== CODEX_INSTALL_RUN_FORMAT || v.installRoute !== CODEX_PORTABLE_INSTALL_ROUTE || v.suite !== CODEX_PORTABLE_SUITE ||
      typeof v.runId !== "string" || !v.runId.trim() || typeof v.revision !== "string" || !v.revision ||
      typeof v.codexVersion !== "string" || !v.codexVersion.trim() || !v.expectations || typeof v.expectations !== "object" ||
      !v.observations || typeof v.observations !== "object") {
    throw new Error("malformed codex install-run record");
  }
  const { recordDigest, ...payload } = v;
  if (evidenceDigest(payload) !== recordDigest) throw new Error("codex install-run record digest mismatch");
  return v as unknown as CodexInstallRunRecord;
}

/** The evidence directory for one revision under the work root. */
export function codexPortableDir(workRoot: string, revision: string): string {
  return join(workRoot, "suites", "codex-portable", revision);
}

/** Every parseable install-run record under the work root (malformed files are skipped). */
export function readCodexInstallRuns(workRoot: string): CodexInstallRunRecord[] {
  const base = join(workRoot, "suites", "codex-portable");
  if (!existsSync(base)) return [];
  const out: CodexInstallRunRecord[] = [];
  for (const revision of readdirSync(base)) {
    const dir = join(base, revision);
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!/^install-run-[A-Za-z0-9-]+\.json$/.test(name)) continue;
      try {
        out.push(parseCodexInstallRun(JSON.parse(readFileSync(join(dir, name), "utf8"))));
      } catch {
        // a malformed or tampered record is never a witness
      }
    }
  }
  return out;
}

/**
 * The trusted install-run reader: for a conformance digest, find a verified record
 * whose INDEPENDENTLY re-derived conformance digest matches, and whose expectations
 * equal the ones the caller derived from the committed root. Returns the witness
 * receipt, else `undefined`.
 */
export function codexInstallRunReader(workRoot: string, expectedOf: (revision: string) => CodexPortableExpectations | undefined): CodexInstallRunReader {
  return (conformanceDigest: string) => {
    for (const record of readCodexInstallRuns(workRoot)) {
      const expected = expectedOf(record.revision);
      if (!expected || evidenceDigest(expected) !== evidenceDigest(record.expectations)) continue;
      const derived = conformanceFromRun(record);
      if (derived.resultDigest === conformanceDigest) return { runId: record.runId, resultDigest: derived.resultDigest };
    }
    return undefined;
  };
}

/** The bundled decision and its conformance result for a revision, when one was decided. */
export function readCodexPortableDecision(workRoot: string, revision: string): { decision: CodexPortableDecision; conformance: CodexPortableConformance } | undefined {
  const dir = codexPortableDir(workRoot, revision);
  const decisionPath = join(dir, "decision.json");
  const conformancePath = join(dir, "conformance.json");
  if (!existsSync(decisionPath) || !existsSync(conformancePath)) return undefined;
  const decision = parseCodexPortableDecision(JSON.parse(readFileSync(decisionPath, "utf8")));
  const conformance = parseCodexPortableConformance(JSON.parse(readFileSync(conformancePath, "utf8")));
  return { decision, conformance };
}

/** Read a file of the committed tree at `revision` (`git show <rev>:<path>`). */
function showAt(repoRoot: string, revision: string, path: string): string {
  return execFileSync("git", ["show", `${revision}:${path}`], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

/**
 * The expectations the committed portable root at `revision` makes (read from the
 * committed tree, not the working copy): its plugin id, its entrypoint skills, its
 * declared MCP servers and the reachability probe tool.
 */
export function codexPortableExpectationsAt(repoRoot: string, revision: string, pluginId = "afw"): CodexPortableExpectations | undefined {
  try {
    const root = `targets/portable/${pluginId}`;
    const manifest = JSON.parse(showAt(repoRoot, revision, `${root}/plugin.json`)) as { name?: string };
    const mcp = JSON.parse(showAt(repoRoot, revision, `${root}/mcp.json`)) as { mcpServers?: Record<string, unknown> };
    const listing = execFileSync("git", ["ls-tree", "--name-only", `${revision}:${root}/skills`], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const skills = listing.split(/\r?\n/).filter((s) => s.length > 0).sort().map((s) => `${manifest.name ?? pluginId}:${s}`);
    return { pluginId: manifest.name ?? pluginId, skills, mcpServers: Object.keys(mcp.mcpServers ?? {}).sort(), probeTool: "proof_ping" };
  } catch {
    return undefined;
  }
}

/** An honest, prerequisite-named non-decision. */
export interface CodexDecisionUnsupported {
  readonly status: "unsupported";
  readonly prerequisites: readonly ProvisioningItemId[];
  readonly reason: string;
}

/** A completed decision with its evidence chain. */
export interface CodexDecisionMade {
  readonly status: "decided";
  readonly record: CodexInstallRunRecord;
  readonly conformance: CodexPortableConformance;
  readonly decision: CodexPortableDecision;
  /** Where the record, conformance result and decision were written. */
  readonly dir: string;
}

/** Options for one portable-route conformance run. */
export interface CodexPortableRunOptions {
  readonly repoRoot: string;
  readonly revision: string;
  readonly pins: Phase1Pins;
  readonly workRoot: string;
  /** The portable install root to stage (the committed `targets/portable/<plugin>`). */
  readonly targetRoot: string;
  readonly pluginId?: string;
  readonly command?: string;
  /** The operator environment the allowlist is drawn from (defaults to `process.env`). */
  readonly sourceEnv?: NodeJS.ProcessEnv;
}

/** Decide whether the honest outcome is `unsupported`, before anything is installed. */
export async function codexDecisionPrerequisites(opts: Pick<CodexPortableRunOptions, "pins" | "command" | "sourceEnv">): Promise<CodexDecisionUnsupported | { status: "ready"; version: string }> {
  const pinned = opts.pins.harnesses.codex;
  if (pinned === null) {
    return { status: "unsupported", prerequisites: ["harness.codex.version-pinned"], reason: "no Codex version is pinned (scripts/pins.json harnesses.codex.version is null); a portable-route decision is established only for the pinned version" };
  }
  const env = harnessBaseEnv({}, opts.sourceEnv ?? process.env);
  const command = opts.command ?? "codex";
  if (!resolveCommand(command, env)) {
    return { status: "unsupported", prerequisites: ["harness.codex.installed"], reason: `the pinned Codex ${pinned} is not installed (no ${command} on PATH)` };
  }
  const probe = await runProcess(command, ["--version"], { cwd: process.cwd(), env, timeoutMs: 30_000 });
  const version = parseVersion(probe.stdout + probe.stderr);
  if (version !== pinned) {
    return { status: "unsupported", prerequisites: ["harness.codex.installed"], reason: `the installed Codex (${version ?? "unknown version"}) is not the pinned ${pinned}` };
  }
  return { status: "ready", version };
}

/**
 * Run the portable-route conformance against the pinned Codex and write the
 * install-run record, the derived conformance result and the decision under
 * `<workRoot>/suites/codex-portable/<revision>/`.
 */
export async function runCodexPortableConformance(opts: CodexPortableRunOptions): Promise<CodexDecisionUnsupported | CodexDecisionMade> {
  const ready = await codexDecisionPrerequisites(opts);
  if (ready.status === "unsupported") return ready;
  const pluginId = opts.pluginId ?? "afw";
  const expectations = codexPortableExpectationsAt(opts.repoRoot, opts.revision, pluginId);
  if (!expectations) throw new Error(`cannot read the committed portable root at ${opts.revision}`);
  const runId = randomUUID();
  const dir = codexPortableDir(opts.workRoot, opts.revision);
  const runDir = join(dir, `run-${runId}`);
  const home = join(runDir, "codex home");
  const env = harnessBaseEnv({ ...isolatedHarnessHome(home), CODEX_HOME: join(home, "codex") }, opts.sourceEnv ?? process.env);
  mkdirSync(env.CODEX_HOME!, { recursive: true });
  const cwd = join(home, "work");
  mkdirSync(cwd, { recursive: true });
  const staged = stageCodexMarketplace({ targetRoot: opts.targetRoot, stagingDir: join(home, "marketplace"), pluginId });
  const install = await installIntoCodex({ staged, env, cwd, ...(opts.command ? { command: opts.command } : {}) });
  const observations: { -readonly [K in keyof CodexInstallObservations]: CodexInstallObservations[K] } = {
    marketplaceAdded: install.steps.some((s) => s.name === "marketplace-add" && s.code === 0),
    pluginInstalled: install.status === "installed",
    plugin: null,
    trust: null,
    connectedServers: [],
  };
  if (install.status === "installed") {
    const server = await CodexAppServer.open({ cwd, env, ...(opts.command ? { command: opts.command } : {}) });
    if (server) {
      try {
        const view = await server.readPlugin(pluginId, staged.marketplaceFile);
        observations.plugin = { installed: view.installed, enabled: view.enabled, skills: [...view.skills].sort(), mcpServers: [...view.mcpServers].sort(), hooks: view.hooks };
        const trust = await trustCodexPluginHooks(server, { pluginKey: install.pluginKey, installedPath: install.installedPath, cwd, plugin: view });
        observations.trust = { status: trust.status, hooks: trust.hooks.map((h) => ({ key: h.key, after: h.after })) };
        observations.connectedServers = (await server.listMcpServers()).map((s) => ({ name: s.name, tools: [...s.tools].sort() }));
      } finally {
        server.close();
      }
    }
  }
  const record = stamp({
    format: CODEX_INSTALL_RUN_FORMAT,
    runId,
    revision: opts.revision,
    codexVersion: ready.version,
    installRoute: CODEX_PORTABLE_INSTALL_ROUTE,
    suite: CODEX_PORTABLE_SUITE,
    expectations,
    observations,
  }, "recordDigest") as CodexInstallRunRecord;
  const conformance = conformanceFromRun(record);
  const decision = decisionFromConformance(conformance);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `install-run-${runId}.json`), JSON.stringify(record, null, 2) + "\n", "utf8");
  writeFileSync(join(dir, "conformance.json"), JSON.stringify(conformance, null, 2) + "\n", "utf8");
  writeFileSync(join(dir, "decision.json"), JSON.stringify(decision, null, 2) + "\n", "utf8");
  return { status: "decided", record, conformance, decision, dir };
}
