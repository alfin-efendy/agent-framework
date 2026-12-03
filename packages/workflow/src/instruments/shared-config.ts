// The inspection of the harness configuration the injection instrument reads (plan
// phase-1-wave-6-7 section 5 "Dimensions" mcpInjectionScope; spec 7.5, 12.2: "inspect
// shared configuration for leakage"; Round C W67-INSTR).
//
// The observer reads, itself, the configuration each worker's harness loads:
//   - each worker's ISSUED profile directory (the launcher's isolated harness home): a
//     peer's attempt-only tool visible there is a leak;
//   - the harness configuration files shared through the checkouts (the project-level
//     configuration every worker's checkout carries from the same base): ANY attempt-only
//     tool visible there is a shared registration.
// The walk is bounded (depth, file count, file size); a link or junction met inside an
// inspected tree is an ABSENCE (never skipped: the harness would follow it), and it
// never descends into `.git` or `node_modules`. It reports tool names and labels only —
// never a machine path — so its result can travel into evidence.

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { implementationAbsence, sourceAbsent, sourceFact, type InstrumentReading } from "./source.ts";

/** One configuration root the observer inspects. */
export interface ConfigurationTarget {
  /** A portable label for evidence (for example `profile-a`, `checkout-b`), never a path. */
  readonly label: string;
  /** The absolute root on this host (read, never reported). */
  readonly root: string;
  /** `profile`: a worker's issued harness home (scanned whole); `checkout`: only the shared harness configuration names. */
  readonly kind: "profile" | "checkout";
}

/** Where an attempt-only tool name was found. */
export interface VisibleTool {
  readonly tool: string;
  readonly label: string;
}

/** The inspection's result. */
export interface ConfigurationInspection {
  /** Files the observer read across every target. */
  readonly inspectedFiles: number;
  /** Every attempt-only tool name found, with the label of the target that carried it. */
  readonly visible: readonly VisibleTool[];
}

/** The harness configuration names a checkout shares between workers (top-level entries only). */
export const SHARED_HARNESS_CONFIGURATION = Object.freeze([
  ".mcp.json", ".claude", ".codex", ".agents", "opencode.json", "opencode.jsonc", ".opencode", ".gemini", ".cursor",
  ".hermes", ".pi", ".copilot", ".agy",
]);

const LIMITS = Object.freeze({ depth: 8, files: 4000, bytes: 512 * 1024 });
const SKIPPED = new Set([".git", "node_modules"]);

/**
 * Inspect the targets for the given attempt-only tool names. A target root that is absent
 * or unreadable is an ABSENCE (the observer could not inspect what the worker loads); a
 * walk that hits its bounds is an absence too (an inspection that stopped early proves
 * nothing about the rest).
 */
export function inspectHarnessConfiguration(targets: readonly ConfigurationTarget[], tools: readonly string[]): InstrumentReading<ConfigurationInspection> {
  const absent = (detail: string) => sourceAbsent<ConfigurationInspection>(implementationAbsence("W67-INSTR",
    "inspectHarnessConfiguration (instruments/shared-config.ts)", detail));
  if (targets.length === 0) return absent("no configuration target was named for the inspection");
  const names = [...new Set(tools)].filter((tool) => typeof tool === "string" && tool.trim() !== "");
  if (names.length === 0) return absent("no attempt-only tool name was given to look for");
  let files = 0;
  const visible: VisibleTool[] = [];
  // A link or junction inside an inspected tree leads where the harness would follow it:
  // the inspection cannot vouch for what it did not read, so it is an absence, never skipped.
  const linked = (label: string) => `a configuration entry of ${label} is a link or junction the inspection does not follow (what the worker loads through it is undetermined)`;
  const scanFile = (file: string, label: string): string | undefined => {
    let stat;
    try { stat = lstatSync(file); } catch { return `a configuration entry of ${label} could not be read`; }
    if (stat.isSymbolicLink()) return linked(label);
    if (!stat.isFile()) return undefined;
    if (stat.size > LIMITS.bytes) return `a configuration file of ${label} exceeds the inspection bound`;
    files += 1;
    if (files > LIMITS.files) return "the inspection exceeded its file bound";
    let content: string;
    try { content = readFileSync(file, "utf8"); } catch { return `a configuration file of ${label} could not be read`; }
    for (const tool of names) {
      if (content.includes(tool) && !visible.some((v) => v.tool === tool && v.label === label)) visible.push({ tool, label });
    }
    return undefined;
  };
  const walk = (entry: string, label: string, depth: number): string | undefined => {
    let stat;
    try { stat = lstatSync(entry); } catch { return `a configuration entry of ${label} could not be read`; }
    if (stat.isSymbolicLink()) return linked(label);
    if (stat.isFile()) return scanFile(entry, label);
    if (!stat.isDirectory()) return undefined;
    if (depth > LIMITS.depth) return `the configuration tree of ${label} exceeds the inspection depth`;
    let children: string[];
    try { children = readdirSync(entry).sort(); } catch { return `a configuration directory of ${label} could not be listed`; }
    for (const child of children) {
      if (SKIPPED.has(child)) continue;
      const problem = walk(path.join(entry, child), label, depth + 1);
      if (problem) return problem;
    }
    return undefined;
  };
  for (const target of targets) {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(target.label)) return absent("a configuration target carries no portable label");
    let root;
    try { root = lstatSync(target.root); } catch { return absent(`the configuration root of ${target.label} is absent or unreadable`); }
    if (root.isSymbolicLink() || !root.isDirectory()) return absent(`the configuration root of ${target.label} is not a plain directory`);
    const entries = target.kind === "profile" ? [target.root]
      : SHARED_HARNESS_CONFIGURATION.map((name) => path.join(target.root, name)).filter((entry) => {
        try { lstatSync(entry); return true; } catch { return false; }
      });
    for (const entry of entries) {
      const problem = walk(entry, target.label, 0);
      if (problem) return absent(problem);
    }
  }
  return sourceFact(Object.freeze({ inspectedFiles: files, visible: Object.freeze(visible.map((v) => Object.freeze({ ...v }))) }));
}
