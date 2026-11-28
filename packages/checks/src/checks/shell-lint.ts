// shell / PowerShell lint — a static lint for bundled shell and PowerShell
// scripts, applied on both shells.
//
// POSIX shell scripts (`.sh` / `.bash` / `.zsh`): require a shebang and a strict
// mode (`set -e`, ideally `set -euo pipefail`); reject a root `rm -rf /`.
// PowerShell scripts (`.ps1` / `.psm1`): require a strict mode (`Set-StrictMode`
// or `$ErrorActionPreference = 'Stop'`); reject evaluating a variable's content.
//
// Only shell/PowerShell files are examined, so the framework's TypeScript tooling
// is never scanned here.

import type { Finding, ScanContext } from "../types.ts";
import { textFiles } from "../walk.ts";

export const ID = "shell-lint";
export const TITLE = "bundled shell / PowerShell scripts pass a static lint";

const POSIX_EXT = new Set([".sh", ".bash", ".zsh"]);
const PS_EXT = new Set([".ps1", ".psm1"]);

function ext(rel: string): string {
  const dot = rel.lastIndexOf(".");
  return dot < 0 ? "" : rel.slice(dot).toLowerCase();
}

const destructiveRoot = /\brm\s+-[rfRF]+\s+\/(?:\s|\*|$)/;
const psInvokeVar = /\b(?:Invoke-Expression|iex)\b[^\n]*\$/i;

function lintPosix(rel: string, text: string): Finding[] {
  const findings: Finding[] = [];
  const lines = text.split("\n");
  if (!lines[0] || !lines[0].startsWith("#!")) {
    findings.push({ check: ID, file: rel, line: 1, message: "shell script has no shebang (`#!`) line" });
  }
  if (!/^\s*set\s+-[a-z]*e/m.test(text)) {
    findings.push({
      check: ID,
      file: rel,
      message: "shell script does not enable a strict mode (`set -euo pipefail`)",
    });
  }
  for (let i = 0; i < lines.length; i++) {
    if (destructiveRoot.test(lines[i]!)) {
      findings.push({ check: ID, file: rel, line: i + 1, message: "destructive `rm -rf /` on a root path" });
    }
  }
  return findings;
}

function lintPowerShell(rel: string, text: string): Finding[] {
  const findings: Finding[] = [];
  const hasStrict = /Set-StrictMode/i.test(text) ||
    /\$ErrorActionPreference\s*=\s*['"]Stop['"]/i.test(text);
  if (!hasStrict) {
    findings.push({
      check: ID,
      file: rel,
      message: "PowerShell script sets neither Set-StrictMode nor $ErrorActionPreference = 'Stop'",
    });
  }
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (psInvokeVar.test(lines[i]!)) {
      findings.push({
        check: ID,
        file: rel,
        line: i + 1,
        message: "PowerShell evaluates a variable's content (Invoke-Expression on a variable)",
      });
    }
  }
  return findings;
}

export function run(ctx: ScanContext): Finding[] {
  const findings: Finding[] = [];
  let scanned = 0;
  for (const file of textFiles(ctx)) {
    const e = ext(file.rel);
    if (POSIX_EXT.has(e)) {
      scanned++;
      findings.push(...lintPosix(file.rel, file.text));
    } else if (PS_EXT.has(e)) {
      scanned++;
      findings.push(...lintPowerShell(file.rel, file.text));
    }
  }
  return findings;
}

export function note(ctx: ScanContext): string {
  const n = textFiles(ctx).filter((f) => {
    const e = ext(f.rel);
    return POSIX_EXT.has(e) || PS_EXT.has(e);
  }).length;
  return `${n} shell / PowerShell scripts linted`;
}
