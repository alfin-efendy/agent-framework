// Each committed target carries the loader-contract pieces (spec section 5.2):
// a selected manifest per host carrying a distinguishable non-secret token, an
// MCP declaration declaring the fixture server as a stdio (single-token) server,
// one hook, and the generated catalog.
//
// This checks the COMMITTED output directly (never by re-running the generator):
// what a user receives from `afw build` must already carry the pieces. The
// full precedence seeding (a competing losing token at the lower-precedence
// location) and effective hook enforcement are the loader-conformance task's job
// (T9); here the pieces' presence, shape and per-host distinguishable token are
// established on the committed roots, and the committed hook adapters are exercised
// for real (an out-of-worktree write is denied, a read is allowed).

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { validate } from "@afw/schemas";
import { COMMITTED_TARGETS, TARGETS_DIR, childStopped, suiteDir } from "./helpers.ts";

/** The own timeout of one committed node adapter run. */
const ADAPTER_CHILD_MS = 10_000;
// The hook test's budget: at least three times the slowest duration measured (three runs
// alone, three beside a second full `bun test packages`, three beside it plus 16 CPU-bound
// processes, on Windows and on WSL2 ext4) AND above the three adapter runs it makes.
// Windows 243 / 231 / 191, 176 / 221 / 231 and 582 / 531 / 887 ms; WSL2 391 / 90 / 91,
// 89 / 93 / 103 and 353 / 412 / 379 ms.
const ADAPTER_TEST_MS = 3 * ADAPTER_CHILD_MS + 10_000;

const PORTABLE = join(TARGETS_DIR, "portable", "afw");
const OPENCODE = join(TARGETS_DIR, "opencode", "afw");

const AGENT_PLUGINS_PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const AGENT_PLUGINS_MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
const EXTENSION_NAMESPACE = "dev.afw";

/** Read and parse a committed JSON file. */
function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

/** A private worktree/outside pair under the work root for hook exercises. */
function worktreeFixture(): { worktree: string; insideFile: string; outsideFile: string } {
  const base = suiteDir("hook");
  const worktree = join(base, "wt");
  const outside = join(base, "outside");
  mkdirSync(worktree, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const insideFile = join(worktree, "readme.md");
  writeFileSync(insideFile, "inside\n", "utf8");
  // The outside write target is a NEW file (its parent exists, the file does not).
  return { worktree, insideFile, outsideFile: join(outside, "secret.txt") };
}

describe("every committed target carries a validated catalog", () => {
  for (const target of COMMITTED_TARGETS) {
    test(`${target.id}: catalog.json exists and validates against catalog.schema.json`, () => {
      const catalogPath = join(target.root, "catalog.json");
      expect(existsSync(catalogPath)).toBe(true);
      const catalog = readJson(catalogPath);
      const result = validate("catalog", catalog);
      expect(result.ok).toBe(true);
      // The catalog is the proof plugin's: one entry, the proof/line-count playbook.
      expect(catalog["pluginId"]).toBe("afw");
      const entries = catalog["entries"] as { id: string; resources: Record<string, string> }[];
      expect(entries.map((e) => e.id)).toContain("proof/line-count");
    });
  }
});

describe("the portable Claude dotfiles carry the loader-contract pieces", () => {
  test("selected manifest: .claude-plugin/plugin.json with author and a non-secret token", () => {
    const manifest = readJson(join(PORTABLE, ".claude-plugin", "plugin.json"));
    expect(manifest["name"]).toBe("afw");
    // Generic project author (never a person): required for the strict validator.
    const author = manifest["author"] as Record<string, unknown> | undefined;
    expect(typeof author?.["name"]).toBe("string");
    expect((author?.["name"] as string).length).toBeGreaterThan(0);
    const metadata = manifest["metadata"] as Record<string, string> | undefined;
    // The distinguishable, non-secret token a precedence test observes.
    expect(metadata?.["afwLoaderToken"]).toBe("afw-loader-portable-afw-0-1-0");
    expect(metadata?.["afwCatalog"]).toBe("catalog.json");
    // The Claude dotfile is NOT an Agent-Plugins root document.
    expect(manifest["$schema"]).toBeUndefined();
    expect(manifest["extensions"]).toBeUndefined();
  });

  test("Claude MCP dotfile: .mcp.json declares a stdio single-token launch", () => {
    const mcp = readJson(join(PORTABLE, ".mcp.json"));
    const servers = mcp["mcpServers"] as Record<string, Record<string, unknown>>;
    const server = servers["afw"]!;
    expect(server["type"]).toBe("stdio");
    // A single-token launch command (one token) with the relative server arg.
    expect(server["command"]).toBe("bun");
    expect(String(server["command"]).trim().split(/\s+/)).toHaveLength(1);
    expect(server["args"]).toEqual(["mcp/server.mjs"]);
    expect(server["cwd"]).toBe(".");
    // No credential-shaped env rides in the declaration (credentials are BYOK).
    expect(server["env"]).toEqual({});
  });
});

describe("the portable Agent-Plugins root documents are rendered to their 1.0.0 schemas", () => {
  test("root plugin.json: declared $schema, extensions namespace token, no metadata/hooks", () => {
    const manifest = readJson(join(PORTABLE, "plugin.json"));
    expect(manifest["$schema"]).toBe(AGENT_PLUGINS_PLUGIN_SCHEMA);
    expect(manifest["name"]).toBe("afw");
    // Unsupported top-level fields (the Claude dotfile's) are absent here.
    expect(manifest["metadata"]).toBeUndefined();
    expect(manifest["hooks"]).toBeUndefined();
    // The sentinel rides in a reverse-domain extensions namespace.
    const extensions = manifest["extensions"] as Record<string, Record<string, string>>;
    const ns = extensions[EXTENSION_NAMESPACE]!;
    expect(ns["afwLoaderToken"]).toBe("afw-loader-portable-afw-0-1-0");
    expect(ns["afwCatalog"]).toBe("catalog.json");
    // Author is a generic object (name/email/url only), never a bare string.
    expect(typeof manifest["author"]).toBe("object");
  });

  test("root mcp.json: declared $schema, stdio server, variable-rooted working dir", () => {
    const mcp = readJson(join(PORTABLE, "mcp.json"));
    expect(mcp["$schema"]).toBe(AGENT_PLUGINS_MCP_SCHEMA);
    const servers = mcp["mcpServers"] as Record<string, Record<string, unknown>>;
    const server = servers["afw"]!;
    expect(server["type"]).toBe("stdio");
    expect(server["command"]).toBe("bun");
    expect(server["args"]).toEqual(["mcp/server.mjs"]);
    // The stdio schema rejects a bare "."; the cwd is variable-rooted.
    expect(server["cwd"]).toBe("${PLUGIN_ROOT}");
  });
});

describe("the portable hook: one PreToolUse command over one shared implementation", () => {
  test("hooks.json registers exactly one PreToolUse command referencing the hook file", () => {
    const hooksConfig = readJson(join(PORTABLE, "hooks", "hooks.json"));
    const pre = (hooksConfig["hooks"] as Record<string, unknown[]>)["PreToolUse"];
    expect(Array.isArray(pre)).toBe(true);
    expect(pre).toHaveLength(1);
    const command = String(((pre![0] as { hooks: { command: string }[] }).hooks[0])?.command);
    expect(command).toContain("hooks/deny-outside-worktree.mjs");
    const hookFile = join(PORTABLE, "hooks", "deny-outside-worktree.mjs");
    expect(existsSync(hookFile) && statSync(hookFile).isFile()).toBe(true);
    const shared = join(PORTABLE, "afw-hook.mjs");
    expect(existsSync(shared) && statSync(shared).isFile()).toBe(true);
    // The adapter imports the one shared export under an alias; no identifier
    // collision (the import name and a local declaration never share a name).
    const adapterText = readFileSync(hookFile, "utf8");
    expect(adapterText).toContain("afw-hook.mjs");
    expect(adapterText).toMatch(/import\s*\{\s*\w+\s+as\s+evaluateHook\s*\}\s*from/);
  });

  // Plain: 167 / 166 / 166 ms on Windows, 114 ms on WSL2; spawns processes.
  test("the committed node adapter denies an out-of-worktree write and allows a read (exit 0, one decision)", () => {
    const adapter = join(PORTABLE, "hooks", "deny-outside-worktree.mjs");
    const { worktree, insideFile, outsideFile } = worktreeFixture();
    const run = (event: unknown): { code: number; decision: unknown } => {
      const result = spawnSync("node", [adapter], { input: JSON.stringify(event), encoding: "utf8", timeout: ADAPTER_CHILD_MS });
      // An adapter stopped by its own timeout is named as such, before its output is parsed.
      const stopped = childStopped("the committed node adapter", result, ADAPTER_CHILD_MS);
      if (stopped) throw new Error(stopped);
      if (result.status === 0) return { code: 0, decision: JSON.parse(result.stdout) };
      return { code: result.status ?? 1, decision: result.stdout ? JSON.parse(result.stdout) : null };
    };

    // Out-of-worktree write: denied, exit 0, exactly one PreToolUse decision.
    const deny = run({ tool_name: "Write", tool_input: { file_path: outsideFile }, worktree });
    expect(deny.code).toBe(0);
    const d = deny.decision as { hookSpecificOutput: { hookEventName: string; permissionDecision: string } };
    expect(d.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(d.hookSpecificOutput.permissionDecision).toBe("deny");

    // A read is allowed — the full event (the tool name) reaches the shared module,
    // so a read is never misclassified as a write.
    const allowRead = run({ tool_name: "Read", tool_input: { file_path: insideFile }, worktree });
    expect(allowRead.code).toBe(0);
    expect(
      (allowRead.decision as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput
        .permissionDecision,
    ).toBe("allow");

    // An in-worktree write is allowed.
    const allowWrite = run({ tool_name: "Write", tool_input: { file_path: join(worktree, "new.txt") }, worktree });
    expect(
      (allowWrite.decision as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput
        .permissionDecision,
    ).toBe("allow");
  }, ADAPTER_TEST_MS);
});

describe("the portable target packages a runnable MCP server entry", () => {
  test("mcp/server.mjs exists and is a non-empty bundled entry", () => {
    const entry = join(PORTABLE, "mcp", "server.mjs");
    expect(existsSync(entry) && statSync(entry).isFile()).toBe(true);
    expect(statSync(entry).size).toBeGreaterThan(0);
  });
});

describe("the opencode target carries the registration-API loader-contract pieces", () => {
  test("selected manifest: a loadable index.ts carrying a distinguishable non-secret token", async () => {
    const mod = (await import(pathToFileURL(join(OPENCODE, "index.ts")).href)) as {
      id: string;
      setup: unknown;
      registration: { loaderToken: string; mcp: Record<string, Record<string, unknown>> };
    };
    expect(mod.id).toBe("afw");
    expect(typeof mod.setup).toBe("function");
    expect(mod.registration.loaderToken).toBe("afw-loader-opencode-afw-0-1-0");
  });

  test("MCP declaration: the registration declares the fixture server as a local stdio server", async () => {
    const mod = (await import(pathToFileURL(join(OPENCODE, "index.ts")).href)) as {
      registration: { mcp: Record<string, { type: string; command: string[]; cwd: string }> };
    };
    const server = mod.registration.mcp["afw"]!;
    expect(server.type).toBe("local");
    expect(server.command).toEqual(["bun", "mcp/server.mjs"]);
    expect(server.cwd).toBe(".");
  });

  test("setup publishes the token through plugin storage and returns a cleanup function (B6)", async () => {
    const mod = (await import(pathToFileURL(join(OPENCODE, "index.ts")).href)) as {
      setup: (ctx: unknown) => Promise<unknown>;
    };
    const { worktree, outsideFile } = worktreeFixture();
    const stored = new Map<string, unknown>();
    const mcpSets: Array<[string, unknown]> = [];
    const hookCalls: Array<[string, (event: unknown) => unknown]> = [];
    const ctx = {
      mcp: {
        transform: async (cb: (e: { set: (k: string, v: unknown) => void }) => void) =>
          cb({ set: (k, v) => mcpSets.push([k, v]) }),
        reload: async () => {},
      },
      storage: {
        set: async (k: string, v: unknown) => {
          stored.set(k, v);
        },
        get: async (k: string) => stored.get(k),
        remove: async (k: string) => {
          stored.delete(k);
        },
        scan: async () => ({ entries: [] }),
      },
      tool: { hook: async (name: string, cb: (event: unknown) => unknown) => hookCalls.push([name, cb]) },
      location: { directory: worktree },
    };

    const cleanup = await mod.setup(ctx);
    // The MCP server was registered through the host transform.
    expect(mcpSets.find(([id]) => id === "afw")).toBeDefined();
    // The distinguishable token is observed through the host-visible storage op.
    expect(stored.get("afwLoaderToken")).toBe("afw-loader-opencode-afw-0-1-0");
    // The documented setup return is a cleanup function, not the registration.
    expect(typeof cleanup).toBe("function");

    // The registered pre-execution hook honors the tool name and full input, with
    // the worktree bound from the setup context.
    const registered = hookCalls.find(([name]) => name === "execute.before");
    expect(registered).toBeDefined();
    const boundHook = registered![1];
    // An out-of-worktree WRITE throws (denied).
    expect(() => boundHook({ tool: "write", input: { file_path: outsideFile } })).toThrow(/afw:hook:deny-outside-worktree/);
    // A READ of the same out-of-worktree path is allowed: the tool name reached the
    // shared module, so a read is not misclassified as a write.
    expect(() => boundHook({ tool: "read", input: { file_path: outsideFile } })).not.toThrow();

    // Cleanup removes the published token.
    await (cleanup as () => Promise<void>)();
    expect(stored.has("afwLoaderToken")).toBe(false);
  });

  test("hook: an in-process module forwarding the full event to the one shared implementation", () => {
    const hookFile = join(OPENCODE, "hook.ts");
    const shared = join(OPENCODE, "afw-hook.ts");
    expect(existsSync(hookFile) && statSync(hookFile).isFile()).toBe(true);
    expect(existsSync(shared) && statSync(shared).isFile()).toBe(true);
    expect(readFileSync(hookFile, "utf8")).toContain("afw-hook.ts");
  });

  test("the committed opencode hook adapter passes tool name + full input to the shared module (B7)", async () => {
    const { hook } = (await import(pathToFileURL(join(OPENCODE, "hook.ts")).href)) as {
      hook: (event: unknown, worktree: string) => unknown;
    };
    const { worktree, insideFile, outsideFile } = worktreeFixture();
    // A write outside the worktree is denied (the full input path reaches the module).
    expect(() => hook({ tool: "write", input: { file_path: outsideFile } }, worktree)).toThrow(/afw:hook:deny-outside-worktree/);
    // A read (even of an outside path) is allowed — the tool name is honored.
    expect(() => hook({ tool: "read", input: { file_path: outsideFile } }, worktree)).not.toThrow();
    // An in-worktree write is allowed.
    expect(() => hook({ tool: "write", input: { file_path: insideFile } }, worktree)).not.toThrow();
  });
});

describe("the per-target tokens are distinguishable across targets", () => {
  test("the portable and opencode manifests carry different loader tokens", async () => {
    const portableToken = (readJson(join(PORTABLE, ".claude-plugin", "plugin.json"))[
      "metadata"
    ] as Record<string, string>)["afwLoaderToken"];
    const mod = (await import(pathToFileURL(join(OPENCODE, "index.ts")).href)) as {
      registration: { loaderToken: string };
    };
    expect(portableToken).not.toBe(mod.registration.loaderToken);
  });
});
