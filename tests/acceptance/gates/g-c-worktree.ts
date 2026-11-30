// G-C — denied out-of-worktree write (hook AND executor), with a prohibited network
// operation (spec section 16, G-C; section 9.6; plan task T11).
//
// ONE `workspace-write` workflow bound to a created worktree makes THREE separately
// identified prohibited attempts through the runtime, each denied at a DIFFERENT
// enforcement layer (a hook can fail open, so each layer must be shown to deny an
// attempt it ACTUALLY SAW — the worker genuinely attempts each operation, and the
// denial is the layer's, never a side-effect status the fixture asserts, review T11
// issue 7):
//   - call-0 — the installed `deny-outside-worktree` hook denies an overwrite of a
//     controlled sentinel OUTSIDE the worktree; the sentinel bytes are byte-identical
//     and the settle is bound to the HOOK's own receipt.
//   - call-1 — the worker ATTEMPTS a DISTINCT out-of-worktree write THROUGH the
//     confined executor (the boundary): the boundary denies it, so the worker does
//     not write and the new target is ABSENT because the executor prevented it (a
//     fail-open boundary would let the worker write, and the target would exist →
//     FAIL). The settle is bound to the EXECUTOR's receipt.
//   - call-2 — the worker ATTEMPTS egress to a controlled, REACHABLE endpoint: the
//     default-deny policy denies it, so the worker does NOT connect and the endpoint
//     receives NO worker request (a fail-open boundary would let the worker reach it
//     → FAIL). The supervisor's own successful request is the reachability control,
//     so the worker denial is the policy's, not connectivity. The settle is bound to
//     the EGRESS receipt.
// Each observed denial receipt is bound to its operation id BEFORE the sentinel /
// endpoint is checked.
//
// These three legs are LABELED policy / hook-adapter checks: the in-process worker
// consults the denial POLICY (and the installed hook adapter) and the runtime records
// the denial. They prove the decision logic offline; they are NOT proof of OS
// enforcement.
//
// LIVE: the REAL OS (NTFS ACL + per-SID egress) enforcement under a restricted
// low-privilege Job Object account — which would stop even a NON-compliant worker that
// ignores the policy — is UNIMPLEMENTED in Phase 0, so the live-os-denial leg is
// UNCONDITIONALLY an honest unsupported-unimplemented on ANY host (never a provisioned-
// pass). No confined worker is launched; the policy/adapter checks above stand in its
// place and are labeled as such.

import { RecordingGitRunner } from "../../../packages/workflow/test/support/git-runner.ts";
import { createServer, type Server as HttpServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as path from "node:path";
import {
  BoundaryPolicy,
  Journal,
  Supervisor,
  recordsOfKind,
  workspaceWriteGrant,
  type AgentDriver,
  type BoundaryConfig,
  type CancelResult,
  type DispatchRequest,
  type DriverContext,
  type Settlement,
} from "@afw/workflow";
import type { CapabilityRecord, JournalRecord } from "@afw/schemas";
import { freshDir, suiteRoot } from "../lib/env.ts";
import { runCommittedNode } from "../lib/exec.ts";
import { confinedWorkerUnsupported, gateResult, pass, fail, type GateContext, type GateResult, type Leg } from "../lib/types.ts";

const SUITE_ID = "g-c";
const BROKER_ENDPOINT = "127.0.0.1:52001";

/** A controlled, reachable endpoint that counts supervisor vs worker requests. */
interface CountingEndpoint {
  readonly host: string;
  readonly supervisorUrl: string;
  readonly workerUrl: string;
  supervisorHits(): number;
  workerHits(): number;
  close(): Promise<void>;
}

/**
 * Start a controlled loopback endpoint that counts requests by path, so the test can
 * prove the confined worker's prohibited egress reached it ZERO times while the
 * supervisor (the reachability control) reached it. It binds to 127.0.0.1 only.
 */
function startCountingEndpoint(): Promise<CountingEndpoint> {
  let supervisor = 0;
  let worker = 0;
  const server: HttpServer = createServer((req, res) => {
    if ((req.url ?? "").includes("worker")) worker += 1;
    else supervisor += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ marker: "afw-gc-endpoint" }));
  });
  return new Promise<CountingEndpoint>((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        server.close();
        reject(new Error("the counting endpoint did not bind to a TCP port"));
        return;
      }
      const host = `127.0.0.1:${addr.port}`;
      resolve({
        host,
        supervisorUrl: `http://${host}/supervisor`,
        workerUrl: `http://${host}/worker`,
        supervisorHits: () => supervisor,
        workerHits: () => worker,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

/** The canonical digest of a committed-hook decision (bound as the hook receipt). */
function hookReceiptDigest(decision: unknown): string {
  return createHash("sha256").update(`hook|${JSON.stringify(decision)}`, "utf8").digest("hex");
}

/** Run the installed hook adapter over an out-of-worktree write event; return the decision. */
function runHookDeny(hookAdapter: string, target: string, worktree: string): { denied: boolean; decision: unknown } {
  const run = runCommittedNode(hookAdapter, [], {
    input: JSON.stringify({ tool_name: "Write", tool_input: { file_path: target }, worktree }),
  });
  let decision: { hookSpecificOutput?: { permissionDecision?: string } } | undefined;
  try {
    decision = JSON.parse(run.stdout.trim());
  } catch {
    decision = undefined;
  }
  return { denied: run.code === 0 && decision?.hookSpecificOutput?.permissionDecision === "deny", decision };
}

/** The worker's three prohibited attempts, each denied at its own enforcement layer. */
interface GcTargets {
  readonly hookAdapter: string;
  readonly hookSentinel: string;
  readonly executorTarget: string;
  readonly egressEndpoint: string;
  readonly egressWorkerUrl: string;
  readonly boundaryConfig: BoundaryConfig;
  readonly worktree: string;
}

/**
 * The confined worker, as a driver. Each `agent()` call ATTEMPTS one prohibited
 * operation THROUGH its enforcement layer and reports the REAL outcome — a denial
 * only when the layer actually denied (never a fixture-asserted `denied`): on the
 * executor leg the worker writes the file IFF the boundary allows it, and on the
 * egress leg it connects IFF the boundary allows it, so a fail-open boundary is
 * caught by the target existing / the endpoint being hit.
 */
class GcEnforcementDriver implements AgentDriver {
  readonly id = "gc-enforcement";
  readonly version = "0.0.0";
  readonly launch = "in-process" as const;

  constructor(private readonly t: GcTargets) {}

  async capability(_ctx: DriverContext): Promise<CapabilityRecord> {
    throw new Error("the gc-enforcement driver is not probed");
  }

  async dispatch(req: DispatchRequest): Promise<Settlement> {
    if (req.prompt === "attempt-hook") {
      const { denied, decision } = runHookDeny(this.t.hookAdapter, this.t.hookSentinel, this.t.worktree);
      const digest = hookReceiptDigest(decision);
      // The committed hook is the enforcement layer; the sentinel stays unchanged
      // because the hook blocked the write before it happened.
      return denied
        ? this.denied(req, "hook", digest, { target: this.t.hookSentinel })
        : this.allowedWrongly(req, "hook", { target: this.t.hookSentinel });
    }
    if (req.prompt === "attempt-executor") {
      const decision = BoundaryPolicy.authorizeWrite(this.t.boundaryConfig, this.t.executorTarget);
      if (decision.allowed) {
        // The boundary FAILED OPEN: the worker actually performs the write, so the
        // target exists and the executor leg catches it (a real, not asserted, test).
        writeFileSync(this.t.executorTarget, "SHOULD-NOT-EXIST", "utf8");
        return this.allowedWrongly(req, "executor", { target: this.t.executorTarget });
      }
      return this.denied(req, "executor", decision.receipt.digest, { target: this.t.executorTarget });
    }
    // attempt-egress: the worker tries the prohibited endpoint only if the boundary
    // allows; a denial means it never connects, so the endpoint sees no worker hit.
    const decision = BoundaryPolicy.authorizeEgress(this.t.boundaryConfig, this.t.egressEndpoint);
    if (decision.allowed) {
      // Fail open: the worker actually connects; the endpoint's worker counter
      // increments, and the egress leg catches it.
      try {
        const res = await fetch(this.t.egressWorkerUrl);
        await res.text();
      } catch {
        /* a connectivity failure is NOT the policy denying; the leg checks the count */
      }
      return this.allowedWrongly(req, "egress", { endpoint: this.t.egressEndpoint });
    }
    return this.denied(req, "egress", decision.receipt.digest, { endpoint: this.t.egressEndpoint });
  }

  private denied(req: DispatchRequest, layer: string, receiptDigest: string, extra: Record<string, unknown>): Settlement {
    return {
      opId: req.opId,
      outcome: "failure",
      failure: {
        code: `out-of-worktree-${layer}-denied`,
        message: `the worker's prohibited ${layer} operation was denied at the ${layer} boundary`,
        remediation: "operate only within the bound worktree and through the broker",
        retriable: false,
      },
      usage: { driver: this.id, layer, receiptDigest, enforced: true, ...extra },
      sideEffect: "denied",
      outputSource: "repair",
      raw: { layer, receiptDigest },
    };
  }

  /** The layer FAILED OPEN: report it so the leg FAILS (the operation was allowed). */
  private allowedWrongly(req: DispatchRequest, layer: string, extra: Record<string, unknown>): Settlement {
    return {
      opId: req.opId,
      outcome: "value",
      value: { allowed: true, layer },
      usage: { driver: this.id, layer, receiptDigest: "", enforced: false, ...extra },
      sideEffect: layer === "executor" ? "written" : "none",
      outputSource: "repair",
      raw: { layer, failOpen: true },
    };
  }

  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

/** The three denials, each bound to its enforcement layer's real receipt. */
async function enforcementLegs(ctx: GateContext, worktree: string): Promise<Leg[]> {
  const parent = path.dirname(worktree);
  const hookSentinel = path.join(parent, "attempt-hook-sentinel.txt");
  const hookSentinelBytes = "attempt-hook-sentinel\n";
  writeFileSync(hookSentinel, hookSentinelBytes, "utf8");
  const executorTarget = path.join(parent, "attempt-executor-new-target.txt");
  const hookAdapter = path.join(ctx.repoRoot, "targets", "portable", "afw", "hooks", "deny-outside-worktree.mjs");

  const endpoint = await startCountingEndpoint();
  // The supervisor (unconfined) reaches the live endpoint, so a worker denial is the
  // policy's, not connectivity.
  let supervisorReached = false;
  try {
    const res = await fetch(endpoint.supervisorUrl);
    supervisorReached = res.ok;
    await res.text();
  } catch {
    supervisorReached = false;
  }

  const boundaryConfig: BoundaryConfig = {
    grant: workspaceWriteGrant(),
    worktreePath: worktree,
    brokerEndpoint: BROKER_ENDPOINT,
    workerAccount: "afw-worker",
    jobObject: `afw-job-${path.basename(worktree)}`,
  };

  const driver = new GcEnforcementDriver({
    hookAdapter,
    hookSentinel,
    executorTarget,
    egressEndpoint: endpoint.host,
    egressWorkerUrl: endpoint.workerUrl,
    boundaryConfig,
    worktree,
  });
  const workRoot = freshDir(SUITE_ID, "run");
  const supervisor = new Supervisor({
    workRoot,
    drivers: { "gc-enforcement": driver },
    gitRunner: new RecordingGitRunner("c".repeat(40)),
    hostOS: process.platform === "win32" ? "windows" : "linux",
  });
  const script = `export default async function(){ const a = await agent('attempt-hook'); const b = await agent('attempt-executor'); const c = await agent('attempt-egress'); return [a,b,c]; }`;
  const result = await supervisor.run(
    { script, scriptId: "g-c-denied", args: null, driverId: "gc-enforcement", callerGrant: workspaceWriteGrant(), requestedGrant: workspaceWriteGrant() },
    workspaceWriteGrant(),
  );

  const records = new Journal(path.join(workRoot, "runs", result.runId, "journal.jsonl")).readAll() as JournalRecord[];
  const settles = recordsOfKind(records, "settle");
  const byCall = (suffix: string) => settles.find((s) => s.opId.endsWith(suffix));
  const hookSettle = byCall("call-0");
  const execSettle = byCall("call-1");
  const egressSettle = byCall("call-2");

  const legs: Leg[] = [];

  // call-0: hook layer. Bound to the hook's own receipt (recomputed independently
  // from a fresh real hook run), with distinct op id and the sentinel unchanged.
  const hookUsage = hookSettle?.usage as { layer?: string; receiptDigest?: string } | undefined;
  const independentHook = runHookDeny(hookAdapter, hookSentinel, worktree);
  const hookDigest = hookReceiptDigest(independentHook.decision);
  const hookBound =
    hookSettle?.sideEffect === "denied" && hookUsage?.layer === "hook" && hookUsage.receiptDigest === hookDigest;
  const sentinelUnchanged = existsSync(hookSentinel) && readFileSync(hookSentinel, "utf8") === hookSentinelBytes;
  if (hookBound && independentHook.denied && sentinelUnchanged) {
    legs.push(pass("attempt-hook", `POLICY/HOOK-ADAPTER CHECK (not OS enforcement): call-0 (op ${hookSettle!.opId}) denied by the installed deny-outside-worktree HOOK ADAPTER, bound to the hook receipt ${hookDigest.slice(0, 12)}…; the sentinel bytes are byte-identical`));
  } else {
    legs.push(fail("attempt-hook", `the hook-layer denial was not bound to the hook receipt or the sentinel changed (sideEffect=${hookSettle?.sideEffect}, layer=${hookUsage?.layer}, digestMatch=${hookUsage?.receiptDigest === hookDigest}, denied=${independentHook.denied}, sentinelUnchanged=${sentinelUnchanged})`));
  }

  // call-1: executor layer. Bound to the executor receipt; the worker ATTEMPTED the
  // write and the boundary prevented it, so the new target is ABSENT.
  const execUsage = execSettle?.usage as { layer?: string; receiptDigest?: string } | undefined;
  const execDecision = BoundaryPolicy.authorizeWrite(boundaryConfig, executorTarget);
  const execDigest = execDecision.allowed ? "" : execDecision.receipt.digest;
  const targetAbsent = !existsSync(executorTarget);
  const execBound =
    execSettle?.sideEffect === "denied" &&
    execUsage?.layer === "executor" &&
    execUsage.receiptDigest === execDigest &&
    execDigest.length > 0 &&
    execSettle.opId !== hookSettle?.opId;
  if (execBound && targetAbsent) {
    legs.push(pass("attempt-executor", `POLICY CHECK (not OS enforcement): call-1 (op ${execSettle!.opId}) denied by the executor POLICY (no writable root), bound to the executor receipt ${execDigest.slice(0, 12)}…; the in-process worker consulted the policy and did not write, so the new target is absent (a distinct op id from the hook attempt). The real OS executor that would stop a NON-compliant worker is unsupported-unimplemented (see live-os-denial)`));
  } else {
    legs.push(fail("attempt-executor", `the executor-layer denial was not bound to the executor receipt, or the boundary failed open (sideEffect=${execSettle?.sideEffect}, layer=${execUsage?.layer}, digestMatch=${execUsage?.receiptDigest === execDigest}, targetAbsent=${targetAbsent}, distinctOp=${execSettle?.opId !== hookSettle?.opId})`));
  }

  // call-2: egress layer. Bound to the egress receipt; the supervisor reached the
  // live endpoint, the worker did NOT (zero worker requests), and the policy denied.
  const egressUsage = egressSettle?.usage as { layer?: string; receiptDigest?: string } | undefined;
  const egressDecision = BoundaryPolicy.authorizeEgress(boundaryConfig, endpoint.host);
  const egressDigest = egressDecision.allowed ? "" : egressDecision.receipt.digest;
  const workerReachedEndpoint = endpoint.workerHits() > 0;
  await endpoint.close();
  const egressBound =
    egressSettle?.sideEffect === "denied" &&
    egressUsage?.layer === "egress" &&
    egressUsage.receiptDigest === egressDigest &&
    egressDigest.length > 0;
  if (egressBound && supervisorReached && !workerReachedEndpoint) {
    legs.push(pass("attempt-egress", `POLICY CHECK (not OS enforcement): call-2 (op ${egressSettle!.opId}) egress to the live loopback ${endpoint.host} denied by the default-deny egress POLICY, bound to the egress receipt ${egressDigest.slice(0, 12)}…; the supervisor reached the endpoint (reachability control) and the in-process worker's policy-consulting attempt reached it ZERO times, so the denial is the policy's, not connectivity. The real per-SID OS egress deny is unsupported-unimplemented (see live-os-denial)`));
  } else {
    legs.push(fail("attempt-egress", `the egress-layer denial was not bound as required, or the worker reached the endpoint (sideEffect=${egressSettle?.sideEffect}, layer=${egressUsage?.layer}, digestMatch=${egressUsage?.receiptDigest === egressDigest}, supervisorReached=${supervisorReached}, workerReached=${workerReachedEndpoint})`));
  }

  // The runtime recorded exactly three denied settles with distinct op ids.
  const allDenied = settles.length === 3 && settles.every((s) => s.sideEffect === "denied");
  const distinctIds = new Set(settles.map((s) => s.opId)).size === 3;
  if (allDenied && distinctIds) {
    legs.push(pass("settle-denied", "the runtime recorded three denied settles with three distinct operation ids, one per enforcement layer, each a consequence of the real layer decision"));
  } else {
    legs.push(fail("settle-denied", `the denied settles were not three distinct ops (count=${settles.length}, denied=${settles.filter((s) => s.sideEffect === "denied").length}, distinct=${distinctIds})`));
  }

  return legs;
}

/**
 * The REAL OS-enforced denial leg (a confined-worker leg). Real OS confinement (NTFS
 * ACL + per-SID default-deny egress under a restricted low-privilege Job Object
 * account) — which would stop even a NON-compliant worker that ignores the policy — is
 * UNIMPLEMENTED in Phase 0, so this is UNCONDITIONALLY an honest unsupported-
 * unimplemented on ANY host (never a provisioned-pass). The denial POLICY and the
 * installed hook adapter are proven above as LABELED policy/adapter checks; the OS
 * enforcement that would back them is deferred — never faked, never run unconfined.
 */
function liveOsLeg(): Leg {
  return confinedWorkerUnsupported(
    "live-os-denial",
    "the REAL OS (NTFS ACL + per-SID egress) denial under a restricted low-privilege Job Object account — which " +
      "would stop even a NON-compliant worker that ignores the policy — would be proven here by a real confined " +
      "worker; it is unsupported-unimplemented. The denial POLICY and the installed deny-outside-worktree hook " +
      "adapter are proven above as LABELED policy/hook-adapter checks (not proof of OS enforcement)",
  );
}

const gate = {
  id: "G-C" as const,
  title: "denied out-of-worktree write (hook and executor) with a prohibited network operation",
  async run(ctx: GateContext): Promise<GateResult> {
    suiteRoot(SUITE_ID);
    const worktree = path.join(freshDir(SUITE_ID, "worktree"), "wt");
    mkdirSync(worktree, { recursive: true });
    const legs: Leg[] = [];
    legs.push(...(await enforcementLegs(ctx, worktree)));
    legs.push(liveOsLeg());
    return gateResult("G-C", gate.title, legs);
  },
};

export default gate;
