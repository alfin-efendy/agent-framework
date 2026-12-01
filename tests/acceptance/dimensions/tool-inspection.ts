// The `tool-inspected` evidence that feeds the harness-tools registry (spec 12.3).
//
// Each tool the harness itself listed on the route becomes one probed tool row with one
// passing `tool-inspected` receipt (recorded by the observer, target = the tool name).
// Rows come only from what the probe observed, never from a fixed table. A malformed or
// duplicated listing, or an instrument failure, is a FAILED control and yields no rows.
// No wired instrument (or no live workers) yields no rows.

import { syntheticReport, verifierError } from "./derive.ts";
import { present, unique } from "./facts.ts";
import { ReceiptWriter } from "./receipts.ts";
import type { DimensionInstruments } from "./instruments.ts";
import type { ProbedTool, ProbeSession } from "./types.ts";
import type { ToolInspection, ToolInspector } from "../lib/phase1.ts";

export function toolInspector(instrument?: DimensionInstruments["tools"]): ToolInspector {
  return {
    async inspect(session: ProbeSession): Promise<ToolInspection> {
      if (!session.workers || session.workers.length !== 2 || !instrument) return { tools: [] as unknown as ToolInspection["tools"], receipts: [] };
      const writer = new ReceiptWriter(session);
      let tools: readonly ProbedTool[];
      try {
        tools = (await instrument(session, {})).tools;
        const names = tools.map((tool) => tool.toolName);
        if (!names.every(present) || !unique(names)) throw new Error("malformed tool listing");
      } catch {
        const failed = writer.issue("tool-inspected", "tool-listing", "fail", writer.observer);
        return { tools: [] as unknown as ToolInspection["tools"], receipts: [failed] };
      }
      const rows = tools.map((tool) => structuredClone(tool));
      const receipts = rows.map((tool) => writer.issue("tool-inspected", tool.toolName, "pass", writer.observer));
      // A listed row the report schema does not admit is a failed inspection, never a dropped row.
      if (rows.length > 0 && verifierError(syntheticReport(session, { receipts, tools: rows }))) {
        const failed = writer.issue("tool-inspected", "tool-listing", "fail", writer.observer);
        return { tools: [] as unknown as ToolInspection["tools"], receipts: [failed] };
      }
      return { tools: rows as unknown as ToolInspection["tools"], receipts };
    },
  };
}
