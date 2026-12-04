// Self-tests for the Tier 0 checks.
//
// Every check is exercised against a clean fixture that passes and a failing
// fixture that fails. The forbidden-names, line-ending and secret negative cases
// are GENERATED at test time under the validated external work root and removed
// in a finally block, so no forbidden token or credential-shaped string ever
// enters the repository or outlives the test.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, rmSync, cpSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { build } from "@afw/build";
import { scan } from "../src/walk.ts";
import { runCheck, runChecks, runOneCheck, allPassed, aggregateCheckIds } from "../src/run.ts";
import { CHECKS } from "../src/registry.ts";
import { MANDATORY_CHECK_IDS } from "../src/mandatory.ts";
import { repoRoot } from "../src/repo.ts";
import { repositoryDriftAvailable } from "../src/checks/build-drift.ts";
import {
  fingerprint,
  parsePlaintextTokens,
  parsePlaintextList,
  renderFingerprintsFile,
  parseFingerprintsFile,
  candidateTokens,
} from "../src/fingerprint.ts";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import type { Check, ScanContext } from "../src/types.ts";

// The default-budget sweep: a test or hook whose slowest plain duration (three runs on Windows, one on WSL2)
// was 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit
// budget of at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_240_S = 240_000;

const FIXTURES = resolve(import.meta.dir, "..", "test-fixtures");
const REPO_ROOT = repoRoot();

// Explicit budgets for the two tests that run over the whole repository (the
// full `afw-checks all` aggregate, and the repository-mode build-drift lane that
// runs a full `afw build --check` of the real plugin). Both outgrow bun's default
// 5000 ms per-test budget, and hosted CI runs the suite without a `--timeout`
// flag, so each declares its own. Measured on fresh clean checkouts with
// regenerated roots: on the Windows runner the aggregate took 12.3 to 19.0 s (alone
// and inside the full tier-1 run), on Linux (WSL2, ext4) 19.9 s alone and 30.1 s
// under concurrent load; the repository-mode build-drift test took 0.3 to 4.1 s
// alone and up to 6.2 s inside the full Windows tier-1 run. Each budget is more than
// three times the slowest observed run of its test; the assertions are unchanged. Both
// runs bundle the fixture MCP server once, so each budget is also above the bundler's
// own 30 s bound (packages/build/src/source.ts): a stuck bundler fails on that bound,
// naming itself, first. The repository-mode build-drift test, re-measured with the bound
// (three runs alone, three beside a second full `bun test packages`, three beside it plus
// 16 CPU-bound processes): Windows 2 098 / 1 238 / 1 101, 1 975 / 1 625 / 1 465 and
// 6 563 / 3 807 / 5 510 ms; WSL2 484 / 254 / 245, 281 / 498 / 295 and 1 172 / 898 / 777 ms.
const REPOSITORY_AGGREGATE_TIMEOUT_MS = 120_000;
const REPOSITORY_BUILD_TIMEOUT_MS = 60_000;

/** The validated external work root (off the system drive, outside the repo). */
function workRootTmp(): string {
  const { workRoot } = resolveWorkRoot();
  const base = join(workRoot, "tmp");
  mkdirSync(base, { recursive: true });
  return base;
}

/** Create a temporary directory, run `fn`, and always remove the directory. */
function withTemp<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(workRootTmp(), "afw-checks-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function write(dir: string, rel: string, contents: string): void {
  const abs = join(dir, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, contents);
}

function ctxFor(dir: string, options?: ScanContext["options"]): ScanContext {
  const ctx = scan(dir, { isRepoRoot: false });
  if (options) ctx.options = options;
  return ctx;
}

// Checks with committed clean + failing fixtures. `build-drift` is NOT in this
// list: a byte-exact committed target tree goes stale on every emitter change, so
// its clean + failing fixtures are GENERATED at test time from the committed
// plugin source via the real `@afw/build` (see the `build-drift` describe below).
const FIXTURE_CHECKS = [
  "frontmatter",
  "name-folder",
  "description",
  "size",
  "links",
  "shell-lint",
  "licences",
  "provenance",
  "pinned-knowledge",
  "instruction-contract",
  "risk-scan",
];

describe("committed fixtures", () => {
  for (const id of FIXTURE_CHECKS) {
    it(`${id}: clean fixture passes`, () => {
      const result = runCheck(id, ctxFor(join(FIXTURES, id, "clean")));
      expect(result.findings).toEqual([]);
      expect(result.ok).toBe(true);
    });
    it(`${id}: failing fixture fails`, () => {
      const result = runCheck(id, ctxFor(join(FIXTURES, id, "failing")));
      expect(result.ok).toBe(false);
      expect(result.findings.length).toBeGreaterThan(0);
    });
  }
});

describe("name-folder", () => {
  it("flags a manifest whose schema id differs from its folder", () => {
    withTemp((dir) => {
      write(dir, "mismatch/pack.afw.yaml", "id: wrongid\ntitle: X\nplaybooks:\n  - a/b\nrequires:\n  - filesystem\n");
      const result = runCheck("name-folder", ctxFor(dir));
      expect(result.ok).toBe(false);
      expect(result.findings.some((f) => /wrongid/.test(f.message))).toBe(true);
    });
  });
  it("flags a skill with no frontmatter", () => {
    withTemp((dir) => {
      write(dir, "thing/SKILL.md", "# thing\n\nNo frontmatter here.\n");
      const result = runCheck("name-folder", ctxFor(dir));
      expect(result.ok).toBe(false);
    });
  });
});

describe("description", () => {
  it("flags a late trigger even when wording is otherwise valid", () => {
    const result = runCheck("description", ctxFor(join(FIXTURES, "description", "failing", "late")));
    expect(result.ok).toBe(false);
    expect(result.findings.some((f) => /trigger in the first/.test(f.message))).toBe(true);
  });
  it("accepts a description that opens with an action", () => {
    withTemp((dir) => {
      write(dir, "proof/SKILL.md", "---\nname: proof\ndescription: Count the lines in a file and verify the count.\n---\n# proof\n");
      const result = runCheck("description", ctxFor(dir));
      expect(result.ok).toBe(true);
    });
  });
});

describe("size", () => {
  it("budgets a shipped PLAYBOOK.md", () => {
    withTemp((dir) => {
      write(dir, "packs/p/pb/PLAYBOOK.md", "# pb\n" + "x".repeat(17 * 1024));
      const result = runCheck("size", ctxFor(dir));
      expect(result.ok).toBe(false);
      expect(result.findings.some((f) => /PLAYBOOK\.md/.test(f.file ?? ""))).toBe(true);
    });
  });
  it("flags an index-only overrun without a per-file overrun", () => {
    withTemp((dir) => {
      const desc = "Count lines and verify the result deterministically for entrypoint ".padEnd(1000, ".");
      for (let i = 0; i < 25; i++) {
        write(dir, `e${i}/SKILL.md`, `---\nname: e${i}\ndescription: ${desc}\n---\n# e${i}\n`);
      }
      const result = runCheck("size", ctxFor(dir));
      expect(result.ok).toBe(false);
      expect(result.findings.some((f) => /index footprint/.test(f.message))).toBe(true);
      expect(result.findings.some((f) => /per-file/.test(f.message))).toBe(false);
    });
  });
  it("counts an entrypoint description once across its manifest and SKILL.md", () => {
    withTemp((dir) => {
      const desc = "Count the lines in a file and verify the count.";
      write(dir, "plugin.afw.yaml", `id: afw\nversion: 0.1.0\nentrypoints:\n  - name: proof\n    path: entrypoints/proof\n    description: ${desc}\npacks:\n  - id: proof\n    enabledByDefault: true\nmcp: mcp.afw.yaml\nhooks: hooks.afw.yaml\nlicense: Apache-2.0\n`);
      write(dir, "entrypoints/proof/SKILL.md", `---\nname: proof\ndescription: ${desc}\n---\n# proof\n`);
      // The manifest entrypoint and the SKILL.md are one visible entrypoint; a
      // naive sum would double its description. Confirm a single oversize
      // description just over half the budget does not trip the index budget.
      const half = "a".repeat(11000);
      write(dir, "plugin.afw.yaml", `id: afw\nversion: 0.1.0\nentrypoints:\n  - name: proof\n    path: entrypoints/proof\n    description: ${half}\npacks:\n  - id: proof\n    enabledByDefault: true\nmcp: mcp.afw.yaml\nhooks: hooks.afw.yaml\nlicense: Apache-2.0\n`);
      write(dir, "entrypoints/proof/SKILL.md", `---\nname: proof\ndescription: ${half}\n---\n# proof\n`);
      const result = runCheck("size", ctxFor(dir));
      // 11000 counted once is under the 20000 index budget; counted twice (22000)
      // it would overrun. The per-file manifest stays under 16 KiB.
      expect(result.findings.some((f) => /index footprint/.test(f.message))).toBe(false);
    });
  });
});

describe("risk-scan runner parsing", () => {
  function scanShell(contents: string): ReturnType<typeof runCheck> {
    return withTemp((dir) => {
      write(dir, "run.sh", `#!/usr/bin/env bash\nset -euo pipefail\n${contents}\n`);
      return runCheck("risk-scan", ctxFor(dir));
    });
  }
  it("accepts a pinned package", () => {
    expect(scanShell("bunx sample@1.2.3").ok).toBe(true);
  });
  it("accepts an option-prefixed pinned package", () => {
    expect(scanShell("bunx --bun sample@1.2.3").ok).toBe(true);
  });
  it("accepts a pinned scoped package", () => {
    expect(scanShell("bunx @scope/sample@3.1.0").ok).toBe(true);
  });
  it("flags an option-prefixed unpinned package", () => {
    expect(scanShell("bunx --bun sample").ok).toBe(false);
  });
  it("flags an unpinned scoped package", () => {
    expect(scanShell("npx @scope/sample").ok).toBe(false);
  });
  it("flags a tag that is not an exact version", () => {
    expect(scanShell("bunx sample@latest").ok).toBe(false);
  });
});

describe("secrets", () => {
  it("clean fixture passes", () => {
    const result = runCheck("secrets", ctxFor(join(FIXTURES, "secrets", "clean")));
    expect(result.findings).toEqual([]);
  });
  it("fails on a generated AWS-access-key shape", () => {
    withTemp((dir) => {
      const key = "AKIA" + "ABCDEFGHIJKLMNOP";
      write(dir, "leak.txt", `aws_key = ${key}\n`);
      const result = runCheck("secrets", ctxFor(dir));
      expect(result.ok).toBe(false);
    });
  });
  it("fails on a named account id", () => {
    withTemp((dir) => {
      const acct = "9" + "01234567890"; // 12-digit account-id shape, assembled
      write(dir, "config.env", `account_id=${acct}\n`);
      const result = runCheck("secrets", ctxFor(dir));
      expect(result.ok).toBe(false);
      expect(result.findings.some((f) => /account identifier/.test(f.message))).toBe(true);
    });
  });
  it("fails on a quoted JSON credential value", () => {
    withTemp((dir) => {
      const value = "Ab12" + "Cd34".repeat(7); // 32 chars, mixed letters + digits
      write(dir, "config.json", `{\n  "api_key": "${value}"\n}\n`);
      const result = runCheck("secrets", ctxFor(dir));
      expect(result.ok).toBe(false);
      expect(result.findings.some((f) => /credential-named secret value/.test(f.message))).toBe(true);
    });
  });
  it("does not report the value text in a finding", () => {
    withTemp((dir) => {
      const value = "Ab12" + "Cd34".repeat(7);
      write(dir, "config.json", `{ "api_key": "${value}" }\n`);
      const result = runCheck("secrets", ctxFor(dir));
      for (const f of result.findings) expect(f.message.includes(value)).toBe(false);
    });
  });
});

describe("line-endings", () => {
  it("clean fixture passes", () => {
    const result = runCheck("line-endings", ctxFor(join(FIXTURES, "line-endings", "clean")));
    expect(result.findings).toEqual([]);
  });
  it("fails on generated CRLF content (never committed)", () => {
    withTemp((dir) => {
      write(dir, "crlf.txt", "line one\r\nline two\r\n");
      const result = runCheck("line-endings", ctxFor(dir));
      expect(result.ok).toBe(false);
    });
  });
});

describe("forbidden-names", () => {
  it("clean fixture passes with a live fingerprint set", () => {
    withTemp((dir) => {
      const fpFile = join(dir, "forbidden-names.sha256");
      writeFileSync(fpFile, renderFingerprintsFile(["madeuptokenxyz"]));
      const result = runCheck(
        "forbidden-names",
        ctxFor(join(FIXTURES, "forbidden-names", "clean"), { forbiddenFingerprintsPath: fpFile }),
      );
      expect(result.findings).toEqual([]);
    });
  });

  it("fails on a scoped scan with an injected token (token never committed)", () => {
    withTemp((dir) => {
      const token = `afwtest${Math.random().toString(36).slice(2, 10)}`;
      const fpFile = join(dir, "forbidden-names.sha256");
      writeFileSync(fpFile, renderFingerprintsFile([token]));
      const content = join(dir, "content");
      mkdirSync(content, { recursive: true });
      writeFileSync(join(content, "offending.md"), `# Doc\n\nThis names ${token} which is forbidden.\n`);
      const result = runCheck("forbidden-names", ctxFor(content, { forbiddenFingerprintsPath: fpFile }));
      expect(result.ok).toBe(false);

      const empty = join(dir, "other.sha256");
      writeFileSync(empty, renderFingerprintsFile(["somethingelse"]));
      const pass = runCheck("forbidden-names", ctxFor(content, { forbiddenFingerprintsPath: empty }));
      expect(pass.findings).toEqual([]);
    });
  });

  it("matches an underscore token against its own text", () => {
    withTemp((dir) => {
      const token = `afw_stem${Math.random().toString(36).slice(2, 6)}`;
      const fpFile = join(dir, "fp.sha256");
      writeFileSync(fpFile, renderFingerprintsFile([token]));
      write(dir, "c/a.txt", `value = ${token}\n`);
      const result = runCheck("forbidden-names", ctxFor(join(dir, "c"), { forbiddenFingerprintsPath: fpFile }));
      expect(result.ok).toBe(false);
    });
  });

  it("fails when the policy is empty", () => {
    withTemp((dir) => {
      const fpFile = join(dir, "empty.sha256");
      writeFileSync(fpFile, renderFingerprintsFile([]));
      write(dir, "c/a.txt", "ordinary content\n");
      const result = runCheck("forbidden-names", ctxFor(join(dir, "c"), { forbiddenFingerprintsPath: fpFile }));
      expect(result.ok).toBe(false);
      expect(result.findings.some((f) => /empty/.test(f.message))).toBe(true);
    });
  });

  it("reports a tracked path it could not read", () => {
    withTemp((dir) => {
      const fpFile = join(dir, "fp.sha256");
      writeFileSync(fpFile, renderFingerprintsFile(["madeuptokenxyz"]));
      write(dir, "c/a.txt", "ordinary content\n");
      const ctx = ctxFor(join(dir, "c"), { forbiddenFingerprintsPath: fpFile });
      ctx.unreadable = ["c/locked.bin"];
      const result = runCheck("forbidden-names", ctx);
      expect(result.ok).toBe(false);
      expect(result.findings.some((f) => /could not be read/.test(f.message))).toBe(true);
    });
  });

  it("rejects an in-repository plaintext list", () => {
    withTemp((dir) => {
      const fpFile = join(dir, "fp.sha256");
      writeFileSync(fpFile, renderFingerprintsFile(["madeuptokenxyz"]));
      write(dir, "c/a.txt", "ordinary content\n");
      const insideRepo = join(REPO_ROOT, "packages", "checks", "forbidden-names.txt");
      const result = runCheck(
        "forbidden-names",
        ctxFor(join(dir, "c"), { forbiddenFingerprintsPath: fpFile, forbiddenPlaintextPath: insideRepo }),
      );
      expect(result.ok).toBe(false);
      expect(result.findings.some((f) => /OUTSIDE the repository/.test(f.message))).toBe(true);
    });
  });
});

describe("pinned-knowledge", () => {
  it("returns a finding (not a throw) on a null manifest", () => {
    withTemp((dir) => {
      write(dir, "pinned-knowledge.json", "null\n");
      const result = runCheck("pinned-knowledge", ctxFor(dir));
      expect(result.ok).toBe(false);
      expect(result.findings.length).toBeGreaterThan(0);
    });
  });
});

describe("provenance", () => {
  it("flags a non-original origin independently of licence headers", () => {
    withTemp((dir) => {
      write(dir, "provenance.afw.json", '{ "entries": [ { "path": "a.md", "origin": "third-party" } ] }\n');
      write(dir, "a.md", "# A\n\nContent.\n");
      const result = runCheck("provenance", ctxFor(dir));
      expect(result.ok).toBe(false);
      expect(result.findings.some((f) => /original work/.test(f.message))).toBe(true);
    });
  });
  it("flags a stale provenance entry", () => {
    withTemp((dir) => {
      write(dir, "provenance.afw.json", '{ "entries": [ { "path": "gone.md", "origin": "original" } ] }\n');
      const result = runCheck("provenance", ctxFor(dir));
      expect(result.ok).toBe(false);
      expect(result.findings.some((f) => /not found/.test(f.message))).toBe(true);
    });
  });
});

describe("instruction-contract", () => {
  it("discovers a stale surface mentioning a changed tool", () => {
    const result = runCheck("instruction-contract", ctxFor(join(FIXTURES, "instruction-contract", "source-change")));
    expect(result.ok).toBe(false);
    expect(result.findings.some((f) => /unlisted\.md/.test(f.file ?? "") && /afwtool_demo/.test(f.message))).toBe(true);
  });
});

describe("build-drift", () => {
  // The fixture ships only an original plugin SOURCE (no byte-exact committed
  // targets, which would go stale on every emitter change). Each case builds its
  // reference `targets/` at setup time with the real `@afw/build` generator — the
  // same one the lane's `afw build --check` uses — into a throwaway mini-repo
  // under the external work root, laid out exactly like the repository
  // (`<root>/plugins/afw` + `<root>/targets/`).
  const SOURCE = join(FIXTURES, "build-drift", "plugins", "afw");
  let base: string;
  let cleanRoot: string;
  let failingRoot: string;
  // The single generated file the failing case mutates (exactly one), reported
  // as the committed-tree path `targets/<target>/<plugin>/<path>`.
  const DRIFTED_REL = join("targets", "portable", "afw", "catalog.json");

  /** Lay out a mini-repo: copy the plugin source and generate its targets/. */
  function layout(root: string): void {
    const pluginDir = join(root, "plugins", "afw");
    mkdirSync(dirname(pluginDir), { recursive: true });
    cpSync(SOURCE, pluginDir, { recursive: true });
    build({ sourceDir: pluginDir, outDir: join(root, "targets") });
  }

  // Hook budget: it lays out a clean and a drifted copy of the generated targets; the file's setup and hooks together took at most 416 ms plain on Windows and 247 ms on WSL2.
  beforeAll(() => {
    base = mkdtempSync(join(workRootTmp(), "afw-build-drift-"));
    // CLEAN: freshly generated targets, so a fresh `afw build` reproduces them.
    cleanRoot = join(base, "clean");
    layout(cleanRoot);
    // FAILING: the same freshly generated targets with EXACTLY ONE file mutated,
    // so a fresh `afw build` no longer reproduces it.
    failingRoot = join(base, "failing");
    layout(failingRoot);
    const drifted = join(failingRoot, DRIFTED_REL);
    writeFileSync(drifted, readFileSync(drifted, "utf8") + "\n", "utf8");
  }, BUDGET_30_S);

  // Hook budget: it removes those copies; the file's setup and hooks together took at most 416 ms plain on Windows and 247 ms on WSL2.
  afterAll(() => {
    if (base) rmSync(base, { recursive: true, force: true });
  }, BUDGET_30_S);

  it("clean fixture passes: freshly built targets/ match `afw build --check`", () => {
    const result = runCheck("build-drift", ctxFor(cleanRoot));
    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("fails on a drifted reference target, naming the one changed file", () => {
    const result = runCheck("build-drift", ctxFor(failingRoot));
    expect(result.ok).toBe(false);
    expect(result.findings.some((f) => /drift/.test(f.message))).toBe(true);
    expect(result.findings.some((f) => /catalog\.json/.test(f.file ?? ""))).toBe(true);
    // Exactly one file was mutated, so exactly one drift is reported, and it names
    // that file under its committed-tree path.
    expect(result.findings.length).toBe(1);
    expect(result.findings[0]!.file).toBe("targets/portable/afw/catalog.json");
  });

  // Plain: 559 / 605 / 622 ms on Windows, 219 ms on WSL2; spawns processes.
  it("verifies the committed targets/ against a fresh `afw build` (repository mode)", () => {
    // The real repository ships committed target roots, so the lane is active over
    // the real tree and decides drift exactly as `afw build --check` does: green =
    // no drift.
    expect(repositoryDriftAvailable(REPO_ROOT)).toBe(true);
    const [result] = runChecks(REPO_ROOT, { only: ["build-drift"], isRepoRoot: true });
    expect(result?.ok).toBe(true);
    expect(result?.findings).toEqual([]);
  }, REPOSITORY_BUILD_TIMEOUT_MS);
});

describe("aggregate validation", () => {
  it("catches a check that throws without losing the report", () => {
    withTemp((dir) => {
      write(dir, "a.txt", "content\n");
      const thrower: Check = { id: "x", title: "x", run: () => { throw new Error("boom"); } };
      const result = runOneCheck(thrower, scan(dir));
      expect(result.ok).toBe(false);
      expect(result.findings[0]!.message).toMatch(/threw/);
    });
  });

  it("emits a failed result for a missing mandatory check and keeps the full set", () => {
    const removed = CHECKS.findIndex((c) => c.id === "build-drift");
    const [saved] = CHECKS.splice(removed, 1);
    try {
      const results = withTemp((dir) => {
        write(dir, "a.txt", "content\n");
        return runChecks(dir, { isRepoRoot: false });
      });
      const ids = results.map((r) => r.id);
      expect(ids).toEqual(aggregateCheckIds());
      const bd = results.find((r) => r.id === "build-drift");
      expect(bd?.ok).toBe(false);
      expect(bd?.findings[0]!.message).toMatch(/not registered/);
    } finally {
      CHECKS.splice(removed, 0, saved!);
    }
  });

  it("emits a failed result for a duplicate check id", () => {
    CHECKS.push({ ...CHECKS.find((c) => c.id === "secrets")! });
    try {
      const results = withTemp((dir) => {
        write(dir, "a.txt", "content\n");
        return runChecks(dir, { isRepoRoot: false });
      });
      const dup = results.find((r) => r.id === "secrets");
      expect(dup?.ok).toBe(false);
      expect(dup?.findings[0]!.message).toMatch(/registered 2 times/);
    } finally {
      CHECKS.pop();
    }
  });

  it("the aggregate id set covers every mandatory check once", () => {
    const ids = aggregateCheckIds();
    for (const id of MANDATORY_CHECK_IDS) {
      expect(ids.filter((x) => x === id).length).toBe(1);
    }
  });
});

describe("fingerprint helpers", () => {
  it("parses plaintext tokens, skipping comments and blanks", () => {
    const tokens = parsePlaintextTokens("# comment\nAlpha\n\n  Beta  \nalpha\n");
    expect(tokens).toEqual(["alpha", "beta"]);
  });
  it("rejects an unsupported entry explicitly", () => {
    const { tokens, invalid } = parsePlaintextList("alpha\na name with spaces\nbeta\n");
    expect(tokens).toEqual(["alpha", "beta"]);
    expect(invalid.length).toBe(1);
  });
  it("round-trips fingerprints through the file format", () => {
    const body = renderFingerprintsFile(["one", "two"]);
    const set = parseFingerprintsFile(body);
    expect(set.has(fingerprint("one"))).toBe(true);
    expect(set.has(fingerprint("two"))).toBe(true);
    expect(set.size).toBe(2);
  });
  it("yields hyphen and underscore sub-sequences as candidates", () => {
    const cands = new Set(candidateTokens("alpha-beta gamma_delta"));
    expect(cands.has("alpha")).toBe(true);
    expect(cands.has("alpha-beta")).toBe(true);
    expect(cands.has("gamma")).toBe(true);
    expect(cands.has("gamma_delta")).toBe(true);
  });
});

describe("committed forbidden-names fingerprints", () => {
  const fpPath = join(REPO_ROOT, "scripts", "forbidden-names.sha256");

  it("exists, embeds no plaintext, and holds only digests", () => {
    expect(existsSync(fpPath)).toBe(true);
    const body = readFileSync(fpPath, "utf8");
    const digests = parseFingerprintsFile(body);
    expect(digests.size).toBeGreaterThan(0);
    for (const raw of body.split("\n")) {
      const line = raw.trim();
      if (line.length === 0 || line.startsWith("#")) continue;
      expect(/^[0-9a-f]{64}$/.test(line)).toBe(true);
    }
  });

  it("is in sync with the external plaintext list when available", () => {
    const plPath = process.env.AFW_FORBIDDEN_NAMES_FILE?.trim();
    if (!plPath || !existsSync(plPath)) return; // skipped when the list is absent
    const committed = parseFingerprintsFile(readFileSync(fpPath, "utf8"));
    const fresh = new Set(parsePlaintextTokens(readFileSync(plPath, "utf8")).map(fingerprint));
    expect(committed).toEqual(fresh);
  });
});

describe("repository-wide aggregate", () => {
  // Plain: 13469 / 13936 / 14072 ms on Windows, 19334 ms on WSL2; spawns processes.
  it("afw-checks all is green over the repository root", () => {
    const results = runChecks(REPO_ROOT, { isRepoRoot: true });
    const failures = results.filter((r) => !r.ok);
    if (failures.length > 0) {
      const detail = failures
        .map((r) => `${r.id}: ${r.findings.map((f) => `${f.file ?? ""} ${f.message}`).join("; ")}`)
        .join("\n");
      throw new Error(`checks failed over the repo:\n${detail}`);
    }
    expect(allPassed(results)).toBe(true);
    // Repository-mode build-drift is now active: it delegates to the public
    // `afw build --check` over the committed targets/, so green here includes a
    // verified no-drift result for the committed roots.
    expect(results.map((r) => r.id)).toEqual(aggregateCheckIds());
  }, BUDGET_240_S);
});

// Hook budget: it sweeps the work root's scratch directories; the file's setup and hooks together took at most 416 ms plain on Windows and 247 ms on WSL2.
afterAll(() => {
  // Best-effort sweep in case a test was interrupted before its finally ran.
  try {
    const base = join(resolveWorkRoot().workRoot, "tmp");
    if (!existsSync(base)) return;
    for (const entry of readdirSync(base)) {
      if (entry.startsWith("afw-checks-")) {
        rmSync(join(base, entry), { recursive: true, force: true });
      }
    }
  } catch {
    // ignore
  }
}, BUDGET_30_S);
