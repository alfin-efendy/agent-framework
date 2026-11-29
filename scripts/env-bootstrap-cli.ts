/**
 * env-bootstrap-cli — the command-line entry over the env-bootstrap contract.
 *
 * The resolver itself lives in `scripts/env-bootstrap.ts` as a PURE library with no
 * CLI side effect, so it can be inlined into the bundled fixture MCP server (which
 * imports its work-root resolver) without a startup side effect polluting that
 * server's JSON-RPC stdout channel. This file is the ONLY place that reads argv,
 * resolves the contract and writes human-facing output; it self-executes only when
 * run directly (`import.meta.main`), never when imported.
 *
 * Usage:
 *   bun run scripts/env-bootstrap-cli.ts             // prints the resolved contract
 *   bun run scripts/env-bootstrap-cli.ts --export    // prints POSIX shell export lines
 *   bun run scripts/env-bootstrap-cli.ts --github-env  // appends the contract to $GITHUB_ENV
 */

import * as fs from "node:fs";
import { bootstrapEnv, type AfwEnv } from "./env-bootstrap.ts";

/** The non-secret environment-contract pairs this CLI prints or exports. */
function contractPairs(env: AfwEnv): Record<string, string> {
  return {
    AFW_WORK_ROOT: env.workRoot,
    BUN_INSTALL_CACHE_DIR: env.cacheDir,
    TMPDIR: env.tmpDir,
    TEMP: env.tmpDir,
    TMP: env.tmpDir,
  };
}

/**
 * Resolve and validate the contract, then write the requested view: the GitHub
 * Actions environment file (`--github-env`), POSIX shell export lines (`--export`),
 * or the human-readable contract banner (the default).
 */
export function main(): void {
  const asExport = process.argv.includes("--export");
  const asGithubEnv = process.argv.includes("--github-env");
  const env = bootstrapEnv();
  const pairs = contractPairs(env);

  if (asGithubEnv) {
    const githubEnv = process.env.GITHUB_ENV;
    if (!githubEnv) {
      throw new Error(
        "--github-env requires GITHUB_ENV to be set (run inside GitHub Actions).",
      );
    }
    const lines = Object.entries(pairs)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    fs.appendFileSync(githubEnv, `${lines}\n`);
    process.stdout.write(
      `env-bootstrap: wrote the work-root contract to GITHUB_ENV ` +
        `(AFW_WORK_ROOT=${env.workRoot}${env.derived ? ", derived from Linux runner scratch" : ""}).\n`,
    );
    return;
  }

  if (asExport) {
    for (const [k, v] of Object.entries(pairs)) {
      // POSIX-style export lines; callers on Windows can translate as needed.
      process.stdout.write(`export ${k}="${v}"\n`);
    }
    return;
  }

  process.stdout.write(
    [
      "afw environment contract resolved:",
      `  AFW_WORK_ROOT         = ${env.workRoot}${env.derived ? " (derived from the Linux runner scratch area)" : ""}`,
      `  BUN_INSTALL_CACHE_DIR = ${env.cacheDir}`,
      `  TMPDIR/TEMP/TMP       = ${env.tmpDir}`,
      `  runs/worktrees/homes  = ${env.dirs.runs}, ${env.dirs.worktrees}, ${env.dirs.homes}`,
      "",
    ].join("\n"),
  );
}

// Run as a script only when invoked directly, never when imported.
if (import.meta.main) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`env-bootstrap: ${(err as Error).message}\n`);
    process.exit(1);
  }
}
