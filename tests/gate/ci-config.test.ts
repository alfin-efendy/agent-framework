// Offline unit tests for the CI-wiring assertion (spec sections 1.1, 13, 15, 16; plan
// tasks T12 and W7-EVID): it passes on the real ci.yml, nightly.yml and ci:tier1, and
// FAILS on each synthetic regression — every regression is a mutation of the REAL
// file, and each mutation asserts it changed the text, so no case is vacuous.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import {
  CiConfigError,
  assertAcceptanceGatedToNightly,
  assertCiConfig,
  assertTier1Script,
  assertWorkflows,
  inspectCiConfig,
  invokesHostedAcceptance,
} from "./lib/ci-config.ts";
import { ACCEPTANCE_SELFTEST_FILES } from "../acceptance/lib/phase1.ts";
import { repoRoot } from "../../scripts/env-bootstrap.ts";

const ROOT = repoRoot();
const CI = readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
const NIGHTLY = readFileSync(path.join(ROOT, ".github", "workflows", "nightly.yml"), "utf8");
const PACKAGE = readFileSync(path.join(ROOT, "package.json"), "utf8");

/** Replace `from` with `to` in `text`, failing when `from` is absent (a vacuous mutation). */
function mutate(text: string, from: string | RegExp, to: string): string {
  const out = text.replace(from, to);
  if (out === text) throw new Error(`mutation target not found: ${String(from)}`);
  return out;
}

/** Drop the whole line(s) containing `needle`. */
function dropLine(text: string, needle: string): string {
  const lines = text.split("\n");
  const kept = lines.filter((line) => !line.includes(needle));
  if (kept.length === lines.length) throw new Error(`no line contains ${needle}`);
  return kept.join("\n");
}

describe("the CI-config assertion passes on the real workflows", () => {
  test("the real ci.yml runs every mandatory offline suite on both platforms", () => {
    const facts = inspectCiConfig(CI);
    expect(facts.matrixOs).toContain("windows-latest");
    expect(facts.matrixOs).toContain("ubuntu-latest");
    expect(facts.matrixPlatforms).toEqual({ "windows-latest": "windows", "ubuntu-latest": "linux" });
    expect(facts.tier0).toBe(true);
    expect(facts.tier1Offline).toBe(true);
    expect(facts.noHostedAcceptance).toBe(true);
    expect(facts.accountingAlways).toBe(true);
    expect(facts.gate1EvidenceUploaded).toBe(true);
    for (const id of ["gate1-evidence", "gate-runner", "acceptance-selftest", "replay", "tier0", "validator-claude"]) {
      expect(facts.mandatorySuites).toContain(id);
    }
    expect(facts.suites["gate-runner"]).toBe("bun test tests/gate");
    expect(facts.suites["replay"]).toBe("bun test tests/replay");
    expect(facts.suites["gate1-evidence"]).toContain("bun run gate:fixtures --evidence-out");
    expect([...facts.acceptanceSelftestFiles].sort()).toEqual([...ACCEPTANCE_SELFTEST_FILES].sort());
    expect(() => assertCiConfig(CI)).not.toThrow();
  });

  test("the real nightly.yml runs the exit gate once on the self-hosted Windows runner with the Linux evidence", () => {
    expect(() => assertAcceptanceGatedToNightly(NIGHTLY)).not.toThrow();
  });

  test("the real ci:tier1 covers tests/gate and tests/replay", () => {
    expect(() => assertTier1Script(PACKAGE)).not.toThrow();
  });

  test("assertWorkflows passes over the real repository", () => {
    expect(() => assertWorkflows(ROOT)).not.toThrow();
  });
});

describe("the narrowed hosted pattern admits only gate:fixtures", () => {
  test("gate:fixtures (with or without --evidence-out) and offline bun test runs are admitted", () => {
    for (const text of [
      "bun run gate:fixtures",
      "bun run gate:fixtures --evidence-out \"$GATE1_EVIDENCE\"",
      "env AFW_GATE_REVISION=\"$GITHUB_SHA\" bun run gate:fixtures --self-test",
      "bun test tests/gate",
      "bun test '--path-ignore-patterns=**/node_modules/**' ./tests/acceptance/offline-selftest.test.ts",
    ]) {
      expect(invokesHostedAcceptance(text), text).toBe(false);
    }
  });

  test("every real gate, acceptance, probe and runner entry point stays forbidden", () => {
    for (const text of [
      "bun run gate",
      "bun run gate\n",
      "- run: \"bun run gate\"",
      "bun run gate --phase 0",
      "bun run gate --linux-evidence x.json",
      "bun run gate --finalize c.json --review r.json",
      "bun run gate:probes",
      "bun run gate:cross-harness",
      "bun run gate:install",
      "bun run gate:cross-driver",
      "bun run gate:worktree",
      "bun run gate:authority",
      "bun run gate:replay",
      "bun run gate:loader",
      "bun run ci:loader",
      "bun run gate:fixtures-live",
      "bun run gate:fixturesx",
      "bun run acceptance",
      "bun run acceptance --only GATE-2",
      "bun run probe:capabilities",
      "bun run probe:codex",
      "bun run tests/acceptance/run.ts --only GATE-3",
      "bun tests/acceptance/probe-capabilities.ts",
      "bun run scripts/gate.ts --phase 1",
    ]) {
      expect(invokesHostedAcceptance(text), text).toBe(true);
    }
  });

  test("a real gate added to the hosted job is rejected", () => {
    for (const script of ["gate", "gate:probes", "gate:cross-harness", "acceptance", "gate:install", "gate --phase 0"]) {
      const regressed = mutate(CI, "          echo \"---- offline suite results ----\"", `          bun run ${script}\n          echo "---- offline suite results ----"`);
      expect(() => assertCiConfig(regressed), script).toThrow(CiConfigError);
    }
  });
});

describe("the CI-config assertion FAILS on a synthetic ci.yml regression", () => {
  const rejects = (label: string, regressed: string) => {
    expect(regressed).not.toBe(CI);
    expect(() => assertCiConfig(regressed), label).toThrow(CiConfigError);
  };

  test("a dropped platform is rejected", () => {
    rejects("windows only", mutate(CI, "os: [windows-latest, ubuntu-latest]", "os: [windows-latest]"));
    rejects("linux only", mutate(CI, "os: [windows-latest, ubuntu-latest]", "os: [ubuntu-latest]"));
  });

  test("a missing or changed mandatory suite is rejected", () => {
    rejects("no gate1-evidence", dropLine(CI, "run_suite gate1-evidence"));
    rejects("no gate-runner", dropLine(CI, "run_suite gate-runner"));
    rejects("no replay", dropLine(CI, "run_suite replay"));
    rejects("no acceptance-selftest", dropLine(CI, "run_suite acceptance-selftest"));
    rejects("no tier0", dropLine(CI, "run_suite tier0"));
    rejects("no workflow", dropLine(CI, "run_suite workflow"));
    rejects("gate-runner narrowed", mutate(CI, "bun test tests/gate\n", "bun test tests/gate/ci-config.test.ts\n"));
  });

  test("a suite that is run but not required to pass (fail-open) is rejected", () => {
    for (const id of ["gate1-evidence", "gate-runner", "acceptance-selftest", "replay", "validator-claude"]) {
      rejects(`${id} not mandatory`, mutate(CI, new RegExp(`(MANDATORY="[^"]*?)\\b${id}\\b ?`), "$1"));
    }
    rejects("accounting skipped after a failure", mutate(CI, /(- name: Require an explicit pass[^\n]*\n)\s+if: always\(\)\n/, "$1"));
  });

  test("GATE-1 evidence that is not recorded, not pinned to the CI commit or not uploaded per platform is rejected", () => {
    rejects("no --evidence-out", mutate(CI, " --evidence-out \"$GATE1_EVIDENCE\"", ""));
    rejects("not pinned to the CI commit", mutate(CI, "env AFW_GATE_REVISION=\"$GITHUB_SHA\" bun run gate:fixtures", "bun run gate:fixtures"));
    rejects("no upload", mutate(CI, "uses: actions/upload-artifact@", "uses: actions/cache@"));
    rejects("upload skipped on failure", mutate(CI, /(- name: Upload this platform's GATE-1 fixture evidence\n(?:\s+#[^\n]*\n)*)\s+if: always\(\)\n/, "$1"));
    rejects("one artifact name for both platforms", mutate(CI, "name: gate1-evidence-${{ matrix.platform }}", "name: gate1-evidence"));
    rejects("a missing file tolerated", mutate(CI, "if-no-files-found: error", "if-no-files-found: warn"));
    rejects("platforms swapped", mutate(mutate(CI, "platform: windows", "platform: TMP"), "platform: linux", "platform: windows").replace("platform: TMP", "platform: linux"));
    rejects("no platform mapping", mutate(CI, /\n\s+include:\n(?:\s+- os: [^\n]+\n\s+platform: [^\n]+\n)+/, "\n"));
  });

  test("acceptance self-tests that drift from ACCEPTANCE_SELFTEST_FILES or lose the ignore override are rejected", () => {
    rejects("a self-test dropped", dropLine(CI, "tests/acceptance/gate3-selftest.test.ts"));
    rejects("an extra self-test", mutate(CI, "            tests/acceptance/detached-selftest.test.ts\n", "            tests/acceptance/detached-selftest.test.ts\n            tests/acceptance/paid-live.test.ts\n"));
    rejects("ignore override dropped", mutate(CI, "bun test '--path-ignore-patterns=**/node_modules/**' \"${SELFTEST_ARGS[@]}\"", "bun test \"${SELFTEST_ARGS[@]}\""));
  });

  test("a minimal config without the per-suite accounting is rejected", () => {
    const minimal = `
name: CI
jobs:
  gate:
    strategy:
      matrix:
        os: [windows-latest, ubuntu-latest]
    steps:
      - run: bun run ci:tier0
      - run: bun test packages/schemas
      - run: bun test packages/workflow
      - run: bun test tests/conformance/runtime
`;
    expect(() => assertCiConfig(minimal)).toThrow(CiConfigError);
  });

  test("invalid YAML is a CI-config error", () => {
    expect(() => assertCiConfig("jobs: [unclosed")).toThrow(CiConfigError);
  });
});

describe("the nightly assertion FAILS on a synthetic nightly.yml regression", () => {
  const rejects = (label: string, regressed: string) => {
    expect(regressed).not.toBe(NIGHTLY);
    expect(() => assertAcceptanceGatedToNightly(regressed), label).toThrow(CiConfigError);
  };

  test("the Phase-1 gate invoked twice, or not at all, is rejected", () => {
    rejects("twice", mutate(NIGHTLY, "          bun run gate --linux-evidence \"$AFW_LINUX_EVIDENCE\" || code=$?\n",
      "          bun run gate --linux-evidence \"$AFW_LINUX_EVIDENCE\" || code=$?\n          bun run gate --linux-evidence \"$AFW_LINUX_EVIDENCE\" || code=$?\n"));
    rejects("never", mutate(NIGHTLY, "bun run gate --linux-evidence", "echo --linux-evidence"));
  });

  test("the Phase-1 gate on a hosted runner is rejected", () => {
    const firstRunsOn = "    runs-on: [self-hosted, windows, afw-gate]\n    permissions:";
    rejects("hosted windows", mutate(NIGHTLY, firstRunsOn, "    runs-on: windows-latest\n    permissions:"));
    rejects("self-hosted linux", mutate(NIGHTLY, firstRunsOn, "    runs-on: [self-hosted, linux]\n    permissions:"));
  });

  test("a gate without the Linux evidence of the same commit is rejected", () => {
    rejects("no --linux-evidence", mutate(NIGHTLY, "bun run gate --linux-evidence \"$AFW_LINUX_EVIDENCE\"", "bun run gate"));
    rejects("not filtered by the commit", mutate(NIGHTLY, " --commit \"$GITHUB_SHA\"", ""));
    rejects("another workflow's run", mutate(NIGHTLY, "--workflow ci.yml", "--workflow nightly.yml"));
    rejects("the windows artifact", mutate(NIGHTLY, "--name gate1-evidence-linux", "--name gate1-evidence-windows"));
    rejects("never downloaded", mutate(NIGHTLY, "gh run download", "gh run view"));
    rejects("handed over under another name", mutate(NIGHTLY, "echo \"AFW_LINUX_EVIDENCE=$dest/evidence.json\"", "echo \"LINUX_FILE=$dest/evidence.json\""));
  });

  test("the evidence fetched AFTER the gate is rejected", () => {
    const lines = NIGHTLY.split("\n");
    const fetchStart = lines.findIndex((l) => l.includes("- name: Fetch the Linux GATE-1 evidence"));
    const gateStart = lines.findIndex((l) => l.includes("- name: Phase-1 exit gate, invoked once"));
    const collectStart = lines.findIndex((l) => l.includes("- name: Collect the gate report"));
    expect(fetchStart).toBeGreaterThan(0);
    expect(gateStart).toBeGreaterThan(fetchStart);
    expect(collectStart).toBeGreaterThan(gateStart);
    const reordered = [
      ...lines.slice(0, fetchStart),
      ...lines.slice(gateStart, collectStart),
      ...lines.slice(fetchStart, gateStart),
      ...lines.slice(collectStart),
    ].join("\n");
    rejects("fetch after gate", reordered);
  });

  test("a candidate upload that depends on the gate succeeding (exit 1 / exit 3 lost) is rejected", () => {
    rejects("collect only on success", mutate(NIGHTLY,
      "        id: collect\n        if: ${{ always() && steps.gate.outcome != 'skipped' && steps.gate.outcome != 'cancelled' }}",
      "        id: collect\n        if: ${{ success() }}"));
    rejects("upload only on success", mutate(NIGHTLY,
      "if: ${{ always() && steps.collect.outcome == 'success' && steps.collect.outputs.stage != '' }}",
      "if: ${{ steps.gate.outcome == 'success' }}"));
    rejects("no candidate fallback", mutate(NIGHTLY, "candidates=\"${AFW_WORK_ROOT//\\\\//}/suites/gate\"", "candidates=\"\""));
    rejects("no upload", mutate(NIGHTLY, "uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4\n        with:\n          name: gate-report-${{ github.sha }}",
      "uses: actions/cache@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4\n        with:\n          name: gate-report-${{ github.sha }}"));
  });

  test("a scheduled or missing Phase-0 proof is rejected", () => {
    rejects("phase-0 scheduled", mutate(NIGHTLY, "if: ${{ github.event_name == 'workflow_dispatch' && inputs.phase == '0' }}", "if: ${{ inputs.phase != '1' }}"));
    rejects("phase-0 dropped", mutate(NIGHTLY, "run: bun run gate --phase 0", "run: echo phase 0 removed"));
    rejects("phase-0 without the capability probe", mutate(NIGHTLY, "run: bun run probe:capabilities", "run: echo no probe"));
  });
});

describe("the ci:tier1 assertion FAILS when the offline gate loses a directory", () => {
  test("ci:tier1 without tests/gate or tests/replay, or not a bun test run, is rejected", () => {
    const script = "bun test packages servers plugins tests/conformance/runtime tests/conformance/targets tests/gate tests/replay";
    const withScript = (value: string) => mutate(PACKAGE, `"ci:tier1": "${script}"`, `"ci:tier1": "${value}"`);
    expect(() => assertTier1Script(PACKAGE)).not.toThrow();
    expect(() => assertTier1Script(withScript(script.replace(" tests/gate", "")))).toThrow(CiConfigError);
    expect(() => assertTier1Script(withScript(script.replace(" tests/replay", "")))).toThrow(CiConfigError);
    expect(() => assertTier1Script(withScript(script.replace(" tests/conformance/targets", "")))).toThrow(CiConfigError);
    expect(() => assertTier1Script(withScript("bun test packages servers plugins tests/conformance/runtime tests/conformance/targets"))).toThrow(CiConfigError);
    expect(() => assertTier1Script(withScript(`echo ${script}`))).toThrow(CiConfigError);
    expect(() => assertTier1Script("{")).toThrow(CiConfigError);
  });

  test("ci:tier1 that reaches the live loader suite (directly or through the whole conformance tree) is rejected", () => {
    const script = "bun test packages servers plugins tests/conformance/runtime tests/conformance/targets tests/gate tests/replay";
    const withScript = (value: string) => mutate(PACKAGE, `"ci:tier1": "${script}"`, `"ci:tier1": "${value}"`);
    expect(() => assertTier1Script(withScript(`${script} tests/conformance/loader`))).toThrow(/live loader suite/);
    expect(() => assertTier1Script(withScript(`${script} tests/conformance`))).toThrow(/live loader suite/);
    expect(() => assertTier1Script(withScript(`${script} ./tests/conformance/`))).toThrow(/live loader suite/);
  });
});
