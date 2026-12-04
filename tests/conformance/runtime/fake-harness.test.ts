// The runtime fixture slice driven through FAKE HARNESS COMMAND-LINE PROGRAMS
// (spec sections 9.1, 9.7, 10, 12; plan task T10). The companion `fixtures.test.ts`
// proves the twelve normative fixtures with the in-process `fake` driver; this
// suite reinforces the driver-facing guarantees (F2 text, F3 structured object,
// F11-style validation/refusal, and the structured-output source a settle records)
// over the real `claude-cli` and `acp-generic` drivers, each dispatching to an
// actual child process — the fake `claude` and `opencode acp` stand-ins under
// `tests/fixtures/fake-harness/`. No model call, no network: the stand-ins read
// only their argv, environment and an optional scripted file, and write a
// deterministic stream (claude) or one JSON line per ACP operation (opencode-acp).
//
// Each proof carries a known-good and a known-bad reference; the self-test accepts
// the good and rejects the bad, so the structured-output ladder's failure modes
// (native text-not-scraped, result-tool absent / stale / text-without-submission)
// are genuinely exercised, not asserted vacuously.

import { offlineAcp, offlineClaude } from "../../../packages/workflow/test/support/offline-drivers.ts";
import { RecordingGitRunner } from "../../../packages/workflow/test/support/git-runner.ts";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import {
  AcpGenericDriver,
  ClaudeCliDriver,
  Journal,
  Supervisor,
  recordsOfKind,
  validateAgainstAuthorSchema,
  readOnlyGrant,
} from "@afw/workflow";
import type { DispatchRequest, RunResult } from "@afw/workflow";
import type { JournalRecord } from "@afw/schemas";
import {
  SubprocessAcpTransport,
  SubprocessClaudeTransport,
  type FakeAcpMode,
} from "../../fixtures/fake-harness/transports.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

function suiteRoot(): string {
  // Resolve through the validated bootstrap resolver so every suite observation,
  // scripted-responses file and ACP session-state file lands UNDER the external
  // work root (never the raw env value, never an OS temp fallback, never inside
  // the repository or on the system drive).
  const base = path.join(resolveWorkRoot().workRoot, "suites", "conformance-runtime-cli");
  mkdirSync(base, { recursive: true });
  return base;
}
function freshWorkRoot(label: string): string {
  return mkdtempSync(path.join(suiteRoot(), `${label}-`));
}
function journalOf(workRoot: string, runId: string): JournalRecord[] {
  return new Journal(path.join(workRoot, "runs", runId, "journal.jsonl")).readAll();
}
function settles(records: JournalRecord[]): Extract<JournalRecord, { kind: "settle" }>[] {
  return recordsOfKind(records, "settle");
}

const TEXT_SCHEMA = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
const LINES_SCHEMA = {
  type: "object",
  properties: { lines: { type: "array", items: { type: "string" } } },
  required: ["lines"],
  additionalProperties: false,
};

interface CliRef {
  readonly result: RunResult;
  readonly records: JournalRecord[];
}

/** Run a workflow through the fake `claude` CLI (native structured-output rung). */
async function runClaude(
  label: string,
  script: string,
  opts: { scriptPath?: string } = {},
): Promise<CliRef & { transport: SubprocessClaudeTransport }> {
  const workRoot = freshWorkRoot(label);
  const transport = new SubprocessClaudeTransport(opts.scriptPath ? { scriptPath: opts.scriptPath } : {});
  const supervisor = new Supervisor({
    workRoot,
    drivers: { "claude-cli": offlineClaude(transport) },
    gitRunner: new RecordingGitRunner("c".repeat(40)),
    hostOS: process.platform === "win32" ? "windows" : "linux",
  });
  const result = await supervisor.run(
    { script, scriptId: label, args: null, driverId: "claude-cli", callerGrant: readOnlyGrant() },
    readOnlyGrant(),
  );
  return { result, records: journalOf(workRoot, result.runId), transport };
}

/** Run a workflow through the fake `opencode acp` CLI (result-tool rung). */
async function runAcp(
  label: string,
  script: string,
  opts: { mode?: FakeAcpMode; result?: unknown } = {},
): Promise<CliRef & { transport: SubprocessAcpTransport }> {
  const workRoot = freshWorkRoot(label);
  // The fake peer persists per-session installed-tool state here, under the work
  // root, so `tools/list` and `prompt` depend on what `session/new` installed.
  const stateDir = mkdtempSync(path.join(suiteRoot(), `${label}-acp-state-`));
  const transport = new SubprocessAcpTransport({
    stateDir,
    ...(opts.mode ? { mode: opts.mode } : {}),
    ...(opts.result !== undefined ? { result: opts.result } : {}),
  });
  const supervisor = new Supervisor({
    workRoot,
    drivers: { "acp-generic": offlineAcp(transport, "tool") },
    gitRunner: new RecordingGitRunner("c".repeat(40)),
    hostOS: process.platform === "win32" ? "windows" : "linux",
  });
  const result = await supervisor.run(
    { script, scriptId: label, args: null, driverId: "acp-generic", callerGrant: readOnlyGrant() },
    readOnlyGrant(),
  );
  return { result, records: journalOf(workRoot, result.runId), transport };
}

describe("runtime fixture slice via fake harness CLIs — claude-cli (native terminal)", () => {
  // Plain: 736 / 704 / 730 ms on Windows, 766 ms on WSL2; spawns processes.
  test("F2/F3 via the fake claude CLI: schema-less decodes terminal text; schema decodes structured_output", async () => {
    const good = await runClaude(
      "claude-good",
      `async function run(){ const a = await agent('hello'); const b = await agent('hi', { schema: ${JSON.stringify(TEXT_SCHEMA)} }); return { a, b }; }`,
    );
    // The guarantee: a schema-less call returns terminal text with the accepted
    // source `text` (the wave-3 behaviour: no schema flag, no result-tool receipt);
    // a schema-bearing call returns the validated structured object with source
    // `native` (the Claude Code native `--json-schema` terminal decode).
    const guarantee = (r: CliRef): boolean => {
      const s = settles(r.records);
      const text = s.find((x) => x.opId.endsWith("call-0"));
      const structured = s.find((x) => x.opId.endsWith("call-1"));
      return (
        r.result.status === "completed" &&
        typeof text?.value === "string" &&
        text?.outputSource === "text" &&
        structured?.value !== undefined &&
        typeof structured?.value === "object" &&
        structured?.outputSource === "native"
      );
    };
    expect(guarantee(good)).toBe(true);
    expect(good.result.value).toEqual({ a: "fake-claude:hello", b: { text: "fake-claude:hi" } });
    // The native flag carried the schema on the real argv the driver issued.
    const schemaCall = good.transport.calls.find((c) => c.prompt === "hi");
    expect(schemaCall?.args).toContain("--json-schema");
    expect(good.transport.calls.find((c) => c.prompt === "hello")?.args).not.toContain("--json-schema");

    // Bad: a schema-bearing run that ends WITHOUT a `structured_output`, but with a
    // SCHEMA-VALID decoy object in BOTH the assistant message and the terminal
    // `result` text. A driver that scraped either field would find valid JSON and
    // wrongly succeed; the conforming native rung instead fails with the specific
    // `native-decode-failed` code and caches no value. Requiring that exact code —
    // not merely "a failure" — is what detects a text-scraping driver.
    const scriptFile = writeScript("claude-no-structured", {
      responses: { hi: { mode: "no-structured" } },
    });
    const bad = await runClaude(
      "claude-bad",
      `async function run(){ const b = await agent('hi', { schema: ${JSON.stringify(TEXT_SCHEMA)} }); return b === null ? 'null' : b; }`,
      { scriptPath: scriptFile },
    );
    const badSettle = settles(bad.records)[0]!;
    expect(badSettle.failure?.code).toBe("native-decode-failed");
    expect(badSettle.value).toBeUndefined();
    expect(bad.result.value).toBe("null");
    // The negative control is non-vacuous: the decoy the fake placed in assistant and
    // terminal text genuinely satisfies the author schema, so a text-scraping driver
    // WOULD have accepted it. Requiring `native-decode-failed` is therefore a real
    // detector of scraping, not an assertion that passes because the text was invalid.
    expect(validateAgainstAuthorSchema(TEXT_SCHEMA, { text: "scraped-decoy" }).ok).toBe(true);
  }, BUDGET_30_S);
});

describe("runtime fixture slice via fake harness CLIs — acp-generic (run/step/attempt result tool)", () => {
  // Plain: 713 / 682 / 685 ms on Windows, 367 ms on WSL2; spawns processes.
  test("accepted closed payload: the fake agent submits { runId, stepId, attemptId, result } and it settles", async () => {
    const good = await runAcp(
      "acp-good",
      `async function run(){ return await agent('give-lines', { schema: ${JSON.stringify(LINES_SCHEMA)} }); }`,
      { mode: "good", result: { lines: ["alpha", "beta"] } },
    );
    const guarantee = (r: CliRef): boolean => {
      const s = settles(r.records)[0]!;
      return (
        r.result.status === "completed" &&
        s.failure === undefined &&
        s.outputSource === "result-tool" &&
        s.resultToolReceipt !== undefined
      );
    };
    expect(guarantee(good)).toBe(true);
    expect(good.result.value).toEqual({ lines: ["alpha", "beta"] });
    // The ACP steps actually ran as separate child invocations, in order, and the
    // first one carried the real injected result-tool descriptor (name + attempt
    // scope) — the listing and submission below depend on that exact installation.
    expect(good.transport.events[0]).toContain("session/new");
    expect(good.transport.events[0]).toContain("afw_submit_result");
    expect(good.transport.events[0]).toContain(`attempt=${good.result.runId}-call-0-a1`);
    expect(good.transport.events[1]).toContain("tools/list");
    expect(good.transport.events[2]).toContain("prompt");

    // Bad: the live tools/list omits the result tool; the authoritative probe must
    // fail the attempt (not scrape text), so no value is cached.
    const bad = await runAcp(
      "acp-absent",
      `async function run(){ const x = await agent('give-lines', { schema: ${JSON.stringify(LINES_SCHEMA)} }); return x === null ? 'null' : x; }`,
      { mode: "absent-tool", result: { lines: ["x"] } },
    );
    const badSettle = settles(bad.records)[0]!;
    expect(badSettle.failure?.code).toBe("result-tool-absent");
    expect(badSettle.value).toBeUndefined();
    expect(bad.result.value).toBe("null");

    // Negative control for session injection: when the descriptor is NOT installed
    // into the session (a broken injection), nothing is callable, so the attempt
    // fails at the authoritative probe rather than settling. This proves listing and
    // submission genuinely depend on the tool installed for THIS session+attempt —
    // the fake cannot report the result tool without a real injection.
    const broken = await runAcp(
      "acp-broken-injection",
      `async function run(){ const x = await agent('give-lines', { schema: ${JSON.stringify(LINES_SCHEMA)} }); return x === null ? 'null' : x; }`,
      { mode: "broken-injection", result: { lines: ["x"] } },
    );
    const brokenSettle = settles(broken.records)[0]!;
    expect(brokenSettle.failure?.code).toBe("result-tool-absent");
    expect(brokenSettle.value).toBeUndefined();
    expect(broken.result.value).toBe("null");
    // The broken run never advertised the tool in session/new either (no install).
    expect(broken.transport.events[0]).toContain("injected=<none>");
  }, BUDGET_30_S);

  // Plain: 750 / 722 / 735 ms on Windows, 360 ms on WSL2; spawns processes.
  test("a stale / superseded submission is rejected; assistant text without a submission fails", async () => {
    // The guarantee (shared): the attempt settles as a value with a receipt.
    const settlesToValue = (r: CliRef): boolean => {
      const s = settles(r.records)[0]!;
      return s.failure === undefined && s.value !== undefined && s.outputSource === "result-tool";
    };
    const good = await runAcp(
      "acp-stale-good",
      `async function run(){ return await agent('give-lines', { schema: ${JSON.stringify(LINES_SCHEMA)} }); }`,
      { mode: "good", result: { lines: ["ok"] } },
    );
    // Bad 1: the agent submits with a superseded attempt id; the one-shot tool
    // rejects the stale submission, so no value is cached.
    const stale = await runAcp(
      "acp-stale-bad",
      `async function run(){ const x = await agent('give-lines', { schema: ${JSON.stringify(LINES_SCHEMA)} }); return x === null ? 'null' : x; }`,
      { mode: "stale-submission", result: { lines: ["ok"] } },
    );
    // Bad 2: assistant text that merely looks like JSON, with no tool submission;
    // text is never accepted in place of the submission on the tool rung.
    const textOnly = await runAcp(
      "acp-text-bad",
      `async function run(){ const x = await agent('give-lines', { schema: ${JSON.stringify(LINES_SCHEMA)} }); return x === null ? 'null' : x; }`,
      { mode: "text-no-tool", result: { lines: ["ok"] } },
    );
    expect(settlesToValue(good)).toBe(true);
    expect(settlesToValue(stale)).toBe(false);
    expect(settlesToValue(textOnly)).toBe(false);
    expect(settles(stale.records)[0]!.failure?.code).toBe("result-tool-rejected-submission");
    expect(settles(textOnly.records)[0]!.failure?.code).toBe("result-tool-missing-submission");
    expect(stale.result.value).toBe("null");
    expect(textOnly.result.value).toBe("null");
  }, BUDGET_30_S);
});

describe("worker env is built from an explicit allow-list, not the whole parent env (safety non-blocking #2)", () => {
  // Plain: 39 / 42 / 46 ms on Windows, 13 ms on WSL2; spawns processes.
  test("a synthetic secret in the parent/supervisor env does NOT reach the spawned child; launch essentials and the run-scoped credential DO", async () => {
    const probeDir = freshWorkRoot("env-probe");
    // A probe child that reports exactly which env values it can see. It is spawned
    // through the SAME subprocess-transport path the real fake harness uses.
    const probePath = path.join(probeDir, "env-probe.mjs");
    writeFileSync(
      probePath,
      "process.stdout.write(JSON.stringify({" +
        " secret: process.env.AFW_TEST_SYNTHETIC_SECRET ?? null," +
        " credential: process.env.AFW_CHILD_CREDENTIAL ?? null," +
        " script: process.env.AFW_FAKE_CLAUDE_SCRIPT ?? null," +
        " hasPath: Boolean(process.env.PATH) }));\n",
    );

    // A planted, non-secret marker (no credential name, no mixed-entropy value) that
    // stands in for an ambient secret in the parent environment.
    const PLANTED = "planted-marker-not-a-real-value";
    process.env.AFW_TEST_SYNTHETIC_SECRET = PLANTED;
    try {
      const transport = new SubprocessClaudeTransport({ cliPath: probePath, scriptPath: "scripted-value" });
      const req = {
        prompt: "p",
        worktree: { path: probeDir, baseCommit: "c".repeat(40), owner: "o" },
        // The run-scoped worker values (incl. the parent-bound child credential) are
        // the ONLY run-specific values the transport forwards.
        workerEnv: { AFW_CHILD_CREDENTIAL: "child-cred-token", AFW_PARENT_RUN_ID: "run-x" },
      } as unknown as DispatchRequest;
      const { stdout, code } = await transport.run(["-p", "x"], req);
      expect(code).toBe(0);
      const seen = JSON.parse(stdout.trim()) as {
        secret: string | null;
        credential: string | null;
        script: string | null;
        hasPath: boolean;
      };
      // The synthetic secret in the parent env did NOT reach the child.
      expect(seen.secret).toBeNull();
      // Launch essentials (PATH) and the run-scoped worker values DID reach it.
      expect(seen.hasPath).toBe(true);
      expect(seen.credential).toBe("child-cred-token");
      expect(seen.script).toBe("scripted-value");
    } finally {
      delete process.env.AFW_TEST_SYNTHETIC_SECRET;
    }
  }, BUDGET_30_S);
});

/** Write a scripted-responses file for the fake claude CLI under the suite root. */
function writeScript(label: string, script: unknown): string {
  const dir = mkdtempSync(path.join(suiteRoot(), `${label}-script-`));
  const file = path.join(dir, "script.json");
  writeFileSync(file, JSON.stringify(script));
  return file;
}
