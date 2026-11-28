import { describe, expect, test } from "bun:test";
import { computeAnnotations, normalizeEffects } from "../src/effects.ts";

describe("annotations are computed from declared effects", () => {
  test("a pure read is read-only, idempotent, closed-world, non-destructive", () => {
    const a = computeAnnotations("Read", ["read"]);
    expect(a).toEqual({
      title: "Read",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  test("a write is not read-only, is destructive, and is not idempotent", () => {
    const a = computeAnnotations("Write", ["read", "write"]);
    expect(a.readOnlyHint).toBe(false);
    expect(a.destructiveHint).toBe(true);
    expect(a.idempotentHint).toBe(false);
    expect(a.openWorldHint).toBe(false);
  });

  test("a network read is open-world and idempotent but not read-only", () => {
    const a = computeAnnotations("Fetch", ["read", "network"]);
    expect(a.readOnlyHint).toBe(false);
    expect(a.openWorldHint).toBe(true);
    expect(a.idempotentHint).toBe(true);
    expect(a.destructiveHint).toBe(false);
  });

  test("a spend is open-world and not idempotent", () => {
    const a = computeAnnotations("Buy", ["spend"]);
    expect(a.openWorldHint).toBe(true);
    expect(a.idempotentHint).toBe(false);
    expect(a.readOnlyHint).toBe(false);
  });

  test("effect order and duplicates do not change the annotations", () => {
    const a = computeAnnotations("T", ["read", "write", "read"]);
    const b = computeAnnotations("T", ["write", "read"]);
    expect(a).toEqual(b);
  });

  test("all four effects together compute exactly these hint values and nothing else", () => {
    const a = computeAnnotations("T", ["read", "write", "network", "spend"]);
    // Assert the values, not merely the key set: a tool that writes, networks
    // and spends is not read-only, is destructive, is not idempotent, and is
    // open-world.
    expect(a).toEqual({
      title: "T",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    // And nothing beyond the computed hints is present.
    expect(Object.keys(a).sort()).toEqual([
      "destructiveHint",
      "idempotentHint",
      "openWorldHint",
      "readOnlyHint",
      "title",
    ]);
  });

  test("an unknown effect is rejected, so a typo cannot mislabel a tool", () => {
    expect(() => normalizeEffects(["reed"])).toThrow(/Unknown effect/);
    expect(() => computeAnnotations("T", ["destroy"])).toThrow(/Unknown effect/);
  });
});
