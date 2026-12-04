// The Codex portable-route decision (spec 16.3): the native Codex root is
// conditional on the PINNED Codex rejecting the portable route. These tests prove,
// offline (Codex is a recording double on a PATH that holds only its directory),
// that (a) without a pinned version — or without the pinned version installed — the
// outcome is an honest `unsupported` naming the prerequisite and never a decision,
// and a Codex that resolves but whose version probe fails is a broken installation;
// (b) the version probe already runs in the validated scratch environment (an
// explicit CODEX_HOME inside the work root); (c) the conformance tally is derived
// from the recorded run, not authored; (d) the decision and conformance artifacts
// parse under the published contract; (e) the install-run reader accepts a run
// ONLY through the runner's independent receipt — a self-hashed record with the
// exact committed expectations is never a witness, and every receipt binding
// (key, record, observations, committed root, staged copy, host configuration,
// location) is checked.

import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  CODEX_PORTABLE_INSTALL_ROUTE,
  codexDecisionRefOf,
  evidenceDigest,
  parseCodexPortableConformance,
  parseCodexPortableDecision,
  type Phase1Pins,
} from "@afw/schemas";
import {
  CODEX_INSTALL_RUN_FORMAT,
  CODEX_PORTABLE_SUITE,
  CODEX_PORTABLE_TESTS,
  codexDecisionPrerequisites,
  codexInstallRunDir,
  codexInstallRunReader,
  codexPortableDir,
  codexRunnerReceiptPath,
  codexTreeDigestOfDir,
  conformanceFromRun,
  decisionFromConformance,
  generate,
  parseCodexInstallRun,
  readCodexPortableDecision,
  runCodexPortableConformance,
  type CodexDecisionMade,
  type CodexInstallObservations,
  type CodexInstallRunRecord,
  type CodexPortableExpectations,
} from "../src/index.ts";
import { FIXTURE_PLUGIN_DIR, makeTempDir } from "./helpers.ts";
import { callsOf, fakeEnv, fakeHarness, isolationFaults, recordingHost, recordingScript, tag } from "./phase1-helpers.ts";

// The default-budget sweep: a test or hook whose slowest plain duration (three runs on Windows, one on WSL2)
// was 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit
// budget of at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const temp = makeTempDir("codex-portable-");
// Hook budget: it removes the file's scratch tree; the file's setup and hooks together took at most 193 ms plain on Windows and 81 ms on WSL2.
afterAll(() => temp.dispose(), BUDGET_30_S);
let counter = 0;
const fresh = (label: string) => {
  const dir = join(temp.dir, `${label}-${counter++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const NO_PINS: Phase1Pins = {
  harnesses: { claude: null, codex: null, agy: null, opencode: null, pi: null, hermes: null, copilot: null },
  models: { claude: null, codex: null, agy: null, opencode: null, pi: null, hermes: null, copilot: null },
} as Phase1Pins;
const pinned = (version: string): Phase1Pins => ({ ...NO_PINS, harnesses: { ...NO_PINS.harnesses, codex: version } }) as Phase1Pins;

// Budgets of the tests that spawn the Codex double. Each is at least three times the
// slowest duration measured under load (several runs alone, several beside a second full
// `bun test packages`, and a heavier pass beside it plus 16 CPU-bound processes) AND above
// the own timeout of every child the test starts: 30 s for the `--version` probe, 120 s
// for each install step, 60 s for each app-server request (the runner's own limits).
//
// Pinned but absent / mismatched / broken (four probes): Windows 428 / 327 / 311 ms alone,
// 316 / 331 / 336 ms under load, 869 / 725 / 874 ms heavy; WSL2 ext4 65 / 67 / 65,
// 72 / 71 / 72 and 224 / 288 / 251 ms; the integrated review saw 2 190 ms once under load.
const PREREQUISITE_TEST_MS = 60_000;
// The isolated version probe (one probe): Windows 98 / 72 / 72 ms alone, 74 / 71 / 86 ms
// under load, 243 / 196 / 173 ms heavy; WSL2 ext4 14 / 15 / 14, 15 / 16 / 16 and
// 44 / 44 / 45 ms; the review saw 2 318 ms once.
const PROBE_TEST_MS = 45_000;
// One runner chain: Windows 722 / 630 / 627 ms alone, 603 / 572 / 829 ms under load,
// 1 668 / 1 207 / 1 276 ms heavy; WSL2 ext4 90 / 93 / 88, 96 / 100 / 105 and
// 379 / 213 / 264 ms.
const CHAIN_TEST_MS = 180_000;
// Six runner chains: Windows 3 373 / 3 579 / 3 470 ms alone, 3 695 / 3 339 / 4 008 ms
// under load, 9 619 / 8 893 / 11 769 ms heavy; WSL2 ext4 502 / 510 / 487, 547 / 525 / 570
// and 1 795 / 1 687 / 1 870 ms; the review saw 3 193 ms.
const SIX_CHAINS_TEST_MS = 180_000;

const expectations: CodexPortableExpectations = { pluginId: "afw", skills: ["afw:proof"], mcpServers: ["afw"], probeTool: "proof_ping" };
const goodObservations: CodexInstallObservations = {
  marketplaceAdded: true,
  pluginInstalled: true,
  plugin: { installed: true, enabled: true, skills: ["afw:proof"], mcpServers: ["afw"], hooks: [{ key: "k", eventName: "preToolUse" }] },
  trust: { status: "trusted", hooks: [{ key: "k", after: "trusted" }] },
  connectedServers: [{ name: "afw", tools: ["proof_ping"] }],
};

/** A digest-stamped install-run record (as a record writer would stamp it). */
function record(observations: CodexInstallObservations, over: Partial<CodexInstallRunRecord> = {}): CodexInstallRunRecord {
  const payload = {
    format: CODEX_INSTALL_RUN_FORMAT, runId: "run-1", revision: "a".repeat(40), codexVersion: "9.9.9",
    installRoute: CODEX_PORTABLE_INSTALL_ROUTE, suite: CODEX_PORTABLE_SUITE, expectations, observations, ...over,
  };
  const { recordDigest: _drop, ...rest } = payload as typeof payload & { recordDigest?: string };
  return { ...rest, recordDigest: evidenceDigest(rest) } as CodexInstallRunRecord;
}

describe("no pinned Codex means no decision; the probe runs isolated", () => {
  test(`${tag("codex-portable-install")} an unpinned Codex is unsupported on harness.codex.version-pinned, never not-applicable`, async () => {
    const outcome = await codexDecisionPrerequisites({ pins: NO_PINS });
    expect(outcome).toEqual(expect.objectContaining({ status: "unsupported", prerequisites: ["harness.codex.version-pinned"] }));
  });

  // Plain: 302 / 288 / 307 ms on Windows, 75 ms on WSL2; spawns processes.
  test(`${tag("codex-portable-install")} a pinned but absent, or differently versioned, Codex is unsupported on harness.codex.installed; a broken one fails naming the fact`, async () => {
    const dir = fresh("prereq");
    const absent = await codexDecisionPrerequisites({ pins: pinned("9.9.9"), sourceEnv: fakeEnv(join(dir, "none")), scratchDir: fresh("probe") });
    expect(absent).toEqual(expect.objectContaining({ status: "unsupported", prerequisites: ["harness.codex.installed"] }));
    const other = join(dir, "other");
    fakeHarness(other, "codex", recordingScript(`console.log("codex-cli 1.0.0");`));
    const mismatch = await codexDecisionPrerequisites({ pins: pinned("9.9.9"), sourceEnv: fakeEnv(other), scratchDir: fresh("probe") });
    expect(mismatch).toEqual(expect.objectContaining({ status: "unsupported", prerequisites: ["harness.codex.installed"] }));
    const right = join(dir, "right");
    fakeHarness(right, "codex", recordingScript(`console.log("codex-cli 9.9.9");`));
    expect(await codexDecisionPrerequisites({ pins: pinned("9.9.9"), sourceEnv: fakeEnv(right), scratchDir: fresh("probe") })).toEqual({ status: "ready", version: "9.9.9" });
    const broken = join(dir, "broken");
    fakeHarness(broken, "codex", recordingScript(`process.exit(2);`));
    expect(await codexDecisionPrerequisites({ pins: pinned("9.9.9"), sourceEnv: fakeEnv(broken), scratchDir: fresh("probe") })).toEqual({
      status: "broken", fact: "codex --version exited 2", reason: "failed (harness.codex.installed resolves but is broken): codex --version exited 2",
    });
    // The runner reports the same broken outcome, writing no record, receipt or decision.
    const workRoot = fresh("broken-wr");
    const run = await runCodexPortableConformance({ repoRoot: temp.dir, revision: "c".repeat(40), pins: pinned("9.9.9"), workRoot, targetRoot: join(dir, "unused"), sourceEnv: fakeEnv(broken) });
    expect(run).toEqual(expect.objectContaining({ status: "broken", fact: "codex --version exited 2" }));
    expect(existsSync(join(codexPortableDir(workRoot, "c".repeat(40)), "decision.json"))).toBe(false);
  }, PREREQUISITE_TEST_MS);

  // Plain: 70 / 69 / 70 ms on Windows, 15 ms on WSL2; spawns processes.
  test(`${tag("codex-portable-install")} the version probe already sees an explicit CODEX_HOME and redirected homes inside the scratch directory`, async () => {
    const fake = fresh("probe-bin");
    const log = recordingHost(fake, "codex", `console.log("codex-cli 9.9.9");`);
    const scratch = fresh("probe-scratch");
    expect(await codexDecisionPrerequisites({ pins: pinned("9.9.9"), sourceEnv: fakeEnv(fake), scratchDir: scratch })).toEqual({ status: "ready", version: "9.9.9" });
    const calls = callsOf(log);
    expect(calls.map((c) => c.argv)).toEqual([["--version"]]);
    expect(isolationFaults(calls[0]!, scratch, fake, ["CODEX_HOME"])).toEqual([]);
  }, PROBE_TEST_MS);
});

describe("the conformance result is derived from the recorded run", () => {
  test(`${tag("codex-portable-install")} a run whose host loaded every piece is accepted; the artifacts parse under the published contract`, () => {
    const conformance = conformanceFromRun(record(goodObservations));
    expect(conformance.outcome).toBe("accepted");
    expect(conformance.tests).toEqual({ passed: CODEX_PORTABLE_TESTS.length, failed: 0 });
    expect(parseCodexPortableConformance(conformance)).toEqual(conformance);
    const decision = decisionFromConformance(conformance);
    expect(decision.decision).toBe("portable-accepted");
    expect(parseCodexPortableDecision(decision)).toEqual(decision);
    expect(codexDecisionRefOf(decision).conformanceDigest).toBe(conformance.resultDigest);
  });

  test(`${tag("codex-portable-install")} a run in which the host registered no hook is rejected (the native root is then required)`, () => {
    const noHook = { ...goodObservations, plugin: { ...goodObservations.plugin!, hooks: [] }, trust: { status: "failed" as const, hooks: [] }, connectedServers: [{ name: "afw", tools: [] }] };
    const conformance = conformanceFromRun(record(noHook));
    expect(conformance.outcome).toBe("rejected");
    expect(conformance.tests).toEqual({ passed: 4, failed: 3 });
    expect(decisionFromConformance(conformance).decision).toBe("portable-rejected");
  });
});

// ---- A full offline runner chain ------------------------------------------------------

/**
 * A recording Codex double that behaves like a host loading the staged root: the
 * version, the marketplace and plugin installs (writing its configuration under
 * CODEX_HOME), and an app server answering plugin/read from the staged copy,
 * hooks/list, the trust write and the MCP status list.
 */
const CODEX_HOST_DOUBLE = `import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
const { mkdirSync, readFileSync, readdirSync } = fs;
const pjoin = path.join;
const home = process.env.CODEX_HOME;
const config = (line) => { mkdirSync(home, { recursive: true }); fs.appendFileSync(pjoin(home, "config.toml"), line + "\\n"); };
const installed = pjoin(home ?? ".", "plugins", "cache", "afw-local", "afw", "0.0.1");
if (argv[0] === "--version") { console.log("codex-cli 9.9.9"); process.exit(0); }
if (argv[0] === "plugin" && argv[1] === "marketplace") { config('[marketplaces.afw-local]'); console.log(JSON.stringify({ marketplaceName: "afw-local" })); process.exit(0); }
if (argv[0] === "plugin" && argv[1] === "add") { config('[plugins."afw@afw-local"]'); config("enabled = true"); console.log(JSON.stringify({ pluginId: argv[2], installedPath: installed })); process.exit(0); }
if (argv[0] !== "app-server") process.exit(1);
let trusted = false;
let staged = "";
const hook = () => ({ key: "afw@afw-local:hooks/hooks.json:pre_tool_use:0:0", eventName: "preToolUse", source: "plugin", sourcePath: join(installed, "hooks", "hooks.json"),
  pluginId: "afw@afw-local", enabled: true, isManaged: false, currentHash: "sha256:double", trustStatus: trusted ? "trusted" : "untrusted" });
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (typeof msg.id !== "number") return;
  let result = {};
  if (msg.method === "plugin/read") {
    staged = join(msg.params.marketplacePath, "..", "..", "..", "plugins", msg.params.pluginName);
    const name = JSON.parse(readFileSync(join(staged, "plugin.json"), "utf8")).name;
    const servers = Object.keys(JSON.parse(readFileSync(join(staged, "mcp.json"), "utf8")).mcpServers ?? {});
    const skills = readdirSync(join(staged, "skills")).map((s) => ({ name: name + ":" + s }));
    result = { plugin: { summary: { id: "afw@afw-local", installed: true, enabled: true, keywords: [] }, skills, mcpServers: servers, hooks: [{ key: hook().key, eventName: "preToolUse" }] } };
  } else if (msg.method === "hooks/list") {
    result = { data: [{ hooks: [hook()] }] };
  } else if (msg.method === "config/value/write") {
    config(msg.params.keyPath + " = " + JSON.stringify(msg.params.value)); trusted = true; result = { status: "ok" };
  } else if (msg.method === "mcpServerStatus/list") {
    const servers = staged ? Object.keys(JSON.parse(readFileSync(join(staged, "mcp.json"), "utf8")).mcpServers ?? {}) : [];
    result = { data: servers.map((name) => ({ name, tools: [{ name: "proof_ping" }] })) };
  }
  process.stdout.write(JSON.stringify({ id: msg.id, result }) + "\\n");
});
`;

const generated = generate({ sourceDir: FIXTURE_PLUGIN_DIR, outDir: join(temp.dir, "out") });
const portableRoot = generated.targets.find((t) => t.id === "portable")!.root;
const fixtureExpectations: CodexPortableExpectations = (() => {
  const name = (JSON.parse(readFileSync(join(portableRoot, "plugin.json"), "utf8")) as { name: string }).name;
  const servers = Object.keys((JSON.parse(readFileSync(join(portableRoot, "mcp.json"), "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers).sort();
  return { pluginId: name, skills: readdirSync(join(portableRoot, "skills")).sort().map((s) => `${name}:${s}`), mcpServers: servers, probeTool: "proof_ping" };
})();
const fixtureRootDigest = codexTreeDigestOfDir(portableRoot);
const REVISION = "b".repeat(40);

/** Run the runner end to end against the host double; returns the work root, the decision and the double's log. */
async function runnerChain(): Promise<{ workRoot: string; made: CodexDecisionMade; log: string; fake: string }> {
  const fake = fresh("runner-bin");
  const log = recordingHost(fake, "codex", CODEX_HOST_DOUBLE);
  const workRoot = fresh("runner-wr");
  const made = await runCodexPortableConformance({
    repoRoot: temp.dir, revision: REVISION, pins: pinned("9.9.9"), workRoot, targetRoot: portableRoot, sourceEnv: fakeEnv(fake),
    committed: { expectations: fixtureExpectations, rootTreeDigest: fixtureRootDigest },
  });
  if (made.status !== "decided") throw new Error(`the runner did not decide: ${made.reason}`);
  return { workRoot, made, log, fake };
}

const readerFor = (workRoot: string, over: { expected?: CodexPortableExpectations; root?: string } = {}) => codexInstallRunReader({
  workRoot, expectedOf: () => over.expected ?? fixtureExpectations, rootTreeOf: () => over.root ?? fixtureRootDigest,
});

describe("the install-run witness rests on the runner's independent receipt", () => {
  // Plain: 619 / 538 / 576 ms on Windows, 93 ms on WSL2; spawns processes.
  test(`${tag("codex-portable-install")} a real runner chain (every spawn isolated) yields a receipt-backed witness naming the run`, async () => {
    const { workRoot, made, log, fake } = await runnerChain();
    expect(made.decision.decision).toBe("portable-accepted");
    expect(made.conformance.tests).toEqual({ passed: CODEX_PORTABLE_TESTS.length, failed: 0 });
    expect(existsSync(codexRunnerReceiptPath(workRoot, REVISION, made.record.runId))).toBe(true);
    expect(readerFor(workRoot)(made.conformance.resultDigest)).toEqual({ runId: made.record.runId, resultDigest: made.conformance.resultDigest });
    expect(readerFor(workRoot)("sha-256:" + "1".repeat(64))).toBeUndefined();
    expect(readCodexPortableDecision(workRoot, REVISION)?.decision.decision).toBe("portable-accepted");
    const runDir = codexInstallRunDir(workRoot, REVISION, made.record.runId);
    const calls = callsOf(log);
    expect(calls[0]!.argv).toEqual(["--version"]);
    for (const call of calls) expect({ argv: call.argv, faults: isolationFaults(call, runDir, fake, ["CODEX_HOME"]) }).toEqual({ argv: call.argv, faults: [] });
  }, CHAIN_TEST_MS);

  test(`${tag("codex-portable-install")} freshly hashed synthetic observations with the EXACT committed expectations yield no witness`, () => {
    const workRoot = fresh("synthetic-wr");
    // A runner key exists in this work root; the forger never reads it.
    mkdirSync(join(workRoot, "keys"), { recursive: true });
    writeFileSync(join(workRoot, "keys", "codex-install-runner.key"), randomBytes(32).toString("hex") + "\n", "utf8");
    const synthetic = record(goodObservations, { expectations });
    expect(parseCodexInstallRun(synthetic)).toEqual(synthetic);
    const dir = codexPortableDir(workRoot, synthetic.revision);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `install-run-${synthetic.runId}.json`), JSON.stringify(synthetic, null, 2), "utf8");
    const conformance = conformanceFromRun(synthetic);
    writeFileSync(join(dir, "conformance.json"), JSON.stringify(conformance), "utf8");
    writeFileSync(join(dir, "decision.json"), JSON.stringify(decisionFromConformance(conformance)), "utf8");
    const reader = codexInstallRunReader({ workRoot, expectedOf: () => expectations, rootTreeOf: () => fixtureRootDigest });
    expect(reader(conformance.resultDigest)).toBeUndefined();
  });

  // Plain: 2655 / 2766 / 2797 ms on Windows, 546 ms on WSL2; spawns processes.
  test(`${tag("codex-portable-install")} a receipt under a guessed key, a re-stamped record, an edited staged copy or host configuration, a foreign root or expectations, or a moved receipt is never a witness`, async () => {
    const digestOf = (made: CodexDecisionMade) => made.conformance.resultDigest;
    // A receipt MAC'd with a key other than the runner's.
    {
      const { workRoot, made } = await runnerChain();
      const path = codexRunnerReceiptPath(workRoot, REVISION, made.record.runId);
      const receipt = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      const { mac: _mac, ...body } = receipt;
      const guessed = createHmac("sha256", createHmac("sha256", randomBytes(32)).update(`afw-codex-runner-receipt/1\n${REVISION}\n${made.record.runId}`).digest()).update(evidenceDigest(body)).digest("hex");
      writeFileSync(path, JSON.stringify({ ...receipt, mac: guessed }), "utf8");
      expect(readerFor(workRoot)(digestOf(made))).toBeUndefined();
    }
    // The record re-stamped with different observations (fresh digest), receipt unchanged.
    {
      const { workRoot, made } = await runnerChain();
      const restamped = record({ ...made.record.observations, connectedServers: [] }, { runId: made.record.runId, revision: REVISION, expectations: fixtureExpectations });
      writeFileSync(join(codexPortableDir(workRoot, REVISION), `install-run-${made.record.runId}.json`), JSON.stringify(restamped), "utf8");
      expect(readerFor(workRoot)(conformanceFromRun(restamped).resultDigest)).toBeUndefined();
      expect(readerFor(workRoot)(digestOf(made))).toBeUndefined();
    }
    // The staged copy edited on disk after the run.
    {
      const { workRoot, made } = await runnerChain();
      const staged = join(codexInstallRunDir(workRoot, REVISION, made.record.runId), "codex home", "marketplace", "plugins", "afw");
      writeFileSync(join(staged, "plugin.json"), readFileSync(join(staged, "plugin.json"), "utf8") + " ", "utf8");
      expect(readerFor(workRoot)(digestOf(made))).toBeUndefined();
    }
    // The host-written configuration edited after the run.
    {
      const { workRoot, made } = await runnerChain();
      const hostConfig = join(codexInstallRunDir(workRoot, REVISION, made.record.runId), "codex home", "codex", "config.toml");
      writeFileSync(hostConfig, readFileSync(hostConfig, "utf8") + "# edited\n", "utf8");
      expect(readerFor(workRoot)(digestOf(made))).toBeUndefined();
    }
    // A committed root or expectations other than the ones the run bound; a receipt moved to another run id.
    {
      const { workRoot, made } = await runnerChain();
      expect(readerFor(workRoot, { root: "sha-256:" + "2".repeat(64) })(digestOf(made))).toBeUndefined();
      expect(readerFor(workRoot, { expected: { ...fixtureExpectations, skills: [] } })(digestOf(made))).toBeUndefined();
      expect(readerFor(workRoot)(digestOf(made))).toEqual({ runId: made.record.runId, resultDigest: digestOf(made) });
      const dir = codexPortableDir(workRoot, REVISION);
      const otherId = "00000000-0000-4000-8000-000000000000";
      renameSync(codexRunnerReceiptPath(workRoot, REVISION, made.record.runId), codexRunnerReceiptPath(workRoot, REVISION, otherId));
      cpSync(join(dir, `install-run-${made.record.runId}.json`), join(dir, `install-run-${otherId}.json`));
      expect(readerFor(workRoot)(digestOf(made))).toBeUndefined();
    }
    // No runner key at all: nothing verifies.
    {
      const { workRoot, made } = await runnerChain();
      writeFileSync(join(workRoot, "keys", "codex-install-runner.key"), "not-a-key\n", "utf8");
      expect(readerFor(workRoot)(digestOf(made))).toBeUndefined();
    }
  }, SIX_CHAINS_TEST_MS);
});
