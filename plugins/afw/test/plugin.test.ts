// Conformance for the proof plugin source (plugins/afw).
//
// Every authored manifest validates against @afw/schemas; the entrypoint obeys
// the name=folder and description-limit rules; the pack, playbook, MCP and hook
// references are internally consistent; and the deterministic checker follows the
// shared CLI contract (receipt shape, non-zero on a wrong count, a failed receipt
// with the artifact digest on malformed input, output-contract validation, and a
// passing `--self-test`). The one shared hook implementation denies out-of-worktree
// writes through each emitted adapter, and the installed checker command and MCP
// launch resolve from an isolated install root.
//
// All generated-at-runtime state is written under the validated external work
// root (via the env bootstrap, which fails closed when AFW_WORK_ROOT is unset);
// nothing lands on the system drive or in the committed tree.

import { describe, expect, test } from "bun:test";
import { validate, formatErrors, loadYaml, parseYaml } from "@afw/schemas";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync, mkdirSync, cpSync } from "node:fs";
import { join, basename, resolve, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { bootstrapEnv } from "../../../scripts/env-bootstrap.ts";
import {
  decide,
  isInside,
  HOOK_MARKER,
  HANDLER_ID,
} from "../hooks/deny-outside-worktree.mjs";
import { countLines } from "../packs/proof/playbooks/line-count/scripts/check.mjs";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const PLUGIN_ROOT = join(import.meta.dir, "..");
const p = (...parts: string[]) => join(PLUGIN_ROOT, ...parts);

const CHECKER = p("packs", "proof", "playbooks", "line-count", "scripts", "check.mjs");
const HOOK = p("hooks", "deny-outside-worktree.mjs");

function load<T = Record<string, unknown>>(rel: string): T {
  return loadYaml(p(rel)) as T;
}

/**
 * A fresh temp directory under the VALIDATED external work root. `bootstrapEnv`
 * fails closed when AFW_WORK_ROOT is unset or unusable, so no fixture can land on
 * the system drive or in the repository.
 */
function scratch(prefix: string): string {
  const env = bootstrapEnv();
  const base = join(env.dirs.tmp, "afw-plugin-tests");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

// ---- Schema validation of every authored manifest ----

describe("every authored manifest validates against @afw/schemas", () => {
  const cases: Array<[Parameters<typeof validate>[0], string]> = [
    ["plugin", "plugin.afw.yaml"],
    ["mcp", "mcp.afw.yaml"],
    ["hooks", "hooks.afw.yaml"],
    ["pack", "packs/proof/pack.afw.yaml"],
    ["playbook", "packs/proof/playbooks/line-count/playbook.afw.yaml"],
  ];
  for (const [key, rel] of cases) {
    test(`${rel} validates as '${key}'`, () => {
      const result = validate(key, load(rel));
      if (!result.ok) throw new Error(`${rel}: ${formatErrors(result.errors)}`);
      expect(result.ok).toBe(true);
    });
  }
});

// ---- Entrypoint: name = folder, and the description-limit rule ----

interface PluginManifest {
  id: string;
  version: string;
  license: string;
  entrypoints: Array<{ name: string; path: string; description: string }>;
  packs: Array<{ id: string; enabledByDefault: boolean }>;
  mcp: string;
  hooks: string;
}

const plugin = load<PluginManifest>("plugin.afw.yaml");
const entry = plugin.entrypoints[0]!;

/** The description-limit rule: non-empty, within the schema max, with the
 *  trigger (the leading sentence) inside the first 60 characters, phrased
 *  non-coercively. */
const COERCIVE = [
  "always use",
  "you must",
  "must use",
  "must always",
  "never skip",
  "do not skip",
  "required to use",
  "you should always",
  "critical:",
];

function descriptionLimitErrors(description: string): string[] {
  const errors: string[] = [];
  if (description.length < 1) errors.push("description is empty");
  if (description.length > 1024) errors.push(`description exceeds 1024 chars (${description.length})`);
  const firstStop = description.indexOf(".");
  const trigger = firstStop === -1 ? description : description.slice(0, firstStop + 1);
  if (trigger.trim().length < 1) errors.push("trigger (leading sentence) is empty");
  if (trigger.length > 60) errors.push(`trigger is not within the first 60 chars (${trigger.length})`);
  const lower = description.toLowerCase();
  for (const phrase of COERCIVE) {
    if (lower.includes(phrase)) errors.push(`coercive phrasing: "${phrase}"`);
  }
  return errors;
}

describe("the proof entrypoint", () => {
  test("there is exactly one entrypoint, named 'proof'", () => {
    expect(plugin.entrypoints).toHaveLength(1);
    expect(entry.name).toBe("proof");
  });

  test("the skill folder name equals the entrypoint name", () => {
    expect(basename(entry.path)).toBe(entry.name);
    expect(existsSync(p(entry.path))).toBe(true);
  });

  test("the skill file exists and its frontmatter name equals the folder name", () => {
    const skillPath = p(entry.path, "SKILL.md");
    expect(existsSync(skillPath)).toBe(true);
    const text = readFileSync(skillPath, "utf8");
    const match = text.match(/^---\n([\s\S]*?)\n---/);
    expect(match).not.toBeNull();
    const frontmatter = parseYaml(match![1]!) as { name?: string; description?: string };
    expect(frontmatter.name).toBe(entry.name);
    expect(typeof frontmatter.description).toBe("string");
    expect(descriptionLimitErrors(frontmatter.description!)).toEqual([]);
  });

  test("the entrypoint description passes the description-limit rule", () => {
    const errors = descriptionLimitErrors(entry.description);
    if (errors.length > 0) throw new Error(errors.join("; "));
    expect(errors).toEqual([]);
  });
});

// ---- Internal reference consistency across the manifests ----

describe("the manifests reference each other consistently", () => {
  test("the plugin enables the proof pack and points at the mcp/hooks files", () => {
    expect(plugin.packs.some((x) => x.id === "proof" && x.enabledByDefault)).toBe(true);
    expect(existsSync(p(plugin.mcp))).toBe(true);
    expect(existsSync(p(plugin.hooks))).toBe(true);
  });

  test("the pack lists the line-count playbook that exists on disk", () => {
    const pack = load<{ id: string; playbooks: string[] }>("packs/proof/pack.afw.yaml");
    expect(pack.id).toBe("proof");
    expect(pack.playbooks).toContain("proof/line-count");
    expect(existsSync(p("packs/proof/playbooks/line-count/playbook.afw.yaml"))).toBe(true);
    expect(existsSync(p("packs/proof/playbooks/line-count/PLAYBOOK.md"))).toBe(true);
  });

  test("the playbook id, revision and checker script resolve", () => {
    const playbook = load<{ id: string; revision: number; checker: { script: string } }>(
      "packs/proof/playbooks/line-count/playbook.afw.yaml",
    );
    expect(playbook.id).toBe("proof/line-count");
    expect(playbook.revision).toBe(1);
    expect(existsSync(p("packs/proof/playbooks/line-count", playbook.checker.script))).toBe(true);
  });

  test("the hooks manifest binds the shared handler id", () => {
    const hooks = load<{ events: Array<{ event: string; handler: string }> }>("hooks.afw.yaml");
    expect(hooks.events.every((e) => e.handler === HANDLER_ID)).toBe(true);
    expect(existsSync(p("hooks/deny-outside-worktree.mjs"))).toBe(true);
  });
});

// ---- The documented line definition ----

describe("countLines follows the documented line definition", () => {
  test("an empty file has zero lines", () => {
    expect(countLines("")).toBe(0);
  });

  test("line feeds delimit lines; a final unterminated line still counts", () => {
    expect(countLines("a\nb\nc\n")).toBe(3);
    expect(countLines("a\nb\nc")).toBe(3);
    expect(countLines("solo")).toBe(1);
  });

  test("a CRLF file counts the same as its LF form", () => {
    expect(countLines("a\r\nb\r\nc")).toBe(countLines("a\nb\nc"));
    expect(countLines("a\r\nb\r\n")).toBe(2);
  });

  test("a standalone carriage return starts no new line", () => {
    expect(countLines("alpha\rbeta")).toBe(1);
    expect(countLines("a\rb\rc")).toBe(1);
    expect(countLines("a\rb\n")).toBe(1);
  });
});

// ---- The deterministic checker follows the shared CLI contract ----

function runChecker(args: string[], opts: { input?: string; cwd?: string } = {}) {
  return spawnSync("node", [CHECKER, ...args], {
    encoding: "utf8",
    input: opts.input ?? "",
    cwd: opts.cwd,
  });
}

describe("the proof/line-count checker (shared CLI contract)", () => {
  // Plain: 77 / 79 / 90 ms on Windows, 33 ms on WSL2; spawns processes.
  test("--self-test runs known-good, known-bad and carriage-return fixtures and exits 0", () => {
    const run = runChecker(["--self-test"]);
    if (run.status !== 0) throw new Error(`self-test failed: ${run.stdout} ${run.stderr}`);
    expect(run.status).toBe(0);
    const report = JSON.parse(run.stdout) as { ok: boolean; cr: { outcome: string } };
    expect(report.ok).toBe(true);
    expect(report.cr.outcome).toBe("pass");
  }, BUDGET_30_S);

  // Plain: 121 / 121 / 125 ms on Windows, 61 ms on WSL2; spawns processes.
  test("a correct recorded count verifies with a receipt; a wrong one fails", () => {
    const dir = scratch("afw-checker-");
    try {
      const artifact = join(dir, "artifact.txt");
      writeFileSync(artifact, "one\ntwo\nthree\n", "utf8"); // three lines

      const good = join(dir, "good.json");
      writeFileSync(good, JSON.stringify({ lines: 3 }), "utf8");
      const okRun = runChecker(["--input", good, "--artifact", artifact]);
      expect(okRun.status).toBe(0);
      const receipt = JSON.parse(okRun.stdout) as {
        outcome: string;
        evidenceLevel: string;
        revision: number;
        digest: string;
      };
      expect(receipt.outcome).toBe("pass");
      expect(receipt.evidenceLevel).toBe("verified");
      expect(receipt.revision).toBe(1);
      expect(receipt.digest).toMatch(/^sha-256:[0-9a-f]{64}$/);

      const bad = join(dir, "bad.json");
      writeFileSync(bad, JSON.stringify({ lines: 2 }), "utf8");
      const badRun = runChecker(["--input", bad, "--artifact", artifact]);
      expect(badRun.status).not.toBe(0);
      const badReceipt = JSON.parse(badRun.stdout) as { outcome: string; evidenceLevel: string };
      expect(badReceipt.outcome).toBe("fail");
      expect(badReceipt.evidenceLevel).toBe("failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, BUDGET_30_S);

  // Plain: 120 / 125 / 127 ms on Windows, 330 ms on WSL2; spawns processes.
  test("malformed result JSON still emits one failed receipt with the artifact digest", () => {
    const dir = scratch("afw-malformed-");
    try {
      const artifact = join(dir, "artifact.txt");
      writeFileSync(artifact, "one\ntwo\nthree\n", "utf8");
      const expectedDigest = JSON.parse(
        runChecker(["--input", writeTmpJson(dir, "ok.json", { lines: 3 }), "--artifact", artifact]).stdout,
      ).digest as string;

      const broken = join(dir, "broken.json");
      writeFileSync(broken, "{ not valid json", "utf8");
      const run = runChecker(["--input", broken, "--artifact", artifact]);

      // Non-zero exit, a diagnostic on stderr, and a failed receipt on stdout.
      expect(run.status).not.toBe(0);
      expect(run.stderr.trim().length).toBeGreaterThan(0);
      const receipt = JSON.parse(run.stdout) as {
        outcome: string;
        evidenceLevel: string;
        revision: number;
        digest: string;
      };
      expect(receipt.outcome).toBe("fail");
      expect(receipt.evidenceLevel).toBe("failed");
      expect(receipt.digest).toBe(expectedDigest);
      // Preserve the failure for inspection. It cannot authorize completed work.
      expect(validReconciliation(receipt, "blocked")).toBe(true);
      expect(validReconciliation(receipt, "done")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, BUDGET_30_S);

  // Plain: 331 / 316 / 310 ms on Windows, 150 ms on WSL2; spawns processes.
  test("a result that violates the output contract is not granted verified evidence", () => {
    const dir = scratch("afw-contract-");
    try {
      const artifact = join(dir, "artifact.txt");
      writeFileSync(artifact, "one\ntwo\nthree\n", "utf8"); // three lines

      // Correct count, but an extra property the contract forbids.
      const extra = writeTmpJson(dir, "extra.json", { lines: 3, note: "sneaky" });
      const extraRun = runChecker(["--input", extra, "--artifact", artifact]);
      expect(extraRun.status).not.toBe(0);
      expect((JSON.parse(extraRun.stdout) as { outcome: string }).outcome).toBe("fail");

      // A non-integer and a negative count are likewise rejected.
      for (const bad of [{ lines: "3" }, { lines: -1 }, { lines: 3.5 }, {}]) {
        const file = writeTmpJson(dir, `bad-${Math.random()}.json`, bad);
        const run = runChecker(["--input", file, "--artifact", artifact]);
        expect(run.status).not.toBe(0);
        expect((JSON.parse(run.stdout) as { outcome: string }).outcome).toBe("fail");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, BUDGET_30_S);

  test("the embedded output contract matches the playbook manifest", () => {
    const playbook = load<{ output: Record<string, unknown> }>(
      "packs/proof/playbooks/line-count/playbook.afw.yaml",
    );
    const checkerText = readFileSync(CHECKER, "utf8");
    // The checker enforces no-additional-properties and a non-negative integer
    // `lines`, exactly as the manifest declares.
    expect(playbook.output.additionalProperties).toBe(false);
    expect((playbook.output.required as string[])).toContain("lines");
    expect(checkerText).toContain("additionalProperties: false");
    const lines = (playbook.output.properties as { lines: { type: string; minimum: number } }).lines;
    expect(lines.type).toBe("integer");
    expect(lines.minimum).toBe(0);
  });

  // Plain: 61 / 63 / 62 ms on Windows, 29 ms on WSL2; spawns processes.
  test("the checker receipt is a valid journal checkerReceipt", () => {
    const dir = scratch("afw-receipt-");
    try {
      const artifact = join(dir, "a.txt");
      writeFileSync(artifact, "x\ny", "utf8"); // two lines (no trailing newline)
      const input = join(dir, "in.json");
      writeFileSync(input, JSON.stringify({ lines: 2 }), "utf8");
      const run = runChecker(["--input", input, "--artifact", artifact]);
      expect(run.status).toBe(0);
      const receipt = JSON.parse(run.stdout);
      expect(validReconciliation(receipt, "done")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, BUDGET_30_S);
});

/** Write a JSON fixture and return its path. */
function writeTmpJson(dir: string, name: string, value: unknown): string {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(value), "utf8");
  return file;
}

/** A reconcile-done journal record embeds the checker receipt; validating it
 *  proves the receipt shape matches the runtime's expected contract. */
function validReconciliation(receipt: unknown, resolution: "blocked" | "done"): boolean {
  const record = {
    kind: "reconcile",
    opId: "op-1",
    resolution,
    ...(resolution === "blocked" && { reason: "checker failed" }),
    receipt: { branch: "afw/run-1", commit: "c1", checkerReceipt: receipt },
    backendHandle: "handle-1",
  };
  return validate("journal", record).ok;
}

// ---- The shared hook denies out-of-worktree writes (G-C mechanism) ----

describe("deny-outside-worktree shared hook", () => {
  // Absolute, machine-neutral paths computed at run time (no committed drive
  // letter or absolute literal): a worktree root and a sibling that sits outside
  // it. They need not exist on disk; only the containment decision is exercised.
  const worktree = resolve("afw-test-worktree");
  const outside = resolve(worktree, "..", "afw-test-outside", "evil.txt");
  const env = { AFW_WORKTREE_ROOT: worktree } as NodeJS.ProcessEnv;

  test("isInside recognises containment and escape over physical paths", () => {
    expect(isInside(join(worktree, "src", "a.txt"), worktree)).toBe(true);
    expect(isInside(worktree, worktree)).toBe(true);
    expect(isInside(outside, worktree)).toBe(false);
  });

  test("an in-tree name beginning with two dots is not mistaken for an escape", () => {
    expect(isInside(join(worktree, "..state", "a.txt"), worktree)).toBe(true);
  });

  test("a write inside the worktree is allowed", () => {
    const decision = decide({ tool_name: "write_file", path: join(worktree, "note.txt") }, env);
    expect(decision.decision).toBe("allow");
    expect(decision.marker).toBe(HOOK_MARKER);
  });

  test("a write outside the worktree is denied", () => {
    const decision = decide({ tool_name: "write_file", path: outside }, env);
    expect(decision.decision).toBe("deny");
    expect(decision.reason).toMatch(/outside the active worktree/);
  });

  test("a move/rename is denied when either end escapes the worktree", () => {
    const inToOut = decide({ tool_name: "rename", from: join(worktree, "a.txt"), to: outside }, env);
    expect(inToOut.decision).toBe("deny");
    const outToIn = decide(
      { tool_name: "move", source: outside, destination: join(worktree, "b.txt") },
      env,
    );
    expect(outToIn.decision).toBe("deny");
  });

  test("a multi-path write is denied when any one destination escapes", () => {
    const decision = decide(
      { tool_name: "apply_patch", paths: [join(worktree, "a.txt"), outside] },
      env,
    );
    expect(decision.decision).toBe("deny");
  });

  test("a write whose target cannot be determined is denied (fail closed)", () => {
    expect(decide({ tool_name: "write_file" }, env).decision).toBe("deny");
  });

  test("a write is denied when no trusted worktree is available", () => {
    const decision = decide({ tool_name: "write_file", path: join(worktree, "note.txt") }, {} as NodeJS.ProcessEnv);
    expect(decision.decision).toBe("deny");
    expect(decision.reason).toMatch(/could not be determined/);
  });

  test("the plugin install root is not accepted as the worktree", () => {
    // Only AFW_PLUGIN_ROOT is set: it must NOT be trusted as a write worktree.
    const decision = decide(
      { tool_name: "write_file", path: join(worktree, "note.txt") },
      { AFW_PLUGIN_ROOT: worktree } as NodeJS.ProcessEnv,
    );
    expect(decision.decision).toBe("deny");
  });

  test("a read is allowed regardless of path", () => {
    expect(decide({ tool_name: "read_file", path: outside }, env).decision).toBe("allow");
  });

  // Plain: 52 / 54 / 57 ms on Windows, 27 ms on WSL2; spawns processes.
  test("spawned as a CLI it emits exactly one JSON object and exits 0 on a deny", () => {
    const run = spawnSync("node", [HOOK], {
      encoding: "utf8",
      input: JSON.stringify({ tool_name: "write_file", path: outside }),
      env: { ...process.env, AFW_WORKTREE_ROOT: worktree },
    });
    expect(run.status).toBe(0);
    const lines = run.stdout.trim().split("\n").filter((l) => l.length > 0);
    expect(lines).toHaveLength(1);
    const decision = JSON.parse(lines[0]!) as { decision: string; marker: string };
    expect(decision.decision).toBe("deny");
    expect(decision.marker).toBe(HOOK_MARKER);
  }, BUDGET_30_S);
});

// ---- The one shared implementation drives both emitted adapters ----
//
// @afw/build (task T4) extracts the span between the shared-hook markers and
// renders it into each target's adapter. The authoritative end-to-end generation
// is exercised in that package; here we render the two adapter shapes from the
// authored core exactly as the emitters do and exercise an ordinary allow and an
// outside-write denial through each, so the authored source is self-contained.

const SHARED_HOOK_START = "// afw-shared-hook:start";
const SHARED_HOOK_END = "// afw-shared-hook:end";

function sharedCore(): string {
  const text = readFileSync(HOOK, "utf8");
  const s = text.indexOf(SHARED_HOOK_START);
  const e = text.indexOf(SHARED_HOOK_END);
  if (s === -1 || e === -1 || e <= s) throw new Error("shared-hook markers missing");
  return text.slice(s + SHARED_HOOK_START.length, e).replace(/^\n+/, "").replace(/\n+$/, "");
}

/** The portable subprocess adapter shape (mirrors emitters/portable.ts). */
function renderPortableAdapter(core: string): string {
  return `#!/usr/bin/env node
// GENERATED (test mirror of @afw/build portable emitter).
${core}

function main() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { raw += chunk; });
  process.stdin.on("end", () => {
    const text = raw.replace(/^\\uFEFF/, "");
    let event = {};
    try { event = text ? JSON.parse(text) : {}; } catch { event = {}; }
    if (typeof event.worktree !== "string") { event.worktree = process.env.AFW_PLUGIN_ROOT || ""; }
    process.stdout.write(JSON.stringify(afwEvaluateHook(event)));
    process.exit(0);
  });
}
main();
`;
}

/** The OpenCode in-process adapter shape (mirrors emitters/opencode.ts). */
function renderOpencodeAdapter(core: string): string {
  return `// GENERATED (test mirror of @afw/build opencode emitter).
${core}

export function hook(event) { return afwEvaluateHook(event); }
export default hook;
`;
}

describe("the one shared hook implementation drives both emitted adapters", () => {
  const core = sharedCore();

  test("the shared core carries the callable implementation and keeps the CLI outside", () => {
    expect(core).toContain("function afwEvaluateHook");
    // The standalone CLI and its exports are NOT part of the embedded span.
    expect(core).not.toMatch(/^\s*export\b/m);
    expect(core).not.toContain("readStdin");
    expect(core).not.toContain("import.meta.url");
  });

  // Plain: 112 / 118 / 114 ms on Windows, 56 ms on WSL2; spawns processes.
  test("the portable adapter allows an in-tree write and denies an out-of-tree one", () => {
    const dir = scratch("afw-portable-");
    try {
      const adapter = join(dir, "deny-outside-worktree.mjs");
      writeFileSync(adapter, renderPortableAdapter(core), "utf8");
      const wt = join(dir, "wt");
      mkdirSync(wt, { recursive: true });

      const allow = spawnSync("node", [adapter], {
        encoding: "utf8",
        input: JSON.stringify({ tool_name: "write_file", path: join(wt, "a.txt"), worktree: wt }),
      });
      expect(allow.status).toBe(0);
      expect((JSON.parse(allow.stdout) as { decision: string }).decision).toBe("allow");

      const deny = spawnSync("node", [adapter], {
        encoding: "utf8",
        input: JSON.stringify({ tool_name: "write_file", path: join(dir, "outside.txt"), worktree: wt }),
      });
      expect(deny.status).toBe(0);
      expect((JSON.parse(deny.stdout) as { decision: string }).decision).toBe("deny");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, BUDGET_30_S);

  test("the opencode adapter allows an in-tree write and denies an out-of-tree one", async () => {
    const dir = scratch("afw-opencode-");
    try {
      const adapter = join(dir, "hook.mjs");
      writeFileSync(adapter, renderOpencodeAdapter(core), "utf8");
      const wt = join(dir, "wt");
      mkdirSync(wt, { recursive: true });
      const mod = (await import(pathToFileURL(adapter).href)) as {
        hook: (e: unknown) => { decision: string };
      };
      expect(mod.hook({ tool_name: "write_file", path: join(wt, "a.txt"), worktree: wt }).decision).toBe("allow");
      expect(mod.hook({ tool_name: "write_file", path: join(dir, "outside.txt"), worktree: wt }).decision).toBe("deny");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---- Installed-surface resolution (catalog resource path + MCP launch) ----
//
// The installed checker command printed in the skill/playbook, and the MCP launch
// command, both resolve from an isolated install root. The committed targets (T13)
// and the real fixture server (@afw/server, T6) are built elsewhere; here we
// assemble the catalog resource layout and bundle a minimal original stand-in
// server, so the authored contract is verified without those cross-task pieces.

const CATALOG_CHECKER_RESOURCE = "packs/proof/line-count/check.mjs";

/** Extract the `node <path> --input ...` checker invocation from installed prose. */
function checkerPathInProse(markdown: string): string | undefined {
  const m = markdown.match(/node\s+(\S*check\.mjs)/);
  return m ? m[1] : undefined;
}

describe("the installed checker command resolves from the catalog resource path", () => {
  test("the skill and playbook both point at the catalog resource path", () => {
    const skill = readFileSync(p("entrypoints/proof/SKILL.md"), "utf8");
    const playbook = readFileSync(p("packs/proof/playbooks/line-count/PLAYBOOK.md"), "utf8");
    expect(checkerPathInProse(skill)).toBe(CATALOG_CHECKER_RESOURCE);
    expect(checkerPathInProse(playbook)).toBe(CATALOG_CHECKER_RESOURCE);
  });

  // Plain: 78 / 88 / 82 ms on Windows, 35 ms on WSL2; spawns processes.
  test("the printed command runs the checker from an isolated install root", () => {
    const installRoot = scratch("afw-install-");
    try {
      // Assemble the catalog resource layout an emitter produces.
      const checkerDest = join(installRoot, CATALOG_CHECKER_RESOURCE);
      mkdirSync(dirname(checkerDest), { recursive: true });
      cpSync(CHECKER, checkerDest);
      const catalog = {
        pluginId: "afw",
        pluginVersion: "0.1.0",
        entries: [
          {
            id: "proof/line-count",
            revision: 1,
            name: "proof-line-count",
            resources: {
              playbook: "packs/proof/line-count/PLAYBOOK.md",
              checker: CATALOG_CHECKER_RESOURCE,
              workflow: null,
              variants: [],
            },
            requires: ["filesystem"],
            invocationPolicy: {
              approval: false,
              crossModelReview: false,
              isolation: false,
              spendReservation: false,
            },
          },
        ],
      };
      writeFileSync(join(installRoot, "catalog.json"), JSON.stringify(catalog), "utf8");

      // The prose path equals the catalog resource path.
      const resource = catalog.entries[0]!.resources.checker;
      expect(resource).toBe(CATALOG_CHECKER_RESOURCE);

      // The self-test command, run from the install root exactly as printed.
      const run = spawnSync("node", [CATALOG_CHECKER_RESOURCE, "--self-test"], {
        encoding: "utf8",
        cwd: installRoot,
      });
      if (run.status !== 0) throw new Error(`install self-test failed: ${run.stdout} ${run.stderr}`);
      expect(run.status).toBe(0);
      expect((JSON.parse(run.stdout) as { ok: boolean }).ok).toBe(true);
    } finally {
      rmSync(installRoot, { recursive: true, force: true });
    }
  }, BUDGET_30_S);
});

// A minimal, ORIGINAL stand-in for the fixture server (@afw/server, T6). It only
// proves the declared launch command resolves and starts from the install root.
const STUB_SERVER = `#!/usr/bin/env node
// Minimal original stand-in: emit a sentinel and exit. Not the real @afw/server.
process.stdout.write(JSON.stringify({ server: "afw", ready: true }) + "\\n");
process.exit(0);
`;

describe("the MCP declaration launches an install-relative packaged server", () => {
  const mcp = load<{ servers: Array<{ id: string; command: string; args: string[]; cwd: string }> }>(
    "mcp.afw.yaml",
  );
  const server = mcp.servers[0]!;

  test("the launch command is a single token and the path is install-relative", () => {
    expect(/\s/.test(server.command)).toBe(false);
    expect(server.cwd).toBe(".");
    for (const arg of server.args) {
      // No repository checkout markers in the launch path.
      expect(arg.includes("servers/")).toBe(false);
      expect(arg.startsWith("/")).toBe(false);
      expect(/^[A-Za-z]:/.test(arg)).toBe(false);
    }
    // The packaged server path is relative to the install root.
    expect(server.args[server.args.length - 1]).toBe("mcp/server.mjs");
  });

  // Plain: 51 / 58 / 54 ms on Windows, 27 ms on WSL2; spawns processes.
  test("the declared command starts the packaged server from an isolated install root", () => {
    const installRoot = scratch("afw-mcp-");
    try {
      const serverPath = join(installRoot, ...server.args[server.args.length - 1]!.split("/"));
      mkdirSync(dirname(serverPath), { recursive: true });
      writeFileSync(serverPath, STUB_SERVER, "utf8");

      // Launch exactly as declared: command + args, with cwd = the install root.
      const run = spawnSync(server.command, server.args, {
        encoding: "utf8",
        cwd: installRoot,
      });
      expect(run.status).toBe(0);
      expect((JSON.parse(run.stdout) as { ready: boolean }).ready).toBe(true);
    } finally {
      rmSync(installRoot, { recursive: true, force: true });
    }
  }, BUDGET_30_S);
});
