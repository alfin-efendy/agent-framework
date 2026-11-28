// A single error type for every build-time failure (invalid source, a missing
// resource, a drift the caller asked to treat as fatal). It carries a short
// machine code and, when the failure is a batch of validation problems, the
// per-item detail so the caller can print all of them at once.

export interface BuildIssue {
  /** Where the problem is (a source path, a schema key, a target id). */
  where: string;
  /** One line describing the problem. */
  message: string;
}

export class BuildError extends Error {
  readonly code: string;
  readonly issues: BuildIssue[];

  constructor(code: string, message: string, issues: BuildIssue[] = []) {
    const detail =
      issues.length > 0
        ? `${message}\n` + issues.map((i) => `  - ${i.where}: ${i.message}`).join("\n")
        : message;
    super(detail);
    this.name = "BuildError";
    this.code = code;
    this.issues = issues;
  }
}
