// The Codex portable-route decision (spec 16.3): the native Codex root is
// conditional on the PINNED Codex rejecting the portable route. These tests prove,
// offline, that (a) without a pinned version — or without the pinned version
// installed — the outcome is an honest `unsupported` naming the prerequisite and
// never a decision; (b) the conformance tally is derived from the recorded run, not
// authored; (c) the decision and conformance artifacts parse under the published
// contract; (d) the install-run reader re-derives the digest from the observations
// and refuses a tampered record or foreign expectations.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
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
  codexInstallRunReader,
  codexPortableDir,
  conformanceFromRun,
  decisionFromConformance,
  parseCodexInstallRun,
  readCodexPortableDecision,
  type CodexInstallObservations,
  type CodexInstallRunRecord,
  type CodexPortableExpectations,
} from "../src/index.ts";
import { makeTempDir } from "./helpers.ts";
import { fakeEnv, fakeHarness, recordingScript, tag } from "./phase1-helpers.ts";

const temp = makeTempDir("codex-portable-");
afterAll(() => temp.dispose());

const NO_PINS: Phase1Pins = {
  harnesses: { claude: null, codex: null, agy: null, opencode: null, pi: null, hermes: null, copilot: null },
  models: { claude: null, codex: null, agy: null, opencode: null, pi: null, hermes: null, copilot: null },
};
const pinned = (version: string): Phase1Pins => ({ ...NO_PINS, harnesses: { ...NO_PINS.harnesses, codex: version } });

const expectations: CodexPortableExpectations = { pluginId: "afw", skills: ["afw:proof"], mcpServers: ["afw"], probeTool: "proof_ping" };
const goodObservations: CodexInstallObservations = {
  marketplaceAdded: true,
  pluginInstalled: true,
  plugin: { installed: true, enabled: true, skills: ["afw:proof"], mcpServers: ["afw"], hooks: [{ key: "k", eventName: "preToolUse" }] },
  trust: { status: "trusted", hooks: [{ key: "k", after: "trusted" }] },
  connectedServers: [{ name: "afw", tools: ["proof_ping"] }],
};

/** A digest-stamped install-run record (as the runner writes it). */
function record(observations: CodexInstallObservations, over: Partial<CodexInstallRunRecord> = {}): CodexInstallRunRecord {
  const payload = {
    format: CODEX_INSTALL_RUN_FORMAT, runId: "run-1", revision: "a".repeat(40), codexVersion: "9.9.9",
    installRoute: CODEX_PORTABLE_INSTALL_ROUTE, suite: CODEX_PORTABLE_SUITE, expectations, observations, ...over,
  };
  const { recordDigest: _drop, ...rest } = payload as typeof payload & { recordDigest?: string };
  return { ...rest, recordDigest: evidenceDigest(rest) } as CodexInstallRunRecord;
}

describe("no pinned Codex means no decision", () => {
  test(`${tag("codex-native", "codex-portable-install")} an unpinned Codex is unsupported on harness.codex.version-pinned, never not-applicable`, async () => {
    const outcome = await codexDecisionPrerequisites({ pins: NO_PINS });
    expect(outcome).toEqual(expect.objectContaining({ status: "unsupported", prerequisites: ["harness.codex.version-pinned"] }));
  });

  test(`${tag("codex-native", "codex-portable-install")} a pinned but absent, or differently versioned, Codex is unsupported on harness.codex.installed`, async () => {
    const dir = join(temp.dir, "prereq");
    const absent = await codexDecisionPrerequisites({ pins: pinned("9.9.9"), sourceEnv: fakeEnv(join(dir, "none")) });
    expect(absent).toEqual(expect.objectContaining({ status: "unsupported", prerequisites: ["harness.codex.installed"] }));
    const other = join(dir, "other");
    fakeHarness(other, "codex", recordingScript(`console.log("codex-cli 1.0.0");`));
    const mismatch = await codexDecisionPrerequisites({ pins: pinned("9.9.9"), sourceEnv: fakeEnv(other) });
    expect(mismatch).toEqual(expect.objectContaining({ status: "unsupported", prerequisites: ["harness.codex.installed"] }));
    const right = join(dir, "right");
    fakeHarness(right, "codex", recordingScript(`console.log("codex-cli 9.9.9");`));
    expect(await codexDecisionPrerequisites({ pins: pinned("9.9.9"), sourceEnv: fakeEnv(right) })).toEqual({ status: "ready", version: "9.9.9" });
  });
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

  test(`${tag("codex-native", "codex-portable-install")} a run in which the host registered no hook is rejected (the native root is then required)`, () => {
    const noHook = { ...goodObservations, plugin: { ...goodObservations.plugin!, hooks: [] }, trust: { status: "failed" as const, hooks: [] }, connectedServers: [{ name: "afw", tools: [] }] };
    const conformance = conformanceFromRun(record(noHook));
    expect(conformance.outcome).toBe("rejected");
    expect(conformance.tests).toEqual({ passed: 4, failed: 3 });
    expect(decisionFromConformance(conformance).decision).toBe("portable-rejected");
  });
});

describe("the install-run witness", () => {
  /** Write a record (and decision artifacts) under a fresh work root. */
  function workRootWith(rec: CodexInstallRunRecord, raw?: unknown): string {
    const root = join(temp.dir, `wr-${Math.random().toString(16).slice(2)}`);
    const dir = codexPortableDir(root, rec.revision);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `install-run-${rec.runId}.json`), JSON.stringify(raw ?? rec, null, 2), "utf8");
    const conformance = conformanceFromRun(rec);
    writeFileSync(join(dir, "conformance.json"), JSON.stringify(conformance), "utf8");
    writeFileSync(join(dir, "decision.json"), JSON.stringify(decisionFromConformance(conformance)), "utf8");
    return root;
  }

  test(`${tag("codex-portable-install")} the reader re-derives the digest from the observations and names the run`, () => {
    const rec = record(goodObservations);
    const root = workRootWith(rec);
    const reader = codexInstallRunReader(root, () => expectations);
    const digest = conformanceFromRun(rec).resultDigest;
    expect(reader(digest)).toEqual({ runId: "run-1", resultDigest: digest });
    expect(reader("sha-256:" + "1".repeat(64))).toBeUndefined();
    expect(readCodexPortableDecision(root, rec.revision)?.decision.decision).toBe("portable-accepted");
  });

  test(`${tag("codex-portable-install")} a tampered record, a re-stamped forgery with foreign expectations, or no expectations is never a witness`, () => {
    const rec = record(goodObservations);
    const digest = conformanceFromRun(rec).resultDigest;
    // Tamper: an observation flipped without re-stamping fails the record digest.
    const tampered = { ...rec, observations: { ...rec.observations, pluginInstalled: false } };
    expect(() => parseCodexInstallRun(tampered)).toThrow("digest mismatch");
    expect(codexInstallRunReader(workRootWith(rec, tampered), () => expectations)(digest)).toBeUndefined();
    // Forgery: claim a passing run against expectations the committed root never made.
    const forged = record(goodObservations, { expectations: { ...expectations, skills: [] } });
    expect(codexInstallRunReader(workRootWith(forged), () => expectations)(conformanceFromRun(forged).resultDigest)).toBeUndefined();
    // No committed expectations at that revision: no witness.
    expect(codexInstallRunReader(workRootWith(rec), () => undefined)(digest)).toBeUndefined();
  });
});
