// secrets — no keys, tokens or account ids anywhere in the tree.
//
// A small set of high-precision patterns for credential shapes that must never be
// committed: private-key PEM blocks, well-known provider token prefixes, a long
// secret-looking value assigned to a credential-named field (in JSON, YAML or
// environment-file form, whether or not the key and value are quoted), and an
// explicitly named account identifier assigned an id-shaped value. The secret
// keyword list is assembled from fragments at runtime so this file's own pattern
// definitions never match themselves, and every diagnostic is value-free.

import type { Finding, ScanContext } from "../types.ts";
import { textFiles } from "../walk.ts";

export const ID = "secrets";
export const TITLE = "no committed keys, tokens or account ids";

// Credential-named fields; assembled so the regex source is not a literal in this
// file (which would otherwise match itself).
const SECRET_KEYS = [
  "api[_-]?key",
  "secret",
  "client[_-]?secret",
  "access[_-]?token",
  "auth[_-]?token",
  "password",
  "passwd",
  "private[_-]?key",
  "session[_-]?token",
];

// Explicitly named account identifiers (AGENTS.md section 10 names account ids).
const ACCOUNT_KEY = `(?:aws[${"_-"}]?)?account[${"_-"}]?id`;

interface Rule {
  name: string;
  re: RegExp;
  /** When true, a value lacking both a letter and a digit is ignored. */
  entropyGuard?: boolean;
}

function buildRules(): Rule[] {
  const begin = "-----BEGIN";
  const assignKeyword = `(?:${SECRET_KEYS.join("|")})`;
  const q = `["']?`; // optional surrounding quote (JSON / quoted YAML) or none (env / bare YAML)
  // A long, mixed credential value assigned to a credential-named field, in any
  // of the JSON / YAML / environment forms. The value must carry at least one
  // letter and one digit (see the entropy guard), so plain prose or a pure hex
  // digest line is not flagged on its own.
  const assigned = new RegExp(
    `${q}\\b${assignKeyword}\\b${q}\\s*[:=]\\s*${q}([A-Za-z0-9+/_\\-]{24,})${q}`,
    "i",
  );
  // An account id assigned a long numeric id or a 16+ character identifier.
  const accountRule = new RegExp(
    `${q}\\b${ACCOUNT_KEY}\\b${q}\\s*[:=]\\s*${q}([0-9]{8,}|[A-Za-z0-9][A-Za-z0-9\\-]{15,})${q}`,
    "i",
  );
  return [
    { name: "PEM private-key block", re: new RegExp(`${begin} [A-Z0-9 ]*PRIVATE KEY`) },
    { name: "AWS access key id", re: /\bAKIA[0-9A-Z]{16}\b/ },
    { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/ },
    { name: "GitHub fine-grained PAT", re: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/ },
    { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
    { name: "Google API key", re: /\bAIza[A-Za-z0-9_\-]{35}\b/ },
    { name: "credential-named secret value", re: assigned, entropyGuard: true },
    { name: "named account identifier", re: accountRule },
  ];
}

const RULES = buildRules();

function valueLacksMixedEntropy(line: string, re: RegExp): boolean {
  const m = re.exec(line);
  const value = m?.[1];
  if (value === undefined) return false;
  const hasLetter = /[A-Za-z]/.test(value);
  const hasDigit = /[0-9]/.test(value);
  return !(hasLetter && hasDigit);
}

export function run(ctx: ScanContext): Finding[] {
  const findings: Finding[] = [];
  for (const file of textFiles(ctx)) {
    const lines = file.text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      for (const rule of RULES) {
        if (!rule.re.test(line)) continue;
        if (rule.entropyGuard && valueLacksMixedEntropy(line, rule.re)) continue;
        findings.push({
          check: ID,
          file: file.rel,
          line: i + 1,
          message: `possible secret: ${rule.name}`,
        });
        break;
      }
    }
  }
  return findings;
}

export function note(ctx: ScanContext): string {
  return `${textFiles(ctx).length} files scanned for credential shapes, none found`;
}
