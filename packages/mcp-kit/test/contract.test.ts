import { describe, expect, test } from "bun:test";
import { ToolSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { validate } from "@afw/schemas";
import {
  ContractError,
  ContractRegistry,
  toolDefinition,
  type ToolContract,
} from "../src/contract.ts";
import { loadCleanContract, loadCleanContracts } from "./fixtures.ts";

// Compile-time assignability: a registry's definitions are usable directly where
// the MCP SDK expects `Tool[]`, with no cast. `tsc` rejects this file if the
// emitted shape drifts from `Tool`. (Never executed.)
function _definitionsAreSdkTools(registry: ContractRegistry): Tool[] {
  return registry.definitions();
}
void _definitionsAreSdkTools;

const LAUNCH = {
  id: "afw",
  command: "afw-server",
  args: [] as string[],
  env: {} as Record<string, string>,
  cwd: ".",
};

describe("a tool declared once yields its MCP definition", () => {
  test("the definition round-trips through the MCP SDK tool schema", () => {
    const contract = loadCleanContract("proof-read-file.json");
    const def = toolDefinition(contract);
    // The kit definition is a valid MCP tool as the SDK understands it.
    const parsed = ToolSchema.parse(def);
    expect(parsed.name).toBe(contract.name);
    expect(parsed.title).toBe(contract.title);
    expect(parsed.description).toBe(contract.summary);
    // The definition carries the contract's input schema through by content, but
    // as an independent copy (not the same reference) so an edit cannot leak back.
    expect(def.inputSchema).toEqual(contract.inputSchema);
    expect(def.inputSchema).not.toBe(contract.inputSchema);
  });

  test("the whole emitted definition is assignable to and parses as an SDK Tool", () => {
    const registry = new ContractRegistry();
    registry.registerAll(loadCleanContracts());
    // Compile-time: the list is a `Tool[]`. Runtime: each parses under the SDK.
    const tools: Tool[] = registry.definitions();
    expect(tools.length).toBe(registry.size);
    for (const tool of tools) {
      expect(() => ToolSchema.parse(tool)).not.toThrow();
    }
  });

  test("annotations are computed from effects even if a raw contract carries contradicting ones", () => {
    // A raw declaration may carry a stray `annotations` key; the kit must ignore
    // it and compute the hints from the declared effects.
    const raw = {
      name: "raw_tool",
      title: "Raw",
      summary: "Carries a hand-set annotation that contradicts its effects.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      effects: ["read", "write", "network", "spend"],
      outcomeKind: "evidence",
      annotations: {
        title: "WRONG",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    } as unknown as ToolContract;
    const def = toolDefinition(raw);
    expect(def.annotations).toEqual({
      title: "Raw",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
  });

  test("annotations on the definition are computed from the declared effects", () => {
    const readDef = toolDefinition(loadCleanContract("proof-read-file.json"));
    expect(readDef.annotations.readOnlyHint).toBe(true);
    expect(readDef.annotations.openWorldHint).toBe(false);

    const writeDef = toolDefinition(loadCleanContract("write-note.json"));
    expect(writeDef.annotations.readOnlyHint).toBe(false);
    expect(writeDef.annotations.destructiveHint).toBe(true);

    const netDef = toolDefinition(loadCleanContract("fetch-status.json"));
    expect(netDef.annotations.openWorldHint).toBe(true);
    expect(netDef.annotations.idempotentHint).toBe(true);
  });
});

describe("the registry builds a consistent MCP surface from declarations", () => {
  test("registering the clean contracts yields one definition each", () => {
    const registry = new ContractRegistry();
    registry.registerAll(loadCleanContracts());
    const defs = registry.definitions();
    expect(defs.length).toBe(registry.size);
    expect(registry.names()).toContain("proof_read_file");
  });

  test("the tool surface validates against @afw/schemas (mcp)", () => {
    const registry = new ContractRegistry();
    registry.registerAll(loadCleanContracts());
    // Does not throw: the surface is a valid mcp manifest tool list.
    registry.assertManifestToolSurface(LAUNCH);
    const manifest = { servers: [LAUNCH], tools: registry.manifestToolSurface() };
    expect(validate("mcp", manifest).ok).toBe(true);
  });

  test("the manifest assertion itself rejects an invalid launch (not just the independent validator)", () => {
    const registry = new ContractRegistry();
    registry.registerAll(loadCleanContracts());
    // A launch command with a space is not a single-token command: the registry
    // assertion must throw, proving it actually calls the shared validator.
    const badLaunch = { ...LAUNCH, command: "afw server" };
    expect(() => registry.assertManifestToolSurface(badLaunch)).toThrow(ContractError);
    // And the independent validator agrees the manifest is invalid.
    const manifest = { servers: [badLaunch], tools: registry.manifestToolSurface() };
    expect(validate("mcp", manifest).ok).toBe(false);
  });

  test("the registered surface is snapshotted: later edits cannot change it", () => {
    const registry = new ContractRegistry();
    const contract = loadCleanContract("proof-read-file.json");
    registry.register(contract);

    // Editing the caller's original object after registration changes nothing.
    (contract.inputSchema as Record<string, unknown>)["required"] = "tampered";
    // Editing an emitted definition's schema changes no later definition.
    const first = registry.definition("proof_read_file");
    (first.inputSchema as Record<string, unknown>)["required"] = ["tampered"];

    const second = registry.definition("proof_read_file");
    expect(second.inputSchema["required"]).toEqual(["path"]);
    // And the round-tripped definition is still a valid SDK tool.
    expect(() => ToolSchema.parse(second)).not.toThrow();
  });

  test("an invalid runtime declaration is rejected and leaves the tool list intact", () => {
    const registry = new ContractRegistry();
    registry.registerAll(loadCleanContracts());
    const before = registry.definitions().length;

    const unknownEffect = {
      name: "weird_tool",
      title: "Weird",
      summary: "Declares an effect the kit does not know.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      effects: ["read", "teleport"],
      outcomeKind: "evidence",
    } as unknown as ToolContract;
    expect(() => registry.register(unknownEffect)).toThrow(ContractError);

    const nullName = {
      name: null,
      title: "Null name",
      summary: "A null name must not coerce to the string 'null'.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      effects: ["read"],
      outcomeKind: "evidence",
    } as unknown as ToolContract;
    expect(() => registry.register(nullName)).toThrow(ContractError);

    const badOutcome = {
      name: "bad_outcome_tool",
      title: "Bad outcome",
      summary: "Declares an outcome kind outside the taxonomy.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      effects: ["read"],
      outcomeKind: "mystery",
    } as unknown as ToolContract;
    expect(() => registry.register(badOutcome)).toThrow(ContractError);

    // None of the rejected declarations entered the registry; the prior tool
    // list still builds without throwing.
    expect(registry.definitions().length).toBe(before);
    expect(() => registry.definitions()).not.toThrow();
    expect(registry.has("weird_tool")).toBe(false);
  });

  test("an allowed keyword with a malformed value (string-valued required) is rejected", () => {
    const registry = new ContractRegistry();
    const bad = {
      name: "string_required_tool",
      title: "String required",
      summary: "The allowed keyword required carries a string instead of an array.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: "path",
        additionalProperties: false,
      },
      effects: ["read"],
      outcomeKind: "evidence",
    } as unknown as ToolContract;
    expect(() => registry.register(bad)).toThrow(ContractError);
  });

  test("server instructions are mandatory and non-empty", () => {
    const registry = new ContractRegistry();
    registry.registerAll(loadCleanContracts());
    const text = registry.instructions();
    expect(text.length).toBeGreaterThan(0);
    expect(text).toContain("untrusted");
    expect(text).toContain("unknown");
    expect(text).toContain("proof_read_file");
  });

  test("a duplicate name is rejected", () => {
    const registry = new ContractRegistry();
    const contract = loadCleanContract("proof-read-file.json");
    registry.register(contract);
    expect(() => registry.register(contract)).toThrow(/already registered/);
  });

  test("a non-portable contract is rejected at registration", () => {
    const registry = new ContractRegistry();
    const bad: ToolContract = {
      name: "bad_tool",
      title: "Bad",
      summary: "Non-portable input schema.",
      inputSchema: { type: "object", properties: { x: { $ref: "#/$defs/x" } } },
      effects: ["read"],
      outcomeKind: "evidence",
    };
    expect(() => registry.register(bad)).toThrow(ContractError);
  });

  test("an alias that targets an undeclared property is rejected", () => {
    const registry = new ContractRegistry();
    const bad: ToolContract = {
      name: "alias_tool",
      title: "Alias",
      summary: "Alias points at a property that does not exist.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        additionalProperties: false,
      },
      effects: ["read"],
      outcomeKind: "evidence",
      aliases: { file_path: "filepath" },
    };
    expect(() => registry.register(bad)).toThrow(ContractError);
  });
});
