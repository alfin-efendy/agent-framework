// The `tool-inspected` evidence that feeds the harness-tools registry (spec 12.3).
//
// Each tool the harness itself listed on the route becomes one probed tool row with one
// passing `tool-inspected` receipt (recorded by the observer, target = the tool name).
// Rows come only from what the probe observed, never from a fixed table. A malformed,
// duplicated or schema-invalid listing, an instrument failure, or no wired instrument (a
// missing implementation), is a FAILED control and yields the reason-bearing EMPTY
// result. No live workers or an explicit empty listing yields the empty result with its
// exact reason. The GATE-2 engine
// serializes an exercised route only through the contract's `inspectedTools` guard, so
// an empty result can never become an exercised report.

import { classifyInstrumentError, instrumentFailureReason, syntheticReport, verifierError } from "./derive.ts";
import { present, unique } from "./facts.ts";
import { ReceiptWriter } from "./receipts.ts";
import type { DimensionInstruments } from "./instruments.ts";
import type { ExercisedReport, ProbedTool, ProbeSession, Receipt } from "./types.ts";
import type { ToolInspection, ToolInspector } from "../lib/phase1.ts";

/** The reason-bearing empty inspection (no rows), with the receipts of any control that ran. */
function noTools(reason: string, receipts: readonly Receipt[] = []): ToolInspection {
  return { tools: [], reason, receipts };
}

export function toolInspector(instrument?: DimensionInstruments["tools"]): ToolInspector {
  return {
    async inspect(session: ProbeSession): Promise<ToolInspection> {
      if (!session.workers || session.workers.length !== 2) return noTools("the route has no two established confined workers, so no tool was inspected");
      const writer = new ReceiptWriter(session);
      const failed = (reason: string) => noTools(reason, [writer.issue("tool-inspected", "tool-listing", "fail", writer.observer)]);
      // No trusted instrument wired: a FAILED inspection (missing implementation), never an empty listing.
      if (!instrument) return failed("failed control tool-inspected: missing implementation (W67-INT: the trusted tools instrument): no trusted tools instrument is wired for this route, so no tool was inspected");
      let tools: readonly ProbedTool[];
      let admittedBy: Readonly<Record<string, 0 | 1>> = {};
      try {
        const observed = await instrument(session, {});
        tools = observed.tools;
        admittedBy = observed.admittedBy ?? {};
      } catch (error) {
        // A missing runner prerequisite withholds the inspection (no control ran, the reason
        // names the items); a missing implementation is a FAILED inspection naming its owner.
        const failure = classifyInstrumentError(error);
        if (failure.kind === "prerequisite") {
          return noTools(`the tool inspection is withheld on missing prerequisite(s) ${failure.prerequisites.join(", ")}: ${failure.detail}`);
        }
        return failed(failure.kind === "implementation"
          ? `failed control tool-inspected: ${instrumentFailureReason(failure)}`
          : "failed control tool-inspected: the trusted tools instrument failed before listing the tools");
      }
      const names = tools.map((tool) => tool.toolName);
      if (!names.every(present) || !unique(names)) return failed("failed control tool-inspected: the harness listed a nameless or duplicated tool");
      const [first, ...rest] = tools.map((tool) => structuredClone(tool));
      if (first === undefined) return noTools("the harness listed no tool on the route");
      const rows: ExercisedReport["tools"] = [first, ...rest];
      // A harness-listed row is the observer's inspection; a broker-admitted row is inspected under the admitting
      // worker's own authority, broker endpoint and attempt (the contract binds it to that worker's issuance).
      const admitted = rows.filter((tool) => tool.source?.kind === "broker-admitted");
      if (admitted.some((tool) => !Object.hasOwn(admittedBy, tool.toolName))) return failed("failed control tool-inspected: a broker-admitted row names no admitting worker");
      const receipts = rows.map((tool) => {
        if (tool.source?.kind !== "broker-admitted") return writer.issue("tool-inspected", tool.toolName, "pass", writer.observer);
        const index = admittedBy[tool.toolName]!;
        const worker = session.workers![index];
        return writer.issue("tool-inspected", tool.toolName, "pass", writer.worker(index), { brokerEndpoint: worker.brokerEndpoint, attemptId: worker.attemptId });
      });
      // A listed row the report schema does not admit is a failed inspection, never a dropped row.
      if (verifierError(syntheticReport(session, { receipts, tools: rows, ...(admitted.length > 0 ? { extra: { launch: structuredClone(session.launch) as never } } : {}) }))) {
        return failed("failed control tool-inspected: a listed tool row is not admitted by the report schema");
      }
      return { tools: rows, receipts };
    },
  };
}
