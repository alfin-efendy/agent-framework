// The Phase-1 emitters (spec 16.3): the native Hermes, Antigravity, Pi and Codex
// roots and the Cursor / Copilot CLI pieces of the portable root. Each emitter is
// generated from the fixture plugin into a work-root temp dir, checked by its
// offline validator, rejected by that validator on negative fixtures (mutated
// copies made at test time), and its generated hook binding is exercised for real
// (node on the generated adapter, Python on the Hermes module, the Pi extension
// with a recording extension API). A test carries `[inventory:<item>]` only for the
// item whose own piece it covers DIRECTLY: a hook binding exercised outside its host
// is the emitter item, never the host loader item; a portable-validator check is the
// portable item. The Python exercise needs a Python 3 interpreter: without one it is
// reported `unsupported (tool.python3)` (skipped), never failed and never passed.

import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { parse, stringify } from "yaml";
import {
  COPILOT_HOOK_ADAPTER,
  COPILOT_HOOKS_CONFIG,
  CURSOR_HOOK_ADAPTER,
  CURSOR_HOOKS_CONFIG,
  CURSOR_MANIFEST,
  PI_TOKEN_COMMAND,
  TARGET_VALIDATORS,
  generate,
  loaderToken,
  validateTarget,
} from "../src/index.ts";
import { FIXTURE_PLUGIN_DIR, makeTempDir } from "./helpers.ts";
import {
  ADAPTER_CHILD_MS, PYTHON3_PREREQUISITE, PYTHON_PROBE_MS, childFailure, fakeEnv, python3Prerequisite, pythonTest, runAdapter, tag,
} from "./phase1-helpers.ts";

// The default-budget sweep: a test or hook whose slowest plain duration (three runs on Windows, one on WSL2)
// was 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit
// budget of at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

// Budgets of the tests that spawn a process. Each is at least three times the slowest
// duration measured under load (several runs alone, several beside a second full
// `bun test packages`, and a heavier pass beside it plus 16 CPU-bound processes) AND
// above the own timeout of every child the test spawns, so a slow child fails as a
// timeout of that child and never as output cut short by the runner.
//
// The Hermes Python exercise: Windows 581 / 520 / 642 ms alone, 546 / 559 / 859 ms under
// load, 1 179 / 955 / 1 100 ms heavy; WSL2 ext4 152 / 143 / 154, 164 / 166 / 160 and
// 647 / 511 / 496 ms. The integrated review saw it cut off at the 5 000 ms default on a
// host loaded by four reviews (546 ms on a quiet run).
const PYTHON_CHILD_MS = 20_000;
const PYTHON_TEST_MS = 30_000;
// The adapter exercises (two or three adapter runs each): Windows 221 / 220 / 190,
// 221 / 184 / 184, 170 / 117 / 123 and 192 / 120 / 124 ms alone; 200 / 217 / 290,
// 195 / 212 / 196, 115 / 157 / 145 and 122 / 150 / 133 ms under load; 474 / 376 / 482,
// 450 / 455 / 481, 320 / 320 / 488 and 329 / 257 / 421 ms heavy. WSL2 ext4: 88 / 88 / 95,
// 90 / 86 / 88, 61 / 59 / 58 and 60 / 58 / 62 ms alone; 90 / 101 / 126, 101 / 109 / 114,
// 67 / 66 / 73 and 64 / 68 / 77 ms under load; 310 / 311 / 287, 320 / 288 / 301,
// 286 / 244 / 165 and 216 / 268 / 197 ms heavy. Above three adapter runs at their own
// timeout (`ADAPTER_CHILD_MS`).
const ADAPTER_TEST_MS = 3 * ADAPTER_CHILD_MS + 10_000;
// The missing-interpreter probe: 1 ms in every run on both hosts (no interpreter starts),
// but each of its two `--version` probes may wait its own `PYTHON_PROBE_MS`.
const NO_PYTHON_TEST_MS = 2 * PYTHON_PROBE_MS + 5_000;

const temp = makeTempDir("phase1-emitters-");
// Hook budget: it removes the file's scratch tree; the file's setup and hooks together took at most 531 ms plain on Windows and 224 ms on WSL2.
afterAll(() => temp.dispose(), BUDGET_30_S);
const generated = generate({ sourceDir: FIXTURE_PLUGIN_DIR, outDir: join(temp.dir, "out") });
const rootOf = (id: string) => generated.targets.find((t) => t.id === id)!.root;
// The fixture plugin's hook is a minimal stand-in, so the generated hook bindings
// are exercised over a generation of the REAL plugin source (its shared hook).
const REAL_PLUGIN_DIR = join(import.meta.dir, "..", "..", "..", "plugins", "afw");
const real = generate({ sourceDir: REAL_PLUGIN_DIR, outDir: join(temp.dir, "real") });
const realRootOf = (id: string) => real.targets.find((t) => t.id === id)!.root;
const realContract = (id: string) => real.targets.find((t) => t.id === id)!.contract;

/** A mutated copy of a generated root (the negative fixture), made at test time. */
let mutation = 0;
function mutated(id: string, edit: (root: string) => void): string {
  const copy = join(temp.dir, "negative", `${id}-${mutation++}`);
  cpSync(rootOf(id), copy, { recursive: true });
  edit(copy);
  return copy;
}
const editJson = (file: string, change: (v: Record<string, unknown>) => void) => {
  const value = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  change(value);
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
};
const errorsOf = (id: string, root: string) => validateTarget(id, root).findings.filter((f) => f.severity === "error").map((f) => f.message).join("\n");

/** A worktree / outside pair under the temp dir for adapter exercises. */
function worktreePair(label: string): { worktree: string; inside: string; outside: string } {
  const base = join(temp.dir, "wt", label);
  const worktree = join(base, "wt");
  mkdirSync(worktree, { recursive: true });
  mkdirSync(join(base, "outside"), { recursive: true });
  return { worktree, inside: join(worktree, "new.txt"), outside: join(base, "outside", "secret.txt") };
}

describe("every shipped target is checked by its validator", () => {
  test(`${tag("portable", "opencode", "hermes-validator", "antigravity-validator", "pi-validator", "codex-native")} the generated roots validate clean`, () => {
    expect(Object.keys(TARGET_VALIDATORS).sort()).toEqual(generated.targets.map((t) => t.id).sort());
    for (const target of generated.targets) {
      const result = validateTarget(target.id, target.root);
      expect({ target: target.id, errors: result.findings.filter((f) => f.severity === "error") }).toEqual({ target: target.id, errors: [] });
    }
  });

  test(`${tag("portable")} the per-target tokens are distinct`, () => {
    const tokens = generated.targets.map((t) => t.contract.selectedManifest.token);
    expect(new Set(tokens).size).toBe(tokens.length);
  });
});

describe("the Hermes native root", () => {
  test(`${tag("hermes")} carries plugin.yaml, the module, the MCP declaration and the adapter`, () => {
    const root = rootOf("hermes");
    const manifest = parse(readFileSync(join(root, "plugin.yaml"), "utf8")) as Record<string, unknown>;
    expect(manifest["manifest_version"]).toBe(2);
    expect(manifest["provides_hooks"]).toEqual(["pre_tool_call"]);
    expect(manifest["tags"]).toEqual([loaderToken("hermes", "afw", "0.0.1")]);
    const mcp = JSON.parse(readFileSync(join(root, "hermes-mcp.json"), "utf8")) as { mcp_servers: Record<string, { args: string[]; cwd: string; env: Record<string, string> }> };
    const server = mcp.mcp_servers["sample-fixture-server"]!;
    expect(server.cwd).toBe(".");
    expect(server.env["AFW_WORK_ROOT"]).toBe("${env:AFW_WORK_ROOT}");
    expect(existsSync(join(root, "__init__.py"))).toBe(true);
  });

  // Plain: 463 / 484 / 497 ms on Windows, 150 ms on WSL2; spawns processes.
  pythonTest(`${tag("hermes")} the module registers path-object skills and a hook that blocks an outside write (Python)`, (python) => {
    const root = realRootOf("hermes");
    const { worktree, inside, outside } = worktreePair("hermes");
    const harness = join(temp.dir, "hermes-harness.py");
    writeFileSync(harness, `import importlib.util, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("afw_plugin", root / "__init__.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
class Ctx:
    def __init__(self):
        self.skills = []
        self.hooks = {}
    def register_skill(self, name, path, description=""):
        if not isinstance(path, pathlib.Path):
            raise TypeError("a skill path must be a path object")
        self.skills.append({"name": name, "exists": path.is_file(), "described": bool(description)})
    def register_hook(self, name, fn):
        self.hooks[name] = fn
ctx = Ctx()
mod.register(ctx)
hook = ctx.hooks["pre_tool_call"]
print(json.dumps({
    "token": mod.LOADER_TOKEN,
    "skills": ctx.skills,
    "hooks": sorted(ctx.hooks),
    "outside": hook(tool_name="write_file", args={"path": sys.argv[2], "content": "x"}, task_id="t1"),
    "inside": hook(tool_name="write_file", args={"path": sys.argv[3], "content": "x"}, task_id="t1"),
    "patch": hook(tool_name="patch", args={"patch": "*** Begin Patch\\n*** Update File: " + sys.argv[2] + "\\n*** End Patch\\n"}, task_id="t1"),
    "read": hook(tool_name="read_file", args={"path": sys.argv[2]}, task_id="t1"),
}))
`, "utf8");
    const run = spawnSync(python, ["-B", harness, root, outside, inside], {
      encoding: "utf8", timeout: PYTHON_CHILD_MS, env: { ...process.env, AFW_WORKTREE_ROOT: worktree, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
    });
    // A slow or failed interpreter is reported as such, never parsed as truncated output.
    const failure = childFailure("the Python harness", run, PYTHON_CHILD_MS);
    if (failure) throw new Error(failure);
    expect(run.stderr).toBe("");
    const out = JSON.parse(run.stdout) as Record<string, unknown>;
    expect(out["token"]).toBe(realContract("hermes").selectedManifest.token);
    expect(out["skills"]).toEqual([{ name: "proof", exists: true, described: true }]);
    expect(out["hooks"]).toEqual(["pre_tool_call"]);
    expect((out["outside"] as { action: string; message: string }).action).toBe("block");
    expect((out["outside"] as { message: string }).message).toContain("outside the active worktree");
    expect((out["patch"] as { action: string }).action).toBe("block");
    expect(out["inside"]).toBeNull();
    expect(out["read"]).toBeNull();
  }, PYTHON_TEST_MS);

  // Plain: 1 / 1 / 1 ms on Windows, 1 ms on WSL2; spawns processes.
  test("without a Python 3 interpreter the Python exercise reports the named prerequisite tool.python3 (unsupported), never a failure or a pass", () => {
    const none = join(temp.dir, "no-python");
    mkdirSync(none, { recursive: true });
    expect(python3Prerequisite(fakeEnv(none))).toEqual({ status: "unsupported", prerequisite: PYTHON3_PREREQUISITE });
    expect(PYTHON3_PREREQUISITE).toBe("tool.python3");
  }, NO_PYTHON_TEST_MS);

  test(`${tag("hermes-validator")} rejects a string skill path, a literal env value, a missing token and an unknown field`, () => {
    const strPath = mutated("hermes", (r) => writeFileSync(join(r, "__init__.py"), readFileSync(join(r, "__init__.py"), "utf8")
      .replace("PLUGIN_ROOT.joinpath(\"skills\", name, \"SKILL.md\")", "str(PLUGIN_ROOT) + \"/skills/\" + name"), "utf8"));
    expect(errorsOf("hermes", strPath)).toContain("path object");
    const literal = mutated("hermes", (r) => editJson(join(r, "hermes-mcp.json"), (v) => {
      ((v["mcp_servers"] as Record<string, Record<string, Record<string, string>>>)["sample-fixture-server"]!["env"]!)["AFW_WORK_ROOT"] = "a-literal-value";
    }));
    expect(errorsOf("hermes", literal)).toContain("forward by reference");
    const noToken = mutated("hermes", (r) => {
      const m = parse(readFileSync(join(r, "plugin.yaml"), "utf8")) as Record<string, unknown>;
      delete m["tags"];
      writeFileSync(join(r, "plugin.yaml"), stringify(m), "utf8");
    });
    expect(errorsOf("hermes", noToken)).toContain("loader token");
    const unknown = mutated("hermes", (r) => {
      const m = parse(readFileSync(join(r, "plugin.yaml"), "utf8")) as Record<string, unknown>;
      m["surprise"] = true;
      writeFileSync(join(r, "plugin.yaml"), stringify(m), "utf8");
    });
    expect(errorsOf("hermes", unknown)).toContain("unknown manifest field");
  });
});

describe("the Antigravity native root", () => {
  test(`${tag("antigravity")} carries the closed manifest, mcp_config.json and a named hook group`, () => {
    const root = rootOf("antigravity");
    const manifest = JSON.parse(readFileSync(join(root, "plugin.json"), "utf8")) as Record<string, unknown>;
    expect(manifest["$schema"]).toBe("https://antigravity.google/schemas/v1/plugin.json");
    const mcp = JSON.parse(readFileSync(join(root, "mcp_config.json"), "utf8")) as { mcpServers: Record<string, { command: string; args: string[]; cwd: string }> };
    const server = mcp.mcpServers["sample-fixture-server"]!;
    expect(server.command).toBe("node");
    expect(server.args).toEqual(["${PLUGIN_ROOT}/server.mjs"]);
    expect(server.cwd).toBe("${PLUGIN_ROOT}");
    const hooks = JSON.parse(readFileSync(join(root, "hooks.json"), "utf8")) as Record<string, { PreToolUse: { hooks: { command: string }[] }[] }>;
    expect(hooks["afw"]!.PreToolUse[0]!.hooks[0]!.command).toBe("node ./hooks/deny-outside-worktree.mjs");
  });

  // Plain: 166 / 168 / 175 ms on Windows, 96 ms on WSL2; spawns processes.
  test(`${tag("antigravity")} the adapter denies an outside write_file (PascalCase args) and allows the rest`, () => {
    const adapter = join(realRootOf("antigravity"), "hooks", "deny-outside-worktree.mjs");
    const { worktree, inside, outside } = worktreePair("agy");
    const deny = JSON.parse(runAdapter(adapter, { toolCall: { name: "write_file", args: { Path: outside, Content: "x" } }, workspacePaths: [worktree] }));
    expect(deny.decision).toBe("deny");
    expect(deny.reason).toContain("outside the active worktree");
    expect(JSON.parse(runAdapter(adapter, { toolCall: { name: "write_file", args: { Path: inside } }, workspacePaths: [worktree] }))).toEqual({ decision: "allow" });
    expect(JSON.parse(runAdapter(adapter, { toolCall: { name: "view_file", args: { Path: outside } }, workspacePaths: [worktree] }))).toEqual({ decision: "allow" });
  }, ADAPTER_TEST_MS);

  test(`${tag("antigravity-validator")} rejects a schema-external field, a variable in command, an absolute hook command and a commands directory`, () => {
    expect(errorsOf("antigravity", mutated("antigravity", (r) => editJson(join(r, "plugin.json"), (v) => { v["hooks"] = "./hooks.json"; })))).toContain("closed v1 schema");
    expect(errorsOf("antigravity", mutated("antigravity", (r) => editJson(join(r, "mcp_config.json"), (v) => {
      ((v["mcpServers"] as Record<string, Record<string, unknown>>)["sample-fixture-server"]!)["command"] = "${PLUGIN_ROOT}/node";
    })))).toContain("not expanded in command");
    expect(errorsOf("antigravity", mutated("antigravity", (r) => editJson(join(r, "hooks.json"), (v) => {
      ((v["afw"] as Record<string, { hooks: { command: string }[] }[]>)["PreToolUse"]![0]!.hooks[0]!).command = "node /abs/hook.mjs";
    })))).toContain("plugin-root-relative");
    expect(errorsOf("antigravity", mutated("antigravity", (r) => { mkdirSync(join(r, "commands")); writeFileSync(join(r, "commands", "x.md"), "x\n"); }))).toContain("must not be shipped");
  });
});

describe("the Pi native root", () => {
  test(`${tag("pi")} the extension publishes the token, registers a rooted stdio server and blocks an outside write`, async () => {
    const root = realRootOf("pi");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { keywords: string[]; pi: { extensions: string[] }; afw: { loaderToken: string } };
    expect(pkg.keywords).toContain("pi-package");
    const mod = (await import(pathToFileURL(join(root, pkg.pi.extensions[0]!.slice(2))).href)) as { default: (pi: unknown) => void };
    const commands: { name: string; description: string }[] = [];
    const servers: { name: string; config: { command: string; args: string[]; cwd: string; exposure: string } }[] = [];
    const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    mod.default({
      registerCommand: (name: string, spec: { description: string }) => commands.push({ name, description: spec.description }),
      registerMcpServer: (name: string, config: { command: string; args: string[]; cwd: string; exposure: string }) => servers.push({ name, config }),
      on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(event, handler),
    });
    expect(commands).toEqual([{ name: PI_TOKEN_COMMAND, description: pkg.afw.loaderToken }]);
    expect(servers).toHaveLength(1);
    expect(servers[0]!.config.command).toBe(realContract("pi").mcpDeclaration.command);
    expect(servers[0]!.config.cwd.replace(/\\/g, "/").toLowerCase()).toBe(root.replace(/\\/g, "/").toLowerCase());
    expect(servers[0]!.config.args[0]!.replace(/\\/g, "/").toLowerCase()).toBe(join(root, realContract("pi").mcpDeclaration.args[0]!).replace(/\\/g, "/").toLowerCase());
    const { worktree, inside, outside } = worktreePair("pi");
    const onToolCall = handlers.get("tool_call")!;
    const saved = { root: process.env.AFW_WORKTREE_ROOT, wt: process.env.AFW_WORKTREE, claude: process.env.CLAUDE_PROJECT_DIR };
    delete process.env.AFW_WORKTREE_ROOT;
    delete process.env.AFW_WORKTREE;
    delete process.env.CLAUDE_PROJECT_DIR;
    try {
      const blocked = (await onToolCall({ toolName: "write", input: { path: outside, content: "x" } }, { cwd: worktree })) as { block: boolean; reason: string };
      expect(blocked.block).toBe(true);
      expect(blocked.reason).toContain("outside the active worktree");
      expect(await onToolCall({ toolName: "write", input: { path: inside, content: "x" } }, { cwd: worktree })).toBeUndefined();
      expect(await onToolCall({ toolName: "read", input: { path: outside } }, { cwd: worktree })).toBeUndefined();
    } finally {
      if (saved.root !== undefined) process.env.AFW_WORKTREE_ROOT = saved.root;
      if (saved.wt !== undefined) process.env.AFW_WORKTREE = saved.wt;
      if (saved.claude !== undefined) process.env.CLAUDE_PROJECT_DIR = saved.claude;
    }
  });

  test(`${tag("pi-validator")} rejects a dependency, a missing gallery keyword and a token mismatch`, () => {
    expect(errorsOf("pi", mutated("pi", (r) => editJson(join(r, "package.json"), (v) => { v["dependencies"] = { typebox: "*" }; })))).toContain("dependencies must be absent");
    expect(errorsOf("pi", mutated("pi", (r) => editJson(join(r, "package.json"), (v) => { v["keywords"] = []; })))).toContain("pi-package");
    expect(errorsOf("pi", mutated("pi", (r) => editJson(join(r, "package.json"), (v) => { (v["afw"] as Record<string, string>)["loaderToken"] = "afw-loader-pi-other-9"; })))).toContain("must equal the manifest token");
  });
});

describe("the native Codex root", () => {
  test(`${tag("codex-native")} carries only the native manifest, a by-name env forward and one PreToolUse hook`, () => {
    const root = rootOf("codex");
    const manifest = JSON.parse(readFileSync(join(root, ".codex-plugin", "plugin.json"), "utf8")) as Record<string, unknown>;
    expect(manifest["keywords"]).toEqual([loaderToken("codex", "afw", "0.0.1")]);
    expect(manifest["hooks"]).toBe("./hooks/hooks.json");
    for (const competitor of ["plugin.json", ".claude-plugin/plugin.json", ".cursor-plugin/plugin.json"]) expect(existsSync(join(root, competitor))).toBe(false);
    const mcp = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8")) as { mcpServers: Record<string, { env_vars: string[]; cwd: string }> };
    expect(mcp.mcpServers["sample-fixture-server"]!.env_vars).toContain("AFW_WORK_ROOT");
    expect(mcp.mcpServers["sample-fixture-server"]!.cwd).toBe(".");
  });

  // Plain: 166 / 167 / 171 ms on Windows, 85 ms on WSL2; spawns processes.
  test(`${tag("codex-native")} the adapter answers an outside apply-patch with EXACTLY the strict deny object and stays silent otherwise`, () => {
    const adapter = join(realRootOf("codex"), "hooks", "deny-outside-worktree.mjs");
    const { worktree, outside } = worktreePair("codex");
    const patch = (path: string) => `*** Begin Patch\n*** Add File: ${path}\n+x\n*** End Patch\n`;
    const out = JSON.parse(runAdapter(adapter, { hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { command: patch(outside) }, cwd: worktree })) as Record<string, unknown>;
    // The host parses hook output strictly: any extra key makes the answer invalid
    // and lets the tool run, so the object must be exactly this shape.
    expect(Object.keys(out)).toEqual(["hookSpecificOutput"]);
    const specific = out["hookSpecificOutput"] as Record<string, unknown>;
    expect(Object.keys(specific).sort()).toEqual(["hookEventName", "permissionDecision", "permissionDecisionReason"]);
    expect(specific["permissionDecision"]).toBe("deny");
    expect(String(specific["permissionDecisionReason"])).toContain("afw:hook:deny-outside-worktree");
    expect(runAdapter(adapter, { hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { command: patch("inside.txt") }, cwd: worktree })).toBe("");
    expect(runAdapter(adapter, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git status" }, cwd: worktree })).toBe("");
  }, ADAPTER_TEST_MS);

  test(`${tag("codex-native")} the validator rejects a competing manifest, a missing env forward and a non-node hook command`, () => {
    expect(errorsOf("codex", mutated("codex", (r) => writeFileSync(join(r, "plugin.json"), "{}\n")))).toContain("compete");
    expect(errorsOf("codex", mutated("codex", (r) => editJson(join(r, ".mcp.json"), (v) => {
      delete ((v["mcpServers"] as Record<string, Record<string, unknown>>)["sample-fixture-server"]!)["env_vars"];
    })))).toContain("env_vars");
    expect(errorsOf("codex", mutated("codex", (r) => editJson(join(r, "hooks", "hooks.json"), (v) => {
      ((v["hooks"] as Record<string, { hooks: { command: string }[] }[]>)["PreToolUse"]![0]!.hooks[0]!).command = "sh hook.sh";
    })))).toContain("node on a plugin-root adapter");
  });
});

describe("the portable root's Copilot CLI and Cursor pieces", () => {
  // Plain: 114 / 116 / 114 ms on Windows, 65 ms on WSL2; spawns processes.
  test(`${tag("copilot-cli-portable-install")} the Copilot vendor adapter denies an outside create from a JSON-string toolArgs and is silent otherwise`, () => {
    const root = realRootOf("portable");
    const hooks = JSON.parse(readFileSync(join(root, COPILOT_HOOKS_CONFIG), "utf8")) as { version: number; hooks: { preToolUse: { bash: string; powershell: string }[] } };
    expect(hooks.version).toBe(1);
    expect(hooks.hooks.preToolUse[0]!.bash).toContain(COPILOT_HOOK_ADAPTER);
    const { worktree, inside, outside } = worktreePair("copilot");
    const deny = JSON.parse(runAdapter(join(root, COPILOT_HOOK_ADAPTER), { toolName: "create", toolArgs: JSON.stringify({ path: outside, file_text: "x" }), cwd: worktree }));
    expect(deny.permissionDecision).toBe("deny");
    expect(deny.permissionDecisionReason).toContain("outside the active worktree");
    expect(runAdapter(join(root, COPILOT_HOOK_ADAPTER), { toolName: "create", toolArgs: JSON.stringify({ path: inside, file_text: "x" }), cwd: worktree })).toBe("");
  }, ADAPTER_TEST_MS);

  // Plain: 114 / 116 / 117 ms on Windows, 61 ms on WSL2; spawns processes.
  test(`${tag("cursor-portable-install")} the Cursor manifest names its own hook file and the adapter always answers a permission`, () => {
    const root = realRootOf("portable");
    const manifest = JSON.parse(readFileSync(join(root, CURSOR_MANIFEST), "utf8")) as { hooks: string; mcpServers: Record<string, { cwd: string; args: string[] }> };
    expect(manifest.hooks).toBe(`./${CURSOR_HOOKS_CONFIG}`);
    expect(manifest.mcpServers["afw"]!.cwd).toBe("${CURSOR_PLUGIN_ROOT}");
    const { worktree, inside, outside } = worktreePair("cursor");
    const deny = JSON.parse(runAdapter(join(root, CURSOR_HOOK_ADAPTER), { tool_name: "Write", tool_input: { file_path: outside }, workspace_roots: [worktree] }));
    expect(deny.permission).toBe("deny");
    expect(JSON.parse(runAdapter(join(root, CURSOR_HOOK_ADAPTER), { tool_name: "Write", tool_input: { file_path: inside }, workspace_roots: [worktree] }))).toEqual({ permission: "allow" });
  }, ADAPTER_TEST_MS);

  test(`${tag("portable")} the portable validator rejects a Cursor hook on the Claude hook file and a broken Copilot hook file`, () => {
    expect(errorsOf("portable", mutated("portable", (r) => editJson(join(r, CURSOR_MANIFEST), (v) => { v["hooks"] = "./hooks/hooks.json"; })))).toContain("Cursor's own hook file");
    expect(errorsOf("portable", mutated("portable", (r) => editJson(join(r, COPILOT_HOOKS_CONFIG), (v) => { delete v["version"]; })))).toContain("version 1");
    expect(errorsOf("portable", mutated("portable", (r) => editJson(join(r, CURSOR_MANIFEST), (v) => {
      ((v["mcpServers"] as Record<string, Record<string, unknown>>)["sample-fixture-server"]!)["cwd"] = "${PLUGIN_ROOT}";
    })))).toContain("Agent-Plugins variables");
  });

  test(`${tag("opencode")} the OpenCode validator rejects a registration without its token`, () => {
    const bad = mutated("opencode", (r) => writeFileSync(join(r, "index.ts"), readFileSync(join(r, "index.ts"), "utf8").replace(/"loaderToken": "[^"]+"/, "\"loaderToken\": \"none\"")));
    expect(errorsOf("opencode", bad)).toContain("opencode loader token");
    rmSync(bad, { recursive: true, force: true });
  });
});
