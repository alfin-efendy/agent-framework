// Harness spawn isolation (review finding EMIT-B1): no harness process — the
// `--version` discovery included — may start before its scratch environment is
// constructed AND validated. Everything here runs offline against recording
// doubles on a PATH that holds ONLY the double's directory; no real harness binary
// is reachable, and no real harness home is read or written. The operator-profile
// paths used below only ever appear as REFUSED values: nothing is started or
// written with them.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import {
  CodexAppServer,
  HarnessIsolationError,
  PHASE1_LIVE_LEGS,
  detectHost,
  generate,
  harnessIsolationProblems,
  harnessPathOf,
  isWindowsDriveMount,
  installIntoAntigravity,
  installIntoCodex,
  installIntoCopilot,
  installIntoCursor,
  installIntoHermes,
  installIntoPi,
  resolveCommand,
  runProcess,
  scratchHarnessEnv,
  stageCodexMarketplace,
} from "../src/index.ts";
import { startLineChild } from "../src/harness/process.ts";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { FIXTURE_PLUGIN_DIR, makeTempDir } from "./helpers.ts";
import { callsOf, fakeEnv, isolationFaults, recordingHost, scratchEnvFor } from "./phase1-helpers.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const temp = makeTempDir("harness-isolation-");
// Hook budget: it removes the file's scratch tree; the file's setup and hooks together took at most 181 ms plain on Windows and 72 ms on WSL2.
afterAll(() => temp.dispose(), BUDGET_30_S);
const generated = generate({ sourceDir: FIXTURE_PLUGIN_DIR, outDir: join(temp.dir, "out") });
const rootOf = (id: string) => generated.targets.find((t) => t.id === id)!.root;
let counter = 0;
const fresh = (label: string) => {
  const dir = join(temp.dir, `${label}-${counter++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const workRoot = resolveWorkRoot().workRoot;
/** A path outside the work root, the repository and the operator's profile (a sibling of the work root). */
const outsideProbe = () => join(dirname(workRoot), `${basename(workRoot)}-outside-probe-${process.pid}-${counter++}`);
const versionDouble = `if (argv[0] === "--version") { console.log("hostx 1.2.3"); process.exit(0); }
process.exit(1);`;

describe("the validator proves isolation, not mere presence", () => {
  test("a constructed scratch environment passes for every harness; its PATH is exactly the source PATH's absolute entries", () => {
    const fake = fresh("bin");
    for (const harness of ["claude", "codex", "agy", "opencode", "pi", "hermes", "copilot", "cursor"] as const) {
      const env = scratchEnvFor(harness, fresh(`home-${harness}`), fake);
      expect({ harness, problems: harnessIsolationProblems(env, { harness }) }).toEqual({ harness, problems: [] });
      expect(env["PATH"]).toBe(fake);
    }
  });

  test("a missing PATH, a relative PATH entry, a home at the operator's profile or outside the work root, a missing CODEX_HOME and an outside working directory are each refused", () => {
    const fake = fresh("bin");
    const home = fresh("home");
    const env = scratchEnvFor("codex", home, fake);
    const without = (key: string) => Object.fromEntries(Object.entries(env).filter(([k]) => k.toUpperCase() !== key));
    expect(harnessIsolationProblems(without("PATH"), { harness: "codex" }).join(" ")).toContain("exactly one PATH");
    expect(harnessIsolationProblems({ ...env, PATH: `${fake}${delimiter}relative-dir` }, { harness: "codex" }).join(" ")).toContain("relative entry");
    expect(harnessIsolationProblems({ ...env, HOME: homedir(), USERPROFILE: homedir() }, { harness: "codex" }).join(" ")).toContain("HOME is not strictly inside the work root");
    expect(harnessIsolationProblems({ ...env, APPDATA: outsideProbe() }, { harness: "codex" }).join(" ")).toContain("APPDATA is not strictly inside the work root");
    expect(harnessIsolationProblems(without("CODEX_HOME"), { command: "codex" }).join(" ")).toContain("CODEX_HOME must name");
    expect(harnessIsolationProblems({ ...env, CODEX_HOME: join(homedir(), ".codex") }, { harness: "codex" }).join(" ")).toContain("CODEX_HOME is not strictly inside the work root");
    expect(harnessIsolationProblems(env, { harness: "codex", cwd: outsideProbe() }).join(" ")).toContain("working directory");
    expect(() => scratchHarnessEnv({ harness: "codex", home: workRoot, sourceEnv: fakeEnv(fake) })).toThrow(HarnessIsolationError);
    expect(() => scratchHarnessEnv({ harness: "codex", home: outsideProbe(), sourceEnv: fakeEnv(fake) })).toThrow("not strictly inside the work root");
  });

  test("under WSL a Windows drive mount never enters a harness PATH: the builder drops it and the validator refuses it", () => {
    const fake = fresh("bin");
    const env = scratchEnvFor("codex", fresh("home"), fake);
    const mixed = [fake, "/mnt/c/tools", "/mnt/d"].join(delimiter);
    expect(harnessPathOf({ PATH: mixed }, { wsl: true })).toBe(fake);
    expect(harnessPathOf({ PATH: mixed }, { wsl: false })).toBe(mixed);
    expect(harnessIsolationProblems({ ...env, PATH: mixed }, { harness: "codex", wsl: true }).join(" ")).toContain("Windows drive mount");
    expect(harnessIsolationProblems({ ...env, PATH: mixed }, { harness: "codex", wsl: false })).toEqual([]);
    expect(isWindowsDriveMount("/mnt/c/nvm4w/nodejs/codex")).toBe(true);
    expect(isWindowsDriveMount("/mnt/wsl/shared")).toBe(false);
    expect(isWindowsDriveMount("/usr/bin/codex")).toBe(false);
  });
});

describe("no spawn without a validated scratch environment", () => {
  test("a spawn attempt that would resolve on the ambient PATH is refused before anything starts", async () => {
    const fake = fresh("ambient");
    const log = recordingHost(fake, "hostx", versionDouble);
    const home = fresh("home");
    const env = Object.fromEntries(Object.entries(scratchEnvFor("codex", home, fake)).filter(([key]) => key.toUpperCase() !== "PATH"));
    const saved = process.env.PATH;
    // The double IS reachable on the parent's PATH: only a fallback could find it.
    process.env.PATH = `${fake}${delimiter}${saved ?? ""}`;
    try {
      expect(resolveCommand("hostx", env)).toBeUndefined();
      await expect(runProcess("hostx", ["--version"], { cwd: home, env, timeoutMs: 30_000 })).rejects.toThrow(HarnessIsolationError);
      expect(() => startLineChild("hostx", ["rpc"], { cwd: home, env })).toThrow(HarnessIsolationError);
      await expect(detectHost("hostx", env, home)).rejects.toThrow(HarnessIsolationError);
    } finally {
      process.env.PATH = saved;
    }
    expect(callsOf(log)).toEqual([]);
  });

  // Plain: 89 / 71 / 76 ms on Windows, 19 ms on WSL2; spawns processes.
  test("a version probe with a non-isolated home (the bare allowlist, as discovery used it) is refused before the double starts", async () => {
    const fake = fresh("probe");
    const log = recordingHost(fake, "codex", versionDouble);
    const home = fresh("home");
    // The allowlisted launch essentials with NO redirected home and NO CODEX_HOME.
    const bare = { ...fakeEnv(fake) };
    await expect(detectHost("codex", bare, home, { harness: "codex" })).rejects.toThrow("CODEX_HOME must name");
    await expect(runProcess("codex", ["--version"], { cwd: home, env: bare, timeoutMs: 30_000 })).rejects.toThrow(HarnessIsolationError);
    expect(callsOf(log)).toEqual([]);
    // The same probe in a validated scratch environment starts, with the scratch paths.
    const env = scratchEnvFor("codex", home, fake);
    expect(await detectHost("codex", env, home, { harness: "codex" })).toEqual({ status: "present", version: "1.2.3" });
    const calls = callsOf(log);
    expect(calls.map((c) => c.argv)).toEqual([["--version"]]);
    expect(isolationFaults(calls[0]!, home, fake, ["CODEX_HOME"])).toEqual([]);
  }, BUDGET_30_S);

  test("the app server refuses a non-isolated Codex home before it starts", async () => {
    const fake = fresh("app");
    const log = recordingHost(fake, "codex", "process.exit(1);");
    const home = fresh("home");
    const env = scratchEnvFor("codex", home, fake);
    await expect(CodexAppServer.open({ cwd: home, env: { ...env, CODEX_HOME: outsideProbe() } })).rejects.toThrow(HarnessIsolationError);
    expect(callsOf(log)).toEqual([]);
  });

  for (const leg of PHASE1_LIVE_LEGS) {
    const command = leg.host === "antigravity" ? "agy" : leg.host === "cursor" ? "cursor-agent" : leg.host;
    const configKeys = leg.host === "codex" ? ["CODEX_HOME"] : leg.host === "hermes" ? ["HERMES_HOME"] : leg.host === "copilot" ? ["COPILOT_HOME"] : [];
    // Plain (slowest of 7 cases: "pi/loader: the recording double sees scratch configuratio..."): 302 / 372 / 310 ms on Windows, 43 ms on WSL2; spawns processes.
    test(`${leg.host}/${leg.leg}: the recording double sees scratch configuration paths on --version and on every later invocation`, async () => {
      const fake = fresh(`leg-${leg.host}`);
      const log = recordingHost(fake, command, versionDouble);
      const scratch = fresh(`scratch-${leg.host}`);
      const result = await leg.run({ targetsDir: join(temp.dir, "out"), scratchDir: scratch, sourceEnv: fakeEnv(fake) });
      const calls = callsOf(log);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls[0]!.argv).toEqual(["--version"]);
      for (const call of calls) expect({ argv: call.argv, faults: isolationFaults(call, scratch, fake, configKeys) }).toEqual({ argv: call.argv, faults: [] });
      // A present host whose steps fail is a failure — never unsupported, never a pass from a double.
      expect({ detection: result.detection, status: result.status }).toEqual({ detection: "present", status: "failed" });
    }, 120_000);
  }
});

describe("an install with a non-isolated home stops before any spawn or write", () => {
  // Plain: 94 / 133 / 75 ms on Windows, 20 ms on WSL2; spawns processes.
  test("Antigravity: a HOME at the operator's profile, or outside the work root, is refused and the double never starts", async () => {
    const fake = fresh("agy");
    const log = recordingHost(fake, "agy", "process.exit(0);");
    const home = fresh("home");
    const env = scratchEnvFor("agy", home, fake);
    for (const bad of [homedir(), outsideProbe()]) {
      const outcome = await installIntoAntigravity({ targetRoot: rootOf("antigravity"), env: { ...env, HOME: bad, USERPROFILE: bad }, cwd: home });
      expect(outcome.status).toBe("failed");
      expect(outcome.status === "failed" ? outcome.reason : "").toContain("not isolated");
    }
    expect(callsOf(log)).toEqual([]);
    // The validated scratch environment installs.
    expect((await installIntoAntigravity({ targetRoot: rootOf("antigravity"), env, cwd: home })).status).toBe("installed");
    expect(callsOf(log).map((c) => c.argv)).toEqual([["plugin", "install", rootOf("antigravity")]]);
  }, BUDGET_30_S);

  test("Codex, Copilot CLI and Pi: a configuration home outside the work root is refused and the double never starts", async () => {
    const fake = fresh("cfg");
    const logs = [recordingHost(fake, "codex", "process.exit(0);"), recordingHost(fake, "copilot", "process.exit(0);"), recordingHost(fake, "pi", "process.exit(0);")];
    const home = fresh("home");
    const staged = stageCodexMarketplace({ targetRoot: rootOf("portable"), stagingDir: join(home, "mkt"), pluginId: "afw" });
    const codex = await installIntoCodex({ staged, env: { ...scratchEnvFor("codex", home, fake), CODEX_HOME: join(homedir(), ".codex") }, cwd: home });
    expect(codex.status).toBe("failed");
    const copilot = await installIntoCopilot({ targetRoot: rootOf("portable"), env: { ...scratchEnvFor("copilot", home, fake), COPILOT_HOME: outsideProbe() }, cwd: home });
    expect(copilot.status).toBe("failed");
    const pi = await installIntoPi({ targetRoot: rootOf("pi"), agentDir: outsideProbe(), env: scratchEnvFor("pi", home, fake), cwd: home });
    expect(pi.status).toBe("failed");
    for (const log of logs) expect(callsOf(log)).toEqual([]);
  });

  test("Cursor and Hermes (in-process installs): a home outside the work root is refused and nothing is written", () => {
    const cursorHome = outsideProbe();
    const cursor = installIntoCursor({ targetRoot: rootOf("portable"), userHome: cursorHome, pluginId: "afw" });
    expect(cursor.status).toBe("failed");
    expect(existsSync(cursorHome)).toBe(false);
    const hermesHome = outsideProbe();
    expect(() => installIntoHermes({ targetRoot: rootOf("hermes"), hermesHome, pluginId: "afw" })).toThrow(HarnessIsolationError);
    expect(existsSync(hermesHome)).toBe(false);
  });
});
