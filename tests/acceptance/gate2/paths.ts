// Machine-path hygiene for GATE-2 evidence (plan phase-1-wave-6-7 section 2.5): reports
// print `<AFW_WORK_ROOT>`, never the real path, and carry no repository path either.

import { WORK_ROOT_TOKEN } from "../lib/phase1.ts";

/** The token a repository path is replaced with in diagnostics. */
export const REPO_TOKEN = "<repo>";

/** Every spelling of a root a text may carry: as given, either separator, and JSON-escaped. */
function spellings(root: string): string[] {
  if (!root) return [];
  const forms = new Set([root, root.replace(/\\/g, "/"), root.replace(/\//g, "\\")]);
  for (const form of [...forms]) forms.add(JSON.stringify(form).slice(1, -1));
  return [...forms].filter((form) => form.length > 0).sort((a, b) => b.length - a.length);
}

/** Replace the physical work root with `<AFW_WORK_ROOT>` and the repository root with `<repo>`. */
export function redactPaths(text: string, roots: { readonly workRoot: string; readonly repoRoot?: string }): string {
  let out = text;
  for (const form of spellings(roots.workRoot)) out = out.split(form).join(WORK_ROOT_TOKEN);
  for (const form of spellings(roots.repoRoot ?? "")) out = out.split(form).join(REPO_TOKEN);
  return out;
}

/** True when a text carries the physical work root or repository root in any spelling. */
export function carriesMachinePath(text: string, roots: { readonly workRoot: string; readonly repoRoot?: string }): boolean {
  return redactPaths(text, roots) !== text;
}
