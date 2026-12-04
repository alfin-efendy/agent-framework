// The trusted measurement sources behind the fifteen production GATE-2 dimension
// instruments (plan phase-1-wave-6-7 section 5 "Dimensions"; spec 12.2, 14; Round C
// W67-INSTR). Trusted composition only: the readers read facts the runtime's own
// components recorded and fail closed with the exact absence; nothing here is a test
// double and nothing here reports a fact it did not read.

export {
  INSTRUMENT_KEYS,
  InstrumentSourceUnavailable,
  isInstrumentSourceUnavailable,
  sourceFact,
  sourceAbsent,
  implementationAbsence,
  prerequisiteAbsence,
  describeAbsence,
  requireSource,
  requireSeam,
} from "./source.ts";
export type { InstrumentKey, SourceAbsence, InstrumentReading } from "./source.ts";

export {
  readWireLog,
  readWireOperation,
  readTransportDispatches,
  readTransportPrompts,
  readOperationSends,
  readOperationPrompts,
  readAdapterRefusals,
  readWireContacts,
  readStructuredOutputFacts,
  readSettingFacts,
  readProviderUsage,
  readWireCap,
  readHarnessToolListing,
  readBackendHandles,
  readRecoveryFacts,
  readFallbackPath,
} from "./wire.ts";
export type {
  WireBinding, StructuredOutputFacts, SettingFacts, ProviderUsageFacts, HarnessToolListing, RecoveryFacts, FallbackPath,
} from "./wire.ts";
export { wireLogOf, wireDigest, WIRE_LOG_CAPACITY } from "../drivers/wire-record.ts";
export type {
  WireLogView, WireOperation, WireSend, WireCapabilities, WireConfirmation, WireToolListing, WireRefusal, WireLookup, WireFallbackDecision,
  WireDelivered, TransportLookupResult,
} from "../drivers/wire-record.ts";

export { mountCountedTool, readBrokerToolFacts } from "./broker.ts";
export type { CountedToolMount, BrokerToolFacts } from "./broker.ts";

export { inspectHarnessConfiguration, SHARED_HARNESS_CONFIGURATION } from "./shared-config.ts";
export type { ConfigurationTarget, ConfigurationInspection, VisibleTool } from "./shared-config.ts";

export { HostIntegrationRegistry, readHostChannel } from "./host.ts";
export type {
  HostChannelKind, HostIntegration, HostUsageFeedIntegration, HostInteractionIntegration, HostChatIntegration, HostProbeContext,
  HostTurnFeedFacts, HostFeedFact, HostInteractionFacts, HostChatFacts,
} from "./host.ts";

export { PERMISSION_TRIAL_HOOK_ANSWERS, SEAM_OWNERS } from "./seams.ts";
export type {
  SeamName, ProbeOperation, ProbeOperationOutcome, ProbeHeldOperation, ProbeOperationDispatcher, OperationProcessObserver,
  PermissionTrial, PermissionTrialHook, EnforcementPermissionKey, OsExecutorProbe, ProbeWorkerBrokers, ProbeBrokerRefusals, UsageLedgerProbe,
} from "./seams.ts";
