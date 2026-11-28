// @afw/checks public surface — the Tier 0 static checks as a library.
//
// The `afw-checks` CLI (`src/cli.ts`) is the command-line entry point; this
// module exposes the same checks for programmatic use (the self-tests, and the
// CI aggregate). Each check is a pure function over a `ScanContext`.

export type {
  Check,
  CheckOptions,
  CheckResult,
  Finding,
  ScanContext,
  ScanFile,
} from "./types.ts";

export { scan, scanRepo, textFiles } from "./walk.ts";
export { CHECKS, CHECK_IDS, checkById } from "./registry.ts";
export { MANDATORY_CHECK_IDS, UNIVERSAL_CHECK_IDS, isUniversal } from "./mandatory.ts";
export { repoRoot, canonical, isInside, isRepositoryDescendant } from "./repo.ts";
export {
  runChecks,
  runCheck,
  runOneCheck,
  aggregateCheckIds,
  allPassed,
  formatResults,
  type RunOptions,
} from "./run.ts";

export {
  TOKEN_RE,
  isValidToken,
  fingerprint,
  parsePlaintextTokens,
  parsePlaintextList,
  fingerprintsFor,
  renderFingerprintsFile,
  parseFingerprintsFile,
  candidateTokens,
  findForbidden,
  type PlaintextList,
} from "./fingerprint.ts";

export { repositoryDriftAvailable } from "./checks/build-drift.ts";

export {
  authoredFiles,
  type AuthoredFile,
  type AuthoredEntrypoint,
  type AuthoredDescription,
} from "./authored.ts";
