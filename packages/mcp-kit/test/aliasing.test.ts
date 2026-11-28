import { describe, expect, test } from "bun:test";
import {
  applyAliases,
  COMMON_ARGUMENT_ALIASES,
  validateAliases,
} from "../src/aliasing.ts";
import { ContractRegistry } from "../src/contract.ts";
import { loadCleanContract } from "./fixtures.ts";

describe("argument aliasing for common model mistakes", () => {
  const aliases = { file_path: "path", filename: "path" };

  test("an aliased key is rewritten to the canonical name", () => {
    expect(applyAliases(aliases, { file_path: "/a" })).toEqual({ path: "/a" });
    expect(applyAliases(aliases, { filename: "/b" })).toEqual({ path: "/b" });
  });

  test("an explicit canonical value is never clobbered by an alias", () => {
    expect(applyAliases(aliases, { path: "/canonical", file_path: "/alias" })).toEqual({
      path: "/canonical",
    });
  });

  test("non-aliased keys pass through untouched and the input is not mutated", () => {
    const input = { file_path: "/a", mode: "r" };
    const out = applyAliases(aliases, input);
    expect(out).toEqual({ path: "/a", mode: "r" });
    expect(input).toEqual({ file_path: "/a", mode: "r" });
  });

  test("an argument whose name is inherited from Object.prototype survives", () => {
    // `toString` is an inherited name, so an `x in aliases` test would treat it
    // as an alias of even an empty map and drop the real argument.
    expect(applyAliases({}, { toString: "/t" })).toEqual({ toString: "/t" });
    expect(applyAliases(aliases, { toString: "/t", file_path: "/a" })).toEqual({
      toString: "/t",
      path: "/a",
    });
  });

  test("an alias can fill a canonical property whose name is inherited", () => {
    // Canonical name `toString`: an `x in result` test would read the inherited
    // method and wrongly consider the property already present.
    expect(applyAliases({ obj: "toString" }, { obj: "/v" })).toEqual({
      toString: "/v",
    });
    // An explicit canonical `toString` still wins over its alias.
    expect(applyAliases({ obj: "toString" }, { obj: "/alias", toString: "/explicit" })).toEqual({
      toString: "/explicit",
    });
  });

  test("an alias named __proto__ sets an own property, not a prototype", () => {
    const out = applyAliases({ p: "__proto__" }, { p: "/v" });
    expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).toBe(true);
    expect((out as Record<string, unknown>)["__proto__"]).toBe("/v");
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  });

  test("the registry applies a tool's declared aliases", () => {
    const registry = new ContractRegistry();
    registry.register(loadCleanContract("proof-read-file.json"));
    expect(registry.applyAliases("proof_read_file", { file_path: "/x" })).toEqual({
      path: "/x",
    });
  });

  test("alias validation flags a target that is not a declared property", () => {
    const schema = { type: "object", properties: { path: { type: "string" } } };
    expect(validateAliases({ file_path: "path" }, schema)).toEqual([]);
    expect(validateAliases({ file_path: "nope" }, schema).length).toBe(1);
  });

  test("the common alias library maps frequent mistakes onto canonical names", () => {
    expect(COMMON_ARGUMENT_ALIASES.file_path).toBe("path");
    expect(COMMON_ARGUMENT_ALIASES.q).toBe("query");
  });
});
