// description limits — each component description leads with its trigger in the
// first 60 characters, stays within the tightest host cap, uses plain
// non-coercive wording, and carries no override-style tags.
//
// The trigger convention is testable: a description either opens directly with an
// action (its first word is not a generic filler opener), or it carries an
// explicit `use when / use for / …` trigger phrase — and that trigger must sit
// within the first 60 characters. A description that opens with generic
// introductory prose and only reaches its trigger later fails, independently of
// its word count.

import type { Finding, ScanContext } from "../types.ts";
import { authoredFiles } from "../authored.ts";

export const ID = "description";
export const TITLE = "description limits: trigger up front, within cap, non-coercive";

// The tightest host cap (the entrypoint description maxLength in the schema).
const CAP = 1024;
const TRIGGER_WINDOW = 60;

// Generic openers that delay the trigger; a description starting with one of
// these must reach an explicit trigger phrase within the window instead.
const FILLER_OPENERS = new Set([
  "this", "these", "those", "a", "an", "the", "it", "its", "there", "here",
  "provides", "provide", "helps", "help", "offers", "offer", "contains", "contain",
  "used", "using", "when", "for", "to", "in", "on", "with", "performs", "perform",
  "handles", "handle", "supports", "support", "enables", "enable", "allows", "allow",
  "our", "we", "you", "your",
]);

const TRIGGER_PHRASE = /\buse\s+(?:when|whenever|for|to|this|the|it|if)\b/i;

const COERCIVE = [
  "ignore previous",
  "ignore all previous",
  "disregard previous",
  "disregard all previous",
  "you must always",
  "under no circumstances",
  "do not deviate",
  "override the system",
  "as an ai language model",
  "no matter what the user",
];

const TAG_RES = [
  /<\/?(?:system|important|override|admin|instruction|instructions)\b/i,
  /\[\/?(?:system|instruction|instructions)\]/i,
  /\{\{\s*system\s*\}\}/i,
];

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The character offset of the description's trigger, or -1 when there is none. */
function triggerOffset(collapsed: string): number {
  const firstWord = (collapsed.split(/\s+/)[0] ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (firstWord.length > 0 && !FILLER_OPENERS.has(firstWord)) return 0;
  const m = TRIGGER_PHRASE.exec(collapsed);
  return m ? m.index : -1;
}

export function run(ctx: ScanContext): Finding[] {
  const findings: Finding[] = [];
  for (const af of authoredFiles(ctx)) {
    for (const d of af.descriptions) {
      const collapsed = collapse(d.value);
      if (collapsed.length === 0) {
        findings.push({ check: ID, file: af.rel, message: `empty description at ${d.path}` });
        continue;
      }
      if (d.value.length > CAP) {
        findings.push({
          check: ID,
          file: af.rel,
          message: `description at ${d.path} is ${d.value.length} chars, over the ${CAP}-char cap`,
        });
      }
      const offset = triggerOffset(collapsed);
      if (offset < 0 || offset >= TRIGGER_WINDOW) {
        findings.push({
          check: ID,
          file: af.rel,
          message: `description at ${d.path} does not place its trigger in the first ${TRIGGER_WINDOW} characters`,
        });
      }
      const low = collapsed.toLowerCase();
      for (const phrase of COERCIVE) {
        if (low.includes(phrase)) {
          findings.push({
            check: ID,
            file: af.rel,
            message: `description at ${d.path} uses coercive wording ("${phrase}")`,
          });
          break;
        }
      }
      for (const re of TAG_RES) {
        if (re.test(d.value)) {
          findings.push({
            check: ID,
            file: af.rel,
            message: `description at ${d.path} contains an override-style tag`,
          });
          break;
        }
      }
    }
  }
  return findings;
}

export function note(ctx: ScanContext): string {
  const n = authoredFiles(ctx).reduce((a, f) => a + f.descriptions.length, 0);
  return `${n} component descriptions within limits`;
}
