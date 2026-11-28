// Shared test helpers. Every suite writes ONLY under a private temp directory
// beneath the external work root (resolved through the env contract, which fails
// closed when AFW_WORK_ROOT is unset); no test writes the committed `targets/`.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { bootstrapEnv } from "../../../scripts/env-bootstrap.ts";

/** Absolute path to the bundled self-contained fixture plugin source. */
export const FIXTURE_PLUGIN_DIR = join(import.meta.dir, "..", "test-fixtures", "plugin");

/** The work-root temp directory this package's tests scribble under. */
function buildTestTmpRoot(): string {
  const env = bootstrapEnv();
  const root = join(env.dirs.tmp, "afw-build-tests");
  mkdirSync(root, { recursive: true });
  return root;
}

/**
 * Make a fresh, unique temp directory under the work root. The caller passes it
 * as `outDir` / `tempDir`; `dispose()` removes it. Nothing is written elsewhere.
 */
export function makeTempDir(prefix = "case-"): { dir: string; dispose: () => void } {
  const dir = mkdtempSync(join(buildTestTmpRoot(), prefix));
  return {
    dir,
    dispose: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
