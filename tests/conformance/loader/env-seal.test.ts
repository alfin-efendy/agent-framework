// The sealed-home credential-allowlist proof (spec section 5.2; plan task T9).
//
// `baseChildEnv` builds the environment a real host child inherits from an ALLOWLIST
// of non-secret platform launch essentials (plus the validated work-root contract),
// never from a denylist. This test seeds the parent process with SYNTHETIC
// credentials and writable-path overrides of exactly the shapes an operator's shell
// might export — real host credentials, generic `*_TOKEN` / `*_KEY` secrets, cloud
// identities (`GH_*`, `AWS_*`), and a cache override — and proves none of them reach
// the child, while the launch essentials and the work root do. No real secret is used
// or committed; the values are obvious placeholders generated at test time.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { baseChildEnv } from "./_loader.ts";

/** Synthetic parent-environment entries that MUST NOT reach a host child. */
const SYNTHETIC_FORBIDDEN: Record<string, string> = {
  CLAUDE_CODE_OAUTH_TOKEN: "afw-synthetic-oauth-token-DO-NOT-LEAK",
  ANTHROPIC_API_KEY: "afw-synthetic-anthropic-key-DO-NOT-LEAK",
  ANTHROPIC_AUTH_TOKEN: "afw-synthetic-anthropic-auth-DO-NOT-LEAK",
  OPENAI_API_KEY: "afw-synthetic-openai-key-DO-NOT-LEAK",
  OPENCODE_API_KEY: "afw-synthetic-opencode-key-DO-NOT-LEAK",
  GH_TOKEN: "afw-synthetic-gh-token-DO-NOT-LEAK",
  GITHUB_TOKEN: "afw-synthetic-github-token-DO-NOT-LEAK",
  AWS_ACCESS_KEY_ID: "afw-synthetic-aws-id-DO-NOT-LEAK",
  AWS_SECRET_ACCESS_KEY: "afw-synthetic-aws-secret-DO-NOT-LEAK",
  SOME_VENDOR_TOKEN: "afw-synthetic-vendor-token-DO-NOT-LEAK",
  SOME_VENDOR_KEY: "afw-synthetic-vendor-key-DO-NOT-LEAK",
  // Writable-path / cache overrides an operator's shell might export.
  BUN_INSTALL_CACHE_DIR: "/tmp/afw-synthetic-bun-cache-DO-NOT-LEAK",
  NPM_CONFIG_CACHE: "/tmp/afw-synthetic-npm-cache-DO-NOT-LEAK",
  XDG_CONFIG_HOME: "/tmp/afw-synthetic-xdg-config-DO-NOT-LEAK",
  CLAUDE_CONFIG_DIR: "/tmp/afw-synthetic-claude-config-DO-NOT-LEAK",
};

const saved: Record<string, string | undefined> = {};

describe("baseChildEnv seals the host child from operator credentials and overrides", () => {
  beforeEach(() => {
    for (const [key, value] of Object.entries(SYNTHETIC_FORBIDDEN)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
  });

  afterEach(() => {
    for (const key of Object.keys(SYNTHETIC_FORBIDDEN)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  test("no synthetic parent credential, token, key or cache override reaches the child", () => {
    const env = baseChildEnv();
    for (const [key, value] of Object.entries(SYNTHETIC_FORBIDDEN)) {
      expect(env[key]).toBeUndefined();
      // Also prove the VALUE never leaked under a different key.
      expect(Object.values(env).includes(value)).toBe(false);
    }
  });

  test("the launch essentials and the validated work root DO reach the child", () => {
    const env = baseChildEnv();
    // PATH (under either case) must survive so the host binary resolves.
    const hasPath = Object.keys(env).some((k) => k.toUpperCase() === "PATH");
    expect(hasPath).toBe(true);
    // The validated external work root is passed through for the fixture MCP server.
    if (process.env["AFW_WORK_ROOT"]) expect(env["AFW_WORK_ROOT"]).toBe(process.env["AFW_WORK_ROOT"]);
  });

  test("explicit per-run overrides still layer on top", () => {
    const env = baseChildEnv({ ANTHROPIC_BASE_URL: "http://127.0.0.1:65535", ANTHROPIC_API_KEY: "afw-offline-placeholder-key" });
    // The driver's explicit offline provider settings are applied (the loopback URL
    // and the placeholder key the host uses instead of a real credential).
    expect(env["ANTHROPIC_BASE_URL"]).toBe("http://127.0.0.1:65535");
    expect(env["ANTHROPIC_API_KEY"]).toBe("afw-offline-placeholder-key");
  });
});
