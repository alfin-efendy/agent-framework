// The Phase-1 install steps, the Hermes install scanner, the Codex native-hook
// trust step and the honest classification of the live host legs, all offline:
// harness binaries are recording doubles on a PATH that holds only their directory,
// every spawn runs in a validated scratch environment, the Codex app server is a
// structural double, and every write lands under the work root. The REAL hosts are
// exercised by tests/conformance/loader (gate:loader).
//
// Tags: a test carries `[inventory:<item>]` only when it covers that item's own
// piece DIRECTLY. The generic classification tests (version detection, the ran-leg
// and declaration rules, the inventory derivation itself) carry no tag: they never
// count as any item's offline coverage.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { ACP_PEER_HARNESS, EMPTY_PROVISIONING_DECLARATION, MUST_DELIVER_INVENTORY, PHASE1_INVENTORY_ITEMS, isProvisioningItemId, parseProvisioningDeclaration } from "@afw/schemas";
import {
  CODEX_LOCAL_MARKETPLACE,
  CURSOR_GENERIC_ACP_PATH,
  PHASE1_LIVE_LEGS,
  absentItem,
  applyDeclaration,
  classifyRan,
  cursorGenericAcpWithheldOn,
  cursorHarnessId,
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
  runHermesInstallScanner,
  shippedInventorySources,
  stageCodexMarketplace,
  trustCodexPluginHooks,
  unsupportedLeg,
  withoutRegistration,
  type CodexAppServer,
  type CodexHook,
} from "../src/index.ts";
import { FIXTURE_PLUGIN_DIR, makeTempDir } from "./helpers.ts";
import { fakeEnv, fakeHarness, recordingScript, scratchEnvFor, tag } from "./phase1-helpers.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const temp = makeTempDir("phase1-installs-");
// Hook budget: it removes the file's scratch tree; the file's setup and hooks together took at most 174 ms plain on Windows and 68 ms on WSL2.
afterAll(() => temp.dispose(), BUDGET_30_S);
const generated = generate({ sourceDir: FIXTURE_PLUGIN_DIR, outDir: join(temp.dir, "out") });
const rootOf = (id: string) => generated.targets.find((t) => t.id === id)!.root;
let counter = 0;
const fresh = (label: string) => {
  const dir = join(temp.dir, `${label}-${counter++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const logLines = (file: string): string[][] => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []);
const without = (env: Record<string, string>, key: string) => Object.fromEntries(Object.entries(env).filter(([k]) => k !== key));

describe("the Codex installs", () => {
  test(`${tag("codex-portable-install")} stage a verbatim marketplace copy with one local plugin`, () => {
    const dir = fresh("stage");
    const staged = stageCodexMarketplace({ targetRoot: rootOf("portable"), stagingDir: dir, pluginId: "afw" });
    const doc = JSON.parse(readFileSync(staged.marketplaceFile, "utf8")) as { name: string; plugins: { name: string; source: { source: string; path: string } }[] };
    expect(doc.name).toBe(CODEX_LOCAL_MARKETPLACE);
    expect(doc.plugins).toEqual([expect.objectContaining({ name: "afw", source: { source: "local", path: "./plugins/afw" } })]);
    expect(readFileSync(join(dir, "plugins", "afw", "plugin.json"), "utf8")).toBe(readFileSync(join(rootOf("portable"), "plugin.json"), "utf8"));
  });

  // Plain: 146 / 147 / 158 ms on Windows, 27 ms on WSL2; spawns processes.
  test(`${tag("codex-portable-install")} install adds the marketplace then adds and enables the plugin (recording double)`, async () => {
    const dir = fresh("codex-install");
    const fake = join(dir, "bin");
    const log = join(dir, "argv.log");
    fakeHarness(fake, "codex", recordingScript(`
if (argv[1] === "marketplace") console.log(JSON.stringify({ marketplaceName: "afw-local", installedRoot: argv[3], alreadyAdded: false }));
else console.log(JSON.stringify({ pluginId: argv[2], name: "afw", installedPath: "cache/afw-local/afw/0.0.1" }));`));
    const staged = stageCodexMarketplace({ targetRoot: rootOf("codex"), stagingDir: join(dir, "mkt"), pluginId: "afw" });
    const env = scratchEnvFor("codex", join(dir, "home"), fake, { FAKE_LOG: log });
    // Without an explicit isolated Codex home the install refuses to run at all.
    expect((await installIntoCodex({ staged, env: without(env, "CODEX_HOME"), cwd: dir })).status).toBe("failed");
    expect(logLines(log)).toEqual([]);
    const outcome = await installIntoCodex({ staged, env, cwd: dir });
    expect(outcome.status).toBe("installed");
    expect(logLines(log)).toEqual([["plugin", "marketplace", "add", staged.marketplaceRoot, "--json"], ["plugin", "add", "afw@afw-local", "--json"]]);
  }, BUDGET_30_S);

  // Plain: 146 / 157 / 149 ms on Windows, 41 ms on WSL2; spawns processes.
  test(`${tag("codex-portable-install")} a failed or mis-identified install is a failure, an absent host is absent`, async () => {
    const dir = fresh("codex-fail");
    const fake = join(dir, "bin");
    fakeHarness(fake, "codex", recordingScript(`
if (argv[1] === "marketplace") console.log(JSON.stringify({ marketplaceName: "afw-local" }));
else console.log(JSON.stringify({ pluginId: "other@elsewhere", installedPath: "x" }));`));
    const staged = stageCodexMarketplace({ targetRoot: rootOf("codex"), stagingDir: join(dir, "mkt"), pluginId: "afw" });
    const wrong = await installIntoCodex({ staged, env: scratchEnvFor("codex", join(dir, "home"), fake), cwd: dir });
    expect(wrong.status).toBe("failed");
    const absent = await installIntoCodex({ staged, env: scratchEnvFor("codex", join(dir, "home2"), join(dir, "empty")), cwd: dir });
    expect(absent.status).toBe("absent");
  }, BUDGET_30_S);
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
  test(`${tag("hermes-loader")} installs, enables and registers the MCP server against the installed copy`, () => {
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

  // Plain: 72 / 74 / 71 ms on Windows, 24 ms on WSL2; spawns processes.
  test(`${tag("hermes-install-scanner")} runs the host's validation with JSON output over the root (recording double); absent is absent`, async () => {
    const dir = fresh("hermes-scan");
    const fake = join(dir, "bin");
    const log = join(dir, "argv.log");
    fakeHarness(fake, "hermes", recordingScript(`console.log(${JSON.stringify(report([{ name: "security scan", ok: true }]))});`));
    const outcome = await runHermesInstallScanner({ root: rootOf("hermes"), env: scratchEnvFor("hermes", join(dir, "home"), fake, { FAKE_LOG: log }), cwd: dir });
    expect(outcome.status).toBe("clean");
    expect(logLines(log)).toEqual([["plugins", "validate", rootOf("hermes"), "--json"]]);
    expect((await runHermesInstallScanner({ root: rootOf("hermes"), env: scratchEnvFor("hermes", join(dir, "home2"), join(dir, "none")), cwd: dir })).status).toBe("absent");
  }, BUDGET_30_S);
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

  test(`${tag("cursor-generic-acp")} the Cursor generic-ACP path is a named acp-generic peer, withheld on its route item exactly while the contract does not cover it`, () => {
    expect(CURSOR_GENERIC_ACP_PATH.driver).toBe("acp-generic");
    expect(CURSOR_GENERIC_ACP_PATH.command).toBe("cursor-agent");
    expect(CURSOR_GENERIC_ACP_PATH.args).toEqual(["acp"]);
    expect(CURSOR_GENERIC_ACP_PATH.installRoot).toBe("targets/portable/afw");
    const covered = Object.hasOwn(ACP_PEER_HARNESS, CURSOR_GENERIC_ACP_PATH.peer);
    const withheld: string | undefined = cursorGenericAcpWithheldOn({});
    expect(isProvisioningItemId(withheld)).toBe(true);
    const items: string[] = ["route.acp-generic.peer", `route.acp-generic.${CURSOR_GENERIC_ACP_PATH.peer}.peer`];
    expect({ withheld, known: items.includes(withheld ?? "") }).toEqual({ withheld, known: true });
    const shipped: string | undefined = cursorGenericAcpWithheldOn();
    expect(shipped).toBe(covered ? undefined : withheld);
    expect(cursorGenericAcpWithheldOn({ [CURSOR_GENERIC_ACP_PATH.peer]: "codex" })).toBeUndefined();
  });

  // Plain: 81 / 82 / 81 ms on Windows, 24 ms on WSL2; spawns processes.
  test(`${tag("copilot-cli-portable-install")} Copilot CLI installs from the local path under an isolated home; absent is absent`, async () => {
    const dir = fresh("copilot");
    const fake = join(dir, "bin");
    const log = join(dir, "argv.log");
    fakeHarness(fake, "copilot", recordingScript("process.exit(0);"));
    const env = scratchEnvFor("copilot", join(dir, "home"), fake, { FAKE_LOG: log });
    expect((await installIntoCopilot({ targetRoot: rootOf("portable"), env: without(env, "COPILOT_HOME"), cwd: dir })).status).toBe("failed");
    expect(logLines(log)).toEqual([]);
    const ok = await installIntoCopilot({ targetRoot: rootOf("portable"), env, cwd: dir });
    expect(ok.status).toBe("installed");
    expect(logLines(log)).toEqual([["plugin", "install", rootOf("portable")]]);
    expect((await installIntoCopilot({ targetRoot: rootOf("portable"), env: scratchEnvFor("copilot", join(dir, "home2"), join(dir, "none")), cwd: dir })).status).toBe("absent");
  }, BUDGET_30_S);

  // Plain: 65 / 67 / 66 ms on Windows, 17 ms on WSL2; spawns processes.
  test(`${tag("antigravity-loader")} Antigravity installs from the local directory, and the host's strict validation fails on any finding`, async () => {
    const dir = fresh("agy");
    const fake = join(dir, "bin");
    const log = join(dir, "argv.log");
    fakeHarness(fake, "agy", recordingScript("process.exit(0);"));
    expect((await installIntoAntigravity({ targetRoot: rootOf("antigravity"), env: scratchEnvFor("agy", join(dir, "home"), fake, { FAKE_LOG: log }), cwd: dir })).status).toBe("installed");
    expect(logLines(log)).toEqual([["plugin", "install", rootOf("antigravity")]]);
    expect(interpretAntigravityValidate(0, JSON.stringify({ manifest: {}, findings: [] })).status).toBe("valid");
    expect(interpretAntigravityValidate(0, JSON.stringify({ findings: [{ severity: "warning", file: "x", message: "never loaded" }] })).status).toBe("invalid");
    expect(interpretAntigravityValidate(1, JSON.stringify({ findings: [{ severity: "error", file: "plugin.json", message: "bad" }] })).status).toBe("invalid");
    expect(interpretAntigravityValidate(0, "garbage").status).toBe("invalid");
  }, BUDGET_30_S);

  // Plain: 88 / 101 / 66 ms on Windows, 14 ms on WSL2; spawns processes.
  test(`${tag("pi-loader")} Pi installs the local package into an isolated agent directory (recording double)`, async () => {
    const dir = fresh("pi");
    const fake = join(dir, "bin");
    const log = join(dir, "argv.log");
    fakeHarness(fake, "pi", recordingScript("process.exit(0);"));
    const agentDir = join(dir, "agent");
    expect((await installIntoPi({ targetRoot: rootOf("pi"), agentDir, env: scratchEnvFor("pi", join(dir, "home"), fake, { FAKE_LOG: log }), cwd: dir })).status).toBe("installed");
    expect(logLines(log)).toEqual([["install", rootOf("pi"), "--agent-dir", agentDir]]);
  }, BUDGET_30_S);
});

/** The command a leg's host is started by. */
const commandOf = (host: string) => (host === "antigravity" ? "agy" : host === "cursor" ? "cursor-agent" : host);

describe("generic classification (untagged: never inventory coverage)", () => {
  // Plain: 202 / 203 / 225 ms on Windows, 43 ms on WSL2; spawns processes.
  test("a resolved host is present only when its version probe succeeds; a resolved but broken host is broken, naming the failed fact; an empty PATH is absent", async () => {
    const dir = fresh("detect");
    const doubles = {
      good: `console.log("hostx 1.2.3");`,
      failing: `console.error("the CLI was not found"); process.exit(1);`,
      unparseable: `console.log("hostx (no version here)");`,
    };
    for (const [name, script] of Object.entries(doubles)) fakeHarness(join(dir, name), "hostx", recordingScript(script));
    const probe = (fakeDir: string) => detectHost("hostx", scratchEnvFor("cursor", fresh("home"), fakeDir), dir);
    expect(await probe(join(dir, "good"))).toEqual({ status: "present", version: "1.2.3" });
    expect(await probe(join(dir, "failing"))).toEqual({ status: "broken", fact: "hostx --version exited 1" });
    expect(await probe(join(dir, "unparseable"))).toEqual({ status: "broken", fact: "hostx --version answered no parseable version" });
    expect(await probe(join(dir, "none"))).toEqual({ status: "absent" });
  }, BUDGET_30_S);

  test("every leg is unsupported on exactly one item when its host is absent, and never records a fact", async () => {
    const empty = fresh("no-hosts");
    const sourceEnv = fakeEnv(join(empty, "bin"));
    const expected: Record<string, string> = {
      "codex/loader": "harness.codex.installed", "hermes/loader": "harness.hermes.installed", "hermes/install-scanner": "harness.hermes.installed",
      "antigravity/loader": "harness.agy.installed", "pi/loader": "harness.pi.installed", "cursor/portable-install": absentItem(cursorHarnessId()),
      "copilot/portable-install": "harness.copilot.installed",
    };
    for (const leg of PHASE1_LIVE_LEGS) {
      const result = await leg.run({ targetsDir: join(temp.dir, "out"), scratchDir: fresh(`leg-${leg.host}`), sourceEnv });
      expect({ leg: `${leg.host}/${leg.leg}`, detection: result.detection, status: result.status as string, prerequisites: result.prerequisites as string[] | undefined }).toEqual({ leg: `${leg.host}/${leg.leg}`, detection: "absent", status: "unsupported", prerequisites: [expected[`${leg.host}/${leg.leg}`]!] });
      expect(Object.values(result.facts).every((held) => !held)).toBe(true);
    }
  });

  // Plain: 474 / 540 / 486 ms on Windows, 126 ms on WSL2; spawns processes.
  test("every leg whose host resolves but whose version probe fails is failed, naming the fact — never unsupported", async () => {
    for (const leg of PHASE1_LIVE_LEGS) {
      const fake = fresh(`broken-${leg.host}`);
      fakeHarness(fake, commandOf(leg.host), recordingScript(`console.error("the CLI was not found"); process.exit(1);`));
      const result = await leg.run({ targetsDir: join(temp.dir, "out"), scratchDir: fresh(`broken-scratch-${leg.host}`), sourceEnv: fakeEnv(fake) });
      expect({ leg: `${leg.host}/${leg.leg}`, detection: result.detection, status: result.status, prerequisites: result.prerequisites, evidence: Object.keys(result.evidence) })
        .toEqual({ leg: `${leg.host}/${leg.leg}`, detection: "broken", status: "failed", prerequisites: undefined, evidence: ["versionProbe"] });
      expect(result.reason).toContain(`${commandOf(leg.host)} --version exited 1`);
      expect(Object.values(result.facts).every((held) => !held)).toBe(true);
    }
  }, 120_000);

  test("a declared-provisioned host that is absent is a regression, never an honest unsupported", () => {
    const absent = unsupportedLeg("hermes", "loader", "targets/hermes/afw", "harness.hermes.installed", ["installed"], "install it");
    expect(applyDeclaration(absent, EMPTY_PROVISIONING_DECLARATION).status).toBe("unsupported");
    const declared = applyDeclaration(absent, parseProvisioningDeclaration(JSON.stringify({ harnesses: ["hermes"] })));
    expect(declared.status).toBe("failed");
    expect(declared.reason).toContain("declared provisioned but missing: harness.hermes.installed");
    expect(declared.prerequisites).toBeUndefined();
  });

  test("a ran leg passes only when every promised fact held", () => {
    const ran = (facts: Record<string, boolean>) => classifyRan({ host: "h", leg: "l", target: "t", status: "failed", reason: "", facts, evidence: {} });
    expect(ran({ a: true, b: true }).status).toBe("pass");
    const partial = ran({ a: true, b: false });
    expect(partial.status).toBe("failed");
    expect(partial.reason).toContain("b");
    expect(ran({}).status).toBe("failed");
  });

  test("every must-deliver item is implemented from its runtime registrations, cursor-generic-acp exactly when the contract covers its peer; deferred items never are", () => {
    const implemented = implementedInventory();
    const peerCovered = Object.hasOwn(ACP_PEER_HARNESS, CURSOR_GENERIC_ACP_PATH.peer);
    for (const item of MUST_DELIVER_INVENTORY) {
      expect({ item, implemented: implemented[item] }).toEqual({ item, implemented: item === "cursor-generic-acp" ? peerCovered : true });
    }
    expect(implemented["codex-native"]).toBe(true);
    for (const item of ["gemini", "kimi", "skills"] as const) expect(implemented[item]).toBe(false);
    expect(inventoryRegistrations().map((r) => r.item)).toEqual([...PHASE1_INVENTORY_ITEMS]);
  });

  test("removing ANY single registration flips exactly its own row across the full inventory; each registration belongs to one row", () => {
    const shipped = shippedInventorySources();
    // Start from a source set in which every row is implemented (the Cursor peer added if the contract lacks it).
    const full = { ...shipped, acpPeers: { ...shipped.acpPeers, [CURSOR_GENERIC_ACP_PATH.peer]: "codex" } };
    const baseline = implementedInventory(full);
    const rows = inventoryRegistrations(full);
    const owners = new Map<string, string>();
    for (const row of rows) {
      for (const ref of row.registrations) {
        const key = `${ref.source}:${ref.id}`;
        expect({ key, owner: owners.get(key) }).toEqual({ key, owner: undefined });
        owners.set(key, row.item);
      }
    }
    for (const row of rows.filter((r) => r.registrations.length > 0)) {
      expect({ item: row.item, implemented: baseline[row.item] }).toEqual({ item: row.item, implemented: true });
      for (const ref of row.registrations) {
        const after = implementedInventory(withoutRegistration(full, ref));
        const flipped = PHASE1_INVENTORY_ITEMS.filter((item) => after[item] !== baseline[item]);
        expect({ removed: `${ref.source}:${ref.id}`, flipped }).toEqual({ removed: `${ref.source}:${ref.id}`, flipped: [row.item] });
      }
    }
    // The shipped registries are what the build and the live gate consume.
    expect(shipped.legs.map((l) => l.inventory)).toEqual(PHASE1_LIVE_LEGS.map((l) => l.inventory));
  });
});
