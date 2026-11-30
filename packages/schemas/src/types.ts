// Public re-export of the generated root types. The schemas are the single
// source of truth; these types are generated into src/generated/ by
// src/generate-types.ts and guarded by the drift check. Only the root type of
// each schema is re-exported here, so the (file-scoped) helper types the
// generator emits can never collide across schemas.

export type { PluginManifest } from "./generated/plugin.ts";
export type { PackManifest } from "./generated/pack.ts";
export type { PlaybookManifest } from "./generated/playbook.ts";
export type { StarterManifest } from "./generated/starter.ts";
export type { EvalCase } from "./generated/eval.ts";
export type { Transcript } from "./generated/transcript.ts";
export type { JournalRecord } from "./generated/journal.ts";
export type { CapabilityRecord } from "./generated/capability-record.ts";
export type { Catalog } from "./generated/catalog.ts";
export type { HooksManifest } from "./generated/hooks.ts";
export type { McpManifest } from "./generated/mcp.ts";
export type { ProgressCard } from "./generated/progress.ts";
export type { GateReport } from "./generated/gate-report.ts";
export type { ErrorEnvelope } from "./generated/error-envelope.ts";
export type { Outcome } from "./generated/outcome.ts";
export type { Grant } from "./generated/grant.ts";
export type { Budget } from "./generated/budget.ts";
export type { Approval } from "./generated/approval.ts";
export type { ProbeReport } from "./generated/probe-report.ts";
export type { HarnessToolsRegistry } from "./generated/harness-tools-registry.ts";

import type { GateReport } from "./generated/gate-report.ts";
export type Phase0GateReport = Extract<GateReport, { checks: unknown }>;
export type Phase1GateReport = Exclude<GateReport, Phase0GateReport>;
