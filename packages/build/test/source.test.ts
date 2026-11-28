// Source loading + validation: the fixture loads into a typed model and every
// authored surface is validated against @afw/schemas before generation; invalid
// source fails the build.

import { describe, expect, test } from "bun:test";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BuildError, loadPluginSource } from "../src/index.ts";
import { FIXTURE_PLUGIN_DIR, makeTempDir } from "./helpers.ts";

/** Copy the fixture into a fresh temp dir and return its path plus a disposer. */
function copyFixture(prefix: string): { copy: string; dispose: () => void } {
  const { dir, dispose } = makeTempDir(prefix);
  const copy = join(dir, "plugin");
  cpSync(FIXTURE_PLUGIN_DIR, copy, { recursive: true });
  return { copy, dispose };
}

describe("loadPluginSource", () => {
  test("loads and validates the self-contained fixture", () => {
    const src = loadPluginSource(FIXTURE_PLUGIN_DIR);
    expect(src.manifest.id).toBe("afw");
    expect(src.manifest.version).toBe("0.0.1");
    expect(src.entrypoints).toHaveLength(1);
    expect(src.entrypoints[0]!.name).toBe("sample-probe");
    expect(src.packs).toHaveLength(1);
    expect(src.packs[0]!.playbooks[0]!.playbookId).toBe("sample/line-count");
    expect(src.hook.handler).toBe("deny-outside-worktree");
    expect(src.hook.event).toBe("pre-tool");
    // The authored module is preserved verbatim and names one shared export.
    expect(src.hook.exportName).toBe("afwEvaluateHook");
    expect(src.hook.moduleText).toContain("afwEvaluateHook");
    expect(src.hook.moduleText).toContain("export");
    expect(src.mcp.servers[0]!.id).toBe("sample-fixture-server");
    expect(src.mcp.servers[0]!.command).toBe("node");
  });

  test("resolves the declared playbook variant", () => {
    const src = loadPluginSource(FIXTURE_PLUGIN_DIR);
    const variants = src.packs[0]!.playbooks[0]!.variants;
    expect(variants).toHaveLength(1);
    expect(variants[0]!.when).toEqual({ os: "windows" });
    expect(variants[0]!.targetPath).toBe("packs/sample/line-count/variants/windows-note.md");
    expect(variants[0]!.text.length).toBeGreaterThan(0);
  });

  test("bundles the MCP server program referenced by the launch command", () => {
    const src = loadPluginSource(FIXTURE_PLUGIN_DIR);
    const asset = src.serverAssets.find((a) => a.path === "server.mjs");
    expect(asset).toBeDefined();
    expect(asset!.text).toContain("sample-fixture-server");
  });

  test("rejects a hook handler id that is not a single path component", () => {
    const { copy, dispose } = copyFixture("bad-handler-");
    try {
      writeFileSync(
        join(copy, "hooks.afw.yaml"),
        ["events:", "  - event: pre-tool", "    handler: ../escape", ""].join("\n"),
        "utf8",
      );
      let caught: unknown;
      try {
        loadPluginSource(copy);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BuildError);
      expect((caught as BuildError).code).toBe("unsafe-path");
    } finally {
      dispose();
    }
  });

  test("rejects a playbook that references a missing variant file", () => {
    const { copy, dispose } = copyFixture("missing-variant-");
    try {
      const playbookPath = join(
        copy,
        "packs",
        "sample",
        "playbooks",
        "line-count",
        "playbook.afw.yaml",
      );
      writeFileSync(
        playbookPath,
        [
          "id: sample/line-count",
          "revision: 1",
          "inputs: true",
          "output: true",
          "evidenceLevel: verified",
          "invocationPolicy:",
          "  approval: false",
          "  crossModelReview: false",
          "  isolation: false",
          "  spendReservation: false",
          "checker:",
          "  script: scripts/check.mjs",
          "  contract: node <script> --input <json> --artifact <path>",
          "  selfTest: true",
          "variants:",
          "  - when:",
          "      os: windows",
          "    path: variants/does-not-exist.md",
          "",
        ].join("\n"),
        "utf8",
      );
      let caught: unknown;
      try {
        loadPluginSource(copy);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BuildError);
      expect((caught as BuildError).code).toBe("source-missing");
    } finally {
      dispose();
    }
  });

  test("rejects a source whose plugin manifest is invalid", () => {
    const { dir, dispose } = makeTempDir("bad-plugin-");
    try {
      const copy = join(dir, "plugin");
      cpSync(FIXTURE_PLUGIN_DIR, copy, { recursive: true });
      // Break the plugin manifest: a non-semver version.
      writeFileSync(
        join(copy, "plugin.afw.yaml"),
        [
          "id: afw",
          "version: not-a-semver",
          "entrypoints:",
          "  - name: sample-probe",
          "    path: entrypoints/sample-probe",
          "    description: Count the lines of a tracked file.",
          "packs:",
          "  - id: sample",
          "    enabledByDefault: true",
          "mcp: mcp.afw.yaml",
          "hooks: hooks.afw.yaml",
          "license: Apache-2.0",
          "",
        ].join("\n"),
        "utf8",
      );
      let caught: unknown;
      try {
        loadPluginSource(copy);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BuildError);
      expect((caught as BuildError).code).toBe("source-invalid");
    } finally {
      dispose();
    }
  });

  test("rejects a source whose playbook output contract is not a valid schema", () => {
    const { dir, dispose } = makeTempDir("bad-playbook-");
    try {
      const copy = join(dir, "plugin");
      cpSync(FIXTURE_PLUGIN_DIR, copy, { recursive: true });
      const playbookPath = join(
        copy,
        "packs",
        "sample",
        "playbooks",
        "line-count",
        "playbook.afw.yaml",
      );
      // Break the embedded output schema: an unknown JSON Schema type.
      writeFileSync(
        playbookPath,
        [
          "id: sample/line-count",
          "revision: 1",
          "inputs: true",
          "output:",
          "  type: notAType",
          "evidenceLevel: verified",
          "invocationPolicy:",
          "  approval: false",
          "  crossModelReview: false",
          "  isolation: false",
          "  spendReservation: false",
          "checker:",
          "  script: scripts/check.mjs",
          "  contract: node <script> --input <json> --artifact <path>",
          "  selfTest: true",
          "",
        ].join("\n"),
        "utf8",
      );
      let caught: unknown;
      try {
        loadPluginSource(copy);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BuildError);
      expect((caught as BuildError).code).toBe("source-invalid");
    } finally {
      dispose();
    }
  });
});
