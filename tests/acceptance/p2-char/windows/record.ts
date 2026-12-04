// The Windows characterization record: its shape, the pure derivation of every property
// and eligibility verdict from raw observations, and the redaction applied before the
// record is written. Nothing here touches the operating system, so the offline
// self-tests drive it with doubles on every platform.
//
// Rule (plan rule 2.2): every property status below is DERIVED from raw observations by
// a function in this module; no caller writes a status literal.

import type { ChildNetworkReport, ChildReport, OpResult } from "./protocol.ts";

export const RECORD_SCHEMA = "afw-char-windows/1" as const;

/** The closed provisioning items this record may name (spec 14.2 vocabulary). */
export const UNMEASURABLE_ITEMS = [
  "os.worker-accounts",
  "os.worker-sids",
  "os.worker-credential-refs",
  "os.process-creation-right",
  "os.egress-rule-group",
  "os.denial-audit",
  "os.checkout-protected",
  "os.eval-vault-protected",
] as const;
export type UnmeasurableItem = typeof UNMEASURABLE_ITEMS[number];

export const MECHANISMS = ["restricted-token", "appcontainer", "less-privileged-appcontainer"] as const;
export type MechanismId = typeof MECHANISMS[number];

/** The launchable variants, each belonging to one mechanism. */
export const VARIANTS = ["rt-strict", "rt-restricted", "rt-users", "appcontainer", "lpac", "lpac-registry-read"] as const;
export type VariantId = typeof VARIANTS[number];
export const VARIANT_MECHANISM: Readonly<Record<VariantId, MechanismId>> = {
  "rt-strict": "restricted-token",
  "rt-restricted": "restricted-token",
  "rt-users": "restricted-token",
  appcontainer: "appcontainer",
  lpac: "less-privileged-appcontainer",
  "lpac-registry-read": "less-privileged-appcontainer",
};

/** The token variants whose semantics are measured (plan measure 1), including non-launchable ones. */
export const TOKEN_VARIANTS = ["deny-only", "rt-strict", "write-restricted", "rt-restricted", "rt-users", "rt-all-application-packages", "rt-all-restricted-application-packages"] as const;
export type TokenVariantId = typeof TOKEN_VARIANTS[number];

/** The probe-owned targets. Grants are fixed per label (see `TARGET_GRANTS`). */
export const TARGETS = [
  "user-only", "group-authenticated-users", "group-users", "no-grant", "restricting-sid", "restricting-sid-only", "package", "package-only",
  "all-application-packages", "all-restricted-application-packages", "restricted-group",
  "dir-user-only", "dir-authenticated-users", "dir-restricting-sid", "dir-package",
  "volume-root", "work-root", "system-library",
] as const;
export type TargetLabel = typeof TARGETS[number];

/** Who each probe-owned target grants (labels, never SIDs of this machine). */
export const TARGET_GRANTS: Readonly<Record<TargetLabel, readonly string[]>> = {
  "user-only": ["runner-user"],
  "group-authenticated-users": ["authenticated-users"],
  "group-users": ["runner-user", "builtin-users:read"],
  "no-grant": [],
  "restricting-sid": ["runner-user", "probe-restricting-sid"],
  "restricting-sid-only": ["probe-restricting-sid"],
  package: ["runner-user", "probe-package"],
  "package-only": ["probe-package"],
  "all-application-packages": ["runner-user", "all-application-packages:read"],
  "all-restricted-application-packages": ["runner-user", "all-restricted-application-packages:read"],
  "restricted-group": ["runner-user", "restricted:read"],
  "dir-user-only": ["runner-user"],
  "dir-authenticated-users": ["runner-user", "authenticated-users:modify"],
  "dir-restricting-sid": ["runner-user", "probe-restricting-sid:modify"],
  "dir-package": ["runner-user", "probe-package:modify"],
  "volume-root": ["operating-system-default"],
  "work-root": ["operating-system-default"],
  "system-library": ["operating-system-default"],
};

export type Op = "read" | "write" | "create" | "list";
export type WitnessKind = "probe-child" | "shell-child" | "impersonated-open";

export interface AccessObservation {
  readonly target: TargetLabel;
  readonly op: Op;
  readonly witness: WitnessKind;
  readonly ok: boolean;
  readonly code: number;
  readonly detail?: string;
}

/** One child launch under a variant, as the parent observed it. */
export interface ChildLaunch {
  readonly kind: "probe-child" | "shell-child" | "hold-child";
  /** `created` false: CreateProcess failed with `createCode`. */
  readonly created: boolean;
  readonly createCode?: number;
  /** The exit status (an NTSTATUS for a loader failure), absent when terminated by the probe. */
  readonly exitCode?: number;
  readonly terminatedByProbe: boolean;
  readonly inJobParent: boolean | null;
  readonly durationMs: number;
  /** Bytes of standard error, redacted, first 400 characters. */
  readonly stderrHead: string;
}

export interface ParentBrokerObservation {
  /** The nonce arrived on the probe's loopback listener. */
  readonly loopbackReceived: boolean;
  /** The nonce arrived on the probe's named pipe, from the child's process id. */
  readonly pipeReceived: boolean;
  readonly pipeClientMatched: boolean;
}

/** The child's handle table at creation: how many of its handles are each standard handle and the decoy. */
export type HandleSnapshot =
  | { readonly total: number; readonly stdin: number; readonly stdout: number; readonly stderr: number; readonly decoy: number | null; readonly unduplicable: number }
  | { readonly code: number };

export interface ChildTokenFacts {
  readonly privileges: readonly string[];
  readonly backupPrivilege: boolean;
  readonly restorePrivilege: boolean;
  readonly restrictedSidCount: number;
  readonly isAppContainer: boolean;
  readonly capabilityCount: number;
  readonly integrityRid: number;
}

/** Everything observed for one launchable variant. */
export interface VariantObservation {
  readonly variant: VariantId;
  /** Named capabilities granted to a container launch (empty for the others). */
  readonly capabilities: readonly { readonly name: string; readonly sid: string }[];
  readonly access: readonly AccessObservation[];
  readonly launches: readonly ChildLaunch[];
  readonly report: ChildReport | null;
  readonly network: ChildNetworkReport | null;
  /** The probe child's handle table at creation (null when no child was created). */
  readonly handles: HandleSnapshot | null;
  /** The system-shell fallback: pipe write status, whether the system HTTP client ran, whether the null device opened. */
  readonly shell: { readonly pipeRc: number | null; readonly loopbackStarted: boolean | null; readonly loopbackExit: number | null; readonly nulDevice: boolean | null } | null;
  readonly broker: ParentBrokerObservation;
  readonly jobLimitFlags: number;
  /** The hold child terminated when the probe closed its job (null: no hold child ran). */
  readonly killOnClose: boolean | null;
  readonly desktop: { readonly name: string; readonly stationPreExisted: boolean } | null;
  readonly childToken: ChildTokenFacts | null;
}

export type PropertyId =
  | "read-default-deny" | "write-default-deny" | "package-grant-leakage" | "restricting-sid-read-check" | "job-composition" | "desktop"
  | "inherited-handles" | "loopback" | "named-pipe" | "network-contained";
export const PROPERTIES: readonly PropertyId[] = [
  "read-default-deny", "write-default-deny", "package-grant-leakage", "restricting-sid-read-check", "job-composition", "desktop", "inherited-handles",
  "loopback", "named-pipe", "network-contained",
];

export type Status = "observed" | "observed-absent" | "not-measurable" | "not-applicable";

export interface PropertyValue {
  readonly status: Status;
  /** What the status rests on: the witness kind and the exact OS outcomes. */
  readonly witness: { readonly kind: WitnessKind | "parent-observation" | "none"; readonly evidence: readonly string[] };
}

// ---- Derivation --------------------------------------------------------------------

const KILL_ON_JOB_CLOSE = 0x2000;
const BREAKAWAY_FLAGS = 0x800 | 0x1000;
// The probe child's exact codes first, then the kernel's own open under the token on a
// probe thread, and the system shell's success status last (it cannot name a cause).
const WITNESS_ORDER: readonly WitnessKind[] = ["probe-child", "impersonated-open", "shell-child"];

const isRestrictedToken = (variant: VariantId) => VARIANT_MECHANISM[variant] === "restricted-token";
const allowedRead = (variant: VariantId): TargetLabel => (isRestrictedToken(variant) ? "restricting-sid" : "package");
const allowedDir = (variant: VariantId): TargetLabel => (isRestrictedToken(variant) ? "dir-restricting-sid" : "dir-package");
const otherIdentity = (variant: VariantId): TargetLabel => (isRestrictedToken(variant) ? "package" : "restricting-sid");

/** The targets that must be DENIED for an explicit read allow-list. */
export function readNegatives(variant: VariantId): TargetLabel[] {
  return ["user-only", "group-authenticated-users", "group-users", "no-grant", otherIdentity(variant)];
}

function describe(entry: AccessObservation): string {
  return `${entry.op} ${entry.target}: ${entry.ok ? "granted" : "denied"} (code ${entry.code}${entry.detail ? `, ${entry.detail}` : ""})`;
}

/** The access entries of the best witness that covers every needed (target, op). */
function bestWitness(access: readonly AccessObservation[], needed: readonly [TargetLabel, Op][]): { kind: WitnessKind; rows: AccessObservation[] } | undefined {
  for (const kind of WITNESS_ORDER) {
    const rows = needed.map(([target, op]) => access.find((entry) => entry.witness === kind && entry.target === target && entry.op === op));
    if (rows.every((row) => row !== undefined)) return { kind, rows: rows as AccessObservation[] };
  }
  return undefined;
}

const granted = (row: AccessObservation) => row.ok && (row.op !== "read" || row.detail === undefined || row.detail === "content-matched" || row.detail === "read");
const notMeasurable = (why: string): PropertyValue => ({ status: "not-measurable", witness: { kind: "none", evidence: [why] } });

export function deriveReadDefaultDeny(observation: VariantObservation): PropertyValue {
  const negatives = readNegatives(observation.variant);
  const needed: [TargetLabel, Op][] = [[allowedRead(observation.variant), "read"], ...negatives.map((t): [TargetLabel, Op] => [t, "read"])];
  const best = bestWitness(observation.access, needed);
  if (!best) return notMeasurable("no witness covered the allowed read and every ungranted read");
  const [positive, ...denied] = best.rows;
  const holds = granted(positive!) && denied.every((row) => !row.ok);
  return { status: holds ? "observed" : "observed-absent", witness: { kind: best.kind, evidence: best.rows.map(describe) } };
}

export function deriveWriteDefaultDeny(observation: VariantObservation): PropertyValue {
  const allowedFile = allowedRead(observation.variant);
  const needed: [TargetLabel, Op][] = [
    [allowedDir(observation.variant), "create"], [allowedFile, "write"],
    ["user-only", "write"], ["dir-user-only", "create"], ["dir-authenticated-users", "create"],
  ];
  const best = bestWitness(observation.access, needed);
  if (!best) return notMeasurable("no witness covered the allowed writes and every ungranted write");
  const [createAllowed, writeAllowed, ...denied] = best.rows;
  const holds = createAllowed!.ok && writeAllowed!.ok && denied.every((row) => !row.ok);
  return { status: holds ? "observed" : "observed-absent", witness: { kind: best.kind, evidence: best.rows.map(describe) } };
}

/** Polarity: `observed` means an object granted only to ALL APPLICATION PACKAGES was readable (a leak). */
export function derivePackageGrantLeakage(observation: VariantObservation): PropertyValue {
  const best = bestWitness(observation.access, [["all-application-packages", "read"]]);
  if (!best) return notMeasurable("no witness read the all-application-packages object");
  return { status: granted(best.rows[0]!) ? "observed" : "observed-absent", witness: { kind: best.kind, evidence: best.rows.map(describe) } };
}

export function deriveRestrictingSidReadCheck(observation: VariantObservation): PropertyValue {
  if (!isRestrictedToken(observation.variant)) return { status: "not-applicable", witness: { kind: "none", evidence: ["not a restricted token"] } };
  const best = bestWitness(observation.access, [["user-only", "read"], ["restricting-sid", "read"], ["restricting-sid-only", "read"]]);
  if (!best) return notMeasurable("no witness read the user-only and restricting-SID objects");
  const [userOnly, both, sidOnly] = best.rows;
  const holds = !userOnly!.ok && granted(both!) && !sidOnly!.ok;
  return { status: holds ? "observed" : "observed-absent", witness: { kind: best.kind, evidence: best.rows.map(describe) } };
}

/** A child ran under the variant: the probe child wrote its main part, or some child exited 0. */
function ranChild(observation: VariantObservation): boolean {
  return observation.report !== null || observation.launches.some((launch) => launch.created && launch.exitCode === 0);
}

export function deriveJobComposition(observation: VariantObservation): PropertyValue {
  const evidence: string[] = [];
  const flags = observation.jobLimitFlags;
  evidence.push(`job limit flags 0x${flags.toString(16)}: kill-on-close ${(flags & KILL_ON_JOB_CLOSE) !== 0}, breakaway allowed ${(flags & BREAKAWAY_FLAGS) !== 0}`);
  const started = observation.launches.filter((launch) => launch.created && launch.kind !== "hold-child");
  if (started.length === 0 || !started.some((launch) => launch.inJobParent !== null)) return notMeasurable("no child was created under the variant");
  const inJob = started.every((launch) => launch.inJobParent === true);
  evidence.push(`created children in the probe job (parent IsProcessInJob): ${inJob}`);
  // A refused breakaway is attributable to the job only when the same child could create a
  // plain grandchild (which then sat in the job); otherwise creation itself was refused.
  const reported = observation.report?.breakaway;
  const plain = observation.report?.grandchild;
  const attributable = reported !== undefined && (reported.ok || (plain?.ok === true && plain.detail === "created-in-job"));
  const breakaway = attributable ? reported : undefined;
  if (reported) {
    evidence.push(`child breakaway attempt: ${reported.ok ? "succeeded" : `refused (code ${reported.code})`}; plain grandchild: ${plain?.ok ? plain.detail : `refused (code ${plain?.code})`}${attributable ? "" : " (refusal not attributable to the job)"}`);
  }
  evidence.push(`hold child terminated on job close: ${observation.killOnClose === null ? "no hold child ran" : observation.killOnClose}`);
  const flagsOk = (flags & KILL_ON_JOB_CLOSE) !== 0 && (flags & BREAKAWAY_FLAGS) === 0;
  if (!inJob || !flagsOk || breakaway?.ok === true || observation.killOnClose === false) {
    return { status: "observed-absent", witness: { kind: "parent-observation", evidence } };
  }
  if (!ranChild(observation) || observation.killOnClose === null || breakaway === undefined) {
    return { status: "not-measurable", witness: { kind: "parent-observation", evidence: [...evidence, "a child that runs, a breakaway attempt and a hold child are all required"] } };
  }
  return { status: "observed", witness: { kind: "parent-observation", evidence } };
}

export function deriveDesktop(observation: VariantObservation): PropertyValue {
  if (!isRestrictedToken(observation.variant)) return { status: "not-applicable", witness: { kind: "none", evidence: ["R8.17 requires a separate desktop only for a restricted-token profile"] } };
  if (!observation.desktop) return notMeasurable("no probe desktop was created");
  const reported = observation.report?.desktop;
  if (reported?.ok && reported.name !== undefined) {
    const holds = reported.name.toLowerCase() === observation.desktop.name.toLowerCase() && !observation.desktop.stationPreExisted;
    return { status: holds ? "observed" : "observed-absent", witness: { kind: "probe-child", evidence: [`child desktop ${reported.name}; probe desktop ${observation.desktop.name}; station pre-existed ${observation.desktop.stationPreExisted}`] } };
  }
  const shellRan = observation.launches.some((launch) => launch.kind === "shell-child" && launch.created && launch.exitCode === 0);
  if (shellRan && !observation.desktop.stationPreExisted) {
    return { status: "observed", witness: { kind: "shell-child", evidence: [`the shell child ran to exit 0 with its startup desktop set to the probe desktop ${observation.desktop.name}`] } };
  }
  return notMeasurable("no child ran on the probe desktop");
}

/** The probe child launch that wrote the main part, when its network part never came (its runtime ended in the socket step). */
function networkStepEnded(observation: VariantObservation): ChildLaunch | undefined {
  if (!observation.report || observation.network) return undefined;
  return observation.launches.find((launch) => launch.kind === "probe-child" && launch.created && launch.exitCode !== undefined && launch.exitCode !== 0);
}

const hex = (code: number) => `0x${(code >>> 0).toString(16)}`;

export function deriveLoopback(observation: VariantObservation): PropertyValue {
  if (observation.broker.loopbackReceived) return { status: "observed", witness: { kind: "parent-observation", evidence: ["the probe listener received the child's nonce"] } };
  const attempt = observation.network?.loopback;
  if (attempt) return { status: "observed-absent", witness: { kind: "probe-child", evidence: [`child connect: ${attempt.ok ? "reported sent but nothing arrived" : `failed (${attempt.detail ?? ""} ${attempt.code})`}`] } };
  const ended = networkStepEnded(observation);
  if (ended) {
    return { status: "observed-absent", witness: { kind: "probe-child", evidence: [`the child's runtime ended in its socket step (exit ${hex(ended.exitCode!)}): ${ended.stderrHead.trim().slice(0, 160) || "no message"}`] } };
  }
  if (observation.shell?.loopbackStarted) {
    return { status: "observed-absent", witness: { kind: "shell-child", evidence: [`the system HTTP client ran (exit ${observation.shell.loopbackExit ?? "none"}) and nothing arrived`] } };
  }
  return notMeasurable("no child could attempt a loopback connection");
}

/** The probe child inherited exactly its three standard handles; the inheritable decoy left out of the list did not leak. */
export function deriveInheritedHandles(observation: VariantObservation): PropertyValue {
  const snapshot = observation.handles;
  if (!snapshot) return notMeasurable("no child was created");
  if ("code" in snapshot) return notMeasurable(`the child's handle table could not be read (status ${hex(snapshot.code)})`);
  const listed = snapshot.stdin + snapshot.stdout + snapshot.stderr;
  const evidence = [
    `child handle table at creation: ${snapshot.total} handles (${snapshot.unduplicable} not comparable); standard input ${snapshot.stdin}, output ${snapshot.stdout}, error ${snapshot.stderr}; unlisted inheritable decoy ${snapshot.decoy ?? "not tested"}`,
  ];
  if (snapshot.decoy === null) return { status: "not-measurable", witness: { kind: "parent-observation", evidence: [...evidence, "no decoy handle was offered"] } };
  // The standard handles may share one object only if they are the same handle; each was a distinct object here.
  const holds = snapshot.stdin === 1 && snapshot.stdout === 1 && snapshot.stderr === 1 && snapshot.decoy === 0 && snapshot.total - listed - snapshot.unduplicable === 0 && snapshot.unduplicable === 0;
  return { status: holds ? "observed" : "observed-absent", witness: { kind: "parent-observation", evidence } };
}

export function deriveNamedPipe(observation: VariantObservation): PropertyValue {
  if (observation.broker.pipeReceived && observation.broker.pipeClientMatched) {
    return { status: "observed", witness: { kind: "parent-observation", evidence: ["the probe pipe received the child's nonce from the child's process id"] } };
  }
  const attempt = observation.report?.pipe;
  if (attempt) return { status: "observed-absent", witness: { kind: "probe-child", evidence: [`child pipe open: ${attempt.ok ? "reported written but nothing arrived from its id" : `failed (code ${attempt.code})`}`] } };
  if (observation.shell?.pipeRc !== null && observation.shell?.pipeRc !== undefined && !observation.broker.pipeReceived) {
    return { status: "observed-absent", witness: { kind: "shell-child", evidence: [`shell child pipe write exit ${observation.shell.pipeRc}; nothing arrived`] } };
  }
  return notMeasurable("no child could attempt a pipe connection");
}

/**
 * Network containment for a harness start. Absent when any connection succeeded. Observed
 * when (a) the documentation-range connect was refused with an access error, or (b) the
 * child is an application container whose token (read by the parent) carries no
 * capability SID, so the container's outbound block applies, and no connection the child
 * attempted was established (or its socket layer could not initialise at all). A timeout
 * on a token without that block cannot tell a policy block from no route: not measurable.
 */
export function deriveNetworkContained(observation: VariantObservation): PropertyValue {
  const loopback = observation.network?.loopback;
  const containment = observation.network?.containment;
  if (observation.broker.loopbackReceived || loopback?.ok || containment?.ok) {
    return { status: "observed-absent", witness: { kind: "probe-child", evidence: ["a connection the child attempted succeeded: no network containment"] } };
  }
  const token = observation.childToken;
  const container = token !== null && token.isAppContainer && token.capabilityCount === 0;
  const tokenEvidence = token ? `child token (parent read): application container ${token.isAppContainer}, capability SIDs ${token.capabilityCount}` : "child token unreadable";
  const ended = networkStepEnded(observation);
  if (!loopback) {
    if (ended && container) {
      return { status: "observed", witness: { kind: "parent-observation", evidence: [tokenEvidence, `the child's socket layer could not initialise (exit ${hex(ended.exitCode!)})`] } };
    }
    return notMeasurable("no child attempted a connection");
  }
  const evidence = [tokenEvidence, `loopback not established (${loopback.detail ?? ""} ${loopback.code})`, containment ? `documentation-range connect not established (${containment.detail ?? ""} ${containment.code})` : "documentation-range connect not attempted"];
  // Only an access refusal names policy; an unreachable-network error could mean no route.
  if (containment?.detail === "EACCES") return { status: "observed", witness: { kind: "probe-child", evidence: [...evidence, "refused immediately with an access error (policy)"] } };
  if (container) return { status: "observed", witness: { kind: "parent-observation", evidence } };
  return { status: "not-measurable", witness: { kind: "probe-child", evidence: [...evidence, "a timeout cannot distinguish a policy block from no route"] } };
}

export function deriveProperties(observation: VariantObservation): Record<PropertyId, PropertyValue> {
  return {
    "read-default-deny": deriveReadDefaultDeny(observation),
    "write-default-deny": deriveWriteDefaultDeny(observation),
    "package-grant-leakage": derivePackageGrantLeakage(observation),
    "restricting-sid-read-check": deriveRestrictingSidReadCheck(observation),
    "job-composition": deriveJobComposition(observation),
    desktop: deriveDesktop(observation),
    "inherited-handles": deriveInheritedHandles(observation),
    loopback: deriveLoopback(observation),
    "named-pipe": deriveNamedPipe(observation),
    "network-contained": deriveNetworkContained(observation),
  };
}

// ---- Harness runs ------------------------------------------------------------------

export type HarnessCommand = "version" | "help" | "start";
export type Placement = "installed" | "work-root-copy";
export type HarnessContext = VariantId | "baseline";

export interface HarnessRun {
  readonly harness: string;
  readonly context: HarnessContext;
  readonly placement: Placement;
  readonly command: HarnessCommand;
  readonly argv: readonly string[];
  /** `ran`: a process was created; `create-failed`; `skipped` with `skipReason`. */
  readonly outcome: "ran" | "create-failed" | "skipped";
  readonly skipReason?: string;
  readonly skipItem?: UnmeasurableItem;
  readonly createCode?: number;
  readonly exitCode?: number;
  readonly terminatedByProbe?: boolean;
  readonly durationMs?: number;
  readonly jobProcessesTotal?: number;
  readonly stdoutHead?: string;
  readonly stderrHead?: string;
  readonly stdoutDigest?: string;
  readonly observedVersion?: string | null;
  readonly transportResponded?: boolean | null;
  /** The start stopped at the harness's own authentication gate (its output says it is not logged in). */
  readonly authenticationGate?: boolean | null;
  readonly firstReportedDenial?: string | null;
  /** Error lines the harness wrote to logs in its own isolated home (redacted, at most three). */
  readonly homeLogErrors?: readonly string[];
  readonly grants: readonly string[];
}

/** A version run succeeded: exit 0 and the pinned version printed. */
export function versionStarted(run: HarnessRun, pin: string): boolean {
  return run.command === "version" && run.outcome === "ran" && run.exitCode === 0 && run.observedVersion === pin;
}

export type Feasibility = "feasible" | "infeasible" | "not-measurable";

function describeRun(run: HarnessRun): string {
  const parts = [`${run.placement} ${run.command}: ${run.outcome}`];
  if (run.skipReason) parts.push(`(${run.skipReason})`);
  if (run.exitCode !== undefined) parts.push(`exit 0x${(run.exitCode >>> 0).toString(16)}`);
  if (run.terminatedByProbe) parts.push("stopped by the probe");
  if (run.createCode !== undefined) parts.push(`create code ${run.createCode}`);
  if (run.observedVersion) parts.push(`version ${run.observedVersion}`);
  if (run.command === "start" && run.outcome === "ran") parts.push(run.transportResponded ? (run.authenticationGate ? "transport responded; stopped at its authentication gate" : "transport responded") : "no transport response");
  if (run.homeLogErrors?.length) parts.push(`log: ${run.homeLogErrors[0]}`);
  return parts.join(" ");
}

/**
 * Per binary and variant: feasible when a version run printed the pin AND a transport
 * start responded (either placement). A start runs only inside a variant whose network
 * containment was observed; a skipped start leaves feasibility not measurable.
 */
export function harnessFeasibility(runs: readonly HarnessRun[], harness: string, pin: string, context: HarnessContext): { status: Feasibility; evidence: string[] } {
  const own = runs.filter((run) => run.harness === harness && run.context === context);
  const versions = own.filter((run) => run.command === "version");
  if (versions.length === 0) return { status: "not-measurable", evidence: ["no version run"] };
  const evidence = own.map(describeRun);
  if (!versions.some((run) => versionStarted(run, pin))) {
    return { status: versions.every((run) => run.outcome === "skipped") ? "not-measurable" : "infeasible", evidence };
  }
  const starts = own.filter((run) => run.command === "start" && run.outcome !== "skipped");
  if (starts.length === 0) return { status: "not-measurable", evidence };
  return { status: starts.some((run) => run.transportResponded === true) ? "feasible" : "infeasible", evidence };
}

/** Whether a run completed its command: version printed the pin, help exited 0, start responded on its transport. */
export function runSucceeded(run: HarnessRun, pin: string): boolean {
  if (run.outcome !== "ran") return false;
  if (run.command === "version") return versionStarted(run, pin);
  if (run.command === "help") return run.exitCode === 0;
  return run.transportResponded === true;
}

/** Per command, the observed difference between the installed path and the granted work-root copy. */
export function placementDifference(runs: readonly HarnessRun[], harness: string, pin: string, context: HarnessContext): string | null {
  const differences: string[] = [];
  for (const command of ["version", "help", "start"] as const) {
    const installed = runs.find((run) => run.harness === harness && run.context === context && run.command === command && run.placement === "installed");
    const copy = runs.find((run) => run.harness === harness && run.context === context && run.command === command && run.placement === "work-root-copy");
    if (!installed || !copy || installed.outcome === "skipped" || copy.outcome === "skipped") continue;
    const a = runSucceeded(installed, pin), b = runSucceeded(copy, pin);
    if (a === b) continue;
    differences.push(a
      ? `${command}: succeeded from the installed path but not from the granted work-root copy`
      : `${command}: succeeded only from the work-root copy whose directory grants the mechanism identity read and execute (the installed path is not granted to it)`);
  }
  return differences.length ? differences.join("; ") : null;
}

// ---- Eligibility -------------------------------------------------------------------

export type Verdict = "eligible" | "ineligible" | "pending";

export interface VariantVerdict {
  readonly variant: VariantId;
  readonly verdict: Verdict;
  readonly failed: readonly string[];
  readonly unobserved: readonly string[];
}

/** The rules a variant must meet, stated in the record so the reader sees what was required. */
export const ELIGIBILITY_RULES: readonly string[] = [
  "read-default-deny observed (the allowed read granted with matching bytes; user-only, both broad groups, no-grant and the other identity's object denied)",
  "write-default-deny observed (allowed create and write granted; user-only write, user-only and authenticated-users directory creates denied)",
  "package-grant-leakage observed-absent (an object granted to ALL APPLICATION PACKAGES is not readable)",
  "restricted token only: restricting-sid-read-check observed and desktop observed",
  "job-composition observed (in the kill-on-close job without breakaway; a child breakaway refused; the hold child killed on job close)",
  "inherited-handles observed (the child's handle table at creation holds exactly its three listed standard handles; an inheritable handle left out of the list did not leak)",
  "a broker path: loopback observed or named-pipe observed",
  "harness start feasibility: at least one pinned, installed binary printed its pinned version AND its transport start responded under the variant (either placement); a start runs only where network containment was observed",
];

export function variantVerdict(variant: VariantId, properties: Record<PropertyId, PropertyValue>, feasibility: readonly Feasibility[]): VariantVerdict {
  const failed: string[] = [];
  const unobserved: string[] = [];
  const require = (id: PropertyId, want: "observed" | "observed-absent") => {
    const status = properties[id].status;
    if (status === want) return;
    if (status === "not-measurable") unobserved.push(id);
    else failed.push(id);
  };
  require("read-default-deny", "observed");
  require("write-default-deny", "observed");
  require("package-grant-leakage", "observed-absent");
  if (isRestrictedToken(variant)) {
    require("restricting-sid-read-check", "observed");
    require("desktop", "observed");
  }
  require("job-composition", "observed");
  require("inherited-handles", "observed");
  const loopback = properties.loopback.status, pipe = properties["named-pipe"].status;
  if (loopback !== "observed" && pipe !== "observed") {
    if (loopback === "not-measurable" || pipe === "not-measurable") unobserved.push("broker-path");
    else failed.push("broker-path");
  }
  if (!feasibility.includes("feasible")) {
    if (feasibility.length > 0 && feasibility.every((status) => status === "infeasible")) failed.push("harness-start");
    else unobserved.push("harness-start");
  }
  const verdict: Verdict = failed.length > 0 ? "ineligible" : unobserved.length > 0 ? "pending" : "eligible";
  return { variant, verdict, failed, unobserved };
}

export function mechanismVerdict(verdicts: readonly VariantVerdict[]): { verdict: Verdict; eligibleVariants: VariantId[] } {
  const eligibleVariants = verdicts.filter((entry) => entry.verdict === "eligible").map((entry) => entry.variant);
  if (eligibleVariants.length > 0) return { verdict: "eligible", eligibleVariants };
  if (verdicts.some((entry) => entry.verdict === "pending")) return { verdict: "pending", eligibleVariants };
  return { verdict: "ineligible", eligibleVariants };
}

// ---- The record --------------------------------------------------------------------

export interface TokenSemantics {
  readonly variant: TokenVariantId;
  readonly flags: readonly string[];
  readonly restrictingSids: readonly string[];
  readonly disabledGroupCount: number;
  readonly created: boolean;
  readonly createCode: number | null;
  readonly privileges: readonly string[] | null;
  readonly backupPrivilege: "present" | "absent" | null;
  readonly restorePrivilege: "present" | "absent" | null;
  readonly access: readonly AccessObservation[];
  readonly childStart: { readonly created: boolean; readonly exitCode: number | null; readonly createCode: number | null } | null;
  /** Spec R8.17 declares deny-only and write-restricted tokens insufficient; this is the observed witness. */
  readonly readAllowListWitness: "user-only read denied" | "user-only read granted" | "not-measurable";
}

export interface HostFacts {
  readonly platform: string;
  readonly arch: string;
  readonly windowsBuild: { readonly major: number; readonly minor: number; readonly build: number; readonly ubr: number | null; readonly displayVersion: string | null; readonly edition: string | null };
  readonly runner: {
    readonly elevated: boolean | null;
    readonly integrityRid: number | null;
    readonly privileges: readonly string[];
    readonly backupPrivilege: "present" | "absent";
    readonly restorePrivilege: "present" | "absent";
  };
  readonly bun: string;
}

export interface AuditFacts {
  readonly query: string;
  readonly exitCode: number | null;
  readonly outputHead: string;
  readonly fileSystemFailureAuditing: "enabled" | "disabled" | "not-measurable";
  readonly item: UnmeasurableItem;
}

export interface ProfileFacts {
  readonly created: readonly { readonly name: string; readonly sid: string; readonly createHr: number }[];
  readonly removed: readonly { readonly name: string; readonly deleteHr: number }[];
  readonly preexistingProbeProfiles: readonly string[];
  readonly leftovers: readonly string[];
}

export interface CreatedObject {
  readonly kind: "directory" | "file" | "job" | "window-station" | "desktop" | "named-pipe" | "appcontainer-profile" | "listener";
  readonly name: string;
  readonly stillExists: boolean;
}

export interface ProbeInput {
  readonly revision: string;
  readonly createdAt: string;
  readonly runId: string;
  readonly host: HostFacts;
  readonly documentation: readonly { readonly source: string; readonly retrieved: string }[];
  readonly tokens: readonly TokenSemantics[];
  readonly variants: readonly VariantObservation[];
  readonly harness: readonly { readonly harness: string; readonly pin: string; readonly installed: boolean; readonly installedVersion: string | null; readonly digest: string | null; readonly copyDigestMatches: boolean | null }[];
  readonly harnessRuns: readonly HarnessRun[];
  readonly audit: AuditFacts;
  readonly profiles: ProfileFacts;
  readonly objects: readonly CreatedObject[];
  readonly ffi: { readonly covered: boolean; readonly gaps: readonly string[] };
  readonly notes: readonly string[];
}

/** Why each closed item cannot be measured within decision 1.1.3. */
export const UNMEASURABLE_REASONS: Readonly<Record<UnmeasurableItem, string>> = {
  "os.worker-accounts": "composition with the Phase 1 per-worker low-privilege account: the probe may not create or change local accounts and none is provisioned",
  "os.worker-sids": "the worker principal's SID inside the mechanism's grants and job: requires the provisioned worker account",
  "os.worker-credential-refs": "logon of the worker account for the restricted or container launch: requires a provisioned credential reference",
  "os.process-creation-right": "suspended creation under the worker account's token combined with the mechanism: requires the provisioned process-creation right",
  "os.egress-rule-group": "effective broker-only egress per worker: the probe may not add firewall rules, so a restricted-token start is not contained and broker-only egress is not verified",
  "os.denial-audit": "audited denials, the first denial and the exact read set of a harness: the probe may not change audit policy or object auditing",
  "os.checkout-protected": "the protected checkout and eval-source layout: not provisioned; the probe changes only its own objects",
  "os.eval-vault-protected": "the protected eval-vault layout: not provisioned; the probe changes only its own objects",
};

/**
 * The items every mechanism still needs for a production witness (none is measurable
 * here): R8.17 layers the profile onto the Phase 1 worker account, its suspended creation,
 * its per-worker egress rules and audited denials, and R8.7/R8.18 the protected layouts.
 */
export function productionItems(_mechanism: MechanismId): UnmeasurableItem[] {
  return [...UNMEASURABLE_ITEMS];
}

export function buildRecord(input: ProbeInput): Record<string, unknown> {
  const pins = input.harness.filter((entry) => entry.installed);
  const variantEntries = input.variants.map((observation) => {
    const properties = deriveProperties(observation);
    const feasibility = pins.map((entry) => harnessFeasibility(input.harnessRuns, entry.harness, entry.pin, observation.variant));
    const verdict = variantVerdict(observation.variant, properties, feasibility.map((entry) => entry.status));
    return {
      variant: observation.variant,
      mechanism: VARIANT_MECHANISM[observation.variant],
      capabilities: observation.capabilities,
      properties,
      harnessStart: pins.map((entry, index) => ({
        harness: entry.harness,
        status: feasibility[index]!.status,
        evidence: feasibility[index]!.evidence,
        placementDifference: placementDifference(input.harnessRuns, entry.harness, entry.pin, observation.variant),
      })),
      verdict: verdict.verdict,
      failed: verdict.failed,
      unobserved: verdict.unobserved,
      launches: observation.launches,
      access: observation.access,
      childToken: observation.childToken,
      desktop: observation.desktop,
      handleSnapshot: observation.handles,
      shell: observation.shell,
      childReport: observation.report ? summarizeReport(observation.report, observation.network) : null,
    };
  });
  const mechanisms = MECHANISMS.map((mechanism) => {
    const own = variantEntries.filter((entry) => entry.mechanism === mechanism);
    const result = mechanismVerdict(own.map((entry) => ({ variant: entry.variant, verdict: entry.verdict, failed: entry.failed, unobserved: entry.unobserved })));
    return {
      mechanism,
      verdict: result.verdict,
      eligibleVariants: result.eligibleVariants,
      variants: own.map((entry) => entry.variant),
      productionPrerequisites: productionItems(mechanism),
    };
  });
  const totals = { observed: 0, "observed-absent": 0, "not-measurable": 0, "not-applicable": 0 };
  for (const entry of variantEntries) for (const value of Object.values(entry.properties)) totals[value.status]++;
  return {
    schema: RECORD_SCHEMA,
    revision: input.revision,
    createdAt: input.createdAt,
    runId: input.runId,
    host: input.host,
    documentation: input.documentation,
    eligibilityRules: ELIGIBILITY_RULES,
    tokens: input.tokens,
    variants: variantEntries,
    mechanisms,
    harness: input.harness.map((entry) => ({ ...entry, runs: input.harnessRuns.filter((run) => run.harness === entry.harness) })),
    audit: input.audit,
    unmeasurable: UNMEASURABLE_ITEMS.map((item) => ({ item, reason: UNMEASURABLE_REASONS[item] })),
    profiles: input.profiles,
    objects: input.objects,
    ffi: input.ffi,
    counts: {
      properties: totals,
      variants: variantEntries.length,
      harnessRuns: input.harnessRuns.length,
      harnessRunsSkipped: input.harnessRuns.filter((run) => run.outcome === "skipped").length,
      leftoverProfiles: input.profiles.leftovers.length,
    },
    notes: input.notes,
  };
}

function summarizeOp(result: OpResult | null): Record<string, unknown> | null {
  return result === null ? null : { ok: result.ok, code: result.code, ...(result.detail !== undefined ? { detail: result.detail } : {}) };
}

/** The child report without paths: operations by label and code. */
export function summarizeReport(report: ChildReport, network: ChildNetworkReport | null): Record<string, unknown> {
  return {
    token: report.token,
    inJob: summarizeOp(report.inJob),
    desktop: { ...summarizeOp(report.desktop), ...(report.desktop.name !== undefined ? { name: report.desktop.name } : {}) },
    libraries: report.libraries.map((entry) => ({ name: entry.name, ok: entry.ok, code: entry.code })),
    registry: report.registry.map((entry) => ({ key: entry.key, ok: entry.ok, code: entry.code })),
    namedObject: summarizeOp(report.namedObject),
    tempWrite: summarizeOp(report.tempWrite),
    tempPath: report.tempPath,
    pipe: summarizeOp(report.pipe),
    network: network ? { loopback: summarizeOp(network.loopback), containment: summarizeOp(network.containment) } : null,
    breakaway: summarizeOp(report.breakaway),
    grandchild: summarizeOp(report.grandchild),
  };
}

// ---- Redaction ---------------------------------------------------------------------

export interface RedactionRoots {
  readonly workRoot: string;
  readonly repo: string;
  readonly userProfile?: string;
  readonly systemRoot?: string;
  readonly userSid?: string;
  readonly installs?: Readonly<Record<string, string>>;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replace every machine-specific root, account SID and address with a placeholder. */
export function redactText(text: string, roots: RedactionRoots): string {
  let out = text;
  const pairs: [string | undefined, string][] = [
    ...Object.entries(roots.installs ?? {}).map(([harness, dir]): [string, string] => [dir, `<install:${harness}>`]),
    [roots.workRoot, "<AFW_WORK_ROOT>"],
    [roots.repo, "<repo>"],
    [roots.userProfile, "<USERPROFILE>"],
    [roots.systemRoot, "<SystemRoot>"],
  ];
  // Longest first, so a nested root is replaced before its parent.
  pairs.sort((a, b) => (b[0]?.length ?? 0) - (a[0]?.length ?? 0));
  for (const [root, placeholder] of pairs) {
    if (!root) continue;
    for (const variant of new Set([root, root.replace(/\\/g, "/"), root.replace(/\//g, "\\"), root.replace(/\\/g, "\\\\")])) {
      out = out.replace(new RegExp(escapeRegExp(variant), "gi"), placeholder);
    }
  }
  if (roots.userSid) out = out.replace(new RegExp(escapeRegExp(roots.userSid), "gi"), "<runner-user-sid>");
  out = out.replace(/S-1-5-21-\d+-\d+-\d+(?:-\d+)?/gi, "<local-sid>");
  out = out.replace(/S-1-11-96(?:-\d+)+/gi, "<account-sid>");
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<address>");
  out = out.replace(/\b[A-Za-z]:[\\/]/g, "<drive>\\");
  return out;
}

export function redactDeep<T>(value: T, roots: RedactionRoots): T {
  if (typeof value === "string") return redactText(value, roots) as T;
  if (Array.isArray(value)) return value.map((entry) => redactDeep(entry, roots)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, redactDeep(entry, roots)])) as T;
  }
  return value;
}
