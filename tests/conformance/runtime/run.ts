// The GATE-1 runner (spec section 15; `bun run gate:fixtures`).
//
// Runs the full normative fixture table F1–F49 with the `fake` driver and recording
// in-process transports, deterministically and offline, on Windows and Linux. It
// imports the fixture registry EXPLICITLY (no discovery) and requires EXACTLY ONE
// PASSING result per id over the required set {F1..F49}: a MISSING, DUPLICATE,
// EXTRA, SKIPPED or FAILING result fails the gate. Each fixture runs its
// `--self-test` FIRST (the guarantee must accept the good reference and reject the
// bad one) and then its full value/side-effect check.
//
//   bun run gate:fixtures              # self-test first, then full check, per id
//   bun run gate:fixtures --self-test  # only the self-tests (accept good / reject bad)
//
// Exit 0 only when the required set passes exactly once each; non-zero otherwise.

import { FIXTURES, REQUIRED_IDS, SUBJECTS, type SubjectId } from "./fixtures/index.ts";
import { execFileSync } from "node:child_process";

interface RowResult {
  readonly id: string;
  readonly subject: string;
  readonly title: string;
  readonly ok: boolean;
  readonly selfTestOnly: boolean;
  readonly error?: string;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * The immutable source revision this gate run was produced from. GATE-1 runs once per
 * platform (Windows and Linux); binding every full-run report to the exact source
 * revision is what lets those per-platform reports be proven to come from the SAME
 * revision when their evidence is combined. Precedence: an explicit `AFW_GATE_REVISION`
 * (e.g. a CI-pinned revision) wins; otherwise the committed `HEAD` is read from git,
 * rooted at this runner's own directory so the right repository is resolved regardless
 * of the invoking cwd. If git is unavailable the revision is reported as `"unknown"`
 * rather than failing the gate — the runner's one-result-per-id contract is unchanged.
 */
function resolveRevision(): string {
  const override = process.env.AFW_GATE_REVISION?.trim();
  if (override) return override;
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: import.meta.dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
    return head.length > 0 ? head : "unknown";
  } catch {
    return "unknown";
  }
}

/** The per-fixture wall-clock bound: a stuck row (e.g. an unmet barrier) becomes a FAILURE, never an indefinite wait. */
const ROW_TIMEOUT_MS = 60_000;

function withTimeout<T>(work: Promise<T>, id: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const handle = setTimeout(() => reject(new Error(`${id} exceeded the ${ROW_TIMEOUT_MS} ms row budget (stuck barrier or unmet condition)`)), ROW_TIMEOUT_MS);
    if (typeof (handle as { unref?: () => void }).unref === "function") (handle as { unref: () => void }).unref();
    work.then(
      (value) => { clearTimeout(handle); resolve(value); },
      (error) => { clearTimeout(handle); reject(error); },
    );
  });
}

async function runOne(fixture: (typeof FIXTURES)[number], selfTestOnly: boolean): Promise<RowResult> {
  const base = { id: fixture.id, subject: fixture.subject, title: fixture.title, selfTestOnly };
  try {
    await withTimeout(selfTestOnly ? fixture.selfTest().then(() => undefined) : fixture.check(), fixture.id);
    return { ...base, ok: true };
  } catch (error) {
    return { ...base, ok: false, error: errorMessage(error) };
  }
}

/** Static inventory faults (missing / duplicate / extra) over the required id set. */
function inventoryFaults(): string[] {
  const faults: string[] = [];
  const seen = new Map<string, number>();
  for (const fixture of FIXTURES) seen.set(fixture.id, (seen.get(fixture.id) ?? 0) + 1);
  for (const [id, count] of seen) {
    if (count > 1) faults.push(`duplicate fixture id ${id} (${count} occurrences)`);
  }
  const required = new Set(REQUIRED_IDS);
  for (const id of REQUIRED_IDS) if (!seen.has(id)) faults.push(`missing required fixture ${id}`);
  for (const id of seen.keys()) if (!required.has(id)) faults.push(`extra fixture ${id} not in the required set`);
  return faults;
}

export interface GateReport {
  readonly ok: boolean;
  readonly selfTestOnly: boolean;
  readonly platform: string;
  /** The immutable source revision this report was produced from (binds per-platform evidence). */
  readonly revision: string;
  readonly rows: readonly RowResult[];
  readonly inventoryFaults: readonly string[];
}

/** Run the whole GATE-1 table and return a structured report (no process exit). */
export async function runGateFixtures(selfTestOnly: boolean): Promise<GateReport> {
  const faults = inventoryFaults();
  // Run each required id's fixture explicitly, in required order, exactly once.
  const byId = new Map(FIXTURES.map((f) => [f.id, f] as const));
  const rows: RowResult[] = [];
  for (const id of REQUIRED_IDS) {
    const fixture = byId.get(id);
    if (!fixture) continue; // already recorded as a missing-inventory fault
    rows.push(await runOne(fixture, selfTestOnly));
  }
  const ok = faults.length === 0 && rows.length === REQUIRED_IDS.length && rows.every((r) => r.ok);
  return { ok, selfTestOnly, platform: process.platform, revision: resolveRevision(), rows, inventoryFaults: faults };
}

function printReport(report: GateReport): void {
  const bySubject = new Map<SubjectId, { pass: number; total: number }>();
  for (const row of report.rows) {
    const key = row.subject as SubjectId;
    const tally = bySubject.get(key) ?? { pass: 0, total: 0 };
    tally.total += 1;
    if (row.ok) tally.pass += 1;
    bySubject.set(key, tally);
  }
  const mode = report.selfTestOnly ? "self-test" : "full check";
  console.log(`GATE-1 — normative fixture table F1–F49 (${mode}, ${report.platform}, revision ${report.revision})`);
  console.log("");
  for (const subject of Object.keys(SUBJECTS) as SubjectId[]) {
    const tally = bySubject.get(subject);
    if (!tally) continue;
    console.log(`  ${subject} ${SUBJECTS[subject]} — ${tally.pass}/${tally.total}`);
  }
  console.log("");
  for (const row of report.rows) {
    const status = row.ok ? "pass" : "FAIL";
    console.log(`  [${status}] ${row.id} (${row.subject}) ${row.title}`);
    if (!row.ok && row.error) console.log(`         ${row.error}`);
  }
  if (report.inventoryFaults.length > 0) {
    console.log("");
    console.log("  inventory faults:");
    for (const fault of report.inventoryFaults) console.log(`    - ${fault}`);
  }
  const passed = report.rows.filter((r) => r.ok).length;
  console.log("");
  console.log(
    `GATE-1 ${report.ok ? "PASS" : "FAIL"}: ${passed}/${report.rows.length} rows passed; ` +
      `required ${REQUIRED_IDS.length}; inventory faults ${report.inventoryFaults.length}.`,
  );
}

async function main(): Promise<void> {
  const selfTestOnly = process.argv.includes("--self-test");
  const report = await runGateFixtures(selfTestOnly);
  printReport(report);
  process.exit(report.ok ? 0 : 1);
}

if (import.meta.main) await main();
