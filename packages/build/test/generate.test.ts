// Generation: the fixture plugin produces both Phase 0 targets into a temp dir
// under the work root; each target carries the four loader-contract pieces of
// spec 5.2; the emitter registry accepts a new emitter without a framework change.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { validate } from "@afw/schemas";
import {
  EmitterRegistry,
  OPENCODE_HOOK_MODULE,
  PHASE0_TARGET_IDS,
  PORTABLE_HOOK_MODULE,
  defaultRegistry,
  generate,
  loaderToken,
  portableEmitter,
  opencodeEmitter,
} from "../src/index.ts";
import type { Emitter } from "../src/index.ts";
import { FIXTURE_PLUGIN_DIR, makeTempDir } from "./helpers.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const temp = makeTempDir("generate-");
// Hook budget: it removes the file's scratch tree; the file's setup and hooks together took at most 84 ms plain on Windows and 64 ms on WSL2.
afterAll(() => temp.dispose(), BUDGET_30_S);

describe("generate produces both Phase 0 targets", () => {
  const result = generate({ sourceDir: FIXTURE_PLUGIN_DIR, outDir: temp.dir });

  test("the default registry ships the Phase 0 roots plus the Phase 1 native roots", () => {
    expect(PHASE0_TARGET_IDS).toEqual(["opencode", "portable"]);
    expect(result.targets.map((t) => t.id).sort()).toEqual(["antigravity", "codex", "hermes", "opencode", "pi", "portable"]);
  });

  test("every declared loader-contract piece exists on disk", () => {
    for (const target of result.targets) {
      const c = target.contract;
      for (const rel of [
        c.selectedManifest.path,
        c.mcpDeclaration.path,
        c.hook.path,
        c.catalog,
      ]) {
        expect(existsSync(join(target.root, rel))).toBe(true);
      }
    }
  });

  test("the MCP declaration is a stdio server with a single-token launch", () => {
    for (const target of result.targets) {
      const mcp = target.contract.mcpDeclaration;
      expect(mcp.transport).toBe("stdio");
      expect(mcp.serverId).toBe("sample-fixture-server");
      expect(mcp.command).toBe("node");
      // single token: no whitespace.
      expect(/\s/.test(mcp.command)).toBe(false);
    }
  });

  test("the portable MCP .mcp.json declares the fixture server as stdio", () => {
    const portable = result.targets.find((t) => t.id === "portable")!;
    const declared = JSON.parse(
      readFileSync(join(portable.root, ".mcp.json"), "utf8"),
    );
    const server = declared.mcpServers["sample-fixture-server"];
    expect(server.type).toBe("stdio");
    expect(server.command).toBe("node");
    expect(server.args).toEqual(["server.mjs"]);
  });

  test("the Claude Code manifest keeps the sentinel in a supported field and registers one PreToolUse command", () => {
    const portable = result.targets.find((t) => t.id === "portable")!;
    const manifest = JSON.parse(
      readFileSync(join(portable.root, ".claude-plugin", "plugin.json"), "utf8"),
    );
    // The sentinel rides in the supported `metadata` object, not an unrecognized
    // top-level key.
    expect(manifest.loaderToken).toBeUndefined();
    expect(manifest.metadata.afwLoaderToken).toBe(loaderToken("portable", "afw", "0.0.1"));
    // No skill objects: the entrypoints auto-discover from the standard dir.
    expect(manifest.skills).toBeUndefined();
    expect(existsSync(join(portable.root, "skills", "sample-probe", "SKILL.md"))).toBe(true);
    // One PreToolUse command invoking node on the generated adapter, with the
    // plugin root quoted so a spaced install path stays one shell word.
    const hooksConfig = JSON.parse(readFileSync(join(portable.root, manifest.hooks.replace(/^\.\//, "")), "utf8"));
    const pre = hooksConfig.hooks.PreToolUse;
    expect(Array.isArray(pre)).toBe(true);
    const command = pre[0].hooks[0];
    expect(command.type).toBe("command");
    expect(command.command).toContain("node ");
    expect(command.command).toContain('"${CLAUDE_PLUGIN_ROOT}/hooks/deny-outside-worktree.mjs"');
  });

  test("the selected manifest carries the distinguishable non-secret token", () => {
    for (const target of result.targets) {
      const token = target.contract.selectedManifest.token;
      expect(token).toBe(loaderToken(target.id, "afw", "0.0.1"));
      const manifestText = readFileSync(
        join(target.root, target.contract.selectedManifest.path),
        "utf8",
      );
      expect(manifestText).toContain(token);
    }
    // The two targets carry distinguishable tokens.
    const tokens = result.targets.map((t) => t.contract.selectedManifest.token);
    expect(new Set(tokens).size).toBe(tokens.length);
  });

  test("each target has exactly one generated hook, built on one shared implementation", () => {
    const portable = result.targets.find((t) => t.id === "portable")!;
    const hooksDir = join(portable.root, "hooks");
    const hookFiles = readdirSync(hooksDir).filter((f) => f.endsWith(".mjs"));
    expect(hookFiles).toEqual(["deny-outside-worktree.mjs"]);

    // The shared implementation is preserved verbatim and carries the denial
    // marker; the per-target module names differ only by extension.
    const sharedMjs = readFileSync(join(portable.root, PORTABLE_HOOK_MODULE), "utf8");
    const opencode = result.targets.find((t) => t.id === "opencode")!;
    const sharedTs = readFileSync(join(opencode.root, OPENCODE_HOOK_MODULE), "utf8");
    for (const shared of [sharedMjs, sharedTs]) {
      expect(shared).toContain("afwEvaluateHook");
      expect(shared).toContain("afw-hook-denied");
      expect(shared).toContain("export");
    }
    expect(sharedMjs).toBe(sharedTs);

    // Each adapter imports and calls the one shared export rather than inlining it.
    for (const target of result.targets) {
      const adapter = readFileSync(join(target.root, target.contract.hook.path), "utf8");
      expect(adapter).toContain("afwEvaluateHook");
      expect(adapter).toMatch(/import\s*\{[^}]*afwEvaluateHook[^}]*\}\s*from/);
      expect(adapter).not.toContain("afw-hook-denied");
    }
  });

  // Plain: 105 / 106 / 105 ms on Windows, 60 ms on WSL2; spawns processes.
  test("the portable hook adapter denies an out-of-worktree write and allows an in-worktree one", () => {
    const portable = result.targets.find((t) => t.id === "portable")!;
    const adapter = join(portable.root, portable.contract.hook.path);

    const run = (event: unknown): any =>
      JSON.parse(
        execFileSync("node", [adapter], { input: JSON.stringify(event), encoding: "utf8" }),
      );

    const deny = run({ path: "/elsewhere/secret.txt", worktree: "/work/tree" });
    expect(deny.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(deny.hookSpecificOutput.permissionDecision).toBe("deny");
    // The denial marker appears exactly once in the emitted decision.
    const markerCount = (JSON.stringify(deny).match(/afw-hook-denied/g) ?? []).length;
    expect(markerCount).toBe(1);

    const allow = run({ path: "/work/tree/src/a.txt", worktree: "/work/tree" });
    expect(allow.hookSpecificOutput.permissionDecision).toBe("allow");
    expect(JSON.stringify(allow)).not.toContain("afw-hook-denied");
  }, BUDGET_30_S);

  test("the opencode plugin export registers the stdio server and pre-execution hook, and denies", async () => {
    const opencode = result.targets.find((t) => t.id === "opencode")!;
    const indexUrl = pathToFileURL(join(opencode.root, opencode.contract.selectedManifest.path)).href;
    const mod = await import(indexUrl);

    // The default export is the plugin definition the pinned host loads.
    expect(mod.default.id).toBe("afw");
    expect(typeof mod.default.setup).toBe("function");
    expect(mod.registration.loaderToken).toBe(loaderToken("opencode", "afw", "0.0.1"));

    // Drive the setup against a stand-in of the host's setup context.
    const mcpCalls: Array<[string, any]> = [];
    const hookCalls: Array<[string, (event: unknown) => unknown]> = [];
    const editor = {
      set: (name: string, config: any) => mcpCalls.push([name, config]),
      get: () => undefined,
      list: () => [],
      update: () => {},
      remove: () => {},
    };
    const stored = new Map<string, unknown>();
    const ctx = {
      mcp: { transform: async (cb: (e: typeof editor) => void) => cb(editor), reload: async () => {} },
      storage: {
        set: async (k: string, v: unknown) => { stored.set(k, v); },
        get: async (k: string) => stored.get(k),
        remove: async (k: string) => { stored.delete(k); },
        scan: async () => ({ entries: [] }),
      },
      tool: { hook: async (name: string, cb: (event: unknown) => unknown) => hookCalls.push([name, cb]) },
      location: { directory: "/work/tree" },
    };
    const cleanup = await mod.default.setup(ctx);

    expect(mcpCalls).toContainEqual([
      "sample-fixture-server",
      { type: "local", command: ["node", "server.mjs"], environment: {}, cwd: "." },
    ]);
    // The sentinel token is published through the host's plugin storage (a
    // supported host-visible operation), and setup returns a cleanup function.
    expect(stored.get("afwLoaderToken")).toBe(loaderToken("opencode", "afw", "0.0.1"));
    expect(typeof cleanup).toBe("function");
    await (cleanup as () => Promise<void>)();
    expect(stored.has("afwLoaderToken")).toBe(false);
    const registered = hookCalls.find(([name]) => name === "execute.before");
    expect(registered).toBeDefined();
    const hook = registered![1];
    // A prohibited out-of-worktree write throws so the host stops the tool call.
    expect(() => hook({ path: "/elsewhere/x", worktree: "/work/tree" })).toThrow(/afw-hook-denied/);
    // An in-worktree write is allowed.
    expect(() => hook({ path: "/work/tree/x", worktree: "/work/tree" })).not.toThrow();
  });

  // Plain: 308 / 333 / 331 ms on Windows, 180 ms on WSL2; spawns processes.
  test("the declared MCP launch command resolves and starts in each target root", () => {
    for (const target of result.targets) {
      const decl = target.contract.mcpDeclaration;
      expect(existsSync(join(target.root, "server.mjs"))).toBe(true);
      const stdout = execFileSync(decl.command, [...decl.args], {
        cwd: target.root,
        input: "",
        encoding: "utf8",
        timeout: 10000,
      });
      const firstLine = stdout.split("\n")[0]!;
      const announced = JSON.parse(firstLine);
      expect(announced.server).toBe("sample-fixture-server");
      expect(announced.status).toBe("ready");
    }
  }, BUDGET_30_S);

  test("the declared playbook variant is copied into both targets", () => {
    for (const target of result.targets) {
      expect(
        existsSync(join(target.root, "packs", "sample", "line-count", "variants", "windows-note.md")),
      ).toBe(true);
    }
  });

  test("the catalog emitted into each target validates and matches the build catalog", () => {
    for (const target of result.targets) {
      const onDisk = JSON.parse(readFileSync(join(target.root, target.contract.catalog), "utf8"));
      expect(validate("catalog", onDisk).ok).toBe(true);
      expect(onDisk).toEqual(result.catalog);
    }
  });

  test("generated content contains no machine-specific absolute path", () => {
    // Build the drive-root example at test time so no drive-letter literal is
    // committed, and recognize drive-root syntax generically.
    const driveRootSample = String.fromCharCode(67) + ":" + String.fromCharCode(92); // a drive root
    const driveRoot = /(^|[^A-Za-z0-9])[A-Za-z]:[\\/]/;
    const posixHome = /(^|[^A-Za-z0-9])\/(?:home|Users)\/[^/\s"]+/;
    // The detector recognizes a generated drive root.
    expect(driveRoot.test(driveRootSample)).toBe(true);

    const dynamicNeedles = [temp.dir, FIXTURE_PLUGIN_DIR];
    for (const target of result.targets) {
      for (const f of target.files) {
        const text = readFileSync(join(target.root, f.path), "utf8");
        expect(driveRoot.test(text)).toBe(false);
        expect(posixHome.test(text)).toBe(false);
        for (const needle of dynamicNeedles) {
          expect(text.includes(needle)).toBe(false);
        }
      }
    }
  });
});

describe("the emitter registry accepts a new emitter without a framework change", () => {
  test("a custom emitter registers and runs alongside the defaults", () => {
    const extra: Emitter = {
      id: "demo-target",
      emit(ctx) {
        return {
          files: [{ path: "hello.txt", contents: `plugin ${ctx.src.manifest.id}\n` }],
          contract: {
            selectedManifest: { path: "hello.txt", token: "demo" },
            mcpDeclaration: {
              path: "hello.txt",
              transport: "stdio",
              serverId: ctx.src.mcp.servers[0]!.id,
              command: ctx.src.mcp.servers[0]!.command,
              args: [...ctx.src.mcp.servers[0]!.args],
            },
            hook: { path: "hello.txt", event: ctx.src.hook.event, handler: ctx.src.hook.handler },
            catalog: "catalog.json",
          },
        };
      },
    };
    const registry = new EmitterRegistry()
      .register(portableEmitter)
      .register(opencodeEmitter)
      .register(extra);
    expect(registry.ids()).toEqual(["demo-target", "opencode", "portable"]);

    const { dir, dispose } = makeTempDir("custom-emitter-");
    try {
      const result = generate({
        sourceDir: FIXTURE_PLUGIN_DIR,
        outDir: dir,
        registry,
        only: ["demo-target"],
      });
      expect(result.targets).toHaveLength(1);
      expect(result.targets[0]!.id).toBe("demo-target");
      expect(readFileSync(join(result.targets[0]!.root, "hello.txt"), "utf8")).toBe("plugin afw\n");
    } finally {
      dispose();
    }
  });

  test("duplicate emitter ids are rejected", () => {
    const registry = defaultRegistry();
    expect(() => registry.register(portableEmitter)).toThrow(/already registered/);
  });

  test("an emitter output path that escapes its target root is rejected", () => {
    const escaping: Emitter = {
      id: "escape-target",
      emit(ctx) {
        return {
          files: [{ path: "../escape.txt", contents: "x\n" }],
          contract: {
            selectedManifest: { path: "../escape.txt", token: "escape" },
            mcpDeclaration: {
              path: "../escape.txt",
              transport: "stdio",
              serverId: ctx.src.mcp.servers[0]!.id,
              command: ctx.src.mcp.servers[0]!.command,
              args: [...ctx.src.mcp.servers[0]!.args],
            },
            hook: { path: "../escape.txt", event: ctx.src.hook.event, handler: ctx.src.hook.handler },
            catalog: "catalog.json",
          },
        };
      },
    };
    const registry = new EmitterRegistry().register(escaping);
    const { dir, dispose } = makeTempDir("escape-path-");
    try {
      expect(() =>
        generate({ sourceDir: FIXTURE_PLUGIN_DIR, outDir: dir, registry, only: ["escape-target"] }),
      ).toThrow(/outside its target root/);
    } finally {
      dispose();
    }
  });

  test("an emitter id that is not a single path component is rejected", () => {
    const bad: Emitter = {
      id: "../evil",
      emit() {
        return {
          files: [{ path: "x.txt", contents: "x\n" }],
          contract: {
            selectedManifest: { path: "x.txt", token: "x" },
            mcpDeclaration: { path: "x.txt", transport: "stdio", serverId: "s", command: "node", args: [] },
            hook: { path: "x.txt", event: "pre-tool", handler: "h" },
            catalog: "catalog.json",
          },
        };
      },
    };
    const registry = new EmitterRegistry().register(bad);
    const { dir, dispose } = makeTempDir("escape-id-");
    try {
      expect(() =>
        generate({ sourceDir: FIXTURE_PLUGIN_DIR, outDir: dir, registry, only: ["../evil"] }),
      ).toThrow(/single path component/);
    } finally {
      dispose();
    }
  });
});
