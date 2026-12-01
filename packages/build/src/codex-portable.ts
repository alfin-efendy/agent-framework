// The Codex portable-route decision (spec 16.3: the native Codex emitter is
// conditional on the PINNED Codex rejecting the portable route).
//
// The decision rests on evidence, never on a claim:
//   1. The install runner installs the committed portable root into the PINNED Codex
//      through the portable install route (the registered `codex-portable-install`
//      step), reads the host's own view of the installed plugin, runs the hook trust
//      step (`codex-native-hook`) and lists the host's connected MCP servers. Every
//      spawn — the version probe first — runs in a validated scratch environment
//      with an explicit `CODEX_HOME` under the work root.
//   2. The runner writes its OWN execution record (the install-run record: the
//      observations, the expectations derived from the committed root, and a digest
//      over both) AND an independent runner receipt: a MAC, under a per-run key the
//      runner derives from its work-root key, over the run id, the revision, the
//      Codex version, the git-derived digest of the committed root, the digest of
//      the staged copy the host was handed, the digest of the host-written Codex
//      configuration, and the record's expectations, observations and digest.
//   3. The conformance result is DERIVED from the record by a pure function: each
//      test is a predicate over the recorded observations, so the tally is never
//      authored by the producer. The decision (`portable-accepted` iff every test
//      passed) references the conformance result by suite and digest.
//   4. The install-run reader starts from the RECEIPTS, never from a record: it
//      derives each receipt's key itself (from the work-root key and the receipt's
//      own location — revision directory and run id), verifies the MAC, re-reads the
//      record and requires every bound field to match, recomputes the committed
//      root's digest from git, re-hashes the staged copy and the host-written
//      configuration on disk, and only then re-derives the conformance digest. A
//      self-hashed record — however consistent — is never a witness on its own.
//
// Without a pinned Codex version no decision can exist: the outcome is an honest
// `unsupported` naming `harness.codex.version-pinned`, never `not-applicable`. An
// absent Codex, or an installed version other than the pin, is `unsupported` on
// `harness.codex.installed`; a Codex that resolves but whose version probe fails is
// a broken installation: the outcome is `broken`, naming the failed fact, with no
// decision and nothing installed.

import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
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
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { CodexAppServer } from "./harness/codex-app-server.ts";
import { scratchHarnessEnv } from "./harness/scratch-env.ts";
import { detectHost } from "./hosts/types.ts";
import { PHASE1_STEPS, stepOf, type StepRegistry } from "./steps.ts";

/** The named conformance suite the decision rests on. */
export const CODEX_PORTABLE_SUITE = "codex-portable-install-conformance";
/** The install runner's own execution-record format. */
export const CODEX_INSTALL_RUN_FORMAT = "afw-codex-install-run/1" as const;
/** The install runner's independent receipt format. */
export const CODEX_RUNNER_RECEIPT_FORMAT = "afw-codex-runner-receipt/1" as const;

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

/**
 * The runner's independent receipt for one run, written beside (never inside) the
 * record. `mac` is an HMAC-SHA-256, under the per-run key, of `evidenceDigest` over
 * every other field.
 */
export interface CodexRunnerReceipt {
  readonly format: typeof CODEX_RUNNER_RECEIPT_FORMAT;
  readonly runId: string;
  readonly revision: string;
  readonly codexVersion: string;
  /** The git-derived digest of the committed portable root at the revision. */
  readonly rootTreeDigest: string;
  /** The digest of the staged copy the host was handed (recomputed from disk). */
  readonly stagedTreeDigest: string;
  /** The digest of the host-written Codex configuration after the run (null when absent). */
  readonly hostConfigDigest: string | null;
  readonly expectationsDigest: string;
  readonly observationsDigest: string;
  readonly recordDigest: string;
  readonly mac: string;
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

/** The run directory (scratch Codex home, staged copy) of one run. */
export function codexInstallRunDir(workRoot: string, revision: string, runId: string): string {
  return join(codexPortableDir(workRoot, revision), `run-${runId}`);
}

/** Where the runner's receipt for one run lives (derived from the revision and run id only). */
export function codexRunnerReceiptPath(workRoot: string, revision: string, runId: string): string {
  return join(codexPortableDir(workRoot, revision), "receipts", `${runId}.json`);
}

/** The staged plugin copy and the host-written configuration of one run. */
function runArtifacts(runDir: string, pluginId: string): { staged: string; marketplace: string; codexHome: string; hostConfig: string } {
  const home = join(runDir, "codex home");
  return {
    staged: join(home, "marketplace", "plugins", pluginId),
    marketplace: join(home, "marketplace"),
    codexHome: join(home, "codex"),
    hostConfig: join(home, "codex", "config.toml"),
  };
}

// ---- Tree digests (the committed root at a revision, a copy on disk) --------------------

/** The git blob id of a byte string (`sha1("blob <n>\0" + bytes)`). */
function gitBlobId(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/** A digest over sorted `(relative path, git blob id)` pairs. */
function treeDigestOf(entries: readonly (readonly [string, string])[]): string {
  const lines = [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([path, blob]) => `${path}\0${blob}\n`).join("");
  return "sha-256:" + createHash("sha256").update(lines, "utf8").digest("hex");
}

/**
 * The tree digest of a directory on disk (every regular file's git blob id under its
 * POSIX relative path; `node_modules` excluded). A link anywhere refuses (throws).
 */
export function codexTreeDigestOfDir(dir: string): string {
  const entries: [string, string][] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      if (name === "node_modules") continue;
      const abs = join(current, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) throw new Error("a link inside the tree");
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) entries.push([relative(dir, abs).split(/[\\/]/).join("/"), gitBlobId(readFileSync(abs))]);
    }
  };
  walk(dir);
  return treeDigestOf(entries);
}

/** The tree digest of the committed `targets/portable/<plugin>` at `revision` (from git, not the working copy). */
export function codexPortableRootTreeAt(repoRoot: string, revision: string, pluginId = "afw"): string | undefined {
  try {
    const root = `targets/portable/${pluginId}`;
    const listing = execFileSync("git", ["ls-tree", "-r", "-z", "--full-tree", revision, "--", root], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const entries: [string, string][] = [];
    for (const record of listing.split("\0").filter((r) => r.length > 0)) {
      const tab = record.indexOf("\t");
      const [mode, type, oid] = record.slice(0, tab).split(" ");
      const path = record.slice(tab + 1);
      if (type !== "blob" || mode === "120000" || !path.startsWith(`${root}/`)) return undefined;
      const rel = path.slice(root.length + 1);
      if (rel.split("/").includes("node_modules")) continue;
      entries.push([rel, oid!]);
    }
    return entries.length > 0 ? treeDigestOf(entries) : undefined;
  } catch {
    return undefined;
  }
}

// ---- The runner key and the receipt MAC ---------------------------------------------------

/** The runner's work-root key file (never committed, never a credential: a local integrity key). */
function runnerKeyPath(workRoot: string): string {
  return join(workRoot, "keys", "codex-install-runner.key");
}

/** Read the runner key; create it (once, exclusively) when `create` is set. */
function runnerKey(workRoot: string, create: boolean): Buffer | undefined {
  const path = runnerKeyPath(workRoot);
  const read = (): Buffer | undefined => {
    try {
      const text = readFileSync(path, "utf8").trim();
      return /^[0-9a-f]{64}$/.test(text) ? Buffer.from(text, "hex") : undefined;
    } catch {
      return undefined;
    }
  };
  const existing = read();
  if (existing || !create) return existing;
  mkdirSync(join(workRoot, "keys"), { recursive: true });
  try {
    writeFileSync(path, randomBytes(32).toString("hex") + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch {
    // another runner created it first
  }
  return read();
}

/** The per-run key: derived from the runner key and the receipt's location (revision, run id). */
function perRunKey(key: Buffer, revision: string, runId: string): Buffer {
  return createHmac("sha256", key).update(`${CODEX_RUNNER_RECEIPT_FORMAT}\n${revision}\n${runId}`).digest();
}

function macOf(key: Buffer, revision: string, runId: string, body: Omit<CodexRunnerReceipt, "mac">): string {
  return createHmac("sha256", perRunKey(key, revision, runId)).update(evidenceDigest(body)).digest("hex");
}

const RECEIPT_KEYS = ["format", "runId", "revision", "codexVersion", "rootTreeDigest", "stagedTreeDigest", "hostConfigDigest", "expectationsDigest", "observationsDigest", "recordDigest", "mac"];

/** Parse a runner receipt strictly (throws on any defect; the MAC is checked separately). */
function parseRunnerReceipt(raw: unknown): CodexRunnerReceipt {
  const v = raw as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).sort().join() !== [...RECEIPT_KEYS].sort().join()) throw new Error("malformed runner receipt");
  const digests = ["rootTreeDigest", "stagedTreeDigest", "expectationsDigest", "observationsDigest", "recordDigest"];
  if (v.format !== CODEX_RUNNER_RECEIPT_FORMAT || typeof v.runId !== "string" || !/^[A-Za-z0-9-]+$/.test(v.runId) ||
      typeof v.revision !== "string" || !v.revision || typeof v.codexVersion !== "string" || !v.codexVersion ||
      digests.some((k) => typeof v[k] !== "string" || !/^sha-256:[a-f0-9]{64}$/.test(v[k] as string)) ||
      !(v.hostConfigDigest === null || (typeof v.hostConfigDigest === "string" && /^sha-256:[a-f0-9]{64}$/.test(v.hostConfigDigest))) ||
      typeof v.mac !== "string" || !/^[0-9a-f]{64}$/.test(v.mac)) {
    throw new Error("malformed runner receipt");
  }
  return v as unknown as CodexRunnerReceipt;
}

function fileDigest(path: string): string | null {
  try {
    return "sha-256:" + createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

/** Write the runner's receipt for a run (the runner only; the reader never writes). */
function writeRunnerReceipt(workRoot: string, record: CodexInstallRunRecord, rootTreeDigest: string, runDir: string): CodexRunnerReceipt {
  const key = runnerKey(workRoot, true);
  if (!key) throw new Error("the install runner could not establish its work-root key");
  const artifacts = runArtifacts(runDir, record.expectations.pluginId);
  const body: Omit<CodexRunnerReceipt, "mac"> = {
    format: CODEX_RUNNER_RECEIPT_FORMAT,
    runId: record.runId,
    revision: record.revision,
    codexVersion: record.codexVersion,
    rootTreeDigest,
    stagedTreeDigest: codexTreeDigestOfDir(artifacts.staged),
    hostConfigDigest: fileDigest(artifacts.hostConfig),
    expectationsDigest: evidenceDigest(record.expectations),
    observationsDigest: evidenceDigest(record.observations),
    recordDigest: record.recordDigest,
  };
  const receipt: CodexRunnerReceipt = { ...body, mac: macOf(key, record.revision, record.runId, body) };
  const path = codexRunnerReceiptPath(workRoot, record.revision, record.runId);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(receipt, null, 2) + "\n", "utf8");
  return receipt;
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

/** What the trusted install-run reader derives independently of any record. */
export interface CodexInstallRunReaderOptions {
  readonly workRoot: string;
  /** The expectations the committed root at a revision makes (from git). */
  readonly expectedOf: (revision: string) => CodexPortableExpectations | undefined;
  /** The tree digest of the committed portable root at a revision (from git). */
  readonly rootTreeOf: (revision: string) => string | undefined;
}

/** Verify one receipt end to end; returns its record when every binding holds. */
function verifiedRun(opts: CodexInstallRunReaderOptions, key: Buffer, revision: string, runId: string): CodexInstallRunRecord | undefined {
  try {
    const receipt = parseRunnerReceipt(JSON.parse(readFileSync(codexRunnerReceiptPath(opts.workRoot, revision, runId), "utf8")));
    // The receipt's location, not its content, names the run the key is derived for.
    if (receipt.runId !== runId || receipt.revision !== revision) return undefined;
    const { mac, ...body } = receipt;
    const expectedMac = Buffer.from(macOf(key, revision, runId, body), "hex");
    if (!timingSafeEqual(expectedMac, Buffer.from(mac, "hex"))) return undefined;
    const record = parseCodexInstallRun(JSON.parse(readFileSync(join(codexPortableDir(opts.workRoot, revision), `install-run-${runId}.json`), "utf8")));
    if (record.runId !== runId || record.revision !== revision || record.codexVersion !== receipt.codexVersion || record.recordDigest !== receipt.recordDigest) return undefined;
    if (evidenceDigest(record.observations) !== receipt.observationsDigest || evidenceDigest(record.expectations) !== receipt.expectationsDigest) return undefined;
    const expected = opts.expectedOf(revision);
    if (!expected || evidenceDigest(expected) !== receipt.expectationsDigest) return undefined;
    const root = opts.rootTreeOf(revision);
    if (!root || root !== receipt.rootTreeDigest || root !== receipt.stagedTreeDigest) return undefined;
    const artifacts = runArtifacts(codexInstallRunDir(opts.workRoot, revision, runId), record.expectations.pluginId);
    if (codexTreeDigestOfDir(artifacts.staged) !== receipt.stagedTreeDigest) return undefined;
    if (fileDigest(artifacts.hostConfig) !== receipt.hostConfigDigest) return undefined;
    return record;
  } catch {
    return undefined;
  }
}

/**
 * The trusted install-run reader: for a conformance digest, find a run whose RUNNER
 * RECEIPT verifies under the independently derived key and whose every binding holds
 * (record, committed root from git, staged copy and host configuration on disk,
 * expectations), and whose INDEPENDENTLY re-derived conformance digest matches.
 * Returns the witness receipt, else `undefined`. A record without such a receipt is
 * never a witness.
 */
export function codexInstallRunReader(opts: CodexInstallRunReaderOptions): CodexInstallRunReader {
  return (conformanceDigest: string) => {
    const key = runnerKey(opts.workRoot, false);
    if (!key) return undefined;
    const base = join(opts.workRoot, "suites", "codex-portable");
    if (!existsSync(base)) return undefined;
    for (const revision of readdirSync(base)) {
      let names: string[];
      try { names = readdirSync(join(base, revision, "receipts")); } catch { continue; }
      for (const name of names) {
        const match = /^([A-Za-z0-9-]+)\.json$/.exec(name);
        if (!match) continue;
        const record = verifiedRun(opts, key, revision, match[1]!);
        if (!record) continue;
        const derived = conformanceFromRun(record);
        if (derived.resultDigest === conformanceDigest) return { runId: record.runId, resultDigest: derived.resultDigest };
      }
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

/**
 * A broken installation of the pinned Codex: it resolves but its version probe
 * failed. No decision exists and nothing was installed; `fact` names what failed.
 */
export interface CodexDecisionBroken {
  readonly status: "broken";
  readonly fact: string;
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

/** What the committed tree at the revision makes, when supplied rather than read from git. */
export interface CodexCommittedRoot {
  readonly expectations: CodexPortableExpectations;
  readonly rootTreeDigest: string;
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
  /** The operator environment the allowlist and the explicit PATH are drawn from (defaults to `process.env`). */
  readonly sourceEnv?: NodeJS.ProcessEnv;
  /** The step registry the runner drives (defaults to the shipped `PHASE1_STEPS`). */
  readonly steps?: StepRegistry;
  /** The committed root (defaults to reading the revision from git). */
  readonly committed?: CodexCommittedRoot;
}

/**
 * Decide whether the honest outcome is `unsupported`, before anything is installed.
 * The version probe runs in a validated scratch environment (an isolated home and
 * an explicit `CODEX_HOME` under `scratchDir`, inside the work root); a Codex that
 * resolves but whose probe fails is a broken installation (`broken`, naming the fact).
 */
export async function codexDecisionPrerequisites(opts: Pick<CodexPortableRunOptions, "pins" | "command" | "sourceEnv"> & { readonly scratchDir?: string }): Promise<CodexDecisionUnsupported | CodexDecisionBroken | { status: "ready"; version: string }> {
  const pinned = opts.pins.harnesses.codex;
  if (pinned === null) {
    return { status: "unsupported", prerequisites: ["harness.codex.version-pinned"], reason: "no Codex version is pinned (scripts/pins.json harnesses.codex.version is null); a portable-route decision is established only for the pinned version" };
  }
  const command = opts.command ?? "codex";
  const parent = opts.scratchDir ?? join(resolveWorkRoot().workRoot, "suites", "codex-portable", "probes");
  mkdirSync(parent, { recursive: true });
  const home = mkdtempSync(join(parent, "codex probe "));
  const env = scratchHarnessEnv({ harness: "codex", home, sourceEnv: opts.sourceEnv ?? process.env });
  const detected = await detectHost(command, env, home, { harness: "codex" });
  if (detected.status === "absent") {
    return { status: "unsupported", prerequisites: ["harness.codex.installed"], reason: `the pinned Codex ${pinned} is not installed (no ${command} on PATH)` };
  }
  if (detected.status === "broken") {
    return { status: "broken", fact: detected.fact, reason: `failed (harness.codex.installed resolves but is broken): ${detected.fact}` };
  }
  if (detected.version !== pinned) {
    return { status: "unsupported", prerequisites: ["harness.codex.installed"], reason: `the installed Codex (${detected.version}) is not the pinned ${pinned}` };
  }
  return { status: "ready", version: detected.version };
}

/**
 * Run the portable-route conformance against the pinned Codex and write the
 * install-run record, the runner receipt, the derived conformance result and the
 * decision under `<workRoot>/suites/codex-portable/<revision>/`.
 */
export async function runCodexPortableConformance(opts: CodexPortableRunOptions): Promise<CodexDecisionUnsupported | CodexDecisionBroken | CodexDecisionMade> {
  const runId = randomUUID();
  const dir = codexPortableDir(opts.workRoot, opts.revision);
  const runDir = codexInstallRunDir(opts.workRoot, opts.revision, runId);
  if (opts.pins.harnesses.codex !== null) mkdirSync(runDir, { recursive: true });
  const ready = await codexDecisionPrerequisites({ ...opts, scratchDir: runDir });
  if (ready.status !== "ready") return ready;
  const pluginId = opts.pluginId ?? "afw";
  const installStep = stepOf(opts.steps ?? PHASE1_STEPS, "codex-portable-install");
  const trustStep = stepOf(opts.steps ?? PHASE1_STEPS, "codex-native-hook");
  const committed = opts.committed ?? (() => {
    const expectations = codexPortableExpectationsAt(opts.repoRoot, opts.revision, pluginId);
    const rootTreeDigest = codexPortableRootTreeAt(opts.repoRoot, opts.revision, pluginId);
    return expectations && rootTreeDigest ? { expectations, rootTreeDigest } : undefined;
  })();
  if (!committed) throw new Error(`cannot read the committed portable root at ${opts.revision}`);
  const artifacts = runArtifacts(runDir, pluginId);
  const home = join(runDir, "codex home");
  const env = scratchHarnessEnv({ harness: "codex", home, sourceEnv: opts.sourceEnv ?? process.env });
  if (env["CODEX_HOME"] !== artifacts.codexHome) throw new Error("the scratch CODEX_HOME is not the run's Codex home");
  const cwd = join(home, "work");
  mkdirSync(cwd, { recursive: true });
  const staged = installStep.stage({ targetRoot: opts.targetRoot, stagingDir: artifacts.marketplace, pluginId });
  // The decision binds the COMMITTED root: the copy the host is handed must be it.
  if (codexTreeDigestOfDir(artifacts.staged) !== committed.rootTreeDigest) {
    throw new Error(`the staged portable root differs from the committed root at ${opts.revision}`);
  }
  const install = await installStep.install({ staged, env, cwd, ...(opts.command ? { command: opts.command } : {}) });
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
        const trust = await trustStep.trust(server, { pluginKey: install.pluginKey, installedPath: install.installedPath, cwd, plugin: view });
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
    expectations: committed.expectations,
    observations,
  }, "recordDigest") as CodexInstallRunRecord;
  const conformance = conformanceFromRun(record);
  const decision = decisionFromConformance(conformance);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `install-run-${runId}.json`), JSON.stringify(record, null, 2) + "\n", "utf8");
  writeRunnerReceipt(opts.workRoot, record, committed.rootTreeDigest, runDir);
  writeFileSync(join(dir, "conformance.json"), JSON.stringify(conformance, null, 2) + "\n", "utf8");
  writeFileSync(join(dir, "decision.json"), JSON.stringify(decision, null, 2) + "\n", "utf8");
  return { status: "decided", record, conformance, decision, dir };
}
