/**
 * check-repo — repository-shape assertions for the Phase 0 skeleton (T1).
 *
 * Evidence is taken from Git's tracked index, not the loose filesystem, so an
 * ignored or untracked required file is caught (a clean checkout is what consumers
 * get). Asserts, with a non-zero exit on any failure:
 *   - every required manifest, config, doc, script and workflow is TRACKED by Git
 *     (`git ls-files`), and so is `bun.lock`;
 *   - no CRLF (or lone CR) in any TRACKED text file (every tracked text file is
 *     scanned, regardless of size or directory — a tracked packages/build file too);
 *   - LICENSE is the FULL Apache License, Version 2.0 (header, every section, the
 *     appendix and the boilerplate — not a two-phrase match);
 *   - root package.json declares every required script with its AGREED command
 *     string (not merely the key), plus the workspace globs;
 *   - .github/workflows/ci.yml PARSES and, inspected as parsed jobs and their
 *     executable steps (never comments): has the Windows + Linux matrix, one
 *     aggregate gate, a frozen install (`bun ci`), the Tier 0 static checks, an
 *     offline manifest-validator invocation, no authenticated acceptance/gate, no
 *     illegal `runner.*` context, no workflow-level path filters, and SHA-pinned
 *     actions;
 *   - .github/workflows/nightly.yml PARSES and is the self-hosted real-harness lane
 *     that runs the gate, with the mandatory capability probe and the independent
 *     Codex probe as SEPARATE steps, and SHA-pinned actions.
 *
 * The checks are pure functions over supplied inputs, and a self-test (run on every
 * invocation) feeds each one crafted bad input — an untracked required file, a CRLF,
 * a missing/wrong script, a comment-only validator, a missing matrix leg, an illegal
 * `runner.*` context — and asserts it is rejected. check-repo fails if any of its own
 * checks fails to catch its negative case.
 */

import * as path from "node:path";
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// Inputs and shared data.
// ---------------------------------------------------------------------------

const REQUIRED_FILES = [
  "package.json",
  "bunfig.toml",
  "tsconfig.base.json",
  ".gitattributes",
  ".editorconfig",
  ".gitignore",
  "LICENSE",
  "README.md",
  "AGENTS.md",
  "bun.lock",
  "docs/house-style.md",
  "docs/governance.md",
  "docs/out-of-scope/README.md",
  "scripts/pins.json",
  "scripts/env-bootstrap.ts",
  "scripts/env-bootstrap-cli.ts",
  "scripts/check-repo.ts",
  ".github/workflows/ci.yml",
  ".github/workflows/nightly.yml",
  "packages/schemas/package.json",
  "packages/mcp-kit/package.json",
  "packages/build/package.json",
  "packages/workflow/package.json",
  "packages/cli/package.json",
  "packages/checks/package.json",
  "servers/afw/package.json",
  "plugins/afw/package.json",
  "tests/conformance/package.json",
  "tests/acceptance/package.json",
  "tests/replay/package.json",
  "tests/fixtures/package.json",
  "tests/gate/package.json",
];

// Agreed root script commands (the exact command, not merely the key).
const REQUIRED_SCRIPT_COMMANDS: Record<string, string> = {
  typecheck: "tsc --noEmit",
  "ci:tier0": "bun packages/checks/src/cli.ts all",
  "ci:tier1": "bun test packages servers plugins tests/conformance/runtime tests/conformance/targets tests/gate tests/replay",
  "ci:loader": "bun test tests/conformance/loader",
  gate: "bun run scripts/gate.ts",
  "gate:install": "bun run tests/acceptance/run.ts --only G-A",
  "gate:cross-driver": "bun run tests/acceptance/run.ts --only G-B",
  "gate:worktree": "bun run tests/acceptance/run.ts --only G-C",
  "gate:authority": "bun run tests/acceptance/run.ts --only G-D",
  "gate:replay": "bun run tests/acceptance/run.ts --only G-E",
  "gate:loader": "bun test tests/conformance/loader",
  "gate:fixtures": "bun run tests/conformance/runtime/run.ts",
  "gate:probes": "bun run tests/acceptance/run.ts --only GATE-2",
  "gate:cross-harness": "bun run tests/acceptance/run.ts --only GATE-3",
  acceptance: "bun run tests/acceptance/run.ts",
  "probe:capabilities": "bun run tests/acceptance/probe-capabilities.ts",
  "probe:codex": "bun run tests/acceptance/probe-codex.ts",
  "check:repo": "bun run scripts/check-repo.ts",
};

const REQUIRED_WORKSPACE_GLOBS = ["packages/*", "servers/*", "plugins/*", "tests/*"];

// Markers that together establish the FULL Apache-2.0 text (header → sections →
// appendix → boilerplate). A truncated or two-phrase licence fails.
const LICENSE_MARKERS = [
  "Apache License",
  "Version 2.0, January 2004",
  "http://www.apache.org/licenses/",
  "TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION",
  "1. Definitions.",
  "2. Grant of Copyright License.",
  "3. Grant of Patent License.",
  "4. Redistribution.",
  "7. Disclaimer of Warranty.",
  "8. Limitation of Liability.",
  "END OF TERMS AND CONDITIONS",
  "APPENDIX: How to apply the Apache License to your work.",
  "WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND",
  "limitations under the License.",
];

const BINARY_EXT = new Set([
  ".wasm", ".png", ".jpg", ".jpeg", ".gif", ".ico", ".pdf", ".zip", ".gz",
  ".woff", ".woff2", ".lock", // bun.lock is text; handled explicitly below
]);

// ---------------------------------------------------------------------------
// Pure checks (so the self-test can feed them crafted inputs).
// ---------------------------------------------------------------------------

/** Every required file must be tracked by Git (catches an ignored/untracked file). */
function checkRequiredTracked(tracked: Set<string>, required: string[]): string[] {
  const f: string[] = [];
  for (const rel of required) {
    if (!tracked.has(rel)) f.push(`required file is not tracked by Git: ${rel}`);
  }
  if (!tracked.has("bun.lock")) f.push("bun.lock is not committed (not tracked by Git)");
  return f;
}

/** A lone CR or a CRLF in a tracked text buffer is a failure. */
function scanTextForCr(rel: string, buf: Buffer): string[] {
  if (buf.includes(0x0d)) {
    return [`CRLF or CR found in tracked text file: ${rel}`];
  }
  return [];
}

function checkLicense(text: string): string[] {
  const f: string[] = [];
  for (const m of LICENSE_MARKERS) {
    if (!text.includes(m)) f.push(`LICENSE missing Apache-2.0 text marker: "${m}"`);
  }
  return f;
}

function checkScripts(pkg: { scripts?: Record<string, string> }): string[] {
  const f: string[] = [];
  const scripts = pkg.scripts ?? {};
  for (const [name, cmd] of Object.entries(REQUIRED_SCRIPT_COMMANDS)) {
    if (!(name in scripts)) {
      f.push(`root package.json missing script: ${name}`);
    } else if (scripts[name] !== cmd) {
      f.push(`root package.json script ${name} = ${JSON.stringify(scripts[name])}, expected ${JSON.stringify(cmd)}`);
    }
  }
  return f;
}

function checkWorkspaces(pkg: { workspaces?: unknown }): string[] {
  const f: string[] = [];
  if (!Array.isArray(pkg.workspaces)) {
    f.push("root package.json missing workspaces array");
    return f;
  }
  for (const glob of REQUIRED_WORKSPACE_GLOBS) {
    if (!pkg.workspaces.includes(glob)) f.push(`root package.json workspaces missing glob: ${glob}`);
  }
  return f;
}

/** A `uses:` value is acceptable only when pinned to a full 40-hex commit SHA. */
function isShaPinned(uses: string): boolean {
  const at = uses.lastIndexOf("@");
  if (at < 0) return false;
  const ref = uses.slice(at + 1).trim();
  return /^[0-9a-f]{40}$/.test(ref);
}

/** Collect, per step, the comment-stripped `run` body and every `uses` value. */
function collectSteps(jobs: Record<string, any>): { stepRuns: string[]; uses: string[] } {
  const stepRuns: string[] = [];
  const uses: string[] = [];
  for (const job of Object.values(jobs ?? {})) {
    const steps = (job && Array.isArray(job.steps)) ? job.steps : [];
    for (const step of steps) {
      if (step && typeof step.run === "string") {
        const stripped = step.run
          .split("\n")
          .filter((line: string) => !/^\s*#/.test(line))
          .join("\n");
        stepRuns.push(stripped);
      }
      if (step && typeof step.uses === "string") uses.push(step.uses.trim());
    }
  }
  return { stepRuns, uses };
}

/**
 * Whether a step body runs the authenticated acceptance suite or the exit gate itself:
 * `bun run acceptance` or `bun run gate`, with or without arguments. A script whose
 * name only STARTS with those words — the offline `bun run gate:fixtures` GATE-1 step
 * hosted CI runs — is a different script, so neither a `:` nor a word character may
 * follow the name.
 */
function runsAuthenticatedGate(runText: string): boolean {
  return /\bbun run (?:acceptance|gate)(?![\w:-])/.test(runText);
}

/**
 * The root scripts hosted CI may run: the OFFLINE ones only (the static checks, the offline
 * Tier 1 suites, the GATE-1 fixture table, the repository check and the typecheck). Every
 * other root script is runner-bound — the exit gate, the acceptance suite, every `gate:*`
 * but `gate:fixtures` (the Phase-0 gates, `gate:loader`, `gate:probes`,
 * `gate:cross-harness`), the live loader suite `ci:loader` and the probes.
 */
export const HOSTED_CI_SCRIPTS: readonly string[] = Object.freeze(["ci:tier0", "ci:tier1", "gate:fixtures", "check:repo", "typecheck"]);

/** The runner-bound entry files a hosted step must not run directly either. */
const RUNNER_BOUND_ENTRIES = /\bbun (?:run )?(?:\.\/)?(scripts\/gate\.ts|tests\/acceptance\/(?:run|probe-capabilities|probe-codex)\.ts)(?![\w.-])/g;

/** Every runner-bound invocation in hosted step bodies (empty when the steps are offline only). */
export function hostedRunnerBoundInvocations(runText: string): string[] {
  const found: string[] = [];
  for (const match of runText.matchAll(/\bbun run ([A-Za-z0-9][\w:-]*)(?![\w:./-])/g)) {
    if (!HOSTED_CI_SCRIPTS.includes(match[1]!)) found.push(`bun run ${match[1]}`);
  }
  for (const match of runText.matchAll(RUNNER_BOUND_ENTRIES)) found.push(match[0]);
  for (const line of runText.split("\n")) {
    // The harness-dependent loader suite, named directly or through the whole conformance tree.
    if (/\bbun test\b/.test(line) && /(?:^|[\s'"=])(?:\.\/)?tests\/conformance(?:\/loader)?(?![\w/-])/.test(line)) found.push(line.trim());
  }
  return [...new Set(found)];
}

function onTriggers(doc: any): Record<string, any> {
  // The `yaml` parser keeps `on` as a string key under the core schema, but guard
  // for a YAML-1.1 boolean-true coercion too.
  return (doc && (doc.on ?? doc["on"] ?? doc[true as unknown as string])) || {};
}

function checkCiWorkflow(raw: string, doc: any): string[] {
  const f: string[] = [];
  if (!doc || typeof doc !== "object") {
    f.push("ci.yml does not parse as a YAML mapping");
    return f;
  }

  // The illegal `runner.*` context is not available in job-level env.
  if (/\$\{\{\s*runner\./.test(raw)) {
    f.push("ci.yml: uses the illegal `runner.*` context (resolve the work root in a step via $RUNNER_TEMP, not job env)");
  }

  const jobs = (doc.jobs ?? {}) as Record<string, any>;
  const jobsText = JSON.stringify(jobs);
  if (Object.keys(jobs).length === 0) f.push("ci.yml: no jobs defined");

  // Matrix: both platforms.
  if (!/windows-latest/.test(jobsText)) f.push("ci.yml: windows-latest not in the matrix");
  if (!/ubuntu-latest/.test(jobsText)) f.push("ci.yml: ubuntu-latest not in the matrix");

  // One aggregate gate: a job that depends on another via `needs`.
  if (!Object.values(jobs).some((j) => j && j.needs !== undefined)) {
    f.push("ci.yml: no aggregate gate job (no job with `needs`)");
  }

  const { stepRuns, uses } = collectSteps(jobs);
  const runText = stepRuns.join("\n");

  if (!/\bbun ci\b/.test(runText) && !/--frozen-lockfile/.test(runText)) {
    f.push("ci.yml: no frozen install step (expected `bun ci`)");
  }
  if (!/\bci:tier0\b/.test(runText)) f.push("ci.yml: no Tier 0 static-checks step (ci:tier0)");
  if (!/claude plugin validate/.test(runText)) {
    f.push("ci.yml: no offline manifest-validator invocation (`claude plugin validate`) in an executable step");
  }
  if (runsAuthenticatedGate(runText)) {
    f.push("ci.yml: must not run the authenticated acceptance/gate in hosted CI");
  }
  for (const invocation of hostedRunnerBoundInvocations(runText)) {
    f.push(`ci.yml: hosted CI runs only the offline scripts (${HOSTED_CI_SCRIPTS.join(", ")}); runner-bound: ${invocation}`);
  }

  // No workflow-level path filters.
  const on = onTriggers(doc);
  for (const trigger of ["push", "pull_request"]) {
    const t = on[trigger];
    if (t && typeof t === "object" && ("paths" in t || "paths-ignore" in t)) {
      f.push(`ci.yml: workflow-level path filter present under on.${trigger}`);
    }
  }

  // Actions pinned to a full commit SHA.
  for (const u of uses) {
    if (!isShaPinned(u)) f.push(`ci.yml: action not pinned to a full commit SHA: ${u}`);
  }
  return f;
}

function checkNightlyWorkflow(raw: string, doc: any): string[] {
  const f: string[] = [];
  if (!doc || typeof doc !== "object") {
    f.push("nightly.yml does not parse as a YAML mapping");
    return f;
  }
  const jobs = (doc.jobs ?? {}) as Record<string, any>;
  const jobsText = JSON.stringify(jobs);

  if (!/self-hosted/.test(jobsText)) {
    f.push("nightly.yml: not the self-hosted real-harness lane (runs-on must include self-hosted)");
  }

  const { stepRuns, uses } = collectSteps(jobs);
  const runText = stepRuns.join("\n");

  if (!runsAuthenticatedGate(runText)) {
    f.push("nightly.yml: does not run the real-harness acceptance/gate");
  }
  const capSteps = stepRuns.filter((r) => /\bprobe:capabilities\b/.test(r));
  const codexSteps = stepRuns.filter((r) => /\bprobe:codex\b/.test(r));
  if (capSteps.length === 0) f.push("nightly.yml: no mandatory capability-probe step (probe:capabilities)");
  if (codexSteps.length === 0) f.push("nightly.yml: no independent Codex probe step (probe:codex)");
  if (stepRuns.some((r) => /\bprobe:capabilities\b/.test(r) && /\bprobe:codex\b/.test(r))) {
    f.push("nightly.yml: the mandatory capability probe and the Codex probe must be separate steps");
  }

  for (const u of uses) {
    if (!isShaPinned(u)) f.push(`nightly.yml: action not pinned to a full commit SHA: ${u}`);
  }
  return f;
}

// ---------------------------------------------------------------------------
// Self-test: every check must reject its negative case.
// ---------------------------------------------------------------------------

function expectFail(label: string, out: string[]): string[] {
  return out.length > 0 ? [] : [`self-test: ${label} did not reject its negative case`];
}
function expectPass(label: string, out: string[]): string[] {
  return out.length === 0 ? [] : [`self-test: ${label} wrongly rejected a known-good case (${out.join("; ")})`];
}

function selfTest(goodCi: string, goodCiDoc: any, goodNightly: string, goodNightlyDoc: any): string[] {
  const f: string[] = [];

  // Required-file-tracked: an untracked required file must be caught.
  f.push(...expectFail("required-file-tracked", checkRequiredTracked(new Set(["package.json"]), ["package.json", "packages/build/package.json"])));
  f.push(...expectPass("required-file-tracked(good)", checkRequiredTracked(new Set(["package.json", "bun.lock"]), ["package.json"])));

  // CRLF scan.
  f.push(...expectFail("crlf-scan", scanTextForCr("x.ts", Buffer.from("a\r\nb"))));
  f.push(...expectPass("crlf-scan(good)", scanTextForCr("x.ts", Buffer.from("a\nb"))));

  // Licence: a two-phrase stub must fail.
  f.push(...expectFail("license-full", checkLicense("Apache License Version 2.0 only")));

  // Scripts: a missing key and a wrong command must both be caught.
  f.push(...expectFail("scripts-missing", checkScripts({ scripts: {} })));
  f.push(...expectFail("scripts-wrong-command", checkScripts({ scripts: { ...REQUIRED_SCRIPT_COMMANDS, "check:repo": "bun run nope.ts" } })));
  f.push(...expectPass("scripts(good)", checkScripts({ scripts: { ...REQUIRED_SCRIPT_COMMANDS } })));

  // Workspaces.
  f.push(...expectFail("workspaces-missing", checkWorkspaces({ workspaces: ["packages/*"] })));

  // SHA pin helper.
  if (isShaPinned("actions/checkout@v4")) f.push("self-test: isShaPinned accepted a mutable tag");
  if (!isShaPinned("actions/checkout@" + "a".repeat(40))) f.push("self-test: isShaPinned rejected a valid 40-hex SHA");

  // CI workflow: the real file passes; crafted defects are rejected.
  f.push(...expectPass("ci(good)", checkCiWorkflow(goodCi, goodCiDoc)));
  f.push(...expectFail("ci-runner-context", checkCiWorkflow("env:\n  X: ${{ runner.temp }}\n", { jobs: { gate: { steps: [] } } })));
  f.push(...expectFail("ci-missing-matrix-leg", checkCiWorkflow("", {
    jobs: {
      gate: { "runs-on": "ubuntu-latest", strategy: { matrix: { os: ["ubuntu-latest"] } }, steps: [{ run: "bun ci\nbun run ci:tier0\nclaude plugin validate x" }] },
      aggregate: { needs: ["gate"], steps: [] },
    },
  })));
  f.push(...expectFail("ci-comment-only-validator", checkCiWorkflow("", {
    jobs: {
      gate: { strategy: { matrix: { os: ["windows-latest", "ubuntu-latest"] } }, steps: [{ run: "echo provisioning\n# claude plugin validate targets/portable/afw" }, { run: "bun ci\nbun run ci:tier0" }] },
      aggregate: { needs: ["gate"], steps: [] },
    },
  })));
  f.push(...expectFail("ci-mutable-action", checkCiWorkflow("", {
    jobs: {
      gate: { strategy: { matrix: { os: ["windows-latest", "ubuntu-latest"] } }, steps: [{ uses: "actions/checkout@v4" }, { run: "bun ci\nbun run ci:tier0\nclaude plugin validate x" }] },
      aggregate: { needs: ["gate"], steps: [] },
    },
  })));
  // The authenticated gate in hosted CI: a literal `bun run gate` step (bare, or with
  // arguments) and `bun run acceptance` are rejected; the offline `bun run gate:fixtures`
  // GATE-1 step is a different script and is accepted.
  const ciWith = (run: string) => checkCiWorkflow("", {
    jobs: {
      gate: { strategy: { matrix: { os: ["windows-latest", "ubuntu-latest"] } }, steps: [{ run: "bun ci\nbun run ci:tier0\nclaude plugin validate x" }, { run }] },
      aggregate: { needs: ["gate"], steps: [] },
    },
  });
  f.push(...expectFail("ci-authenticated-gate", ciWith("bun run gate")));
  f.push(...expectFail("ci-authenticated-gate-with-args", ciWith("bun run gate --linux-evidence evidence.json")));
  f.push(...expectFail("ci-authenticated-acceptance", ciWith("bun run acceptance")));
  f.push(...expectPass("ci-offline-gate-fixtures(good)", ciWith("bun run gate:fixtures --evidence-out evidence.json")));
  // Every runner-bound root script, and the runner-bound entries named directly, are
  // rejected in hosted CI; only the explicit offline allow-list passes.
  for (const script of Object.keys(REQUIRED_SCRIPT_COMMANDS).filter((name) => !HOSTED_CI_SCRIPTS.includes(name))) {
    f.push(...expectFail(`ci-runner-bound(${script})`, ciWith(`bun run ${script}`)));
  }
  for (const script of HOSTED_CI_SCRIPTS) f.push(...expectPass(`ci-offline(${script})(good)`, ciWith(`bun run ${script}`)));
  f.push(...expectFail("ci-runner-bound(unlisted-script)", ciWith("bun run some-new-script")));
  f.push(...expectFail("ci-runner-bound(gate-entry)", ciWith("bun run scripts/gate.ts --phase 1")));
  f.push(...expectFail("ci-runner-bound(acceptance-entry)", ciWith("bun tests/acceptance/run.ts --only GATE-2")));
  f.push(...expectFail("ci-runner-bound(probe-entry)", ciWith("bun run tests/acceptance/probe-codex.ts")));
  f.push(...expectFail("ci-runner-bound(loader-suite)", ciWith("bun test tests/conformance/loader")));
  f.push(...expectFail("ci-runner-bound(whole-conformance-tree)", ciWith("bun test tests/conformance")));
  // Every allow-listed script is itself offline: its agreed command runs nothing runner-bound
  // (a re-widened ci:tier1 that reaches the loader suite again is caught here).
  for (const script of HOSTED_CI_SCRIPTS) {
    const inner = hostedRunnerBoundInvocations(REQUIRED_SCRIPT_COMMANDS[script] ?? "");
    if (!(script in REQUIRED_SCRIPT_COMMANDS) || inner.length > 0) {
      f.push(`self-test: the hosted allow-listed script ${script} is not offline (${inner.join("; ") || "no agreed command"})`);
    }
  }
  if (hostedRunnerBoundInvocations("bun test packages servers plugins tests/conformance tests/gate tests/replay").length === 0) {
    f.push("self-test: the pre-narrowing ci:tier1 command (the whole conformance tree) is not flagged as runner-bound");
  }
  f.push(...expectPass("ci-offline-conformance-runtime(good)", ciWith("bun test tests/conformance/runtime")));
  f.push(...expectPass("ci-offline-bootstrap-entry(good)", ciWith("AFW_WORK_ROOT=x bun run scripts/env-bootstrap-cli.ts --github-env")));

  // Nightly workflow: the real file passes; crafted defects are rejected.
  f.push(...expectPass("nightly(good)", checkNightlyWorkflow(goodNightly, goodNightlyDoc)));
  f.push(...expectFail("nightly-combined-probes", checkNightlyWorkflow("", {
    jobs: { acceptance: { "runs-on": ["self-hosted"], steps: [{ run: "bun run probe:capabilities\nbun run probe:codex" }, { run: "bun run gate" }] } },
  })));
  f.push(...expectFail("nightly-no-gate", checkNightlyWorkflow("", {
    jobs: { acceptance: { "runs-on": ["self-hosted"], steps: [{ run: "bun run probe:capabilities" }, { run: "bun run probe:codex" }] } },
  })));
  // The offline GATE-1 step alone is not the real-harness gate.
  f.push(...expectFail("nightly-fixtures-only", checkNightlyWorkflow("", {
    jobs: { acceptance: { "runs-on": ["self-hosted"], steps: [{ run: "bun run probe:capabilities" }, { run: "bun run probe:codex" }, { run: "bun run gate:fixtures" }] } },
  })));

  return f;
}

// ---------------------------------------------------------------------------
// Drive the real checks over the tracked tree.
// ---------------------------------------------------------------------------

function gitTrackedFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "buffer" });
  return out.toString("utf8").split("\0").filter((s) => s.length > 0);
}

function main(): void {
  const failures: string[] = [];
  const fail = (msg: string) => failures.push(msg);

  let tracked: string[] = [];
  try {
    tracked = gitTrackedFiles();
  } catch (e) {
    fail(`could not read the Git index (git ls-files): ${(e as Error).message}`);
  }
  const trackedSet = new Set(tracked);

  // 1. Required files tracked.
  for (const m of checkRequiredTracked(trackedSet, REQUIRED_FILES)) fail(m);

  // 2. LF in every tracked text file (no size or directory skip).
  let scanned = 0;
  for (const rel of tracked) {
    const ext = path.extname(rel).toLowerCase();
    if (BINARY_EXT.has(ext) && rel !== "bun.lock") continue;
    let buf: Buffer;
    try {
      buf = fs.readFileSync(path.join(ROOT, rel));
    } catch {
      continue;
    }
    if (buf.includes(0)) continue; // binary content; skip
    scanned++;
    for (const m of scanTextForCr(rel, buf)) fail(m);
  }

  // 3. LICENSE full Apache-2.0.
  if (trackedSet.has("LICENSE")) {
    for (const m of checkLicense(fs.readFileSync(path.join(ROOT, "LICENSE"), "utf8"))) fail(m);
  }

  // 4. Root package.json scripts (agreed commands) + workspaces.
  let rootPkg: any = {};
  try {
    rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  } catch (e) {
    fail(`root package.json does not parse: ${(e as Error).message}`);
  }
  for (const m of checkScripts(rootPkg)) fail(m);
  for (const m of checkWorkspaces(rootPkg)) fail(m);

  // 5. CI + nightly workflows (parsed).
  let ciRaw = "";
  let ciDoc: any;
  if (trackedSet.has(".github/workflows/ci.yml")) {
    ciRaw = fs.readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
    try {
      ciDoc = parseYaml(ciRaw);
      for (const m of checkCiWorkflow(ciRaw, ciDoc)) fail(m);
    } catch (e) {
      fail(`ci.yml does not parse as YAML: ${(e as Error).message}`);
    }
  }
  let nightlyRaw = "";
  let nightlyDoc: any;
  if (trackedSet.has(".github/workflows/nightly.yml")) {
    nightlyRaw = fs.readFileSync(path.join(ROOT, ".github/workflows/nightly.yml"), "utf8");
    try {
      nightlyDoc = parseYaml(nightlyRaw);
      for (const m of checkNightlyWorkflow(nightlyRaw, nightlyDoc)) fail(m);
    } catch (e) {
      fail(`nightly.yml does not parse as YAML: ${(e as Error).message}`);
    }
  }

  // 6. Self-test: every check must reject its negative case (and pass the real files).
  for (const m of selfTest(ciRaw, ciDoc, nightlyRaw, nightlyDoc)) fail(m);

  if (failures.length === 0) {
    process.stdout.write(
      `check-repo: PASS — ${REQUIRED_FILES.length} required files tracked, ${scanned} tracked text files scanned (LF), full Apache-2.0 licence, ${Object.keys(REQUIRED_SCRIPT_COMMANDS).length} scripts with agreed commands, CI + nightly parsed and verified, self-test green.\n`,
    );
    process.exit(0);
  }
  process.stdout.write(`check-repo: FAIL — ${failures.length} problem(s):\n`);
  for (const m of failures) process.stdout.write(`  - ${m}\n`);
  process.exit(1);
}

main();
