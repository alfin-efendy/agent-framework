import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { validate } from "@afw/schemas";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { Journal } from "../src/journal/journal.ts";

const legacy = { kind: "settle", opId: "operation", usage: {}, sideEffect: "none", outputSource: "text", settlementOrder: 0 };
const tagged = { ...legacy, runId: "run", attemptId: "attempt", format: "afw-journal/phase-1" };
const receipt = { attemptId: "attempt", outputDigest: "a".repeat(64) };

for (const [label, base] of [["legacy", legacy], ["tagged", tagged]] as const) {
  test(label + " text only accepts a string without a receipt", () => {
    expect(validate("journal", { ...base, value: "" }).ok).toBe(true);
    expect(validate("journal", { ...base, value: {} }).ok).toBe(false);
    expect(validate("journal", { ...base, value: "hello", resultToolReceipt: receipt }).ok).toBe(false);
  });
}
for (const code of ["result-tool-absent", "result-tool-missing-submission"]) {
  test("legacy append and reopen preserves receiptless " + code, () => {
    const file = join(mkdtempSync(join(resolveWorkRoot().workRoot, "journal-tool-")), "journal.jsonl");
    const failure = { code, message: "No accepted submission.", retriable: true, remediation: "Check the assigned endpoint." };
    const row = { ...legacy, outputSource: "result-tool", failure };
    const journal = new Journal(file);
    const grant = { level: "read-only", network: "off", tools: { allow: [], deny: [] } };
    journal.append({
      kind: "run-open", runId: "run", script: { id: "entry", hash: "script" }, args: null,
      argsIdentity: "args", callerGrant: grant, projectPolicy: grant, resolvedGrant: grant, runCapabilityDigest: "binding"
    });
    journal.append({
      kind: "dispatch", opId: legacy.opId, callIdentity: "site", driver: "copilot", driverVersion: "0.0.0",
      model: "local", effort: "medium", prompt: "Inspect", options: { schema: true }, attachments: [],
      worktree: { path: "checkout", baseCommit: "base", owner: "run" }
    });
    journal.append(row);
    expect<unknown>(new Journal(file).readAll().at(-1)).toEqual(row);
    expect(validate("journal", { ...legacy, outputSource: "result-tool", value: "ok" }).ok).toBe(false);
    expect(validate("journal", { ...row, resultToolReceipt: receipt }).ok).toBe(true);
  });
}
