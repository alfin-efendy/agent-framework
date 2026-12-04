// The bundled fixture MCP server must write ONLY JSON-RPC to stdout. The server
// imports the work-root resolver from `scripts/env-bootstrap.ts`, which is a PURE
// library: it never reads argv, never self-executes and never writes to stdout, so
// nothing is inlined that could print to stdout on launch. The env-bootstrap CLI
// banner lives only in the separate `scripts/env-bootstrap-cli.ts`, which the server
// does not import. `assertBundleBannerFree` fails the build CLOSED if that banner
// ever reappears in a produced bundle (a sign the CLI side effect was pulled back
// into the resolver's import graph); the build no longer rewrites the bundle at all.

import { join } from "node:path";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { BuildError } from "../src/index.ts";
import { assertBundleBannerFree, BUNDLE_TIMEOUT_MS, bundleFixtureServer } from "../src/source.ts";
import { makeTempDir } from "./helpers.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const SERVER_ENTRY = join(REPO_ROOT, "servers", "afw", "src", "server.ts");
const BANNER = "afw environment contract resolved";
const BUILD_SOURCE_DIR = join(import.meta.dir, "..", "src");
/** The short bound the slow-bundler test passes in place of the build's own. */
const SHORT_BOUND_MS = 1_500;
/** How long the slow-bundler stand-in stalls on its own (where an unbounded bundler would end). */
const STAND_IN_STALL_MS = 6_000;
// Budgets: at least three times the slowest duration measured (three runs alone, three
// beside a second full `bun test packages`, three beside it plus 16 CPU-bound processes,
// on Windows and on WSL2 ext4).
// The slow-bundler test, above the stand-in's own stall: Windows 1 520 / 1 519 / 1 575,
// 1 528 / 1 530 / 1 524 and 1 587 / 1 531 / 1 542 ms; WSL2 1 504 / 1 505 / 1 506,
// 1 506 / 1 506 / 1 507 and 1 511 / 1 540 / 1 514 ms.
const SLOW_BUNDLER_TEST_MS = 15_000;
// The real bundles run the bundler with the build's own bound, so a stuck bundler fails
// on that bound, naming itself, before these budgets run out (one bundle; two in turn).
// One bundle: Windows 89 / 84 / 124, 427 / 241 / 197 and 382 / 169 / 177 ms; WSL2
// 58 / 32 / 31, 35 / 36 / 62 and 133 / 120 / 147 ms. Two bundles: Windows 51 / 54 / 121,
// 101 / 280 / 178 and 466 / 215 / 221 ms; WSL2 18 / 18 / 18, 20 / 18 / 36 and
// 61 / 86 / 71 ms.
const ONE_BUNDLE_TEST_MS = BUNDLE_TIMEOUT_MS + 15_000;
const TWO_BUNDLES_TEST_MS = 2 * BUNDLE_TIMEOUT_MS + 15_000;

describe("assertBundleBannerFree", () => {
  test("accepts a banner-free bundle (no CLI side effect inlined)", () => {
    const bundle = [
      "function resolveWorkRoot() {",
      "  return { workRoot: process.env.AFW_WORK_ROOT };",
      "}",
      "if (import.meta.main) {",
      "  start();",
      "}",
    ].join("\n");
    // The pure resolver carries no banner, so this must not throw.
    expect(() => assertBundleBannerFree(bundle, "servers/afw/src/server.ts")).not.toThrow();
  });

  test("fails closed when the env-bootstrap CLI banner is present in the bundle", () => {
    // The banner is the exact text the CLI writes to stdout. Its presence means a
    // CLI side effect reached the pure resolver's import graph; shipping it could
    // pollute stdout on launch, so the build must refuse it.
    const bundle = [
      "function main2() {",
      `  process.stdout.write("${BANNER}:\\n");`,
      "}",
      "if (import.meta.main) {",
      "  main2();",
      "}",
    ].join("\n");
    let caught: unknown;
    try {
      assertBundleBannerFree(bundle, "servers/afw/src/server.ts");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BuildError);
    expect((caught as BuildError).code).toBe("server-bundle-unsafe");
  });

  test("fails closed even when the banner sits behind an unrecognized guard", () => {
    // There is no guard-shape matching any more: a banner behind ANY guard (or none)
    // is refused on its literal presence, so it can never be masked.
    const bundle = [
      `const b = "${BANNER}";`,
      "if (shouldRun) { emit(b); }",
    ].join("\n");
    expect(() => assertBundleBannerFree(bundle, "servers/afw/src/server.ts")).toThrow(BuildError);
  });
});

describe("bundleFixtureServer (real build)", () => {
  // Plain: 34 / 40 / 37 ms on Windows, 12 ms on WSL2; spawns processes.
  test("ignores operator environment and source-directory Bun config across builds", () => {
    const { dir, dispose } = makeTempDir("bundler-inputs-");
    const previous = process.env.NODE_ENV;
    try {
      const entry = join(dir, "entry.ts");
      writeFileSync(entry, "console.log(AFW_CWD_PROBE, process.env.NODE_ENV);\n");
      writeFileSync(join(dir, "bunfig.toml"), `[define]\nAFW_CWD_PROBE = '"source-directory"'\n`);
      process.env.NODE_ENV = "operator-environment";
      const first = bundleFixtureServer(dir, entry);
      expect(first).toContain("AFW_CWD_PROBE");
      expect(first).not.toContain("operator-environment");
      process.env.NODE_ENV = "different-operator-environment";
      expect(bundleFixtureServer(dir, entry)).toBe(first);
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
      dispose();
    }
  }, TWO_BUNDLES_TEST_MS);

  // Plain: 64 / 73 / 66 ms on Windows, 27 ms on WSL2; spawns processes.
  test("produces a banner-free bundle with the real import.meta.main entry intact", () => {
    // A genuine `bun build` of the real fixture server over the repository. Because
    // the server inlines only the pure resolver, the produced bundle carries no
    // env-bootstrap CLI banner, and the one real server entry is gated by
    // `import.meta.main` (never rewritten).
    const bundle = bundleFixtureServer(REPO_ROOT, SERVER_ENTRY);
    expect(bundle.length).toBeGreaterThan(0);
    expect(bundle).not.toContain(BANNER);
    expect(bundle).toContain("import.meta.main");
  }, ONE_BUNDLE_TEST_MS);

  // Plain: 1513 / 1513 / 1513 ms on Windows, 1505 ms on WSL2; spawns processes.
  test("a bundler that does not finish within its bound is stopped and fails naming that bound", () => {
    // The slow-bundler stand-in: an entry whose bundle-time macro (run by the bundler
    // itself while it bundles) sleeps past the bound, so the real bundler stalls. The
    // bundling function is given a short bound in place of the build's own.
    const { dir, dispose } = makeTempDir("bundler-stall-");
    try {
      writeFileSync(join(dir, "stall.ts"), `export function stall(): number { Bun.sleepSync(${STAND_IN_STALL_MS}); return 1; }\n`);
      const entry = join(dir, "entry.ts");
      writeFileSync(entry, 'import { stall } from "./stall.ts" with { type: "macro" };\nconsole.log(stall());\n');
      const started = Date.now();
      let caught: unknown;
      try {
        bundleFixtureServer(dir, entry, SHORT_BOUND_MS);
      } catch (error) {
        caught = error;
      }
      const elapsed = Date.now() - started;
      expect(caught).toBeInstanceOf(BuildError);
      expect((caught as BuildError).code).toBe("server-bundle-failed");
      expect((caught as BuildError).message).toBe(
        `the Bun bundler did not finish within ${SHORT_BOUND_MS} ms bundling the fixture MCP server (entry.ts)`,
      );
      // Stopped at the bound, not when the stand-in would have finished on its own.
      expect(elapsed).toBeGreaterThanOrEqual(SHORT_BOUND_MS - 200);
      expect(elapsed).toBeLessThan(STAND_IN_STALL_MS);
    } finally {
      dispose();
    }
  }, BUDGET_30_S);

  test("the build's own bound is 30 000 ms, and the build passes no other", () => {
    expect(BUNDLE_TIMEOUT_MS).toBe(30_000);
    const files = (readdirSync(BUILD_SOURCE_DIR, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
    const source = (f: string) => readFileSync(join(BUILD_SOURCE_DIR, f), "utf8");
    // The bound parameter defaults to the build's own bound.
    expect(source("source.ts")).toContain(
      "export function bundleFixtureServer(repoRoot: string, entry: string, timeoutMs: number = BUNDLE_TIMEOUT_MS): string",
    );
    // Every call in the build source passes the root and the entry only: never a bound.
    const calls = files.flatMap((f) => [...source(f).matchAll(/(?<!function )\bbundleFixtureServer\(([^()]*)\)/g)].map((m) => m[1]!.trim()));
    expect(calls).toEqual(["fixture.repoRoot, fixture.entry"]);
  });
});
