/**
 * provision-check — name exactly which runner-level confinement items are missing
 * (plan phase-1-wave-6-7 sections 2.2/2.3 and 4, W6-OSB deliverable 7).
 *
 * Detects every `os.*` provisioning item from OS state (never from the code under
 * test), classifies the result against the operator's declaration
 * (`<AFW_WORK_ROOT>/runner/provisioning.json`, never committed), and exits:
 *   0  every item is present;
 *   3  items are missing and none of them was declared (an honest prerequisite);
 *   1  a DECLARED item is missing (a regression);
 *   2  the check itself could not run (no work root, a malformed declaration).
 * Each missing item is printed with its remediation. The output carries no secret,
 * no credential reference value and no machine path (`--json` prints the same report).
 *
 * Usage: bun run scripts/provision-check.ts [--json]
 */

import { classifyProvisioning, readProvisioningDeclaration, type ProvisioningClassification, type ProvisioningReport } from "../packages/schemas/src/index.ts";
import { resolveWorkRoot } from "./env-bootstrap.ts";
import { windowsApi } from "../packages/workflow/src/boundary/windows/ffi.ts";
import { defaultProvisioningProbe, detectWindowsProvisioning } from "../packages/workflow/src/boundary/windows/provisioning.ts";

export interface ProvisionCheckResult {
  readonly exit: 0 | 1 | 2 | 3;
  readonly lines: readonly string[];
  readonly report?: ProvisioningReport;
  readonly classification?: ProvisioningClassification;
}

/** Render a detection report against a declaration (pure; the script's whole decision). */
export function renderProvisionCheck(report: ProvisioningReport, classification: ProvisioningClassification): string[] {
  const regressions = new Set<string>(classification.regressions);
  const lines = ["afw provision-check: Windows confinement runner items"];
  for (const check of report.checks) {
    if (check.present) { lines.push(`  present   ${check.id}`); continue; }
    const tag = regressions.has(check.id) ? "DECLARED-MISSING" : "missing";
    lines.push(`  ${tag.padEnd(9)} ${check.id} -- ${check.remediation ?? "provision this item"}`);
  }
  const verdict = classification.exit === 0 ? "every item is present"
    : classification.exit === 1 ? `${classification.regressions.length} declared item(s) missing (regression)`
    : `${classification.unsupported.length} item(s) missing (unsupported until provisioned)`;
  lines.push(`result: ${verdict}; exit ${classification.exit}`);
  return lines;
}

export function runProvisionCheck(deps: {
  readonly workRoot: () => string;
  readonly detect: (workRoot: string) => ProvisioningReport;
  readonly declaration: (workRoot: string) => ReturnType<typeof readProvisioningDeclaration>;
}): ProvisionCheckResult {
  let workRoot: string;
  try { workRoot = deps.workRoot(); }
  catch { return { exit: 2, lines: ["afw provision-check: the external work root (AFW_WORK_ROOT) is not usable"] }; }
  let declaration;
  try { declaration = deps.declaration(workRoot); }
  catch { return { exit: 2, lines: ["afw provision-check: the provisioning declaration is unreadable or malformed"] }; }
  const report = deps.detect(workRoot);
  const classification = classifyProvisioning(report, declaration);
  return { exit: classification.exit, lines: renderProvisionCheck(report, classification), report, classification };
}

if (import.meta.main) {
  const result = runProvisionCheck({
    workRoot: () => resolveWorkRoot().workRoot,
    detect: (workRoot) => detectWindowsProvisioning(defaultProvisioningProbe(workRoot, windowsApi)),
    declaration: readProvisioningDeclaration,
  });
  if (process.argv.includes("--json")) {
    process.stdout.write(JSON.stringify({ exit: result.exit, report: result.report ?? null, classification: result.classification ?? null }, null, 2) + "\n");
  } else {
    process.stdout.write(result.lines.join("\n") + "\n");
  }
  process.exitCode = result.exit;
}
