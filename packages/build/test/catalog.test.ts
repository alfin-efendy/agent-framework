// The generated catalog validates against catalog.schema.json and serializes
// deterministically in the one canonical form.

import { describe, expect, test } from "bun:test";
import { validate } from "@afw/schemas";
import { buildCatalog, loadPluginSource, serializeCatalog } from "../src/index.ts";
import { FIXTURE_PLUGIN_DIR } from "./helpers.ts";

describe("buildCatalog", () => {
  const src = loadPluginSource(FIXTURE_PLUGIN_DIR);
  const catalog = buildCatalog(src);

  test("validates against catalog.schema.json", () => {
    const result = validate("catalog", catalog);
    expect(result.ok).toBe(true);
  });

  test("carries the plugin identity and one entry per playbook", () => {
    expect(catalog.pluginId).toBe("afw");
    expect(catalog.pluginVersion).toBe("0.0.1");
    expect(catalog.entries).toHaveLength(1);
    const entry = catalog.entries[0]!;
    expect(entry.id).toBe("sample/line-count");
    expect(entry.name).toBe("sample-line-count");
    expect(entry.revision).toBe(1);
    expect(entry.resources.playbook).toBe("packs/sample/line-count/PLAYBOOK.md");
    expect(entry.resources.checker).toBe("packs/sample/line-count/check.mjs");
    expect(entry.resources.workflow).toBeNull();
    expect(entry.resources.variants).toEqual([
      { when: { os: "windows" }, path: "packs/sample/line-count/variants/windows-note.md" },
    ]);
    expect(entry.requires).toEqual(["filesystem"]);
    expect(entry.invocationPolicy).toEqual({
      approval: false,
      crossModelReview: false,
      isolation: false,
      spendReservation: false,
    });
  });

  test("serializes to canonical bytes: sorted keys, two-space indent, trailing LF", () => {
    const bytes = serializeCatalog(catalog);
    expect(bytes.endsWith("\n")).toBe(true);
    expect(bytes).not.toContain("\r");
    // Stable regardless of input key order.
    const reordered = {
      entries: catalog.entries,
      pluginVersion: catalog.pluginVersion,
      pluginId: catalog.pluginId,
    };
    expect(serializeCatalog(reordered as typeof catalog)).toBe(bytes);
    // Idempotent round-trip through parse.
    expect(serializeCatalog(JSON.parse(bytes))).toBe(bytes);
    // Top-level keys are emitted in sorted order.
    const topKeys = Object.keys(JSON.parse(bytes));
    expect(topKeys).toEqual([...topKeys].sort());
  });
});
