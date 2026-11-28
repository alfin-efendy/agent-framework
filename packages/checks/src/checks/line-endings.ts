// line-endings — no CRLF (or a lone CR) in any tracked text file.
//
// The repository is LF-only (`.gitattributes` forces `eol=lf`). A carriage
// return in a tracked text file is a portability hazard, so any `\r` byte in a
// decoded text file is a failure, reported at the first offending line.

import type { Finding, ScanContext } from "../types.ts";
import { textFiles } from "../walk.ts";

export const ID = "line-endings";
export const TITLE = "no CRLF in tracked text files";

export function run(ctx: ScanContext): Finding[] {
  const findings: Finding[] = [];
  for (const file of textFiles(ctx)) {
    const idx = file.text.indexOf("\r");
    if (idx < 0) continue;
    const line = file.text.slice(0, idx).split("\n").length;
    findings.push({
      check: ID,
      file: file.rel,
      line,
      message: "carriage return (CRLF or lone CR) found; tracked text must be LF-only",
    });
  }
  return findings;
}

export function note(ctx: ScanContext): string {
  return `${textFiles(ctx).length} text files scanned, all LF`;
}
