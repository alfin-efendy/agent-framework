// Live host legs: install a committed root into a real host and observe it through
// the host itself (the loader fixtures, the live installs and the live validators).
//
// Honesty rules (spec 14):
//   - an absent host (no executable resolves on the scratch PATH) is `unsupported`,
//     naming exactly one provisioning item (`harness.<h>.installed`, or the
//     route/operator item for a host without a pinned harness id), and records no
//     fact,
//   - a host whose executable RESOLVES but whose version probe fails (it cannot be
//     started, exits non-zero, times out or answers no parseable version) is a
//     broken installation: `failed`, naming the failed fact — never `unsupported`,
//   - a present host that fails a step, or whose facts are not all proven through
//     the host, is `failed` with the unproven facts named — never `unsupported`,
//   - `pass` only when the host ran and every fact the leg promises held,
//   - a host the operator DECLARED provisioned that turns out absent is a
//     regression (`failed`), never an honest `unsupported`.
// Every probe runs in a validated scratch environment (`assertHarnessIsolation`):
// the isolation is proven before the command is even resolved.

import { declaredItems, type HarnessId, type ProvisioningDeclaration, type ProvisioningItemId } from "@afw/schemas";
import { parseVersion, resolveCommand, runProcess } from "../harness/process.ts";
import { assertHarnessIsolation, type HarnessKind } from "../harness/scratch-env.ts";

/** The outcome of one live leg. */
export interface HostLegResult {
  /** The host label (for example `hermes`). */
  readonly host: string;
  /** The leg name (for example `loader`, `install`, `validator`, `install-scanner`). */
  readonly leg: string;
  /** The committed install root the leg used (repository-relative, POSIX). */
  readonly target: string;
  status: "pass" | "failed" | "unsupported";
  /** Exactly the missing provisioning items, for `unsupported` only. */
  prerequisites?: ProvisioningItemId[];
  /** A value-free reason (no credential, no machine path). */
  reason: string;
  /** The host version the probe observed, when present. */
  version?: string;
  /**
   * What the version probe established before anything else ran: `absent` (nothing
   * resolves; the leg is `unsupported`), `broken` (it resolves but the probe failed;
   * the leg is `failed`, nothing installed), or `present` (the leg ran its steps).
   */
  detection?: "present" | "absent" | "broken";
  /** The facts the leg promises, each true only when proven through the host. */
  readonly facts: Record<string, boolean>;
  /** Host-observed evidence (value-free). */
  readonly evidence: Record<string, unknown>;
}

/**
 * A detected host binary: present with its version, absent (nothing resolves on the
 * scratch PATH), or broken (it resolves, but its version probe failed — `fact` names
 * what failed, value-free).
 */
export type HostDetection =
  | { readonly status: "present"; readonly version: string }
  | { readonly status: "absent" }
  | { readonly status: "broken"; readonly fact: string };

/** Options for one version probe. */
export interface DetectOptions {
  /** The harness being probed (its configuration home must be named explicitly). */
  readonly harness?: HarnessKind;
  readonly versionArgs?: readonly string[];
}

/**
 * Detect a host binary on the scratch PATH and read its version (no shell). The
 * scratch environment's isolation is validated FIRST: a non-isolated environment
 * throws `HarnessIsolationError` before the command is resolved or started.
 */
export async function detectHost(command: string, env: Readonly<Record<string, string>>, cwd: string, opts: DetectOptions = {}): Promise<HostDetection> {
  assertHarnessIsolation(env, { command, cwd, harness: opts.harness });
  if (!resolveCommand(command, env)) return { status: "absent" };
  const args = opts.versionArgs ?? ["--version"];
  const probe = await runProcess(command, args, { cwd, env, timeoutMs: 30_000, ...(opts.harness ? { harness: opts.harness } : {}) });
  const invocation = `${command} ${args.join(" ")}`;
  // A resolved executable whose probe fails is a broken installation, never an absent one.
  if (probe.spawnError) return { status: "broken", fact: `${command} resolves on PATH but could not be started` };
  if (probe.timedOut) return { status: "broken", fact: `${invocation} timed out` };
  if (probe.code !== 0) return { status: "broken", fact: `${invocation} exited ${String(probe.code)}` };
  const version = parseVersion(probe.stdout) ?? parseVersion(probe.stderr);
  if (version === undefined) return { status: "broken", fact: `${invocation} answered no parseable version` };
  return { status: "present", version };
}

/** The provisioning item that names an absent host. */
export function absentItem(harness: HarnessId | undefined): ProvisioningItemId {
  return harness ? (`harness.${harness}.installed` as ProvisioningItemId) : "operator.harness-provisioning";
}

/**
 * A `failed` leg for a broken installation: the host's executable resolves but its
 * version probe failed. The reason names the failed fact; no fact is recorded.
 */
export function brokenLeg(host: string, leg: string, target: string, item: ProvisioningItemId, facts: readonly string[], fact: string): HostLegResult {
  return {
    host, leg, target, status: "failed", detection: "broken",
    reason: `failed (${item} resolves but is broken): ${fact}`,
    facts: Object.fromEntries(facts.map((f) => [f, false])),
    evidence: { versionProbe: fact },
  };
}

/**
 * The leg result for a host that is not usable: `unsupported` on `item` when absent,
 * `failed` naming the probe fact when broken.
 */
export function notPresentLeg(detected: Exclude<HostDetection, { status: "present" }>, host: string, leg: string, target: string, item: ProvisioningItemId, facts: readonly string[], remedy: string): HostLegResult {
  if (detected.status === "absent") return unsupportedLeg(host, leg, target, item, facts, remedy);
  return brokenLeg(host, leg, target, item, facts, detected.fact);
}

/** An `unsupported` leg for an absent host (no fact recorded). */
export function unsupportedLeg(host: string, leg: string, target: string, item: ProvisioningItemId, facts: readonly string[], remedy: string): HostLegResult {
  return {
    host, leg, target, status: "unsupported", detection: "absent", prerequisites: [item],
    reason: `unsupported (${item}): ${remedy}`,
    facts: Object.fromEntries(facts.map((f) => [f, false])),
    evidence: {},
  };
}

/**
 * Apply the declaration rule: an absent host whose provisioning item the operator
 * declared is a regression (`failed`), not an honest `unsupported`.
 */
export function applyDeclaration(result: HostLegResult, declaration: ProvisioningDeclaration): HostLegResult {
  if (result.status !== "unsupported") return result;
  const declared = new Set<string>(declaredItems(declaration));
  const regressed = (result.prerequisites ?? []).filter((item) => declared.has(item));
  if (regressed.length === 0) return result;
  const { prerequisites: _withheld, ...rest } = result;
  return { ...rest, status: "failed", reason: `declared provisioned but missing: ${regressed.join(", ")}` };
}

/** Classify a ran leg from its facts: `pass` only when every fact held. A ran leg's host was present. */
export function classifyRan(ran: HostLegResult): HostLegResult {
  const result: HostLegResult = { ...ran, detection: ran.detection ?? (ran.status === "unsupported" ? "absent" : "present") };
  if (result.status === "unsupported" || (result.status === "failed" && result.reason.length > 0)) return result;
  const missing = Object.entries(result.facts).filter(([, held]) => !held).map(([name]) => name);
  if (missing.length === 0 && Object.keys(result.facts).length > 0) return { ...result, status: "pass", reason: "" };
  return { ...result, status: "failed", reason: result.reason || `facts not proven through the host: ${missing.join(", ")}` };
}
