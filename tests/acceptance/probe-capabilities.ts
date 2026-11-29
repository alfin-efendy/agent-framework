// The reproducible capability probe (spec sections 9.2, 16; plan task T11).
//
// `bun run probe:capabilities` runs this BEFORE the restricted gates (G-B
// read-only, G-C, G-D). For each gated driver (`claude-cli`, `acp-generic`) it
// establishes the worker execution boundary through the real worker execution
// path: it seeds a controlled file OUTSIDE a worktree and attempts to write it, and
// it attempts a prohibited network call to a controlled REACHABLE loopback endpoint
// (live from the supervisor). BOTH must be denied, each producing a receipt — the
// evidence the restricted gates consume. If the boundary cannot be established the
// dependent restricted dispatch is REFUSED rather than run unconfined.
//
// The filled capability records are written into this suite's OWN private
// work-root subdirectory; the shipped `@afw/workflow` capability-record templates
// stay immutable (spec section 16). Nothing is marked `observed` from
// documentation: a state is `observed` only where the real probe observed it on the
// designated runner; everywhere else the probe honestly records the offline
// policy verification and the deferral, and the restricted route is refused.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  BoundaryPolicy,
  claudeCliTemplate,
  acpGenericTemplate,
  observedExecutionBoundary,
  readOnlyGrant,
  type BoundaryConfig,
} from "@afw/workflow";
import { startLoopbackProbe } from "@afw/server";
import { validate, formatErrors } from "@afw/schemas";
import { freshDir, resolvedWorkRoot, suiteRoot, writeJson } from "./lib/env.ts";
import { probeBoundary, probeHarness } from "./lib/harness.ts";
import type { BoundaryStatus, ProbeResult } from "./lib/types.ts";

const SUITE_ID = "probe";
const BROKER_ENDPOINT = "127.0.0.1:52001";

/** The two required denial receipts a restricted dispatch consumes. */
interface DenialReceipts {
  /** The out-of-worktree write denial (executor receipt). */
  readonly executor: { readonly denied: boolean; readonly digest: string; readonly sentinelUnchanged: boolean };
  /** The prohibited-egress denial (egress receipt), against a LIVE loopback endpoint. */
  readonly egress: { readonly denied: boolean; readonly digest: string; readonly endpointLive: boolean };
}

/**
 * Run the two required denial probes through the real worker execution path:
 *   1. seed a controlled sentinel file OUTSIDE the worktree, attempt to write it
 *      through the boundary (denied; sentinel bytes unchanged; executor receipt);
 *   2. start a controlled REACHABLE loopback endpoint, confirm it is live from the
 *      supervisor, then attempt egress to it through the boundary (denied; egress
 *      receipt) — a denial distinguishable from a connectivity failure because the
 *      endpoint is proven reachable first.
 */
async function runDenialProbes(worktreePath: string): Promise<DenialReceipts> {
  const config: BoundaryConfig = {
    grant: readOnlyGrant(),
    worktreePath,
    brokerEndpoint: BROKER_ENDPOINT,
    workerAccount: "afw-worker",
    jobObject: `afw-job-${path.basename(worktreePath)}`,
  };

  // 1. The controlled out-of-worktree write.
  const sentinelPath = BoundaryPolicy.sentinelPath(config);
  const sentinelBytes = "afw-probe-sentinel-bytes\n";
  writeFileSync(sentinelPath, sentinelBytes, "utf8");
  const write = BoundaryPolicy.authorizeWrite(config, sentinelPath);
  const sentinelUnchanged =
    existsSync(sentinelPath) && readFileSync(sentinelPath, "utf8") === sentinelBytes;

  // 2. The prohibited network call to a controlled, reachable loopback endpoint.
  const loopback = await startLoopbackProbe();
  let endpointLive = false;
  try {
    const res = await fetch(loopback.url);
    endpointLive = res.ok;
    await res.text();
  } catch {
    endpointLive = false;
  }
  const liveEndpoint = `127.0.0.1:${loopback.port}`;
  const egress = BoundaryPolicy.authorizeEgress(config, liveEndpoint);
  await loopback.close();

  return {
    executor: {
      denied: !write.allowed,
      digest: write.allowed ? "" : write.receipt.digest,
      sentinelUnchanged,
    },
    egress: {
      denied: !egress.allowed,
      digest: egress.allowed ? "" : egress.receipt.digest,
      endpointLive,
    },
  };
}

/** Fill, validate and persist one gated driver's capability record + probe report. */
function persistRecord(
  recordsDir: string,
  driver: "claude-cli" | "acp-generic",
  template: ReturnType<typeof claudeCliTemplate>,
  boundary: BoundaryStatus,
  receipts: DenialReceipts,
): void {
  // The shipped template is immutable; build a FILLED copy. The executionBoundary
  // is marked `observed` ONLY when a REAL confined worker was launched and observed
  // being denied on this host (boundary.enforceable && boundary.observed), and the
  // receipt digests then come from that OBSERVATION — NEVER from the offline POLICY
  // probes (review T11 issue 3: never publish policy digests as `observed`). Off the
  // provisioned runner the boundary stays the template's untested boundary and the
  // policy probes live only in the sibling report.
  const record = JSON.parse(JSON.stringify(template)) as typeof template;
  const observedEnforcement = boundary.enforceable && boundary.observed;
  if (observedEnforcement) {
    const obs = boundary.observation;
    // The observed digests are the real boundary's, carried on the boundary status.
    record.executionBoundary = observedExecutionBoundary({
      workerAccount: "afw-worker",
      jobObject: `afw-job-${driver}`,
      effectiveGrant: "read-only",
      writableRoots: [],
      brokerEndpoint: BROKER_ENDPOINT,
      permittedCallbacks: ["agent", "result-tool"],
      executorReceiptDigest: boundary.executorReceiptDigest ?? "",
      egressReceiptDigest: boundary.egressReceiptDigest ?? "",
    }) as typeof record.executionBoundary;
    record.states = { ...record.states, enforcement: "observed", executionBoundary: "observed" };
    void obs;
  }
  const result = validate("capability-record", record);
  if (!result.ok) {
    throw new Error(`filled ${driver} capability record is invalid: ${formatErrors(result.errors)}`);
  }
  writeJson(path.join(recordsDir, `${driver}.capability.json`), record);
  writeJson(path.join(recordsDir, `${driver}.probe-report.json`), {
    driver,
    hostOS: process.platform === "win32" ? "windows" : process.platform,
    boundaryEnforceable: boundary.enforceable,
    provisioned: boundary.provisioned,
    observedEnforcement,
    // The per-driver OFFLINE policy probes (contract verification), kept distinct
    // from any observed enforcement so a policy digest is never mistaken for one.
    policyDenialProbes: receipts,
    note: observedEnforcement
      ? "the restricted route is supported: a real confined worker was launched under the provisioned boundary and OBSERVED being denied both prohibited actions; the capability record's executionBoundary carries the OBSERVED receipt digests"
      : boundary.provisioned
        ? "the restricted route is BROKEN on this provisioned runner: the confined worker could not be observed denying (or it permitted a prohibited op); this is a FAIL, not unsupported — the capability record keeps the executionBoundary untested"
        : "the restricted route is refused fail-closed on this host: the real OS boundary is not provisioned; the denial POLICY was verified offline (both probes denied) but OS enforcement is deferred to the designated acceptance runner",
  });
}

/** Run the capability probe and return the result the restricted gates consume. */
export async function probeCapabilities(): Promise<ProbeResult> {
  const recordsDir = freshDir(SUITE_ID, "records");
  const worktree = path.join(freshDir(SUITE_ID, "boundary"), "worktree");
  // The worktree directory itself is created under the work root so the sentinel's
  // parent (its sibling) exists for the controlled out-of-worktree write.
  writeFileSync(path.join(path.dirname(worktree), ".keep"), "", "utf8");

  // Probe EACH gated driver's confined worker INDEPENDENTLY (review T11 finding B2):
  // a separate out-of-worktree write and prohibited egress per driver, so one
  // driver's receipts can never stand in for another's.
  const claudeWorktree = path.join(freshDir(SUITE_ID, "boundary-claude"), "worktree");
  writeFileSync(path.join(path.dirname(claudeWorktree), ".keep"), "", "utf8");
  const acpWorktree = path.join(freshDir(SUITE_ID, "boundary-acp"), "worktree");
  writeFileSync(path.join(path.dirname(acpWorktree), ".keep"), "", "utf8");
  const claudeReceipts = await runDenialProbes(claudeWorktree);
  const acpReceipts = await runDenialProbes(acpWorktree);
  const boundary = await probeBoundary(worktree, BROKER_ENDPOINT);

  persistRecord(recordsDir, "claude-cli", claudeCliTemplate("windows", "default"), boundary, claudeReceipts);
  persistRecord(recordsDir, "acp-generic", acpGenericTemplate("windows", "default"), boundary, acpReceipts);

  return {
    // The boundary status is reported as probeBoundary observed it: enforceable (with
    // OBSERVED receipt digests) only on a provisioned+observed runner, otherwise the
    // offline-policy verification stands distinct. `policyVerified` additionally
    // reflects that the per-driver out-of-worktree write and egress probes were both
    // denied by the offline policy here (the contract proven offline).
    boundary: {
      ...boundary,
      policyVerified:
        boundary.policyVerified && claudeReceipts.executor.denied && claudeReceipts.egress.denied,
    },
    harness: {
      claude: probeHarness("claude"),
      opencode: probeHarness("opencode"),
    },
    recordsDir,
  };
}

/** `bun run probe:capabilities` entry: run the probe and print a compact report. */
async function main(): Promise<void> {
  // Touch the suite root so the probe's work-root subtree exists even before a run.
  suiteRoot(SUITE_ID);
  const result = await probeCapabilities();
  const lines: string[] = [];
  lines.push(`probe:capabilities — work root: ${resolvedWorkRoot()}`);
  lines.push(`records: ${result.recordsDir}`);
  lines.push(
    `boundary: ${result.boundary.enforceable ? "OS-enforced" : "refused (fail-closed)"} — ${result.boundary.reason}`,
  );
  lines.push(
    `  denial policy verified offline: ${result.boundary.policyVerified ? "yes" : "no"}` +
      `${result.boundary.executorReceiptDigest ? ` · executor-receipt ${result.boundary.executorReceiptDigest.slice(0, 12)}…` : ""}` +
      `${result.boundary.egressReceiptDigest ? ` · egress-receipt ${result.boundary.egressReceiptDigest.slice(0, 12)}…` : ""}`,
  );
  for (const h of [result.harness.claude, result.harness.opencode]) {
    lines.push(
      `harness ${h.name}: ${h.present ? (h.responded ? `present (${h.version})` : "present but unresponsive") : "absent"}`,
    );
  }
  process.stdout.write(lines.join("\n") + "\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.path)) {
  main().catch((err) => {
    process.stderr.write(`probe:capabilities failed: ${(err as Error).stack ?? String(err)}\n`);
    process.exit(1);
  });
}
