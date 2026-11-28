// Run the Tier 0 checks over a scan root and report the results.
//
// The aggregate is validated against an INDEPENDENT list of mandatory check ids
// (`mandatory.ts`), not against whatever the registry happens to hold: a check
// that is dropped, renamed or registered twice yields a FAILED result instead of
// a silently shorter run. A check that throws is caught and turned into a failed
// result so the remaining checks still run and the full per-check report survives.
//
// Each structural check receives a view of the context with the deliberately
// invalid negative fixtures filtered out (its own and every other check's), while
// the content-safety checks (`forbidden-names`, `secrets`, `line-endings`) keep
// scanning every tracked file, fixtures and generated targets included.

import type { Check, CheckOptions, CheckResult, ScanContext } from "./types.ts";
import { CHECKS, checkById } from "./registry.ts";
import { MANDATORY_CHECK_IDS, isUniversal } from "./mandatory.ts";
import { scan, scanRepo } from "./walk.ts";

export interface RunOptions {
  /** Which check ids to run; defaults to the aggregate set, in canonical order. */
  only?: string[] | undefined;
  /** Whether the root is the repository root (enables repo-level sub-checks). */
  isRepoRoot?: boolean | undefined;
  /** Options threaded to individual checks (e.g. forbidden-names paths). */
  checkOptions?: CheckOptions | undefined;
}

function failed(id: string, message: string): CheckResult {
  return { id, ok: false, findings: [{ check: id, message }] };
}

function safeNote(check: Check, ctx: ScanContext): string | undefined {
  try {
    return check.note?.(ctx);
  } catch {
    return undefined;
  }
}

/** True when `rel` sits inside a `test-fixtures/` tree (a negative-fixture path). */
function isFixturePath(rel: string): boolean {
  return rel.split("/").includes("test-fixtures");
}

/** The context a single check sees: structural checks skip the negative fixtures. */
function viewFor(check: Check, ctx: ScanContext): ScanContext {
  if (isUniversal(check.id)) return ctx;
  if (!ctx.files.some((f) => isFixturePath(f.rel))) return ctx;
  return { ...ctx, files: ctx.files.filter((f) => !isFixturePath(f.rel)) };
}

/** Run one check over a context, catching a throw instead of losing the report. */
export function runOneCheck(check: Check, ctx: ScanContext): CheckResult {
  const view = viewFor(check, ctx);
  try {
    const findings = check.run(view);
    const ok = findings.length === 0;
    return { id: check.id, ok, findings, note: ok ? safeNote(check, view) : undefined };
  } catch (e) {
    return failed(check.id, `check threw and was skipped: ${(e as Error).message}`);
  }
}

/** Run one already-built context through a single check id (validating the id). */
export function runCheck(id: string, ctx: ScanContext): CheckResult {
  const matches = CHECKS.filter((c) => c.id === id);
  if (matches.length === 0) {
    const known = checkById(id);
    return known ? runOneCheck(known, ctx) : failed(id, `unknown check: ${id}`);
  }
  if (matches.length > 1) {
    return failed(id, `check id "${id}" is registered ${matches.length} times`);
  }
  return runOneCheck(matches[0]!, ctx);
}

/** The aggregate check ids: the registry's order, plus any mandatory id missing from it. */
export function aggregateCheckIds(): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const c of CHECKS) {
    if (!seen.has(c.id)) {
      seen.add(c.id);
      out.push(c.id);
    }
  }
  for (const id of MANDATORY_CHECK_IDS) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Resolve one aggregate id to a result, flagging missing/duplicate registrations. */
function runAggregateId(id: string, ctx: ScanContext): CheckResult {
  const matches = CHECKS.filter((c) => c.id === id);
  if (matches.length === 0) {
    return failed(id, "mandatory check is not registered");
  }
  if (matches.length > 1) {
    return failed(id, `check id "${id}" is registered ${matches.length} times`);
  }
  return runOneCheck(matches[0]!, ctx);
}

/** Build a scan context for `root` and run the requested checks over it. */
export function runChecks(root: string, opts: RunOptions = {}): CheckResult[] {
  const ctx = opts.isRepoRoot ? scanRepo(root) : scan(root, { isRepoRoot: false });
  ctx.isRepoRoot = opts.isRepoRoot ?? false;
  if (opts.checkOptions) ctx.options = opts.checkOptions;
  const ids = opts.only && opts.only.length > 0 ? opts.only : aggregateCheckIds();
  return ids.map((id) => runAggregateId(id, ctx));
}

/** True when every result passed. */
export function allPassed(results: CheckResult[]): boolean {
  return results.every((r) => r.ok);
}

/** Render results as human-readable lines; returns the text and overall ok. */
export function formatResults(results: CheckResult[]): { text: string; ok: boolean } {
  const lines: string[] = [];
  let failedCount = 0;
  for (const r of results) {
    if (r.ok) {
      lines.push(`  PASS  ${r.id}${r.note ? ` — ${r.note}` : ""}`);
    } else {
      failedCount++;
      lines.push(`  FAIL  ${r.id} — ${r.findings.length} problem(s):`);
      for (const f of r.findings) {
        const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}: ` : "";
        lines.push(`          ${loc}${f.message}`);
      }
    }
  }
  const ok = failedCount === 0;
  const header = ok
    ? `afw-checks: PASS — ${results.length} check(s) green`
    : `afw-checks: FAIL — ${failedCount} of ${results.length} check(s) failed`;
  return { text: `${header}\n${lines.join("\n")}\n`, ok };
}
