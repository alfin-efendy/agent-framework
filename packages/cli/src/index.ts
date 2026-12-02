// @afw/cli public surface (spec section 8.2, 9.1/9.3, 10).
//
// The `afw` CLI core, exported for the conformance and acceptance suites to drive
// offline. The control verbs `run · status · result · stop · resume · answer ·
// approve · watch` reroute over authenticated IPC to the DETACHED supervisor when
// a dialer is injected (the Phase-1 reroute); `build`/`build --check` delegate to
// `@afw/build`; `doctor` is the read-only harness inventory that never reads a
// credential file; `gc` collects expired run state under the run-ownership
// protocol. The executable entry lives in `cli.ts`.

export { Cli, parseArgs } from "./runner.ts";
export type { CliDeps, CliResult, ParsedArgs, GrantFlag, CallerChannel } from "./runner.ts";

// The IPC client of the detached supervisor.
export { SupervisorClient } from "./supervisor-client.ts";
export type {
  SupervisorDialer,
  CreateDial,
  RunResultView,
  AnswerOutcome,
  ApproveOutcome,
} from "./supervisor-client.ts";

// The production dialer of the detached supervisor over the OS-local transport.
export { OsControlDialer } from "./os-dialer.ts";
export type { OsControlDialerConfig } from "./os-dialer.ts";

// The progress-card display (deterministic; no model composes status text).
export { formatProgressCard } from "./progress-view.ts";

// `afw doctor` — read-only inventory (never reads a credential file).
export {
  DefaultDoctorInventory,
  runDoctor,
  formatDoctorReport,
} from "./doctor.ts";
export type {
  DoctorInventory,
  DoctorReport,
  HarnessReport,
  HarnessDescriptor,
  TransportDescriptor,
  TransportCredentialSource,
  DoctorFs,
  VersionProbe,
} from "./doctor.ts";

// `afw gc` — collect expired run state under the run-ownership protocol.
export { runGc, formatGcOutcome } from "./gc.ts";
export type { GcRegistry, GcOptions, GcOutcome, RetentionReason } from "./gc.ts";

// `afw watch` — the live tree with authority-bound controls.
export { WatchController, WATCH_DEFERRED_PREREQUISITE } from "./watch.ts";
export type { WatchControl } from "./watch.ts";

// The real ACP peer transports, all opening through the trusted launcher (spec 3.2,
// 7.6): trusted composition only (the `afw daemon` entry and the gate wiring).
export {
  buildAcpPeers,
  ConfinedAcpTransport,
  PRIMARY_ACP_PEERS,
  FALLBACK_ACP_PEERS,
} from "./acp-transport.ts";
export type { NamedAcpPeer, AcpPeer, AcpObservation } from "./acp-transport.ts";
