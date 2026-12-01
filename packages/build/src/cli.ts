// The `afw build` delegate. The `afw` CLI (T7) owns argument parsing and the
// work-root contract; it resolves the source, the committed `targets/` and a
// temp directory and calls `runBuild`. This function returns a summary-first
// receipt and an exit code; it never calls process.exit, so the host CLI keeps
// control of the process.

import type { EmitterRegistry } from "./emitter.ts";
import { build, buildCheck, formatDrift, validateGenerated } from "./build.ts";
import { formatValidation } from "./validators/index.ts";

export interface BuildCliOptions {
  /** `--check`: read-only drift check instead of writing targets. */
  check?: boolean;
  /** Absolute plugin source root. */
  sourceDir: string;
  /** The committed `targets/` root: the output for a build, the reference for a check. */
  targetsDir: string;
  /** A writable temp directory under the work root; required for `--check`. */
  tempDir?: string;
  registry?: EmitterRegistry;
  only?: string[];
}

export interface BuildCliResult {
  ok: boolean;
  /** Process exit code: 0 on success, non-zero on drift or failure. */
  code: number;
  /** A summary-first receipt line (plus drift detail on a check). */
  summary: string;
}

/** Run `afw build` or `afw build --check` and return a receipt and exit code. */
export function runBuild(opts: BuildCliOptions): BuildCliResult {
  if (opts.check) {
    if (!opts.tempDir) {
      return {
        ok: false,
        code: 2,
        summary: "afw build --check requires a temp directory under the work root",
      };
    }
    const result = buildCheck({
      sourceDir: opts.sourceDir,
      referenceDir: opts.targetsDir,
      tempDir: opts.tempDir,
      ...(opts.registry ? { registry: opts.registry } : {}),
      ...(opts.only ? { only: opts.only } : {}),
    });
    return { ok: result.ok, code: result.ok ? 0 : 1, summary: formatDrift(result) };
  }

  const result = build({
    sourceDir: opts.sourceDir,
    outDir: opts.targetsDir,
    ...(opts.registry ? { registry: opts.registry } : {}),
    ...(opts.only ? { only: opts.only } : {}),
  });
  const targetSummary = result.targets.map((t) => `${t.id} (${t.files.length} files)`).join(", ");
  // Every written root is checked by its target's offline validator.
  const validation = validateGenerated(result, { requireAll: opts.registry === undefined });
  if (!validation.every((v) => v.ok)) {
    return {
      ok: false,
      code: 1,
      summary: [`afw build: wrote ${result.targets.length} target(s), but a target validator failed:`, formatValidation(validation)].join("\n"),
    };
  }
  return {
    ok: true,
    code: 0,
    summary: `afw build: wrote ${result.targets.length} target(s): ${targetSummary}; ${validation.length} target validator(s) passed`,
  };
}
