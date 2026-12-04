// Offline unit tests for the Phase-1 emitter/validator inventory derivation (spec 16.3;
// plan phase-1-wave-6-7 section 7, W7-GATE deliverable 2): every flag comes from its
// own source and flips with it; a must-deliver gap fails the inventory leg; the
// codex-native exemption stands only on a contract-verified decision; the JUnit tally;
// and no literal flag in the derivation source.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CODEX_CONFORMANCE_FORMAT,
  CODEX_DECISION_FORMAT,
  CODEX_PORTABLE_INSTALL_ROUTE,
  DEFERRED_INVENTORY,
  INVENTORY_LEG,
  MUST_DELIVER_INVENTORY,
  PHASE1_INVENTORY_ITEMS,
  PROVISIONING_ITEM_IDS,
  evidenceDigest,
  inventoryTag,
  validate,
  type InventoryItemName,
  type ProvisioningItemId,
  type ProvisioningSnapshot,
} from "@afw/schemas";
import { collectLegs, type InventoryTally } from "../acceptance/lib/phase1.ts";
import {
  INVENTORY_CONFORMANCE_FORMAT,
  INVENTORY_LIVE_HOST,
  conformanceArtifactOf,
  conformanceDigestOf,
  conformanceRunProblem,
  launchedTestFiles,
  parseConformanceArtifact,
  codexExemptionOf,
  deriveInventory,
  inventoryConformanceOf,
  inventoryLegProvider,
  runInventoryConformanceSuites,
  tallyInventoryJunit,
  type InventoryInputs,
} from "./lib/inventory.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const REV = "7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b";
const CODEX_VERSION = "codex-pinned-version";
const isDeferred = (item: InventoryItemName) => (DEFERRED_INVENTORY as readonly string[]).includes(item);

function snapshot(present: Partial<Record<ProvisioningItemId, boolean>> = {}): ProvisioningSnapshot {
  return {
    declaration: { items: [], harnesses: [] },
    detection: PROVISIONING_ITEM_IDS.map((id) => ({ id, present: present[id] ?? false })),
  };
}

function pins(codex: string | null = CODEX_VERSION) {
  const harnesses = ["claude", "codex", "agy", "opencode", "pi", "hermes", "copilot"];
  return {
    harnesses: Object.fromEntries(harnesses.map((h) => [h, { version: h === "codex" ? codex : null }])),
    models: Object.fromEntries(harnesses.map((h) => [h, { id: null }])),
  };
}

function goodTally(over: Partial<Record<InventoryItemName, InventoryTally>> = {}): Record<InventoryItemName, InventoryTally> {
  return Object.fromEntries(PHASE1_INVENTORY_ITEMS.map((item) => [item, over[item] ?? (isDeferred(item) ? { passed: 0, failed: 0 } : { passed: 3, failed: 0 })])) as Record<InventoryItemName, InventoryTally>;
}

function inputs(over: Partial<InventoryInputs> = {}): InventoryInputs {
  return {
    revision: REV,
    implemented: Object.fromEntries(PHASE1_INVENTORY_ITEMS.map((item) => [item, !isDeferred(item)])),
    conformance: { ok: true, tally: goodTally() },
    snapshot: snapshot(),
    pins: pins(),
    codexInstallRun: () => undefined,
    ...over,
  };
}

/** A genuine pinned-version decision, its conformance result and the install-run witness. */
function codexDecision(decision: "portable-accepted" | "portable-rejected" = "portable-accepted", revision = REV) {
  const tests = decision === "portable-accepted" ? { passed: 4, failed: 0 } : { passed: 2, failed: 2 };
  const confPayload = { format: CODEX_CONFORMANCE_FORMAT, revision, codexVersion: CODEX_VERSION, installRoute: CODEX_PORTABLE_INSTALL_ROUTE,
    suite: "codex-portable-install-conformance", outcome: decision === "portable-accepted" ? "accepted" : "rejected", tests };
  const conformance = { ...confPayload, resultDigest: evidenceDigest(confPayload) };
  const decPayload = { format: CODEX_DECISION_FORMAT, revision, codexVersion: CODEX_VERSION, decision,
    evidence: { suite: conformance.suite, digest: conformance.resultDigest } };
  const raw = { ...decPayload, decisionDigest: evidenceDigest(decPayload) };
  const installRun = (digest: string) => (digest === conformance.resultDigest ? { runId: "install-run-1", resultDigest: digest } : undefined);
  return { codex: { decision: raw, conformance }, installRun };
}

const itemOf = (derivation: ReturnType<typeof deriveInventory>, name: InventoryItemName) => derivation.items.find((i) => i.name === name)!;

describe("the derivation reads every flag from its own source", () => {
  test("all sources good: 21 items in report order, no gap, the inventory leg passes, every item schema-valid", () => {
    const d = deriveInventory(inputs());
    expect(d.items.map((i) => i.name)).toEqual([...PHASE1_INVENTORY_ITEMS]);
    expect(d.gaps).toEqual([]);
    expect(d.leg).toEqual({ name: INVENTORY_LEG, kind: "deliverable", outcome: "pass" });
    for (const item of DEFERRED_INVENTORY) expect(itemOf(d, item)).toEqual({ name: item, implemented: false, offlineValidated: false, liveProvisioning: "deferred" });
  });

  test("removing ANY must-deliver registration flips implemented and fails the leg (no hard-coded flag)", () => {
    for (const item of MUST_DELIVER_INVENTORY) {
      const d = deriveInventory(inputs({ implemented: { ...inputs().implemented, [item]: false } }));
      expect(itemOf(d, item).implemented).toBe(false);
      expect(d.gaps).toEqual([item]);
      expect(d.leg.outcome).toBe("fail");
      expect(d.leg.reason).toContain(`${item}: not implemented in the build registry`);
    }
  });

  test("a registry value that is not literally true is not implemented", () => {
    const d = deriveInventory(inputs({ implemented: { ...inputs().implemented, hermes: "yes" } }));
    expect(itemOf(d, "hermes").implemented).toBe(false);
  });

  test("offlineValidated needs at least one passing and zero failing tagged tests", () => {
    for (const [tally, expected] of [[{ passed: 0, failed: 0 }, false], [{ passed: 5, failed: 1 }, false], [{ passed: 1, failed: 0 }, true]] as const) {
      const d = deriveInventory(inputs({ conformance: { ok: true, tally: goodTally({ "pi-validator": tally }) } }));
      expect(itemOf(d, "pi-validator").offlineValidated).toBe(expected);
      expect(d.leg.outcome).toBe(expected ? "pass" : "fail");
    }
  });

  test("a conformance run that produced no tally leaves every item unvalidated and names why", () => {
    const d = deriveInventory(inputs({ conformance: { ok: false, error: "the run crashed" } }));
    expect(d.items.every((i) => !i.offlineValidated)).toBe(true);
    expect(d.gaps.length).toBe(MUST_DELIVER_INVENTORY.length + 1); // + the unexempted codex-native
    expect(d.leg.reason).toContain("the run crashed");
  });

  test("liveProvisioning follows the detected host (installed AND version-pinned); deferred stays deferred", () => {
    const off = deriveInventory(inputs());
    expect(itemOf(off, "hermes-loader").liveProvisioning).toBe("unprovisioned");
    const on = deriveInventory(inputs({ snapshot: snapshot({ "harness.hermes.installed": true, "harness.hermes.version-pinned": true }) }));
    for (const item of ["hermes", "hermes-loader", "hermes-validator", "hermes-install-scanner"] as const) expect(itemOf(on, item).liveProvisioning).toBe("provisioned");
    const half = deriveInventory(inputs({ snapshot: snapshot({ "harness.hermes.installed": true }) }));
    expect(itemOf(half, "hermes").liveProvisioning).toBe("unprovisioned");
    expect(itemOf(off, "gemini").liveProvisioning).toBe("deferred");
  });

  test("a Cursor item reports Cursor's harness items, not the operator item", () => {
    for (const item of ["cursor-portable-install", "cursor-generic-acp"] as const) {
      expect(INVENTORY_LIVE_HOST[item]).toEqual(["harness.cursor.installed", "harness.cursor.version-pinned"]);
    }
    const operatorOnly = deriveInventory(inputs({ snapshot: snapshot({ "operator.harness-provisioning": true }) }));
    expect(itemOf(operatorOnly, "cursor-portable-install").liveProvisioning).toBe("unprovisioned");
    expect(itemOf(operatorOnly, "cursor-generic-acp").liveProvisioning).toBe("unprovisioned");
    const installedOnly = deriveInventory(inputs({ snapshot: snapshot({ "harness.cursor.installed": true }) }));
    expect(itemOf(installedOnly, "cursor-portable-install").liveProvisioning).toBe("unprovisioned");
    const cursor = deriveInventory(inputs({ snapshot: snapshot({ "harness.cursor.installed": true, "harness.cursor.version-pinned": true }) }));
    expect(itemOf(cursor, "cursor-portable-install").liveProvisioning).toBe("provisioned");
    expect(itemOf(cursor, "cursor-generic-acp").liveProvisioning).toBe("provisioned");
    // A snapshot that does not cover the Cursor items (they are optional in the snapshot) never provisions them.
    const uncovered = deriveInventory(inputs({ snapshot: { declaration: { items: [], harnesses: [] }, detection: snapshot().detection.filter((d) => !d.id.startsWith("harness.cursor.")) } }));
    expect(itemOf(uncovered, "cursor-portable-install").liveProvisioning).toBe("unprovisioned");
  });

  test("every item has a live-host rule, and only the deferred class is deferred", () => {
    for (const item of PHASE1_INVENTORY_ITEMS) {
      expect(INVENTORY_LIVE_HOST[item] === "deferred").toBe(isDeferred(item));
    }
  });
});

describe("codex-native: conditional, exempted only by a contract-verified decision", () => {
  test("no decision: codex-native is a deliverable (a gap when it is not validated)", () => {
    const d = deriveInventory(inputs({ conformance: { ok: true, tally: goodTally({ "codex-native": { passed: 0, failed: 0 } }) } }));
    expect(d.codex.status).toBe("absent");
    expect(d.gaps).toEqual(["codex-native"]);
    expect(itemOf(d, "codex-native").liveProvisioning).toBe("unprovisioned");
  });

  test("a verified portable-accepted decision makes codex-native not-applicable with its reference, even unbuilt", () => {
    const { codex, installRun } = codexDecision();
    const d = deriveInventory(inputs({ codex, codexInstallRun: installRun, implemented: { ...inputs().implemented, "codex-native": false } }));
    expect(d.codex.status).toBe("verified");
    expect(itemOf(d, "codex-native")).toMatchObject({ liveProvisioning: "not-applicable", implemented: false, decision: { decision: "portable-accepted", revision: REV, codexVersion: CODEX_VERSION } });
    expect(d.gaps).toEqual([]);
    expect(d.leg.outcome).toBe("pass");
  });

  test("a portable-rejected decision keeps codex-native required (and carries the reference)", () => {
    const { codex, installRun } = codexDecision("portable-rejected");
    const d = deriveInventory(inputs({ codex, codexInstallRun: installRun, implemented: { ...inputs().implemented, "codex-native": false } }));
    expect(itemOf(d, "codex-native").liveProvisioning).not.toBe("not-applicable");
    expect(itemOf(d, "codex-native").decision?.decision).toBe("portable-rejected");
    expect(d.gaps).toEqual(["codex-native"]);
  });

  test("an accepted decision does not exempt while the portable install itself is undelivered", () => {
    const { codex, installRun } = codexDecision();
    const d = deriveInventory(inputs({ codex, codexInstallRun: installRun, implemented: { ...inputs().implemented, "codex-native": false, [CODEX_PORTABLE_INSTALL_ROUTE]: false } }));
    expect(itemOf(d, "codex-native").liveProvisioning).not.toBe("not-applicable");
    expect([...d.gaps]).toEqual(["codex-native", CODEX_PORTABLE_INSTALL_ROUTE]);
  });

  test("a decision without the independent install-run witness, for another revision, for an unpinned Codex, or tampered, never exempts", () => {
    const base = codexDecision();
    const cases = [
      { codex: base.codex, codexInstallRun: () => undefined },
      { ...(() => { const other = codexDecision("portable-accepted", "f".repeat(40)); return { codex: other.codex, codexInstallRun: other.installRun }; })() },
      { codex: base.codex, codexInstallRun: base.installRun, pins: pins(null) },
      { codex: { ...base.codex, decision: { ...base.codex.decision, decision: "portable-rejected" } }, codexInstallRun: base.installRun },
    ];
    for (const over of cases) {
      const exemption = codexExemptionOf({ revision: REV, pins: pins(), ...over });
      expect(exemption.status).toBe("invalid");
      const d = deriveInventory(inputs({ ...over, implemented: { ...inputs().implemented, "codex-native": false } }));
      expect(itemOf(d, "codex-native").liveProvisioning).not.toBe("not-applicable");
      expect(d.gaps).toContain("codex-native");
    }
  });
});

describe("the tagged conformance tally", () => {
  test("inventoryConformanceOf accepts exactly the 21 items with integer counts, nothing else", () => {
    expect(inventoryConformanceOf(goodTally()).ok).toBe(true);
    const { hermes: _dropped, ...missing } = goodTally();
    expect(inventoryConformanceOf(missing)).toMatchObject({ ok: false });
    expect(inventoryConformanceOf({ ...goodTally(), invented: { passed: 1, failed: 0 } })).toMatchObject({ ok: false });
    expect(inventoryConformanceOf({ ...goodTally(), pi: { passed: -1, failed: 0 } })).toMatchObject({ ok: false });
    expect(inventoryConformanceOf({ ...goodTally(), pi: { passed: 1.5, failed: 0 } })).toMatchObject({ ok: false });
    expect(inventoryConformanceOf(null)).toMatchObject({ ok: false });
  });

  test("tallyInventoryJunit counts tags in the test name and the describe chain; failures fail, skips do not count", () => {
    const xml = `<?xml version="1.0"?><testsuites><testsuite name="a.test.ts">
      <testsuite name="outer [inventory:pi]">
        <testcase name="[inventory:hermes] ok &amp; &lt;fine&gt;" classname="outer [inventory:pi]" />
        <testcase name="[inventory:hermes] [inventory:pi-loader] broken" classname="outer [inventory:pi]"><failure message="x">boom</failure></testcase>
        <testcase name="[inventory:kimi] skipped" classname="outer [inventory:pi]"><skipped /></testcase>
        <testcase name="[inventory:not-an-item] ignored" classname="" />
      </testsuite>
      <testcase name="untagged" classname="" />
      <testcase name="errored [inventory:opencode]" classname=""><error message="crash" /></testcase>
    </testsuite></testsuites>`;
    const tally = tallyInventoryJunit(xml);
    expect(tally.hermes).toEqual({ passed: 1, failed: 1 });
    expect(tally.pi).toEqual({ passed: 1, failed: 1 });
    expect(tally["pi-loader"]).toEqual({ passed: 0, failed: 1 });
    expect(tally.kimi).toEqual({ passed: 0, failed: 0 });
    expect(tally.opencode).toEqual({ passed: 0, failed: 1 });
    expect(Object.keys(tally).sort()).toEqual([...PHASE1_INVENTORY_ITEMS].sort());
  });

  function scratchDir(label: string): string {
    const root = process.env.AFW_WORK_ROOT;
    const base = root && root.trim() ? path.join(root, "suites", "gate-unit") : path.join(os.tmpdir(), "afw-gate-unit");
    mkdirSync(base, { recursive: true });
    return mkdtempSync(path.join(base, `${label}-`));
  }

  // Plain: 36 / 36 / 35 ms on Windows, 11 ms on WSL2; spawns processes.
  test("runInventoryConformanceSuites runs the real bun JUnit reporter and tallies tagged tests", () => {
    const dir = scratchDir("inventory-run");
    try {
      writeFileSync(path.join(dir, "probe.test.ts"), [
        `import { expect, test } from "bun:test";`,
        `test("${inventoryTag("hermes-validator")} passes", () => { expect(1).toBe(1); });`,
        `test("${inventoryTag("pi")} fails", () => { expect(1).toBe(2); });`,
        "",
      ].join("\n"));
      const tally = runInventoryConformanceSuites({ repoRoot: dir, reportFile: path.join(dir, "out", "junit.xml"), suites: ["./probe.test.ts"] });
      expect(tally["hermes-validator"]).toEqual({ passed: 1, failed: 0 });
      expect(tally.pi).toEqual({ passed: 0, failed: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, BUDGET_30_S);

  // Plain: 36 / 38 / 34 ms on Windows, 8 ms on WSL2; spawns processes.
  test("a run that fails without a recorded failing test (a file that does not load) throws, never tallies zero failures", () => {
    const dir = scratchDir("inventory-crash");
    try {
      // bun still writes a report holding only the files that loaded (here a passing `pi`
      // test) and exits non-zero without recording a failure: the tally must not stand.
      writeFileSync(path.join(dir, "broken.test.ts"), `import { test } from "bun:test";\nthrow new Error("the module does not load");\ntest("${inventoryTag("pi")} never runs", () => {});\n`);
      writeFileSync(path.join(dir, "fine.test.ts"), `import { expect, test } from "bun:test";\ntest("${inventoryTag("pi")} loads and passes", () => { expect(1).toBe(1); });\n`);
      expect(() => runInventoryConformanceSuites({ repoRoot: dir, reportFile: path.join(dir, "out", "junit.xml"), suites: ["./broken.test.ts", "./fine.test.ts"] }))
        .toThrow(/incomplete: no completion evidence for 1 launched test file\(s\): broken\.test\.ts/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, BUDGET_30_S);
});

describe("conformance completion evidence (RB-M08) and the bound artifact (RB-M07)", () => {
  function scratch(label: string): string {
    const root = process.env.AFW_WORK_ROOT;
    const base = root && root.trim() ? path.join(root, "suites", "gate-unit") : path.join(os.tmpdir(), "afw-gate-unit");
    mkdirSync(base, { recursive: true });
    return mkdtempSync(path.join(base, `${label}-`));
  }

  // Plain: 42 / 43 / 67 ms on Windows, 11 ms on WSL2; spawns processes.
  test("a module-load error plus a deferred assertion failure plus a passing required tag: the partial tally is rejected (real bun)", () => {
    const dir = scratch("inventory-partial");
    try {
      mkdirSync(path.join(dir, "suite", "sub"), { recursive: true });
      writeFileSync(path.join(dir, "suite", "broken.test.ts"), `import { test } from "bun:test";\nthrow new Error("the module does not load");\ntest("${inventoryTag("pi")} never runs", () => {});\n`);
      writeFileSync(path.join(dir, "suite", "fine.test.ts"), `import { expect, test } from "bun:test";\ntest("${inventoryTag("pi")} passes", () => { expect(1).toBe(1); });\n`);
      writeFileSync(path.join(dir, "suite", "sub", "deferred.test.ts"), [
        `import { expect, test } from "bun:test";`,
        `test("${inventoryTag("hermes")} deferred", () => { setTimeout(() => { expect(1).toBe(2); }, 0); });`,
        `test("${inventoryTag("hermes")} after", async () => { await new Promise((r) => setTimeout(r, 20)); });`,
        "",
      ].join("\n"));
      expect(launchedTestFiles(dir, ["suite"])).toEqual(["suite/broken.test.ts", "suite/fine.test.ts", "suite/sub/deferred.test.ts"]);
      expect(() => runInventoryConformanceSuites({ repoRoot: dir, reportFile: path.join(dir, "out", "junit.xml"), suites: ["suite"] }))
        .toThrow(/incomplete: no completion evidence for 1 launched test file\(s\): suite\/broken\.test\.ts/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, BUDGET_30_S);

  test("conformanceRunProblem: every launched file reported, totals consistent, no between-test or load error", () => {
    const xml = `<testsuites name="bun test" tests="1"><testsuite name="a.test.ts" file="dir\\a.test.ts" tests="1"><testcase name="x" classname="" /></testsuite></testsuites>`;
    expect(conformanceRunProblem({ launched: ["dir/a.test.ts"], xml, console: " 1 pass\n 0 fail", status: 0 })).toBeUndefined();
    expect(conformanceRunProblem({ launched: ["dir/a.test.ts", "dir/b.test.ts"], xml, console: "", status: 0 })).toMatch(/no completion evidence .*dir\/b\.test\.ts/);
    expect(conformanceRunProblem({ launched: ["dir/a.test.ts"], xml: xml.replace('tests="1"', 'tests="2"'), console: "", status: 0 })).toMatch(/declared test total/);
    expect(conformanceRunProblem({ launched: ["dir/a.test.ts"], xml, console: "# Unhandled error between tests", status: 1 })).toMatch(/unhandled error/);
    expect(conformanceRunProblem({ launched: ["dir/a.test.ts"], xml, console: " 1 pass\n 1 error\n", status: 1 })).toMatch(/1 error\(s\) outside a test/);
    expect(conformanceRunProblem({ launched: ["dir/a.test.ts"], xml, console: "", status: 1 })).toMatch(/without a recorded failing test/);
  });

  test("the artifact parses strictly, binds its revision, and its digest (the candidate's inventoryConformanceDigest) moves with any count", () => {
    const artifact = conformanceArtifactOf(REV, { ok: true, tally: goodTally() });
    expect(parseConformanceArtifact(structuredClone(artifact))).toEqual(artifact);
    expect(conformanceDigestOf(artifact)).toBe(evidenceDigest(artifact));
    const bumped = conformanceArtifactOf(REV, { ok: true, tally: goodTally({ hermes: { passed: 4, failed: 0 } }) });
    expect(conformanceDigestOf(bumped)).not.toBe(conformanceDigestOf(artifact));
    const failed = conformanceArtifactOf(REV, { ok: false, error: "the run crashed" });
    expect(failed).toEqual({ format: INVENTORY_CONFORMANCE_FORMAT, revision: REV, completed: false, error: "the run crashed" });
    for (const bad of [{ ...artifact, extra: 1 }, { ...artifact, format: "x" }, { ...artifact, tally: { pi: { passed: 1, failed: 0 } } },
      { format: INVENTORY_CONFORMANCE_FORMAT, revision: REV, completed: false, error: "" }, null]) {
      expect(() => parseConformanceArtifact(bad)).toThrow();
    }
  });
});

describe("the inventory leg provider and the item shape", () => {
  test("the provider yields the derived leg; a source that throws yields a FAILING leg through collectLegs", async () => {
    const ctx = { workRoot: path.join(os.tmpdir(), "afw-gate-unit-virtual"), declaration: { items: [], harnesses: [] } } as never;
    const ok = await collectLegs("GATE-2", [inventoryLegProvider(async () => inputs())], ctx);
    expect(ok).toEqual([{ name: INVENTORY_LEG, kind: "deliverable", outcome: "pass" }]);
    const thrown = await collectLegs("GATE-2", [inventoryLegProvider(async () => { throw new Error("registry unreadable"); })], ctx);
    expect(thrown).toMatchObject([{ name: INVENTORY_LEG, kind: "deliverable", outcome: "fail" }]);
  });

  test("every derived item validates as a report inventory item (schema shape)", () => {
    const { codex, installRun } = codexDecision();
    const d = deriveInventory(inputs({ codex, codexInstallRun: installRun }));
    const report = loadPhase1Unsupported();
    report.inventory = d.items;
    const result = validate("gate-report", report);
    // The contract's report check may refuse other bindings of this fixture; the inventory items themselves must be well formed.
    expect(result.errors.filter((e) => e.instancePath.startsWith("/inventory"))).toEqual([]);
  });
});

describe("no literal flag in the derivation source", () => {
  test("inventory.ts never writes implemented/offlineValidated true or a provisioned/not-applicable literal assignment", () => {
    const source = readFileSync(path.join(import.meta.dir, "lib", "inventory.ts"), "utf8");
    expect(source).not.toMatch(/\b(?:implemented|offlineValidated)\s*:\s*true\b/);
    expect(source).not.toMatch(/liveProvisioning\s*:\s*"(?:provisioned|not-applicable)"/);
    const report = readFileSync(path.join(import.meta.dir, "lib", "report-phase1.ts"), "utf8");
    expect(report).not.toMatch(/state\s*:\s*"observed"/);
    expect(report).not.toMatch(/\bstate\s*:\s*"untested"/);
  });
});

function loadPhase1Unsupported(): Record<string, any> {
  return JSON.parse(readFileSync(path.join(import.meta.dir, "..", "..", "packages", "schemas", "test-fixtures", "gate-report", "phase1-unsupported.json"), "utf8"));
}
