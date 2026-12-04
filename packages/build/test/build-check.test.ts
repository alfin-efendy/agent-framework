// `afw build --check`: exits 0 (ok) when the generated output matches the
// reference, and non-zero (drift) after a deliberate source edit. Verified
// against T4's own temporary fixture output only; the committed `targets/` are
// never written (that is T13).

import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { build, buildCheck, formatDrift, runBuild } from "../src/index.ts";
import { FIXTURE_PLUGIN_DIR, makeTempDir } from "./helpers.ts";

// The default-budget sweep: a test or hook whose slowest plain duration (three runs on Windows, one on WSL2)
// was 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit
// budget of at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const workspace = makeTempDir("buildcheck-");
// Hook budget: it removes the file's scratch tree; the file's setup and hooks together took at most 295 ms plain on Windows and 63 ms on WSL2.
afterAll(() => workspace.dispose(), BUDGET_30_S);

// A committed-style reference tree, generated once from the pristine fixture.
const referenceDir = join(workspace.dir, "targets");
build({ sourceDir: FIXTURE_PLUGIN_DIR, outDir: referenceDir });

// The temp directory a check regenerates under (a fresh subdir is used each run).
const tempDir = join(workspace.dir, "tmp");
mkdirSync(tempDir, { recursive: true });

describe("buildCheck", () => {
  test("reports no drift when the source is unchanged", () => {
    const result = buildCheck({ sourceDir: FIXTURE_PLUGIN_DIR, referenceDir, tempDir });
    expect(result.ok).toBe(true);
    expect(result.drift).toEqual([]);
    expect(result.targets.sort()).toEqual(["antigravity", "codex", "hermes", "opencode", "pi", "portable"]);
    expect(formatDrift(result)).toContain("no drift");
    // Every checked target was also checked by its offline validator.
    expect(result.validation.map((v) => v.target).sort()).toEqual(["antigravity", "codex", "hermes", "opencode", "pi", "portable"]);
    expect(result.validation.every((v) => v.ok)).toBe(true);
    expect(formatDrift(result)).toContain("6 target validator(s) passed");
  });

  test("reports drift after a deliberate source edit", () => {
    const edited = join(workspace.dir, "edited-source");
    cpSync(FIXTURE_PLUGIN_DIR, edited, { recursive: true });
    // Change a file copied verbatim into both targets.
    const skill = join(edited, "entrypoints", "sample-probe", "SKILL.md");
    writeFileSync(skill, readFileSync(skill, "utf8") + "\nEdited for drift.\n", "utf8");

    const result = buildCheck({ sourceDir: edited, referenceDir, tempDir });
    expect(result.ok).toBe(false);
    expect(result.drift.length).toBeGreaterThan(0);
    expect(result.drift.every((d) => d.kind === "changed")).toBe(true);
    expect(result.drift.map((d) => d.path)).toContain("skills/sample-probe/SKILL.md");
    // Every target carries the skill, so every target drifts.
    expect(new Set(result.drift.map((d) => d.target))).toEqual(new Set(["antigravity", "codex", "hermes", "opencode", "pi", "portable"]));
    expect(formatDrift(result)).toContain("changed");
  });

  test("an edited checker drifts the generated checker file", () => {
    const edited = join(workspace.dir, "edited-checker");
    cpSync(FIXTURE_PLUGIN_DIR, edited, { recursive: true });
    const checker = join(edited, "packs", "sample", "playbooks", "line-count", "scripts", "check.mjs");
    writeFileSync(checker, readFileSync(checker, "utf8") + "\n// drift\n", "utf8");

    const result = buildCheck({ sourceDir: edited, referenceDir, tempDir });
    expect(result.ok).toBe(false);
    expect(result.drift.some((d) => d.path.endsWith("check.mjs"))).toBe(true);
  });
});

describe("buildCheck notices content outside the expected roots", () => {
  // A private reference tree per test so the shared one above stays pristine.
  function freshReference(prefix: string): { ref: string; tmp: string; dispose: () => void } {
    const { dir, dispose } = makeTempDir(prefix);
    const ref = join(dir, "targets");
    build({ sourceDir: FIXTURE_PLUGIN_DIR, outDir: ref });
    const tmp = join(dir, "tmp");
    mkdirSync(tmp, { recursive: true });
    return { ref, tmp, dispose };
  }

  test("an obsolete sibling target directory in the reference is reported", () => {
    const { ref, tmp, dispose } = freshReference("stale-sibling-");
    try {
      // A target directory no emitter produces any more (not a shipped target id).
      const stale = join(ref, "retired-target", "afw", "plugin.json");
      mkdirSync(dirname(stale), { recursive: true });
      writeFileSync(stale, "{}\n", "utf8");

      const result = buildCheck({ sourceDir: FIXTURE_PLUGIN_DIR, referenceDir: ref, tempDir: tmp });
      expect(result.ok).toBe(false);
      expect(
        result.drift.some((d) => d.target === "retired-target" && d.path === "afw/plugin.json"),
      ).toBe(true);
      expect(result.drift.every((d) => d.kind === "missing")).toBe(true);
    } finally {
      dispose();
    }
  });

  test("a stale extra file inside a committed target root is reported", () => {
    const { ref, tmp, dispose } = freshReference("stale-extra-");
    try {
      writeFileSync(join(ref, "portable", "afw", "STALE.txt"), "stale\n", "utf8");

      const result = buildCheck({ sourceDir: FIXTURE_PLUGIN_DIR, referenceDir: ref, tempDir: tmp });
      expect(result.ok).toBe(false);
      expect(
        result.drift.some(
          (d) => d.target === "portable" && d.path === "STALE.txt" && d.kind === "missing",
        ),
      ).toBe(true);
    } finally {
      dispose();
    }
  });

  test("a scoped check ignores a stale file under an unselected target", () => {
    const { ref, tmp, dispose } = freshReference("scoped-");
    try {
      writeFileSync(join(ref, "opencode", "afw", "STALE.txt"), "stale\n", "utf8");

      const result = buildCheck({
        sourceDir: FIXTURE_PLUGIN_DIR,
        referenceDir: ref,
        tempDir: tmp,
        only: ["portable"],
      });
      expect(result.ok).toBe(true);
      expect(result.targets).toEqual(["portable"]);
    } finally {
      dispose();
    }
  });
});

describe("runBuild delegate", () => {
  test("build writes the targets and returns a success receipt", () => {
    const { dir, dispose } = makeTempDir("runbuild-");
    try {
      const out = join(dir, "targets");
      const receipt = runBuild({ sourceDir: FIXTURE_PLUGIN_DIR, targetsDir: out });
      expect(receipt.ok).toBe(true);
      expect(receipt.code).toBe(0);
      expect(receipt.summary).toContain("wrote 6 target(s)");
      expect(receipt.summary).toContain("6 target validator(s) passed");
    } finally {
      dispose();
    }
  });

  test("--check returns exit 0 on a matching tree", () => {
    const receipt = runBuild({
      check: true,
      sourceDir: FIXTURE_PLUGIN_DIR,
      targetsDir: referenceDir,
      tempDir,
    });
    expect(receipt.ok).toBe(true);
    expect(receipt.code).toBe(0);
  });

  test("--check returns a non-zero exit after a source edit", () => {
    const edited = join(workspace.dir, "edited-source-2");
    cpSync(FIXTURE_PLUGIN_DIR, edited, { recursive: true });
    const playbook = join(edited, "packs", "sample", "playbooks", "line-count", "PLAYBOOK.md");
    writeFileSync(playbook, readFileSync(playbook, "utf8") + "\nEdited.\n", "utf8");
    const receipt = runBuild({ check: true, sourceDir: edited, targetsDir: referenceDir, tempDir });
    expect(receipt.ok).toBe(false);
    expect(receipt.code).toBe(1);
  });

  test("--check without a temp directory fails closed", () => {
    const receipt = runBuild({
      check: true,
      sourceDir: FIXTURE_PLUGIN_DIR,
      targetsDir: referenceDir,
    });
    expect(receipt.ok).toBe(false);
    expect(receipt.code).toBe(2);
    expect(receipt.summary).toContain("temp directory");
  });
});
