import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CapabilityRecord } from "@afw/schemas";
import { suiteDir, writeLoaderReport, type HostOutcome } from "./_loader.ts";

test("reaching an installed server leaves injection scope untested in persisted loader records", () => {
  const dir = suiteDir("reachability");
  const outcome: HostOutcome = {
    host: "Claude Code",
    driver: "claude-cli",
    target: "targets/portable/afw",
    status: "pass",
    reason: "",
    facts: { precedence: true, header: true, reachability: true, hook: true },
    mcpReachable: true,
    evidence: {},
  };
  const report = writeLoaderReport([outcome], {}, dir);
  expect(JSON.parse(readFileSync(report, "utf8")).hosts[0].mcpReachable).toBe(true);
  const filled = JSON.parse(readFileSync(join(dir, "capability", "claude-cli.json"), "utf8")) as CapabilityRecord;
  expect(filled.states.mcpInjectionScope).toBe("untested");
  expect(filled.witnesses?.mcpInjectionScope).toBeUndefined();
});
