// The driver seam and the three Phase 0 drivers (spec section 9.1).

export type {
  AgentDriver,
  DriverContext,
  DispatchRequest,
  Settlement,
  SettlementOutcome,
  SideEffect,
  CancelResult,
  OutputSource,
  InteractionPolicy,
  AttemptBinding,
  ResultToolReceipt,
  CheckerReceipt,
  WorktreeBinding,
} from "./types.ts";

export { FakeDriver } from "./fake.ts";
export type { FakeDriverConfig, FakeResponse } from "./fake.ts";

export {
  ClaudeCliDriver,
  ScriptedClaudeTransport,
  buildClaudeArgs,
} from "./claude-cli.ts";
export type { ClaudeTransport } from "./claude-cli.ts";

export {
  AcpGenericDriver,
  ScriptedAcpTransport,
} from "./acp-generic.ts";
export type { AcpTransport, AcpPromptReply, AcpStructuredMode } from "./acp-generic.ts";
