// The validator registry: one offline validator per emitted target id. The build
// drift check runs every registered target's validator over the generated output,
// and the committed-targets conformance runs them over the committed roots.

import { validateAntigravityRoot } from "./antigravity.ts";
import { validateCodexRoot } from "./codex.ts";
import type { TargetValidation, TargetValidator } from "./common.ts";
import { validateHermesRoot } from "./hermes.ts";
import { validatePiRoot } from "./pi.ts";
import { validateOpencodeRoot, validatePortableRoot } from "./portable.ts";

export type { TargetValidation, TargetValidator, ValidationFinding } from "./common.ts";
export { validateAntigravityRoot, validateCodexRoot, validateHermesRoot, validateOpencodeRoot, validatePiRoot, validatePortableRoot };

/** The offline validator of every target id the default registry emits. */
export const TARGET_VALIDATORS: Readonly<Record<string, TargetValidator>> = Object.freeze({
  antigravity: validateAntigravityRoot,
  codex: validateCodexRoot,
  hermes: validateHermesRoot,
  opencode: validateOpencodeRoot,
  pi: validatePiRoot,
  portable: validatePortableRoot,
});

/** Validate one target root by id; an id without a validator is itself an error. */
export function validateTarget(id: string, root: string): TargetValidation {
  const validator = TARGET_VALIDATORS[id];
  if (!validator) {
    return { target: id, ok: false, findings: [{ severity: "error", file: ".", message: `no validator is registered for target "${id}"` }] };
  }
  return validator(root);
}

/** One line per error finding, for a receipt. */
export function formatValidation(results: readonly TargetValidation[]): string {
  const lines: string[] = [];
  for (const result of results) {
    for (const finding of result.findings) {
      if (finding.severity === "error") lines.push(`  invalid ${result.target}/${finding.file}: ${finding.message}`);
    }
  }
  return lines.join("\n");
}
