// `afw doctor` — the read-only harness inventory that NEVER reads a credential
// file (spec section 10; AGENTS.md BYOK). The decisive test instruments the
// filesystem with an access spy and asserts no credential path is ever opened OR
// statted — not merely that a seeded secret is absent from the output. It also
// asserts doctor did real work (it reached the home and plugins) and that the
// output records only WHERE a credential comes from, never the secret.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DefaultDoctorInventory,
  formatDoctorReport,
  runDoctor,
  type DoctorFs,
  type HarnessDescriptor,
} from "../src/doctor.ts";
import { FakeDriver } from "../../workflow/src/drivers/fake.ts";
import { RecordingGitRunner } from "../../workflow/test/support/git-runner.ts";
import { workspaceWriteGrant } from "@afw/workflow";
import { Cli } from "../src/runner.ts";

const SECRET = "SECRET-TOKEN-must-never-appear-0xdeadbeef";

function tmp(label: string): string {
  const base = process.env.AFW_WORK_ROOT ? path.join(process.env.AFW_WORK_ROOT, "suites") : path.join(os.tmpdir(), "afw-suites");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, `doctor-${label}-`));
}

/** A harness home with a plugin, a (non-secret) config marker and a SEEDED credential file. */
function seedHarness(root: string, id: string): { descriptor: HarnessDescriptor; credentialPath: string } {
  const home = path.join(root, id);
  mkdirSync(path.join(home, "plugins"), { recursive: true });
  writeFileSync(path.join(home, "plugins", "terse-mode.js"), "// terse\n");
  writeFileSync(path.join(home, "plugins", "compress-logs.js"), "// compress\n");
  writeFileSync(path.join(home, "config.json"), JSON.stringify({ authMethod: "config" }));
  const credentialPath = path.join(home, "auth");
  writeFileSync(credentialPath, SECRET); // the secret doctor must never open
  return {
    descriptor: {
      id,
      executable: "nonexistent-harness-binary",
      home,
      transports: [
        { transport: "api", sourceEnvVar: "DOCTOR_TEST_API_KEY", sourceConfigPath: path.join(home, "config.json") },
        { transport: "oauth", sourceConfigPath: path.join(home, "missing.json") },
      ],
      credentialPaths: [credentialPath],
      pluginsDir: path.join(home, "plugins"),
    },
    credentialPath,
  };
}

/** A spying filesystem that records every path touched through any method. */
function spyFs(): { fs: DoctorFs; touched: string[] } {
  const touched: string[] = [];
  const fs: DoctorFs = {
    exists: (p) => {
      touched.push(p);
      return existsSync(p);
    },
    readText: (p) => {
      touched.push(p);
      return readFileSync(p, "utf8");
    },
    list: (p) => {
      touched.push(p);
      try {
        return readdirSync(p);
      } catch {
        return [];
      }
    },
  };
  return { fs, touched };
}

describe("afw doctor (spec section 10, BYOK)", () => {
  test("doctor NEVER opens or stats a credential file, yet still reaches the home and plugins", async () => {
    const root = tmp("nocred");
    const { descriptor, credentialPath } = seedHarness(root, "claude-cli");
    const { fs, touched } = spyFs();
    const inventory = new DefaultDoctorInventory({
      harnesses: [descriptor],
      fs,
      version: () => "1.2.3",
      env: {},
    });
    const report = await runDoctor(inventory);

    // The decisive assertion: the credential path is never touched by ANY fs call.
    expect(touched).not.toContain(credentialPath);
    // Doctor still did real work: it reached the home and the plugins directory.
    expect(touched).toContain(descriptor.home);
    expect(touched.some((p) => p.endsWith("plugins"))).toBe(true);
    // The seeded secret never appears anywhere in the report output.
    expect(formatDoctorReport(report)).not.toContain(SECRET);
    expect(JSON.stringify(report)).not.toContain(SECRET);
  });

  test("doctor records only WHERE a credential comes from (env name, config presence, or auth-required)", async () => {
    const root = tmp("source");
    const { descriptor } = seedHarness(root, "claude-cli");
    const inventory = new DefaultDoctorInventory({
      harnesses: [descriptor],
      fs: {
        exists: (p) => existsSync(p),
        readText: (p) => readFileSync(p, "utf8"),
        list: (p) => {
          try {
            return readdirSync(p);
          } catch {
            return [];
          }
        },
      },
      version: () => "9.9.9",
      env: { DOCTOR_TEST_API_KEY: "present" }, // presence only; the value is never recorded
    });
    const report = await runDoctor(inventory);
    const h = report.harnesses[0]!;
    expect(h.installed).toBe(true);
    expect(h.version).toBe("9.9.9");
    // api: env var is present -> `env:<NAME>` (the NAME, never the value).
    expect(h.credentialSources).toContainEqual({ transport: "api", source: "env:DOCTOR_TEST_API_KEY" });
    // oauth: no env, config path missing -> auth-required.
    expect(h.credentialSources).toContainEqual({ transport: "oauth", source: "auth-required" });
    // The env VALUE is never leaked into the source label.
    expect(JSON.stringify(report)).not.toContain("present");
    // Plugin signals are detected by name, not by reading secrets.
    expect(report.terseStylePlugins).toContain("claude-cli:terse-mode.js");
    expect(report.externalCompressors).toContain("claude-cli:compress-logs.js");
  });

  test("an uninstalled harness reports not installed / unknown version", async () => {
    const inventory = new DefaultDoctorInventory({
      harnesses: [
        {
          id: "codex",
          executable: "nonexistent",
          home: path.join(tmp("absent"), "no-such-home"),
          transports: [{ transport: "api", sourceEnvVar: "ABSENT_VAR" }],
          credentialPaths: [],
        },
      ],
      fs: { exists: (p) => existsSync(p), readText: (p) => readFileSync(p, "utf8"), list: () => [] },
      version: () => undefined,
      env: {},
    });
    const report = await runDoctor(inventory);
    expect(report.harnesses[0]).toMatchObject({ id: "codex", installed: false, version: "unknown" });
  });

  test("the afw doctor command formats the credential-free report", async () => {
    const root = tmp("cmd");
    const { descriptor } = seedHarness(root, "claude-cli");
    const cli = new Cli({
      workRoot: root,
      projectPolicy: workspaceWriteGrant(),
      drivers: { fake: new FakeDriver() },
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      stdout: () => undefined,
      stderr: () => undefined,
      doctorInventory: new DefaultDoctorInventory({
        harnesses: [descriptor],
        fs: { exists: (p) => existsSync(p), readText: (p) => readFileSync(p, "utf8"), list: (p) => { try { return readdirSync(p); } catch { return []; } } },
        version: () => "3.1.4",
        env: {},
      }),
    });
    const res = await cli.exec(["doctor"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("credential files are never read");
    expect(res.out).toContain("claude-cli: installed · version 3.1.4");
    expect(res.out).not.toContain(SECRET);
  });

  test("the afw doctor command without an inventory refuses as an input error", async () => {
    const cli = new Cli({
      workRoot: tmp("no-inv"),
      projectPolicy: workspaceWriteGrant(),
      drivers: { fake: new FakeDriver() },
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      stdout: () => undefined,
      stderr: () => undefined,
    });
    const res = await cli.exec(["doctor"]);
    expect(res.code).toBe(2);
    expect(res.err).toContain("requires a harness inventory");
  });
});
