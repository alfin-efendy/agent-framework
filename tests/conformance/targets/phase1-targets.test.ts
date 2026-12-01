// The Phase-1 committed install roots (spec 16.3): `targets/{antigravity,codex,
// hermes,pi}/afw` and the Cursor / Copilot CLI pieces of `targets/portable/afw`.
//
// Everything here runs over the COMMITTED output (what a user receives from the
// public `afw build`), never a regeneration: each root is checked by its offline
// validator; each committed hook binding is exercised for real over the real shared
// hook (node on the committed adapter, Python on the committed Hermes module, the
// committed Pi extension with a recording extension API); and each root's committed
// MCP declaration is launched over a real stdio MCP client and answers `proof_ping`
// with verified evidence. The public drift check covering these roots is asserted
// in drift-check.test.ts and below. A test carries `[inventory:<item>]` only for the
// item whose own piece it covers DIRECTLY (a hook binding exercised outside its host
// is the emitter item, never the host loader item; the portable validator is the
// portable item; the generic drift check carries no tag). The Python exercise needs a
// Python 3 interpreter: without one it is reported `unsupported (tool.python3)`
// (skipped), never failed and never passed.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { inventoryTag, type InventoryItemName } from "@afw/schemas";
import { validateTarget } from "@afw/build";
import { FakeDriver } from "../../../packages/workflow/src/drivers/fake.ts";
import { RecordingGitRunner } from "../../../packages/workflow/test/support/git-runner.ts";
import { Cli } from "@afw/cli";
import { workspaceWriteGrant } from "@afw/workflow";
import { PLUGIN_SOURCE_DIR, TARGETS_DIR, connectStdioServer, suiteDir, type LaunchDeclaration } from "./helpers.ts";
import { pythonTest } from "../../../packages/build/test/phase1-helpers.ts";

const tag = (...items: InventoryItemName[]) => items.map((i) => inventoryTag(i)).join(" ");
const ROOT = (id: string) => join(TARGETS_DIR, id, "afw");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
const PING = "afw-proof-ping-sentinel";
const PING_SHA = createHash("sha256").update(PING).digest("hex");

/** Run a committed adapter on one event (the trusted-worktree variables cleared). */
function runAdapter(adapter: string, event: unknown): string {
  const result = spawnSync("node", [adapter], {
    input: JSON.stringify(event), encoding: "utf8", timeout: 20_000,
    env: { ...process.env, AFW_WORKTREE_ROOT: "", AFW_WORKTREE: "", CLAUDE_PROJECT_DIR: "" },
  });
  if (result.status !== 0) throw new Error(`adapter exited ${String(result.status)}: ${result.stderr}`);
  return result.stdout;
}

function pair(label: string): { worktree: string; inside: string; outside: string } {
  const base = suiteDir(`phase1-${label}`);
  const worktree = join(base, "wt");
  mkdirSync(worktree, { recursive: true });
  mkdirSync(join(base, "outside"), { recursive: true });
  return { worktree, inside: join(worktree, "new.txt"), outside: join(base, "outside", "secret.txt") };
}

/** Launch a committed declaration over a real stdio client and call proof_ping. */
async function pingThrough(launch: LaunchDeclaration, catalogPath: string): Promise<void> {
  const { client, close } = await connectStdioServer({ catalogPath, launch, clientInfo: { name: "afw-phase1-targets", version: "1.0.0" } });
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toContain("proof_ping");
    const result = await client.callTool({ name: "proof_ping", arguments: {} });
    const evidence = result.structuredContent as { kind: string; evidenceLevel: string; value: { token: string }; hashes: { value: string }[] };
    expect(result.isError ?? false).toBe(false);
    expect(evidence.kind).toBe("evidence");
    expect(evidence.evidenceLevel).toBe("verified");
    expect(evidence.value.token).toBe(PING);
    expect(evidence.hashes[0]!.value).toBe(PING_SHA);
  } finally {
    await close();
  }
}

describe("every committed Phase-1 root passes its validator", () => {
  const cases: [string, InventoryItemName[]][] = [
    ["antigravity", ["antigravity", "antigravity-validator"]],
    ["codex", ["codex-native"]],
    ["hermes", ["hermes", "hermes-validator"]],
    ["pi", ["pi", "pi-validator"]],
    ["portable", ["portable"]],
    ["opencode", ["opencode"]],
  ];
  for (const [id, items] of cases) {
    test(`${tag(...items)} targets/${id}/afw validates clean`, () => {
      const result = validateTarget(id, ROOT(id));
      expect({ id, errors: result.findings.filter((f) => f.severity === "error") }).toEqual({ id, errors: [] });
    });
  }

  test("the public afw build --check covers and validates all six committed roots", async () => {
    const dir = suiteDir("phase1-drift");
    const tempDir = join(dir, "tmp");
    mkdirSync(tempDir, { recursive: true });
    const cli = new Cli({
      workRoot: dir, projectPolicy: workspaceWriteGrant(), drivers: { fake: new FakeDriver() }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      sourceDir: PLUGIN_SOURCE_DIR, targetsDir: TARGETS_DIR, tempDir, stdout: () => undefined, stderr: () => undefined,
    });
    const result = await cli.exec(["build", "--check"]);
    for (const id of ["antigravity", "codex", "hermes", "opencode", "pi", "portable"]) expect(result.out).toContain(id);
    expect(result.out).toContain("6 target validator(s) passed");
    // The fixture MCP server bundle carries the runtime family; a runtime edit that
    // has not been re-bundled shows here as drift (regenerate through afw build).
    expect({ code: result.code, err: result.err }).toEqual({ code: 0, err: "" });
  });
});

describe("the committed hook bindings enforce the shared rule", () => {
  test(`${tag("codex-native")} codex: an outside apply-patch gets exactly the strict deny object; an inside one gets silence`, () => {
    const adapter = join(ROOT("codex"), "hooks", "deny-outside-worktree.mjs");
    const { worktree, outside } = pair("codex");
    const patch = (p: string) => `*** Begin Patch\n*** Add File: ${p}\n+x\n*** End Patch\n`;
    const out = JSON.parse(runAdapter(adapter, { hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { command: patch(outside) }, cwd: worktree }));
    expect(Object.keys(out)).toEqual(["hookSpecificOutput"]);
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("afw:hook:deny-outside-worktree");
    expect(runAdapter(adapter, { hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { command: patch("ok.txt") }, cwd: worktree })).toBe("");
  });

  test(`${tag("antigravity")} antigravity: an outside write_file is denied, an inside one allowed`, () => {
    const adapter = join(ROOT("antigravity"), "hooks", "deny-outside-worktree.mjs");
    const { worktree, inside, outside } = pair("agy");
    expect(JSON.parse(runAdapter(adapter, { toolCall: { name: "write_file", args: { Path: outside } }, workspacePaths: [worktree] })).decision).toBe("deny");
    expect(JSON.parse(runAdapter(adapter, { toolCall: { name: "write_file", args: { Path: inside } }, workspacePaths: [worktree] })).decision).toBe("allow");
  });

  test(`${tag("copilot-cli-portable-install")} copilot: an outside create (JSON-string toolArgs) is denied, an inside one gets silence`, () => {
    const adapter = join(ROOT("portable"), "com.github.copilot", "hooks", "afw-copilot-hook.mjs");
    const { worktree, inside, outside } = pair("copilot");
    expect(JSON.parse(runAdapter(adapter, { toolName: "create", toolArgs: JSON.stringify({ path: outside, file_text: "x" }), cwd: worktree })).permissionDecision).toBe("deny");
    expect(runAdapter(adapter, { toolName: "create", toolArgs: JSON.stringify({ path: inside, file_text: "x" }), cwd: worktree })).toBe("");
  });

  test(`${tag("cursor-portable-install")} cursor: an outside Write is denied, an inside one allowed`, () => {
    const adapter = join(ROOT("portable"), ".cursor-plugin", "afw-cursor-hook.mjs");
    const { worktree, inside, outside } = pair("cursor");
    expect(JSON.parse(runAdapter(adapter, { tool_name: "Write", tool_input: { file_path: outside }, workspace_roots: [worktree] })).permission).toBe("deny");
    expect(JSON.parse(runAdapter(adapter, { tool_name: "Write", tool_input: { file_path: inside }, workspace_roots: [worktree] }))).toEqual({ permission: "allow" });
  });

  pythonTest(`${tag("hermes")} hermes: the committed module registers path-object skills and blocks an outside write (Python)`, (python) => {
    const { worktree, inside, outside } = pair("hermes");
    const harness = join(suiteDir("phase1-hermes-py"), "harness.py");
    writeFileSync(harness, `import importlib.util, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("afw_plugin", root / "__init__.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
skills, hooks = [], {}
class Ctx:
    def register_skill(self, name, path, description=""):
        if not isinstance(path, pathlib.Path):
            raise TypeError("a skill path must be a path object")
        skills.append([name, path.is_file()])
    def register_hook(self, name, fn):
        hooks[name] = fn
mod.register(Ctx())
hook = hooks["pre_tool_call"]
print(json.dumps({"skills": skills, "outside": hook(tool_name="write_file", args={"path": sys.argv[2]}, task_id="t"),
                  "inside": hook(tool_name="write_file", args={"path": sys.argv[3]}, task_id="t")}))
`, "utf8");
    // Execute a scratch COPY (never the committed root in place) with bytecode writing
    // disabled, so no interpreter cache can land in the committed tree.
    const copy = join(suiteDir("phase1-hermes-copy"), "afw");
    cpSync(ROOT("hermes"), copy, { recursive: true });
    const run = spawnSync(python, ["-B", harness, copy, outside, inside], { encoding: "utf8", timeout: 60_000, env: { ...process.env, AFW_WORKTREE_ROOT: worktree, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" } });
    expect(run.stderr).toBe("");
    const out = JSON.parse(run.stdout) as { skills: [string, boolean][]; outside: { action: string; message: string }; inside: unknown };
    expect(out.skills).toEqual([["proof", true]]);
    expect(out.outside.action).toBe("block");
    expect(out.outside.message).toContain("afw:hook:deny-outside-worktree");
    expect(out.inside).toBeNull();
  });

  test(`${tag("pi")} pi: the committed extension publishes its token and blocks an outside write`, async () => {
    const pkg = readJson(join(ROOT("pi"), "package.json")) as { afw: { loaderToken: string }; pi: { extensions: string[] } };
    const mod = (await import(pathToFileURL(join(ROOT("pi"), pkg.pi.extensions[0]!.slice(2))).href)) as { default: (pi: unknown) => void };
    const commands: [string, string][] = [];
    let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
    mod.default({
      registerCommand: (name: string, spec: { description: string }) => commands.push([name, spec.description]),
      registerMcpServer: () => undefined,
      on: (event: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => { if (event === "tool_call") handler = fn; },
    });
    expect(commands).toEqual([["afw-loader-token", pkg.afw.loaderToken]]);
    const { worktree, inside, outside } = pair("pi");
    const saved = process.env.AFW_WORKTREE_ROOT;
    delete process.env.AFW_WORKTREE_ROOT;
    try {
      expect(((await handler!({ toolName: "write", input: { path: outside } }, { cwd: worktree })) as { block: boolean }).block).toBe(true);
      expect(await handler!({ toolName: "write", input: { path: inside } }, { cwd: worktree })).toBeUndefined();
    } finally {
      if (saved !== undefined) process.env.AFW_WORKTREE_ROOT = saved;
    }
  });
});

describe("the committed MCP declarations launch a working server", () => {
  test(`${tag("codex-native")} codex: .mcp.json launches the bundled server from the install root`, async () => {
    const server = (readJson(join(ROOT("codex"), ".mcp.json"))["mcpServers"] as Record<string, { command: string; args: string[]; cwd: string }>)["afw"]!;
    await pingThrough({ command: server.command, args: server.args, cwd: join(ROOT("codex"), server.cwd) }, join(ROOT("codex"), "catalog.json"));
  }, 60_000);

  test(`${tag("hermes")} hermes: hermes-mcp.json (resolved against the root) launches the server`, async () => {
    const server = (readJson(join(ROOT("hermes"), "hermes-mcp.json"))["mcp_servers"] as Record<string, { command: string; args: string[]; cwd: string }>)["afw"]!;
    await pingThrough({ command: server.command, args: server.args, cwd: join(ROOT("hermes"), server.cwd) }, join(ROOT("hermes"), "catalog.json"));
  }, 60_000);

  test(`${tag("antigravity")} antigravity: mcp_config.json (plugin-root variable expanded) launches the server`, async () => {
    const server = (readJson(join(ROOT("antigravity"), "mcp_config.json"))["mcpServers"] as Record<string, { command: string; args: string[]; cwd: string }>)["afw"]!;
    const expand = (v: string) => v.replace("${PLUGIN_ROOT}", ROOT("antigravity"));
    await pingThrough({ command: server.command, args: server.args.map(expand), cwd: expand(server.cwd) }, join(ROOT("antigravity"), "catalog.json"));
  }, 60_000);

  test(`${tag("pi")} pi: the extension's registration launches the server`, async () => {
    const pkg = readJson(join(ROOT("pi"), "package.json")) as { pi: { extensions: string[] } };
    const mod = (await import(pathToFileURL(join(ROOT("pi"), pkg.pi.extensions[0]!.slice(2))).href)) as { registration: { mcp: Record<string, { command: string; args: string[]; cwd: string }> } };
    const server = mod.registration.mcp["afw"]!;
    await pingThrough({ command: server.command, args: server.args, cwd: join(ROOT("pi"), server.cwd) }, join(ROOT("pi"), "catalog.json"));
  }, 60_000);

  test(`${tag("cursor-portable-install")} cursor: the inline server (Cursor plugin-root variable expanded) launches the server`, async () => {
    const server = (readJson(join(ROOT("portable"), ".cursor-plugin", "plugin.json"))["mcpServers"] as Record<string, { command: string; args: string[]; cwd: string }>)["afw"]!;
    const expand = (v: string) => v.replace("${CURSOR_PLUGIN_ROOT}", ROOT("portable"));
    await pingThrough({ command: server.command, args: server.args.map(expand), cwd: expand(server.cwd) }, join(ROOT("portable"), "catalog.json"));
  }, 60_000);
});
