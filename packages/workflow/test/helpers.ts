// Shared test helpers. Each suite works under its own private work-root
// subdirectory (so parallel suites never collide), using the `fake` driver and
// the git test double to stay offline and deterministic.

import { mkdirSync, mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  FakeDriver,
  RecordingGitRunner,
  Supervisor,
  workspaceWriteGrant,
  readOnlyGrant,
  type FakeDriverConfig,
  type Grant,
  type SupervisorOptions,
} from "../src/index.ts";

/**
 * The suite root under the validated external work root; when the root is
 * unavailable it falls back to the OS temp dir (shared bootstrap behaviour) —
 * NEVER inside the repository, so no generated state ever lands in the tree.
 */
export function suitesRoot(): string {
  const workRoot = process.env.AFW_WORK_ROOT;
  const base = workRoot ? path.join(workRoot, "suites") : path.join(os.tmpdir(), "afw-suites");
  mkdirSync(base, { recursive: true });
  return base;
}

/**
 * A synthetic, drive-letter-free path under the suite root for pure path-logic
 * tests (the boundary/worktree/progress suites), so no machine-specific absolute
 * path is ever embedded in a test source file.
 */
export function syntheticPath(...parts: string[]): string {
  return path.join(suitesRoot(), "synthetic", ...parts);
}

/** A fresh private work-root subdirectory for one test. */
export function freshWorkRoot(label: string): string {
  const dir = mkdtempSync(path.join(suitesRoot(), `wf-${label}-`));
  return dir;
}

export interface Harness {
  readonly supervisor: Supervisor;
  readonly driver: FakeDriver;
  readonly workRoot: string;
  readonly counterPath: string;
  readonly gitRunner: RecordingGitRunner;
}

/** Build a supervisor over a fresh work root with a counting fake driver. */
export function makeHarness(
  label: string,
  fakeConfig: Omit<FakeDriverConfig, "counterPath"> = {},
  supervisorOverrides: Partial<SupervisorOptions> = {},
): Harness {
  const workRoot = freshWorkRoot(label);
  const counterPath = path.join(workRoot, "dispatch-counter.log");
  const driver = new FakeDriver({ ...fakeConfig, counterPath });
  const gitRunner = new RecordingGitRunner("c".repeat(40));
  const supervisor = new Supervisor({
    workRoot,
    drivers: { fake: driver },
    gitRunner,
    hostOS: process.platform === "win32" ? "windows" : "linux",
    ...supervisorOverrides,
  });
  return { supervisor, driver, workRoot, counterPath, gitRunner };
}

export { workspaceWriteGrant, readOnlyGrant };
export type { Grant };
