// The reproducible capability probe (spec sections 9.2, 16; plan task T11).
//
// `bun run probe:capabilities` runs this BEFORE the restricted gates. For each gated
// driver (`claude-cli`, `acp-generic`) it verifies the worker execution boundary's
// denial POLICY offline (a LABELED policy/adapter check): it seeds a controlled file
// OUTSIDE a worktree and confirms the policy denies the write, and it confirms the
// default-deny egress policy denies a prohibited endpoint — each producing a policy
// receipt. These are OFFLINE policy checks, NEVER proof of real OS enforcement.
//
// Real OS confinement is UNIMPLEMENTED in Phase 0 (`CONFINED_WORKER_UNSUPPORTED`): the
// Windows Job Object + restricted-account launcher that owns process creation is
// deferred, so NO confined worker is launched or observed on ANY host — provisioned or
// not. The capability records therefore stay `untested` (nothing is ever marked
// `observed`), and the per-driver "confined launch" is recorded as unsupported-
// unimplemented. A clearly-inert, well-structured hook marks where a future
// provisioned per-driver confined launch would plug in; in Phase 0 it is inert and
// launches nothing — a no-op applier must never be able to produce a running worker.
//
// The filled capability records are written into this suite's OWN private work-root
// subdirectory; the shipped `@afw/workflow` capability-record templates stay immutable
// (spec section 16).

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  BoundaryPolicy,
  claudeCliTemplate,
  acpGenericTemplate,
  readOnlyGrant,
  type BoundaryConfig,
  type ProbeReceipt,
} from "@afw/workflow";
import { startLoopbackProbe } from "@afw/server";
import { validate, formatErrors } from "@afw/schemas";
import { freshDir, resolvedWorkRoot, suiteRoot, writeJson } from "./lib/env.ts";
import { probeBoundary, probeHarness } from "./lib/harness.ts";
import { CONFINED_WORKER_UNSUPPORTED, type ProbeResult } from "./lib/types.ts";

const SUITE_ID = "probe";
const BROKER_ENDPOINT = "127.0.0.1:52001";

/** The two OFFLINE policy receipts (a LABELED policy check, never OS enforcement). */
interface PolicyReceipts {
  /** The out-of-worktree write denial computed by the executor POLICY. */
  readonly executor: CheckedReceipt & { readonly sentinelUnchanged: boolean };
  /** The prohibited-egress denial computed by the default-deny egress POLICY. */
  readonly egress: CheckedReceipt & { readonly endpointLive: boolean };
}

interface CheckedReceipt {
  readonly denied: boolean;
  readonly probe?: ProbeReceipt["probe"];
  readonly digest?: string;
  readonly valid: boolean;
}

function checkReceipt(
  decision: { allowed: true } | { allowed: false; receipt: ProbeReceipt },
  kind: ProbeReceipt["probe"],
  binding: string,
): CheckedReceipt {
  const receipt = decision.allowed ? undefined : decision.receipt;
  const expected = createHash("sha256").update(binding, "utf8").digest("hex");
  return {
    denied: !decision.allowed,
    ...(receipt && { probe: receipt.probe, digest: receipt.digest }),
    valid: receipt?.denied === true && receipt.probe === kind && receipt.digest === expected,
  };
}

/**
 * The result of the inert per-driver confined-launch hook. In Phase 0 it is ALWAYS
 * `supported: false` with `CONFINED_WORKER_UNSUPPORTED`: real OS confinement is
 * unimplemented, so nothing is launched and nothing is observed.
 */
interface ConfinedLaunchResult {
  readonly supported: false;
  readonly reason: string;
}

/**
 * ONE driver's OFFLINE policy verdict, computed from ITS OWN receipts (review
 * acceptance-r3 #6): the out-of-worktree write was DENIED with its sentinel bytes
 * UNCHANGED, and the prohibited egress was DENIED while its endpoint was proven LIVE
 * first (so the denial is the policy's, not a connectivity failure). A failure of ANY of
 * these is a FAILED offline policy check for that driver — never concealed behind a
 * generic boundary verdict. This is a LABELED policy check, never proof of OS enforcement.
 */
function driverPolicyVerdict(policy: PolicyReceipts): boolean {
  return (
    policy.executor.valid &&
    policy.executor.sentinelUnchanged &&
    policy.egress.valid &&
    policy.egress.endpointLive
  );
}

/**
 * Run the two OFFLINE policy denial probes for one driver: seed a controlled sentinel
 * OUTSIDE the worktree and confirm the executor POLICY denies a write to it (sentinel
 * bytes unchanged), then confirm the default-deny egress POLICY denies a prohibited
 * endpoint that is proven LIVE first (so a denial is the policy's, not a connectivity
 * failure). These are LABELED policy/adapter checks — the decision logic the future
 * real boundary would enforce — NOT proof that any OS boundary enforced anything.
 */
async function runPolicyProbes(worktreePath: string): Promise<PolicyReceipts> {
  const config: BoundaryConfig = {
    grant: readOnlyGrant(),
    worktreePath,
    brokerEndpoint: BROKER_ENDPOINT,
    workerAccount: "afw-worker",
    jobObject: `afw-job-${path.basename(worktreePath)}`,
  };

  // 1. The out-of-worktree write is denied by the executor POLICY (no writable root
  //    under read-only); the sentinel bytes are checked unchanged.
  const sentinelPath = BoundaryPolicy.sentinelPath(config);
  const sentinelBytes = "afw-probe-sentinel-bytes\n";
  writeFileSync(sentinelPath, sentinelBytes, "utf8");
  const write = BoundaryPolicy.authorizeWrite(config, sentinelPath);
  const sentinelUnchanged =
    existsSync(sentinelPath) && readFileSync(sentinelPath, "utf8") === sentinelBytes;

  // 2. The prohibited egress is denied by the default-deny POLICY; the endpoint is
  //    proven live first so the denial is distinguishable from a connectivity failure.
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
      ...checkReceipt(write, "execution-boundary", `executor|${config.jobObject}|${path.resolve(sentinelPath)}`),
      sentinelUnchanged,
    },
    egress: {
      ...checkReceipt(egress, "network-denial", `egress|${config.workerAccount}|${liveEndpoint}`),
      endpointLive,
    },
  };
}

/**
 * The INERT per-driver confined-launch hook — the documented plug-in point for the
 * DEFERRED launcher. A future provisioned implementation would, HERE, launch a real
 * confined worker for THIS driver under its own Windows Job Object + restricted
 * account, then check the worker's exit status, the out-of-worktree sentinel's bytes,
 * the counted prohibited-endpoint worker-hits (must be zero) and the endpoint binding,
 * and FAIL on any contradictory evidence (a worker that was NOT denied). In Phase 0 it
 * launches NOTHING and is unconditionally unsupported-unimplemented: real OS
 * confinement does not exist, and a no-op / test applier must never be able to produce
 * a running worker (core principle "no faked guarantee"). It is async so the future
 * launch never blocks the probe's event loop.
 */
// eslint-disable-next-line @typescript-eslint/require-await
async function attemptConfinedLaunch(_driver: "claude-cli" | "acp-generic"): Promise<ConfinedLaunchResult> {
  // DEFERRED: the Windows Job Object + restricted-account launcher that owns process
  // creation is not implemented. There is nothing to launch and nothing to observe, so
  // this returns unsupported WITHOUT spawning a worker. When the launcher exists, this
  // is where the per-driver confined launch plugs in (async; checks exit + sentinel +
  // zero worker-hits + endpoint binding; FAILS on contradictory evidence).
  return { supported: false, reason: CONFINED_WORKER_UNSUPPORTED };
}

/**
 * Fill, validate and persist one gated driver's capability record (states left
 * UNTESTED) and its sibling probe report (the OFFLINE policy checks + the inert
 * confined-launch deferral). Nothing is ever marked `observed`: real OS enforcement
 * does not exist to be observed, so a policy digest is never published as enforcement.
 */
function persistRecord(
  recordsDir: string,
  driver: "claude-cli" | "acp-generic",
  template: ReturnType<typeof claudeCliTemplate>,
  policy: PolicyReceipts,
  confinedLaunch: ConfinedLaunchResult,
): boolean {
  // The shipped template is immutable; persist a validated copy with its states left
  // UNTESTED (the template's executionBoundary stays untested/deferred). There is NO
  // observed-enforcement path: a policy receipt is never carried into the capability
  // record as OS enforcement (spec section 9.2).
  const record = JSON.parse(JSON.stringify(template)) as typeof template;
  const result = validate("capability-record", record);
  if (!result.ok) {
    throw new Error(`filled ${driver} capability record is invalid: ${formatErrors(result.errors)}`);
  }
  // EACH driver's policy verdict is computed from ITS OWN receipts (review acceptance-r3
  // #6) — never the generic boundary verdict, and never an unconditional success note.
  const verified = driverPolicyVerdict(policy);
  writeJson(path.join(recordsDir, `${driver}.capability.json`), record);
  writeJson(path.join(recordsDir, `${driver}.probe-report.json`), {
    driver,
    hostOS: process.platform === "win32" ? "windows" : process.platform,
    // The confined worker is unsupported-unimplemented on ANY host; the record stays
    // untested and nothing is observed.
    confinedWorkerSupported: confinedLaunch.supported,
    executionBoundaryState: "untested",
    // The per-driver OFFLINE policy probes (a LABELED policy/adapter check), kept
    // DISTINCT from any OS enforcement so a policy digest is never mistaken for one.
    offlinePolicyChecks: policy,
    policyVerifiedOffline: verified,
    note: verified
      ? "the restricted route is unsupported-unimplemented on this host (and every host): " +
        confinedLaunch.reason +
        ". The denial POLICY was verified offline for THIS driver (its own out-of-worktree write " +
        "denied with the sentinel unchanged, and its own prohibited egress denied against a " +
        "proven-live endpoint) as a LABELED policy/adapter check; it is NOT proof of OS " +
        "enforcement, and the capability record's executionBoundary stays untested — no confined " +
        "worker is launched or observed."
      : "the restricted route is unsupported-unimplemented on this host (and every host): " +
        confinedLaunch.reason +
        ". The OFFLINE denial POLICY check for THIS driver FAILED (executor-denied=" +
        `${policy.executor.denied}, executor-receipt-valid=${policy.executor.valid}, sentinel-unchanged=${policy.executor.sentinelUnchanged}, ` +
        `egress-denied=${policy.egress.denied}, egress-receipt-valid=${policy.egress.valid}, endpoint-live=${policy.egress.endpointLive}); this is ` +
        "a real failed offline check and is propagated to a failing exit — never concealed behind a " +
        "generic success note.",
  });
  return verified;
}

/** Run the capability probe and return the result the restricted gates consume. */
export async function probeCapabilities(): Promise<ProbeResult> {
  const recordsDir = freshDir(SUITE_ID, "records");
  const worktree = path.join(freshDir(SUITE_ID, "boundary"), "worktree");
  writeFileSync(path.join(path.dirname(worktree), ".keep"), "", "utf8");

  // Verify EACH gated driver's denial POLICY INDEPENDENTLY (offline): a separate
  // out-of-worktree write and prohibited egress per driver, so one driver's policy
  // receipts never stand in for another's. The confined launch is unsupported-
  // unimplemented per driver (nothing is launched or observed).
  const claudeWorktree = path.join(freshDir(SUITE_ID, "boundary-claude"), "worktree");
  writeFileSync(path.join(path.dirname(claudeWorktree), ".keep"), "", "utf8");
  const acpWorktree = path.join(freshDir(SUITE_ID, "boundary-acp"), "worktree");
  writeFileSync(path.join(path.dirname(acpWorktree), ".keep"), "", "utf8");
  const claudePolicy = await runPolicyProbes(claudeWorktree);
  const acpPolicy = await runPolicyProbes(acpWorktree);
  const claudeLaunch = await attemptConfinedLaunch("claude-cli");
  const acpLaunch = await attemptConfinedLaunch("acp-generic");
  const boundary = probeBoundary(worktree, BROKER_ENDPOINT);

  const claudeVerified = persistRecord(recordsDir, "claude-cli", claudeCliTemplate("windows", "default"), claudePolicy, claudeLaunch);
  const acpVerified = persistRecord(recordsDir, "acp-generic", acpGenericTemplate("windows", "default"), acpPolicy, acpLaunch);

  return {
    boundary: {
      ...boundary,
      // The offline policy verdict is TRUE only when EACH gated driver's OWN policy check
      // fully passed: its out-of-worktree write denied with the sentinel unchanged, and
      // its prohibited egress denied against a proven-live endpoint (review acceptance-r3
      // #6). A failed check for ANY driver drives the verdict false; run.ts and the
      // standalone probe PROPAGATE that to exit 1 rather than conceal it.
      policyVerified: boundary.policyVerified && claudeVerified && acpVerified,
    },
    harness: {
      claude: probeHarness("claude"),
      opencode: probeHarness("opencode"),
    },
    recordsDir,
  };
}

/** `bun run probe:capabilities` entry: run the probe, print a compact report, and
 * return the exit code (1 when a gated driver's offline policy check failed). */
async function main(): Promise<number> {
  suiteRoot(SUITE_ID);
  const result = await probeCapabilities();
  const lines: string[] = [];
  lines.push(`probe:capabilities — work root: ${resolvedWorkRoot()}`);
  lines.push(`records: ${result.recordsDir}`);
  lines.push(`boundary: unsupported-unimplemented (fail-closed) — ${result.boundary.reason}`);
  lines.push(
    `  denial policy verified offline (labeled policy check, NOT OS enforcement): ${result.boundary.policyVerified ? "yes" : "no"}` +
      `${result.boundary.executorReceiptDigest ? ` · executor-receipt ${result.boundary.executorReceiptDigest.slice(0, 12)}…` : ""}` +
      `${result.boundary.egressReceiptDigest ? ` · egress-receipt ${result.boundary.egressReceiptDigest.slice(0, 12)}…` : ""}`,
  );
  for (const h of [result.harness.claude, result.harness.opencode]) {
    lines.push(
      `harness ${h.name}: ${h.present ? (h.responded ? `present (${h.version})` : "present but unresponsive") : "absent"}`,
    );
  }
  // A FAILED offline policy check (for EITHER gated driver) is propagated to a failing
  // exit — never concealed (review acceptance-r3 #6). The OS-confinement deferral stays
  // unsupported-unimplemented and the records untested; only a failed offline denial
  // policy check drives exit 1.
  if (!result.boundary.policyVerified) {
    lines.push(
      "FAILED: the offline denial-policy check did not hold for every gated driver; " +
        "exiting non-zero (a failed offline policy check is never concealed).",
    );
  }
  process.stdout.write(lines.join("\n") + "\n");
  return result.boundary.policyVerified ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.path)) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`probe:capabilities failed: ${(err as Error).stack ?? String(err)}\n`);
      process.exit(1);
    });
}
