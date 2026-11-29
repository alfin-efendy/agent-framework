// CI-wiring assertion (spec sections 13, 16; plan task T12).
//
// The gate runner confirms that `.github/workflows/ci.yml` runs `ci:tier0` and the
// offline Tier 1 suites on BOTH `windows-latest` and `ubuntu-latest` as
// OFFLINE-ONLY jobs, and that NO authenticated real-harness acceptance
// (`bun run acceptance` / `bun run gate`) runs in hosted CI by default — it is gated
// to the designated self-hosted Windows runner (`nightly.yml`). A regression here
// (a hosted acceptance job added, a platform dropped, or a job made non-offline)
// fails the gate.

import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";

/** A CI-wiring regression (distinct from a gate-check failure). */
export class CiConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CiConfigError";
  }
}

/** The facts inspected from a CI workflow file. */
export interface CiConfigChecks {
  /** The matrix OS values of the first job carrying a `strategy.matrix.os`. */
  readonly matrixOs: string[];
  /** Whether `ci:tier0` (afw-checks all) is wired. */
  readonly tier0: boolean;
  /** Whether the offline Tier 1 suites are wired (`ci:tier1` or the explicit suites). */
  readonly tier1Offline: boolean;
  /** Whether the file is free of a hosted authenticated-acceptance invocation. */
  readonly noHostedAcceptance: boolean;
}

/** Match a hosted authenticated-acceptance / full-gate invocation (must NOT be in ci.yml). */
const HOSTED_ACCEPTANCE =
  /bun run acceptance(?:[\s"'`]|$)|bun run gate(?:[\s:"'`]|$)|bun run gate:(?:install|cross-driver|worktree|authority|replay)/;

/** Inspect a CI workflow's YAML text for the offline-only wiring facts. */
export function inspectCiConfig(yamlText: string): CiConfigChecks {
  let doc: unknown;
  try {
    doc = parseYaml(yamlText);
  } catch (err) {
    throw new CiConfigError(`ci.yml is not valid YAML: ${(err as Error).message}`);
  }
  const jobs = (doc as { jobs?: Record<string, unknown> } | null)?.jobs ?? {};
  let matrixOs: string[] = [];
  for (const job of Object.values(jobs)) {
    const os = (job as { strategy?: { matrix?: { os?: unknown } } })?.strategy?.matrix?.os;
    if (Array.isArray(os) && os.length > 0) {
      matrixOs = os.map((o) => String(o));
      break;
    }
  }
  const tier0 = /\bci:tier0\b/.test(yamlText);
  const tier1Offline =
    /\bci:tier1\b/.test(yamlText) ||
    (/packages\/schemas/.test(yamlText) &&
      /packages\/workflow/.test(yamlText) &&
      /conformance[/-]runtime/.test(yamlText));
  return {
    matrixOs,
    tier0,
    tier1Offline,
    noHostedAcceptance: !HOSTED_ACCEPTANCE.test(yamlText),
  };
}

/**
 * Assert `ci.yml` wires `ci:tier0` + the offline Tier 1 suites on BOTH
 * `windows-latest` and `ubuntu-latest` as offline-only jobs, with no hosted
 * authenticated-acceptance invocation. Throws `CiConfigError` on any regression.
 */
export function assertCiConfig(yamlText: string): void {
  const c = inspectCiConfig(yamlText);
  const hasWindows = c.matrixOs.some((o) => /windows-latest/i.test(o));
  const hasLinux = c.matrixOs.some((o) => /ubuntu-latest/i.test(o));
  if (!hasWindows || !hasLinux) {
    throw new CiConfigError(
      `ci.yml must run the offline gate on BOTH windows-latest and ubuntu-latest, got [${c.matrixOs.join(", ")}] ` +
        "— a platform was dropped",
    );
  }
  if (!c.tier0) {
    throw new CiConfigError("ci.yml must wire ci:tier0 (afw-checks all) as an offline job");
  }
  if (!c.tier1Offline) {
    throw new CiConfigError(
      "ci.yml must wire the offline Tier 1 suites (ci:tier1, or the explicit package + conformance tests)",
    );
  }
  if (!c.noHostedAcceptance) {
    throw new CiConfigError(
      "the authenticated real-harness acceptance (bun run acceptance / bun run gate) must NOT run in hosted CI; " +
        "it is gated to the designated self-hosted Windows runner (nightly.yml) — a job was made non-offline",
    );
  }
}

/**
 * Assert the authenticated acceptance / full gate is GATED to the designated
 * self-hosted Windows runner in `nightly.yml` (it runs `bun run gate` there).
 */
export function assertAcceptanceGatedToNightly(nightlyText: string): void {
  const selfHostedWindows = /self-hosted/i.test(nightlyText) && /windows/i.test(nightlyText);
  if (!selfHostedWindows) {
    throw new CiConfigError(
      "the real-harness gate must be gated to a self-hosted Windows runner (nightly.yml runs-on labels)",
    );
  }
  if (!/bun run gate\b/.test(nightlyText)) {
    throw new CiConfigError("nightly.yml must run `bun run gate` (the authenticated gate venue)");
  }
}

/** Read and assert both workflow files from the repository. Throws on a regression. */
export function assertWorkflows(repoRootPath: string): void {
  const ciPath = path.join(repoRootPath, ".github", "workflows", "ci.yml");
  if (!existsSync(ciPath)) {
    throw new CiConfigError(`ci.yml is missing at ${ciPath}`);
  }
  assertCiConfig(readFileSync(ciPath, "utf8"));
  const nightlyPath = path.join(repoRootPath, ".github", "workflows", "nightly.yml");
  if (!existsSync(nightlyPath)) {
    throw new CiConfigError(
      `nightly.yml is missing at ${nightlyPath}; the authenticated acceptance/gate must be gated there`,
    );
  }
  assertAcceptanceGatedToNightly(readFileSync(nightlyPath, "utf8"));
}
