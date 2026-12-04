// An append is checked against the exact bytes this instance last verified, so only
// the rows another writer added since then and the new row are parsed and folded.
// These tests pin what that must keep: a rewritten, reordered, truncated or torn
// prefix fails the next append exactly as a fresh open fails it, two instances over
// one file see each other's rows, and the per-append cost stays flat as the journal
// grows.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JournalRecord } from "@afw/schemas";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { Journal } from "../src/journal/journal.ts";
import { tryAcquireRunLock } from "../src/supervisor/run-lock.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;
const BUDGET_90_S = 90_000;

const format = "afw-journal/phase-1" as const;
const runId = "run-incremental";
type Dispatch = Extract<JournalRecord, { kind: "dispatch"; format: string }>;
const grant: Dispatch["resolvedGrant"] = {
  level: "workspace-write", tools: { allow: [], deny: [] }, network: "off", enforcement: { filesystem: "os-sandbox" },
};
const digest = (value: unknown) => "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
const header = {
  format, kind: "run-open", runId, script: { id: "entry", hash: digest("script") }, args: {}, argsIdentity: digest({}),
  callerGrant: grant, projectPolicy: grant, resolvedGrant: grant, runCapabilityDigest: digest("binding"),
  budget: { mode: "standalone", total: 10, identity: runId },
};

function directory(label: string): string {
  const base = join(resolveWorkRoot().workRoot, "suites");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, label + "-"));
}

/** Every tenth call is structured and compiles its own author schema when it is folded. */
const structured = (call: number) => call % 10 === 0;

function dispatch(call: number): Dispatch {
  const row: Dispatch = {
    kind: "dispatch", format, runId, opId: "operation-" + call, attemptId: "attempt-" + call,
    callIdentity: "root/site-" + call, effectIdentity: "effect-" + call, inputDigest: "", admissionOrder: call,
    deadlineAt: Date.now() + 600000, driver: "fixture", driverVersion: "1", model: "local", route: "local", effort: "low",
    prompt: "Count the lines of file " + call, options: structured(call) ? { schema: { type: "integer" } } : {}, attachments: [],
    worktree: { path: "worker", owner: runId, baseCommit: "b".repeat(40) }, resolvedGrant: grant,
    outputSource: structured(call) ? "native" : "text",
  };
  row.inputDigest = Journal.inputDigest(header.argsIdentity, row);
  return row;
}

function settle(call: number) {
  return {
    kind: "settle", format, runId, opId: "operation-" + call, attemptId: "attempt-" + call, usage: {}, sideEffect: "none",
    settlementOrder: call, ...(structured(call) ? { outputSource: "native", value: call } : { outputSource: "text", value: "lines " + call }),
  };
}

function read(order: number) {
  return { kind: "budget-observation", format, observation: { kind: "read", order, metric: "spent", value: 0 } };
}

/** The message a refused append throws (the test fails if the append is accepted). */
function refusal(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("The journal accepted a row it must refuse");
}

/** A long-lived journal that shares its run owner, as the supervisor's run journal does. */
function owned(label: string) {
  const dir = directory(label);
  const file = join(dir, "journal.jsonl");
  const owner = tryAcquireRunLock(dir);
  if (!owner) throw new Error("The fixture run lock is held");
  return { file, owner, open: () => new Journal(file, undefined, owner) };
}

describe("an append over a verified prefix keeps the complete-check guarantee", () => {
  // Plain: 718 / 732 / 694 ms on Windows, 417 ms on WSL2.
  test("a same-length rewrite of an early line fails the next append exactly as a fresh open does", () => {
    const { file, owner, open } = owned("rewrite");
    try {
      const journal = open();
      journal.append(header);
      for (let call = 0; call < 30; call++) {
        journal.append(dispatch(call));
        journal.append(settle(call));
      }
      const verified = readFileSync(file);
      const tampered = Buffer.from(verified.toString("utf8").replace("Count the lines of file 0\"", "Count the lines of file X\""));
      expect(tampered.length).toBe(verified.length);
      expect(tampered.equals(verified)).toBe(false);
      writeFileSync(file, tampered);
      const next = dispatch(30);
      const reason = refusal(() => journal.append(next));
      expect(reason).toContain("resolved dispatch inputs differ from their digest");
      expect(refusal(() => open().append(next))).toBe(reason);
      expect(() => open().readAll()).toThrow(reason);
      expect(readFileSync(file).equals(tampered)).toBe(true);
      // The verified bytes are acceptable again, and so is the same append.
      writeFileSync(file, verified);
      journal.append(next);
      expect(open().readAll()).toHaveLength(62);
    } finally {
      owner();
    }
  }, BUDGET_30_S);

  test("a same-length rewrite that stays valid replaces the remembered state instead of being trusted", () => {
    const { file, owner, open } = owned("valid-rewrite");
    try {
      const journal = open();
      for (const row of [header, dispatch(0), settle(0), dispatch(1)]) journal.append(row);
      const verified = readFileSync(file, "utf8");
      const lastRow = verified.lastIndexOf("\n", verified.length - 2) + 1;
      const tampered = verified.slice(0, lastRow) + verified.slice(lastRow).replaceAll("attempt-1", "attempt-Z");
      expect(tampered.length).toBe(verified.length);
      writeFileSync(file, tampered);
      // The remembered state still knows attempt-1; the bytes on disk no longer do.
      const reason = refusal(() => journal.append(settle(1)));
      expect(reason).toContain("record lacks its dispatched attempt");
      expect(refusal(() => open().append(settle(1)))).toBe(reason);
      // A fresh open accepts the rewritten attempt; so does the long-lived instance.
      journal.append({ ...settle(1), attemptId: "attempt-Z" });
      expect(open().readAll().at(-1)).toMatchObject({ kind: "settle", attemptId: "attempt-Z" });
    } finally {
      owner();
    }
  });

  test("reordering committed lines without changing the length fails the next append", () => {
    const { file, owner, open } = owned("reorder");
    try {
      const journal = open();
      for (const row of [header, dispatch(0), settle(0), dispatch(1), settle(1)]) journal.append(row);
      const verified = readFileSync(file, "utf8");
      const lines = verified.split("\n");
      [lines[1], lines[2]] = [lines[2]!, lines[1]!];
      const reordered = lines.join("\n");
      expect(reordered.length).toBe(verified.length);
      writeFileSync(file, reordered);
      const next = dispatch(2);
      const reason = refusal(() => journal.append(next));
      expect(reason).toContain("record lacks its dispatched attempt");
      expect(refusal(() => open().append(next))).toBe(reason);
      expect(readFileSync(file, "utf8")).toBe(reordered);
    } finally {
      owner();
    }
  });

  test("a torn, cut or cleanly removed final row fails the next append as it fails a fresh open", () => {
    const { file, owner, open } = owned("truncate");
    try {
      const journal = open();
      for (const row of [header, dispatch(0), settle(0), dispatch(1)]) journal.append(row);
      const verified = readFileSync(file);
      for (const length of [verified.length - 1, verified.length - 40]) {
        truncateSync(file, length);
        const torn = readFileSync(file);
        const reason = refusal(() => journal.append(settle(1)));
        expect(reason).toBe("The final journal record was not durably framed");
        expect(refusal(() => open().append(settle(1)))).toBe(reason);
        expect(readFileSync(file).equals(torn)).toBe(true);
        writeFileSync(file, verified);
      }
      // Removing the whole last dispatch leaves a valid journal the old state no longer describes.
      const lastRow = verified.lastIndexOf(0x0a, verified.length - 2) + 1;
      writeFileSync(file, verified.subarray(0, lastRow));
      const reason = refusal(() => journal.append(settle(1)));
      expect(reason).toContain("record lacks its dispatched attempt");
      expect(refusal(() => open().append(settle(1)))).toBe(reason);
      const redispatch = dispatch(1);
      journal.append(redispatch);
      journal.append(settle(1));
      expect(open().readAll().map(row => row.kind)).toEqual(["run-open", "dispatch", "settle", "dispatch", "settle"]);
    } finally {
      owner();
    }
  });

  test.each(["shared owner", "self-locking"] as const)("two instances over one file fold each other's rows before appending (%s)", async mode => {
    const dir = directory("instances");
    const file = join(dir, "journal.jsonl");
    const owner = mode === "shared owner" ? tryAcquireRunLock(dir) : undefined;
    try {
      const a = new Journal(file, undefined, owner);
      const b = new Journal(file, undefined, owner);
      const calls = [dispatch(0), dispatch(1), dispatch(2)] as const;
      a.append(header);
      b.append(calls[0]);
      // Each instance checks its settlement or dispatch against the other's newer rows.
      a.append(settle(0));
      b.append(calls[1]);
      const rival = { ...dispatch(1), opId: "operation-rival", attemptId: "attempt-rival" };
      expect(refusal(() => a.append(rival))).toContain("duplicate, unordered or still-live dispatch");
      b.append(read(0));
      expect(refusal(() => a.append(read(0)))).toContain("Discontinuous budget observation order");
      a.append(read(1));
      if (owner) await a.withOwner(async scoped => scoped.append(settle(1)));
      else b.append(settle(1));
      expect(refusal(() => b.append(settle(1)))).toContain("settlements out of order");
      a.append(calls[2]);
      expect(refusal(() => b.append(calls[2]))).toContain("duplicate, unordered or still-live dispatch");
      b.append(settle(2));
      expect<unknown>(new Journal(file, undefined, owner).readAll()).toEqual([
        header, calls[0], settle(0), calls[1], read(0), read(1), settle(1), calls[2], settle(2),
      ]);
    } finally {
      owner?.();
    }
  });
});

describe("an append costs the same however long the journal is", () => {
  const appends = 1000;
  const window = 100;
  // Each append still pays its fsync and one read of the file it checks. On a host that
  // scans a file when it is reopened after a write, that floor is a few milliseconds.
  // The loop's own bound and the total the test asserts: a coarse guard against a gross regression, not a performance
  // claim (the test took 7.1 to 8.1 s plain on Windows and 2.8 s on WSL2). That an append's cost does not grow with the
  // journal is the median comparison below, which is evaluated first, over the appends that completed.
  const budgetMs = 90_000;
  const median = (values: readonly number[]) => [...values].sort((x, y) => x - y)[values.length >> 1]!;

  // Plain: 7756 / 8074 / 7109 ms on Windows, 2826 ms on WSL2.
  test("a thousand appends stay inside the bound and the last hundred cost no more than twice the first hundred", () => {
    const { file, owner, open } = owned("throughput");
    try {
      const journal = open();
      const rows: unknown[] = [header];
      for (let call = 0; rows.length < appends; call++) rows.push(dispatch(call), read(call), settle(call));
      rows.length = appends;
      const costs: number[] = [];
      const started = performance.now();
      for (const row of rows) {
        const before = performance.now();
        journal.append(row);
        costs.push(performance.now() - before);
        // Fail fast: a cost that grows with the journal would otherwise run for minutes.
        if (performance.now() - started > budgetMs) break;
      }
      const total = performance.now() - started;
      const first = costs.slice(0, window);
      const last = costs.slice(-window);
      const sum = (values: readonly number[]) => values.reduce((x, y) => x + y, 0).toFixed(0);
      const summary = `${costs.length}/${appends} appends in ${total.toFixed(0)} ms; ` +
        `median first ${median(first).toFixed(3)} ms, last ${median(last).toFixed(3)} ms; ` +
        `sum first ${sum(first)} ms, last ${sum(last)} ms`;
      console.log("journal throughput: " + summary);
      // First, the property: the last hundred completed appends cost no more than twice the first hundred, so a cost
      // that grows with the journal fails here even when the loop stopped early at its bound. With fewer than two
      // hundred completed there is nothing to compare, and the count below fails with the summary instead.
      if (costs.length >= 2 * window) expect(median(last), summary).toBeLessThanOrEqual(2 * median(first));
      // Then every append completed, then the coarse guard on the total.
      expect(costs.length, summary).toBe(appends);
      expect(total, summary).toBeLessThan(budgetMs);
      expect(open().readAll()).toHaveLength(appends);
      expect(readFileSync(file, "utf8").split("\n")).toHaveLength(appends + 1);
    } finally {
      owner();
    }
  }, budgetMs + 30_000);
});
