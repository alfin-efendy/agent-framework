// Shared types for the Tier 0 static checks.
//
// Every check is a pure function over a `ScanContext` (a snapshot of the text
// files under a scan root) that returns a list of `Finding`s. An empty list
// means the check passed. The same function runs over the real repository tree
// (via `afw-checks all`) and over a single check's fixture directory (in the
// self-tests), so each check is exercised against both a clean fixture that
// passes and a failing fixture that fails.

/** One text file discovered under a scan root. */
export interface ScanFile {
  /** Path relative to the scan root, using forward slashes. */
  rel: string;
  /** Absolute path on disk. */
  abs: string;
  /** Raw bytes. */
  bytes: Uint8Array;
  /** UTF-8 decoded text, or `null` when the file looks binary. */
  text: string | null;
}

/** A snapshot of the files under one scan root, plus the facts a check needs. */
export interface ScanContext {
  /** Absolute path of the scan root. */
  root: string;
  /**
   * Whether `root` is the actual repository root. Repo-level sub-checks (the
   * root `LICENSE` is Apache-2.0, the committed forbidden-names fingerprints
   * exist) run only when this is true; the content-scan sub-checks always run,
   * so a fixture directory exercises them without needing a whole repo around
   * it.
   */
  isRepoRoot: boolean;
  /** Every non-ignored text file under the root. */
  files: ScanFile[];
  /**
   * Tracked paths the scanner enumerated but could not read (for example a
   * permission error on a file Git lists). The content-safety checks report
   * these so a required path is never silently dropped from the scan.
   */
  unreadable?: string[] | undefined;
  /** Optional per-run options (used by the forbidden-names check). */
  options?: CheckOptions;
}

/** Optional inputs some checks accept. */
export interface CheckOptions {
  /**
   * Path to the committed one-way fingerprints file for the forbidden-names
   * check. Defaults to `<root>/scripts/forbidden-names.sha256`.
   */
  forbiddenFingerprintsPath?: string;
  /**
   * Path to the plaintext forbidden-names list, kept OUTSIDE the repository.
   * When supplied (or read from `AFW_FORBIDDEN_NAMES_FILE`), the committed
   * fingerprints are checked to be in sync with it. Never committed.
   */
  forbiddenPlaintextPath?: string;
}

/** A single problem a check found. */
export interface Finding {
  /** The check id that produced this finding. */
  check: string;
  /** The offending file, relative to the scan root, when applicable. */
  file?: string | undefined;
  /** 1-based line number, when the finding anchors to a line. */
  line?: number | undefined;
  /** Human-readable description of the problem. */
  message: string;
}

/** The outcome of running one check. */
export interface CheckResult {
  id: string;
  ok: boolean;
  findings: Finding[];
  /** A one-line note printed on success (e.g. how many files were scanned). */
  note?: string | undefined;
}

/** One registered check. */
export interface Check {
  /** Stable subcommand id (e.g. `line-endings`). */
  id: string;
  /** One-line summary for `afw-checks list`. */
  title: string;
  /** Run the check over a scan context. */
  run: (ctx: ScanContext) => Finding[];
  /** A short success note, given the findings-free context. */
  note?: ((ctx: ScanContext) => string) | undefined;
}
