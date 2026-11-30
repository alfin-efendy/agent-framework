// The read-only `afw build --check` drift check over the COMMITTED targets
// (spec sections 5.1, 12).
//
// Conformance never regenerates the committed `targets/`: it starts from the
// committed roots after this read-only drift check, so a run can never write or
// hide stale committed output. The check is driven through the PUBLIC `@afw/cli`
// surface (the `Cli` core the executable `afw` wires), never an internal generator
// API — the same path a user's `afw build --check` takes. It regenerates into a
// throwaway directory under the work root and compares, file for file, against the
// committed reference; it never writes the reference.
//
// Two facts are established with distinguishable inputs:
//   1. exit 0 on the committed roots (the committed output is exactly what the
//      public `afw build` produces from the real `plugins/afw` source), and
//   2. a non-zero exit after a DELIBERATE source edit (a copy of the source is
//      edited so the real source and the committed targets are never touched),
//      proving the check actually detects drift rather than always passing.

import { FakeDriver } from "../../../packages/workflow/src/drivers/fake.ts";
import { RecordingGitRunner } from "../../../packages/workflow/test/support/git-runner.ts";
import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Cli } from "@afw/cli";
import { workspaceWriteGrant } from "@afw/workflow";
import { PLUGIN_SOURCE_DIR, TARGETS_DIR, suiteDir } from "./helpers.ts";

/**
 * A public-surface CLI bound to a scratch work root. `afw build` only reads the
 * source/targets/temp paths; the scratch work root, fake driver and recording git
 * runner satisfy the shared control-channel constructor without touching the
 * committed tree.
 */
function buildCli(sourceDir: string): Cli {
  const dir = suiteDir("drift");
  // `afw build --check` regenerates into a fresh subdir under this temp directory;
  // it must exist (a public `afw build --check` resolves a work-root temp dir).
  const tempDir = join(dir, "tmp");
  mkdirSync(tempDir, { recursive: true });
  return new Cli({
    workRoot: dir,
    projectPolicy: workspaceWriteGrant(),
    drivers: { fake: new FakeDriver() },
    gitRunner: new RecordingGitRunner("c".repeat(40)),
    sourceDir,
    targetsDir: TARGETS_DIR,
    tempDir,
    stdout: () => undefined,
    stderr: () => undefined,
  });
}

// Scratch copies live under the external work root, never inside the repository.
const editedRoot = suiteDir("edited-src");

describe("afw build --check is read-only and detects drift on the committed targets", () => {
  test("exits 0 on the committed roots (no drift from the real plugin source)", async () => {
    const cli = buildCli(PLUGIN_SOURCE_DIR);
    const result = await cli.exec(["build", "--check"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("no drift");
    // Both committed targets are covered by the check.
    expect(result.out).toContain("opencode");
    expect(result.out).toContain("portable");
  });

  test("exits non-zero after a deliberate source edit (the check truly detects drift)", async () => {
    // Edit a COPY of the source, never the real `plugins/afw`: a file copied
    // verbatim into both targets (the entrypoint skill) is changed, so the
    // regenerated output no longer matches the committed reference.
    const edited = join(editedRoot, "plugin");
    // Copy only the authored source; the generated workspace `node_modules`
    // symlinks are irrelevant to generation and unsafe to copy across platforms.
    cpSync(PLUGIN_SOURCE_DIR, edited, {
      recursive: true,
      filter: (src) => basename(src) !== "node_modules",
    });
    const skill = join(edited, "entrypoints", "proof", "SKILL.md");
    writeFileSync(skill, readFileSync(skill, "utf8") + "\nDeliberate drift.\n", "utf8");

    const cli = buildCli(edited);
    const result = await cli.exec(["build", "--check"]);
    expect(result.code).toBe(1);
    // The drift receipt names the changed file under both targets.
    expect(result.err).toContain("changed");
    expect(result.err).toContain("skills/proof/SKILL.md");
  });
});
