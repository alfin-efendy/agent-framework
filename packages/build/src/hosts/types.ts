// Live host legs: install a committed root into a real host and observe it through
// the host itself (the loader fixtures, the live installs and the live validators).
//
// Honesty rules (spec 14):
//   - an absent host is `unsupported`, naming exactly one provisioning item
//     (`harness.<h>.installed`, or the route/operator item for a host without a
//     pinned harness id), and records no fact,
//   - a present host that fails a step, or whose facts are not all proven through
//     the host, is `failed` with the unproven facts named — never `unsupported`,
//   - `pass` only when the host ran and every fact the leg promises held,
//   - a host the operator DECLARED provisioned that turns out absent is a
//     regression (`failed`), never an honest `unsupported`.

import { declaredItems, type HarnessId, type ProvisioningDeclaration, type ProvisioningItemId } from "@afw/schemas";
import { parseVersion, resolveCommand, runProcess } from "../harness/process.ts";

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
  /** The facts the leg promises, each true only when proven through the host. */
  readonly facts: Record<string, boolean>;
  /** Host-observed evidence (value-free). */
  readonly evidence: Record<string, unknown>;
}

/** A detected host binary: present with its version, or absent. */
export type HostDetection =
  | { readonly present: true; readonly version: string | undefined }
  | { readonly present: false };

/** Detect a host binary on PATH and read its version (no shell, isolated env). */
export async function detectHost(command: string, env: Readonly<Record<string, string>>, cwd: string, versionArgs: readonly string[] = ["--version"]): Promise<HostDetection> {
  if (!resolveCommand(command, env)) return { present: false };
  const probe = await runProcess(command, versionArgs, { cwd, env, timeoutMs: 30_000 });
  if (probe.spawnError) return { present: false };
  // A launcher that resolves on PATH but reports no version (for example a shim
  // whose real CLI is not installed) is the host being absent, not a broken probe.
  const version = parseVersion(probe.stdout) ?? parseVersion(probe.stderr);
  if (probe.code !== 0 || version === undefined) return { present: false };
  return { present: true, version };
}

/** The provisioning item that names an absent host. */
export function absentItem(harness: HarnessId | undefined): ProvisioningItemId {
  return harness ? (`harness.${harness}.installed` as ProvisioningItemId) : "operator.harness-provisioning";
}

/** An `unsupported` leg for an absent host (no fact recorded). */
export function unsupportedLeg(host: string, leg: string, target: string, item: ProvisioningItemId, facts: readonly string[], remedy: string): HostLegResult {
  return {
    host, leg, target, status: "unsupported", prerequisites: [item],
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

/** Classify a ran leg from its facts: `pass` only when every fact held. */
export function classifyRan(result: HostLegResult): HostLegResult {
  if (result.status === "unsupported" || (result.status === "failed" && result.reason.length > 0)) return result;
  const missing = Object.entries(result.facts).filter(([, held]) => !held).map(([name]) => name);
  if (missing.length === 0 && Object.keys(result.facts).length > 0) return { ...result, status: "pass", reason: "" };
  return { ...result, status: "failed", reason: result.reason || `facts not proven through the host: ${missing.join(", ")}` };
}
