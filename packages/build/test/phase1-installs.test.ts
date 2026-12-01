// The Phase-1 install steps, the Hermes install scanner, the Codex native-hook
// trust step and the honest classification of the live host legs, all offline:
// harness binaries are recording doubles on an isolated PATH, the Codex app server
// is a structural double, and every write lands under the work root. The REAL
// hosts are exercised by tests/conformance/loader (gate:loader).

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { ACP_PEER_HARNESS, EMPTY_PROVISIONING_DECLARATION, isProvisioningItemId, MUST_DELIVER_INVENTORY, parseProvisioningDeclaration } from "@afw/schemas";
import {
  CODEX_LOCAL_MARKETPLACE,
  CURSOR_GENERIC_ACP_PATH,
  EmitterRegistry,
  PHASE1_LIVE_LEGS,
  applyDeclaration,
  classifyRan,
  cursorLocalPluginDir,
  detectHost,
  generate,
  hookTrustKeyPath,
  implementedInventory,
  installIntoAntigravity,
  installIntoCodex,
  installIntoCopilot,
  installIntoCursor,
  installIntoHermes,
  installIntoPi,
  interpretAntigravityValidate,
  interpretHermesValidate,
  inventoryRegistrations,
  portableEmitter,
  runHermesInstallScanner,
  shippedInventorySources,
  stageCodexMarketplace,
  trustCodexPluginHooks,
  unsupportedLeg,
  type CodexAppServer,
  type CodexHook,
} from "../src/index.ts";
import { FIXTURE_PLUGIN_DIR, makeTempDir } from "./helpers.ts";
import { fakeEnv, fakeHarness, recordingScript, tag } from "./phase1-helpers.ts";

const temp = makeTempDir("phase1-installs-");
afterAll(() => temp.dispose());
const generated = generate({ sourceDir: FIXTURE_PLUGIN_DIR, outDir: join(temp.dir, "out") });
const rootOf = (id: string) => generated.targets.find((t) => t.id === id)!.root;
let counter = 0;
const fresh = (label: string) => {
  const dir = join(temp.dir, `${label}-${counter++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const logLines = (file: string): string[][] => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []);

describe("the Codex installs", () => {
  test(`${tag("codex-portable-install")} stage a verbatim marketplace copy with one local plugin`, () => {
    const dir = fresh("stage");
    const staged = stageCodexMarketplace({ targetRoot: rootOf("portable"), stagingDir: dir, pluginId: "afw" });
    const doc = JSON.parse(readFileSync(staged.marketplaceFile, "utf8")) as { name: string; plugins: { name: string; source: { source: string; path: string } }[] };
    expect(doc.name).toBe(CODEX_LOCAL_MARKETPLACE);
    expect(doc.plugins).toEqual([expect.objectContaining({ name: "afw", source: { source: "local", path: "./plugins/afw" } })]);
    expect(readFileSync(join(dir, "plugins", "afw", "plugin.json"), "utf8")).toBe(readFileSync(join(rootOf("portable"), "plugin.json"), "utf8"));
  });

  test(`${tag("codex-portable-install", "codex-native")} install adds the marketplace then adds and enables the plugin (recording double)`, async () => {
    const dir = fresh("codex-install");
    const fake = join(dir, "bin");
    const log = join(dir, "argv.log");
    fakeHarness(fake, "codex", recordingScript(`
if (argv[1] === "marketplace") console.log(JSON.stringify({ marketplaceName: "afw-local", installedRoot: argv[3], alreadyAdded: false }));
else console.log(JSON.stringify({ pluginId: argv[2], name: "afw", installedPath: "cache/afw-local/afw/0.0.1" }));`));
    const staged = stageCodexMarketplace({ targetRoot: rootOf("codex"), stagingDir: join(dir, "mkt"), pluginId: "afw" });
    // Without an explicit isolated Codex home the install refuses to run at all.
    expect((await installIntoCodex({ staged, env: fakeEnv(fake, { FAKE_LOG: log }), cwd: dir })).status).toBe("failed");
    expect(logLines(log)).toEqual([]);
    const outcome = await installIntoCodex({ staged, env: fakeEnv(fake, { FAKE_LOG: log, CODEX_HOME: join(dir, "codex-home") }), cwd: dir });
    expect(outcome.status).toBe("installed");
    expect(logLines(log)).toEqual([["plugin", "marketplace", "add", staged.marketplaceRoot, "--json"], ["plugin", "add", "afw@afw-local", "--json"]]);
  });

  test(`${tag("codex-portable-install")} a failed or mis-identified install is a failure, an absent host is absent`, async () => {
    const dir = fresh("codex-fail");
    const fake = join(dir, "bin");
    fakeHarness(fake, "codex", recordingScript(`
if (argv[1] === "marketplace") console.log(JSON.stringify({ marketplaceName: "afw-local" }));
else console.log(JSON.stringify({ pluginId: "other@elsewhere", installedPath: "x" }));`));
    const staged = stageCodexMarketplace({ targetRoot: rootOf("codex"), stagingDir: join(dir, "mkt"), pluginId: "afw" });
    const wrong = await installIntoCodex({ staged, env: fakeEnv(fake, { CODEX_HOME: join(dir, "codex-home") }), cwd: dir });
    expect(wrong.status).toBe("failed");
    const absent = await installIntoCodex({ staged, env: fakeEnv(join(dir, "empty"), { CODEX_HOME: join(dir, "codex-home") }), cwd: dir });
    expect(absent.status).toBe("absent");
  });
});

/** A structural app-server double for the trust step. */
function trustServer(hooks: CodexHook[], opts: { trustSticks: boolean }): { server: CodexAppServer; writes: [string, unknown][] } {
  const writes: [string, unknown][] = [];
  const state = hooks.map((h) => ({ ...h }));
  const server = {
    listHooks: async () => state.map((h) => ({ ...h })),
    writeConfigValue: async (keyPath: string, value: unknown) => {
      writes.push([keyPath, value]);
      const hook = state.find((h) => keyPath === hookTrustKeyPath(h.key));
      if (hook && opts.trustSticks && value === hook.currentHash) hook.trustStatus = "trusted";
    },
  } as unknown as CodexAppServer;
  return { server, writes };
}

const installedPath = join("cache", "afw-local", "afw", "0.1.0");
const pluginHook = (over: Partial<CodexHook> = {}): CodexHook => ({
  key: "afw@afw-local:hooks/hooks.json:pre_tool_use:0:0", eventName: "preToolUse", source: "plugin", sourcePath: join(installedPath, "hooks", "hooks.json"),
  pluginId: "afw@afw-local", enabled: true, isManaged: false, currentHash: "sha256:aa/sha256:bb", trustStatus: "untrusted", ...over,
});
const view = { id: "afw@afw-local", installed: true, enabled: true, keywords: [], skills: [], mcpServers: [], hooks: [] };

describe("the Codex native-hook trust and enablement step", () => {
  test(`${tag("codex-native-hook")} trusts exactly the plugin's hooks by their current hash and confirms them trusted`, async () => {
    const foreign = pluginHook({ key: "other@m:hooks/hooks.json:pre_tool_use:0:0", pluginId: "other@m" });
    const outside = pluginHook({ key: "afw@afw-local:elsewhere:0:0", sourcePath: join("elsewhere", "hooks.json") });
    const { server, writes } = trustServer([pluginHook(), foreign, outside], { trustSticks: true });
    const receipt = await trustCodexPluginHooks(server, { pluginKey: "afw@afw-local", installedPath, cwd: ".", plugin: view });
    expect(receipt.status).toBe("trusted");
    expect(writes).toEqual([[`hooks.state."afw@afw-local:hooks/hooks.json:pre_tool_use:0:0".trusted_hash`, "sha256:aa/sha256:bb"]]);
    expect(receipt.hooks).toEqual([expect.objectContaining({ before: "untrusted", after: "trusted" })]);
  });

  test(`${tag("codex-native-hook")} fails when no plugin hook exists, when trust does not take, or when the plugin is disabled`, async () => {
    expect((await trustCodexPluginHooks(trustServer([], { trustSticks: true }).server, { pluginKey: "afw@afw-local", installedPath, cwd: ".", plugin: view })).status).toBe("failed");
    const stuck = await trustCodexPluginHooks(trustServer([pluginHook()], { trustSticks: false }).server, { pluginKey: "afw@afw-local", installedPath, cwd: ".", plugin: view });
    expect(stuck.status).toBe("failed");
    expect(stuck.reason).toContain("not trusted");
    const disabled = await trustCodexPluginHooks(trustServer([pluginHook()], { trustSticks: true }).server, { pluginKey: "afw@afw-local", installedPath, cwd: ".", plugin: { ...view, enabled: false } });
    expect(disabled.status).toBe("failed");
  });
});

describe("the Hermes install and install scanner", () => {
  test(`${tag("hermes", "hermes-loader")} installs, enables and registers the MCP server against the installed copy`, () => {
    const home = fresh("hermes-home");
    writeFileSync(join(home, "config.yaml"), "model:\n  default: kept\nplugins:\n  enabled:\n    - other\n", "utf8");
    const receipt = installIntoHermes({ targetRoot: rootOf("hermes"), hermesHome: home, pluginId: "afw" });
    const config = parse(readFileSync(receipt.configPath, "utf8")) as { model: { default: string }; plugins: { enabled: string[] }; mcp_servers: Record<string, { args: string[]; cwd: string; env: Record<string, string> }> };
    expect(config.model.default).toBe("kept");
    expect(config.plugins.enabled).toEqual(["other", "afw"]);
    const server = config.mcp_servers["sample-fixture-server"]!;
    expect(server.cwd).toBe(receipt.installedRoot);
    expect(server.args).toEqual([join(receipt.installedRoot, "server.mjs")]);
    expect(server.env["AFW_WORK_ROOT"]).toBe("${env:AFW_WORK_ROOT}");
    // A second install is idempotent (enabled once).
    installIntoHermes({ targetRoot: rootOf("hermes"), hermesHome: home, pluginId: "afw" });
    expect((parse(readFileSync(receipt.configPath, "utf8")) as { plugins: { enabled: string[] } }).plugins.enabled).toEqual(["other", "afw"]);
  });

  const report = (checks: { name: string; ok: boolean; detail?: string }[], ok = true) => JSON.stringify({ ok, checks, warnings: [], isolation: null });
  test(`${tag("hermes-install-scanner")} passes only a clean security scan inside an ok validation`, () => {
    expect(interpretHermesValidate(0, report([{ name: "manifest fields", ok: true }, { name: "security scan", ok: true }])).status).toBe("clean");
    const dangerous = interpretHermesValidate(1, report([{ name: "security scan", ok: false, detail: "dangerous" }], false));
    expect(dangerous.status).toBe("rejected");
    expect(interpretHermesValidate(0, report([{ name: "manifest fields", ok: true }])).status).toBe("rejected");
    expect(interpretHermesValidate(0, "not json").status).toBe("rejected");
    expect(interpretHermesValidate(1, report([{ name: "security scan", ok: true }, { name: "requires_env", ok: false }], false)).status).toBe("rejected");
    expect(interpretHermesValidate(2, report([{ name: "security scan", ok: true }])).status).toBe("rejected");
  });

  test(`${tag("hermes-install-scanner")} runs the host's validation with JSON output over the root (recording double); absent is absent`, async () => {
    const dir = fresh("hermes-scan");
    const fake = join(dir, "bin");
    const log = join(dir, "argv.log");
    fakeHarness(fake, "hermes", recordingScript(`console.log(${JSON.stringify(report([{ name: "security scan", ok: true }]))});`));
    const outcome = await runHermesInstallScanner({ root: rootOf("hermes"), env: fakeEnv(fake, { FAKE_LOG: log }), cwd: dir });
    expect(outcome.status).toBe("clean");
    expect(logLines(log)).toEqual([["plugins", "validate", rootOf("hermes"), "--json"]]);
    expect((await runHermesInstallScanner({ root: rootOf("hermes"), env: fakeEnv(join(dir, "none")), cwd: dir })).status).toBe("absent");
  });
});

describe("the Cursor, Copilot CLI, Antigravity and Pi installs", () => {
  test(`${tag("cursor-portable-install")} Cursor installs a verbatim, link-free copy in its local plugin directory`, () => {
    const home = fresh("cursor-home");
    const outcome = installIntoCursor({ targetRoot: rootOf("portable"), userHome: home, pluginId: "afw" });
    expect(outcome.status).toBe("installed");
    const dest = cursorLocalPluginDir(home, "afw");
    expect(readFileSync(join(dest, ".cursor-plugin", "plugin.json"), "utf8")).toBe(readFileSync(join(rootOf("portable"), ".cursor-plugin", "plugin.json"), "utf8"));
    const walk = (d: string): boolean => readdirSync(d).every((n) => { const st = lstatSync(join(d, n)); return !st.isSymbolicLink() && (!st.isDirectory() || walk(join(d, n))); });
    expect(walk(dest)).toBe(true);
  });

  test(`${tag("cursor-generic-acp")} the Cursor generic-ACP path is a named acp-generic peer withheld on a vocabulary item until the contract covers it`, () => {
    expect(CURSOR_GENERIC_ACP_PATH.driver).toBe("acp-generic");
    expect(CURSOR_GENERIC_ACP_PATH.command).toBe("cursor-agent");
    expect(CURSOR_GENERIC_ACP_PATH.args).toEqual(["acp"]);
    expect(CURSOR_GENERIC_ACP_PATH.installRoot).toBe("targets/portable/afw");
    expect(isProvisioningItemId(CURSOR_GENERIC_ACP_PATH.withheldOn)).toBe(true);
    // Not a covered peer of a pinned harness: its probe rows stay withheld.
    expect(Object.keys(ACP_PEER_HARNESS)).not.toContain(CURSOR_GENERIC_ACP_PATH.peer);
  });

  test(`${tag("copilot-cli-portable-install")} Copilot CLI installs from the local path under an isolated home; absent is absent`, async () => {
    const dir = fresh("copilot");
    const fake = join(dir, "bin");
    const log = join(dir, "argv.log");
    fakeHarness(fake, "copilot", recordingScript("process.exit(0);"));
    expect((await installIntoCopilot({ targetRoot: rootOf("portable"), env: fakeEnv(fake, { FAKE_LOG: log }), cwd: dir })).status).toBe("failed");
    const ok = await installIntoCopilot({ targetRoot: rootOf("portable"), env: fakeEnv(fake, { FAKE_LOG: log, COPILOT_HOME: join(dir, "home") }), cwd: dir });
    expect(ok.status).toBe("installed");
    expect(logLines(log)).toEqual([["plugin", "install", rootOf("portable")]]);
    expect((await installIntoCopilot({ targetRoot: rootOf("portable"), env: fakeEnv(join(dir, "none"), { COPILOT_HOME: dir }), cwd: dir })).status).toBe("absent");
  });

  test(`${tag("antigravity-loader", "antigravity-validator")} Antigravity installs from the local directory, and its strict validator fails on any finding`, async () => {
    const dir = fresh("agy");
    const fake = join(dir, "bin");
    const log = join(dir, "argv.log");
    fakeHarness(fake, "agy", recordingScript("process.exit(0);"));
    expect((await installIntoAntigravity({ targetRoot: rootOf("antigravity"), env: fakeEnv(fake, { FAKE_LOG: log, HOME: dir }), cwd: dir })).status).toBe("installed");
    expect(logLines(log)).toEqual([["plugin", "install", rootOf("antigravity")]]);
    expect(interpretAntigravityValidate(0, JSON.stringify({ manifest: {}, findings: [] })).status).toBe("valid");
    expect(interpretAntigravityValidate(0, JSON.stringify({ findings: [{ severity: "warning", file: "x", message: "never loaded" }] })).status).toBe("invalid");
    expect(interpretAntigravityValidate(1, JSON.stringify({ findings: [{ severity: "error", file: "plugin.json", message: "bad" }] })).status).toBe("invalid");
    expect(interpretAntigravityValidate(0, "garbage").status).toBe("invalid");
  });

  test(`${tag("pi-loader")} Pi installs the local package into an isolated agent directory (recording double)`, async () => {
    const dir = fresh("pi");
    const fake = join(dir, "bin");
    const log = join(dir, "argv.log");
    fakeHarness(fake, "pi", recordingScript("process.exit(0);"));
    const agentDir = join(dir, "agent");
    expect((await installIntoPi({ targetRoot: rootOf("pi"), agentDir, env: fakeEnv(fake, { FAKE_LOG: log }), cwd: dir })).status).toBe("installed");
    expect(logLines(log)).toEqual([["install", rootOf("pi"), "--agent-dir", agentDir]]);
  });
});

describe("the live host legs classify honestly", () => {
  test(`${tag("hermes-loader", "antigravity-loader", "pi-loader")} a host binary is present only when it reports a version`, async () => {
    const dir = fresh("detect");
    const good = join(dir, "good");
    const shim = join(dir, "shim");
    fakeHarness(good, "hostx", recordingScript(`console.log("hostx 1.2.3");`));
    fakeHarness(shim, "hostx", recordingScript(`console.error("the CLI was not found"); process.exit(1);`));
    expect(await detectHost("hostx", fakeEnv(good), dir)).toEqual({ present: true, version: "1.2.3" });
    expect(await detectHost("hostx", fakeEnv(shim), dir)).toEqual({ present: false });
    expect(await detectHost("hostx", fakeEnv(join(dir, "none")), dir)).toEqual({ present: false });
  });

  test(`${tag("hermes-loader", "antigravity-loader", "pi-loader", "hermes-install-scanner", "cursor-portable-install", "copilot-cli-portable-install")} every non-Codex leg is unsupported on exactly one item when its host is absent, and never records a fact`, async () => {
    const empty = fresh("no-hosts");
    const sourceEnv = fakeEnv(join(empty, "bin"));
    const expected: Record<string, string> = {
      "hermes/loader": "harness.hermes.installed", "hermes/install-scanner": "harness.hermes.installed", "antigravity/loader": "harness.agy.installed",
      "pi/loader": "harness.pi.installed", "cursor/portable-install": "operator.harness-provisioning", "copilot/portable-install": "harness.copilot.installed",
    };
    for (const leg of PHASE1_LIVE_LEGS.filter((l) => l.host !== "codex")) {
      const scratch = fresh(`leg-${leg.host}`);
      const result = await leg.run({ targetsDir: join(temp.dir, "out"), scratchDir: scratch, sourceEnv });
      expect({ leg: `${leg.host}/${leg.leg}`, status: result.status as string, prerequisites: result.prerequisites as string[] | undefined }).toEqual({ leg: `${leg.host}/${leg.leg}`, status: "unsupported", prerequisites: [expected[`${leg.host}/${leg.leg}`]!] });
      expect(Object.values(result.facts).every((held) => !held)).toBe(true);
    }
  });

  test(`${tag("codex-native", "hermes-loader")} a declared-provisioned host that is absent is a regression, never an honest unsupported`, () => {
    const absent = unsupportedLeg("hermes", "loader", "targets/hermes/afw", "harness.hermes.installed", ["installed"], "install it");
    expect(applyDeclaration(absent, EMPTY_PROVISIONING_DECLARATION).status).toBe("unsupported");
    const declared = applyDeclaration(absent, parseProvisioningDeclaration(JSON.stringify({ harnesses: ["hermes"] })));
    expect(declared.status).toBe("failed");
    expect(declared.reason).toContain("declared provisioned but missing: harness.hermes.installed");
    expect(declared.prerequisites).toBeUndefined();
  });

  test(`${tag("codex-native")} a ran leg passes only when every promised fact held`, () => {
    const ran = (facts: Record<string, boolean>) => classifyRan({ host: "h", leg: "l", target: "t", status: "failed", reason: "", facts, evidence: {} });
    expect(ran({ a: true, b: true }).status).toBe("pass");
    const partial = ran({ a: true, b: false });
    expect(partial.status).toBe("failed");
    expect(partial.reason).toContain("b");
    expect(ran({}).status).toBe("failed");
  });
});

describe("the inventory registration is derived from the shipped registries", () => {
  test(`${tag("portable", "hermes", "antigravity", "pi", "codex-native")} every must-deliver item and codex-native is implemented; deferred items are not`, () => {
    const implemented = implementedInventory();
    for (const item of MUST_DELIVER_INVENTORY) expect({ item, implemented: implemented[item] }).toEqual({ item, implemented: true });
    expect(implemented["codex-native"]).toBe(true);
    for (const item of ["gemini", "kimi", "skills"] as const) expect(implemented[item]).toBe(false);
    expect(inventoryRegistrations().map((r) => r.item)).toHaveLength(21);
  });

  test(`${tag("hermes", "hermes-validator", "hermes-loader")} removing a registration flips exactly that item (no literal true)`, () => {
    const shipped = shippedInventorySources();
    const withoutHermes = new EmitterRegistry().register(portableEmitter);
    const flipped = implementedInventory({ ...shipped, emitters: { has: (id: string) => id !== "hermes" && shipped.emitters.has(id) } });
    expect(flipped["hermes"]).toBe(false);
    expect(flipped["pi"]).toBe(true);
    expect(implementedInventory({ ...shipped, validators: { ...shipped.validators, hermes: undefined } })["hermes-validator"]).toBe(false);
    expect(implementedInventory({ ...shipped, legs: shipped.legs.filter((l) => l.inventory !== "hermes-loader") })["hermes-loader"]).toBe(false);
    expect(withoutHermes.has("hermes")).toBe(false);
  });
});
