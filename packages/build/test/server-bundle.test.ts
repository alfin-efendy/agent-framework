// The bundled fixture MCP server must write ONLY JSON-RPC to stdout. The server
// imports the work-root resolver from `scripts/env-bootstrap.ts`, which is a PURE
// library: it never reads argv, never self-executes and never writes to stdout, so
// nothing is inlined that could print to stdout on launch. The env-bootstrap CLI
// banner lives only in the separate `scripts/env-bootstrap-cli.ts`, which the server
// does not import. `assertBundleBannerFree` fails the build CLOSED if that banner
// ever reappears in a produced bundle (a sign the CLI side effect was pulled back
// into the resolver's import graph); the build no longer rewrites the bundle at all.

import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { BuildError } from "../src/index.ts";
import { assertBundleBannerFree, bundleFixtureServer } from "../src/source.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const SERVER_ENTRY = join(REPO_ROOT, "servers", "afw", "src", "server.ts");
const BANNER = "afw environment contract resolved";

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
  test("produces a banner-free bundle with the real import.meta.main entry intact", () => {
    // A genuine `bun build` of the real fixture server over the repository. Because
    // the server inlines only the pure resolver, the produced bundle carries no
    // env-bootstrap CLI banner, and the one real server entry is gated by
    // `import.meta.main` (never rewritten).
    const bundle = bundleFixtureServer(REPO_ROOT, SERVER_ENTRY);
    expect(bundle.length).toBeGreaterThan(0);
    expect(bundle).not.toContain(BANNER);
    expect(bundle).toContain("import.meta.main");
  });
});
