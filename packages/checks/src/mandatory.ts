// The independent list of mandatory Tier 0 check ids, and the universal checks.
//
// This list is deliberately a hand-written literal, NOT derived from the check
// registry: the aggregate validates the registry against it, so a check that is
// dropped, renamed or registered twice is caught instead of silently shrinking
// the run. Keep it in step with `registry.ts` (the instruction-contract lint and
// the aggregate self-test both hold them together).

/**
 * Every check `afw-checks all` must run, in the spec's order (section 11). The
 * aggregate emits a FAILED result for any id here that the registry does not
 * provide exactly once.
 */
export const MANDATORY_CHECK_IDS: readonly string[] = [
  "frontmatter",
  "name-folder",
  "description",
  "size",
  "links",
  "shell-lint",
  "secrets",
  "licences",
  "provenance",
  "pinned-knowledge",
  "instruction-contract",
  "forbidden-names",
  "line-endings",
  "risk-scan",
  "build-drift",
  "typecheck",
];

/**
 * The content-safety checks that run over EVERY tracked text file, including the
 * deliberately-invalid negative fixtures and the generated target roots. They
 * never receive the test-fixtures exception: a forbidden token, a committed
 * secret or a CRLF is a failure wherever it appears.
 */
export const UNIVERSAL_CHECK_IDS: ReadonlySet<string> = new Set([
  "forbidden-names",
  "secrets",
  "line-endings",
]);

/** True when a check scans every tracked file (no negative-fixture exception). */
export function isUniversal(id: string): boolean {
  return UNIVERSAL_CHECK_IDS.has(id);
}
