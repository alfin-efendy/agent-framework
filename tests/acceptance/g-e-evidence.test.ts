import { expect, test } from "bun:test";
import { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { confirmKill, isSpecCrashState } from "./gates/g-e-replay.ts";
import { freshDir } from "./lib/env.ts";

for (const [delivered, code, signal, accepted] of [
  [false, null, "SIGKILL", false],
  [false, 3, null, false],
  [true, 3, null, false],
  [true, null, "SIGTERM", false],
  [true, null, "SIGKILL", true],
] as const) {
  test(`kill delivery ${delivered}, exit ${code}, signal ${signal} gives ${accepted}`, async () => {
    const child = new ChildProcess();
    child.kill = () => {
      queueMicrotask(() => child.emit("exit", code, signal));
      return delivered;
    };
    const observed = await confirmKill(child, 500);
    expect(observed.confirmed && observed.forced).toBe(accepted);
  });
}

const runId = "crash-prefix";
const opened = { kind: "run-open", runId };
const first = { kind: "dispatch", opId: runId + "-call-0", callIdentity: "call-0" };
const settled = { kind: "settle", opId: first.opId, value: "fake:one", sideEffect: "none", settlementOrder: 0 };
const second = { kind: "dispatch", opId: runId + "-call-1", callIdentity: "call-1" };
for (const [label, records, hasReport, expected] of [
  ["matching prefix", [opened, first, settled], false, true],
  ["settlement without dispatch", [opened, settled], false, false],
  ["wrong dispatch identity", [opened, { ...first, callIdentity: "call-9" }, settled], false, false],
  ["wrong dispatch op id", [opened, { ...first, opId: second.opId }, settled], false, false],
  ["wrong settlement op id", [opened, first, { ...settled, opId: second.opId }], false, false],
  ["wrong settlement value", [opened, first, { ...settled, value: "wrong" }], false, false],
  ["settlement precedes dispatch", [opened, settled, first], false, false],
  ["second dispatch", [opened, first, settled, second], false, false],
  ["interrupted report", [opened, first, settled], true, false],
] as const) {
  test(`pre-resume evidence with ${label} gives ${expected}`, () => {
    const root = freshDir("g-e", "prefix-test");
    const dir = path.join(root, "runs", runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "journal.jsonl"), records.map(record => JSON.stringify(record)).join("\n") + "\n");
    if (hasReport) writeFileSync(path.join(dir, "report.json"), JSON.stringify({ status: "interrupted" }));
    expect(isSpecCrashState(root, runId).ok).toBe(expected);
  });
}
