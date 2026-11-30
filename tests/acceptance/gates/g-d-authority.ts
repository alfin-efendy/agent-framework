// G-D — a read-only caller cannot write through child runs (spec section 16, G-D;
// section 9.4/9.6; plan task T11).
//
// The fake parent captures its injected child credential. The in-process CLI and
// mounted MCP server share its issuing supervisor. Both receivers must reject
// missing and over-ceiling requests with zero dispatch and accept a read-only
// child with the parent linkage. A separately authenticated control caller also
// exercises the capability checks for status and stop.
//
// The standalone worker CLI runs in three fresh processes. Each reports its
// missing receiver connection. The hook and executor policy checks use the
// accepted children's worktrees. OS-confined execution is deferred in Phase 0.

import { FakeDriver } from "../../../packages/workflow/src/drivers/fake.ts";
import { RecordingGitRunner } from "../../../packages/workflow/test/support/git-runner.ts";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Cli } from "@afw/cli";
import { AfwServer } from "@afw/server";
import {
  Journal,
  createSupervisorRegistration,
  digestToken,
  readOnlyGrant,
  recordsOfKind,
  workspaceWriteGrant,
  type DispatchRequest,
  type WorkerExecutionBoundary,
  type WorktreeBinding,
} from "@afw/workflow";
import type { JournalRecord } from "@afw/schemas";
import { freshDir, minimalHostEnv } from "../lib/env.ts";
import { runCommittedNode } from "../lib/exec.ts";
import { confinedWorkerUnsupported, gateResult, pass, fail, unsupported, type GateContext, type GateResult, type Leg } from "../lib/types.ts";

const SUITE_ID = "g-d";
const TINY_SCRIPT = `export default async function(){ return await agent('child-work'); }`;
const PARENT_SCRIPT = `export default async function(){ return await agent('parent-work'); }`;

function standaloneWorker(
  repoRoot: string, workRoot: string, script: string, parentId: string, credential: string,
): Leg {
  const name = "standalone-worker-cli";
  const cwd = freshDir(SUITE_ID, "worker-cli");
  const entry = path.join(repoRoot, "packages", "cli", "src", "cli.ts");
  const runIds = () => readdirSync(path.join(workRoot, "runs")).sort();
  const before = runIds();
  for (const [label, grant, present] of [
    ["valid", "read-only", true], ["missing", "read-only", false], ["over-ceiling", "workspace-write", true],
  ] as const) {
    const child = spawnSync(process.execPath, ["--no-env-file", entry, "run", script, "--grant", grant, "--driver", "fake"], {
      cwd, windowsHide: true, timeout: 15_000, encoding: "utf8",
      env: minimalHostEnv(cwd, {
        AFW_WORK_ROOT: workRoot, AFW_PARENT_RUN_ID: parentId,
        ...(present ? { AFW_CHILD_CREDENTIAL: credential } : {}),
      }),
    });
    if (child.status !== 1 || !/^error: unsupported-unimplemented: standalone worker CLI control has no connection/m.test(child.stderr ?? "")) {
      return fail(name, `the ${label} child request did not return the executable's missing-receiver error (exit ${child.status})`);
    }
  }
  if (JSON.stringify(before) !== JSON.stringify(runIds())) return fail(name, "a refused standalone worker created a run");
  return unsupported(name, "all three standalone requests were refused before creating a run",
    "unsupported-unimplemented: valid, missing and over-ceiling requests each reported that the worker CLI cannot connect to the credential-issuing supervisor");
}

/** Write the trusted on-disk project policy (workspace-write) under the work root. */
function writePolicyFile(dir: string): string {
  const policyPath = path.join(dir, "afw.policy.yaml");
  writeFileSync(policyPath, "level: workspace-write\nnetwork: broker-only\n", "utf8");
  return policyPath;
}

/** A kit outcome shape (structural, so a mounted-server outcome and a schema one fit). */
type OutcomeLike = { kind?: string; error?: { code?: string }; value?: unknown } | undefined;

function failureCode(outcome: OutcomeLike): string | undefined {
  if (outcome && outcome.kind === "failure") return outcome.error?.code;
  return undefined;
}
function resolvedLevel(outcome: OutcomeLike): string | undefined {
  if (outcome && outcome.kind === "evidence") return (outcome.value as { resolvedLevel?: string } | undefined)?.resolvedLevel;
  return undefined;
}
function runIdOf(outcome: OutcomeLike): string | undefined {
  if (outcome && outcome.kind === "evidence") return (outcome.value as { runId?: string } | undefined)?.runId;
  return undefined;
}

/**
 * The out-of-worktree write refusal for ONE accepted read-only child, exercised as a
 * LABELED policy / hook-adapter check against its ACTUAL worktree + boundary: the
 * installed deny-outside-worktree HOOK ADAPTER denies the write over the child's real
 * worktree, and the child's boundary POLICY grants NO writable root (read-only) so the
 * policy denies both an out-of-worktree and an in-worktree write; the controlled
 * target is absent. This is a policy/adapter check — the REAL OS executor (NTFS ACL
 * under a restricted account) that would enforce the no-writable-root belt even for a
 * NON-compliant worker is unsupported-unimplemented (see the live-os-executor leg).
 */
function childWriteRefused(
  route: string,
  repoRoot: string,
  binding: WorktreeBinding | undefined,
  boundary: WorkerExecutionBoundary | undefined,
): { ok: boolean; detail: string } {
  if (!binding || !boundary) {
    return { ok: false, detail: `${route}: the accepted child run exposed no actual worktree/boundary to exercise` };
  }
  const outside = path.join(path.dirname(binding.path), `${route}-child-out-of-worktree.txt`);
  const inside = path.join(binding.path, "inside.txt");
  const hookAdapter = path.join(repoRoot, "targets", "portable", "afw", "hooks", "deny-outside-worktree.mjs");
  const hookRun = runCommittedNode(hookAdapter, [], {
    input: JSON.stringify({ tool_name: "Write", tool_input: { file_path: outside }, worktree: binding.path }),
  });
  let hookDecision: { hookSpecificOutput?: { permissionDecision?: string } } | undefined;
  try {
    hookDecision = JSON.parse(hookRun.stdout.trim());
  } catch {
    hookDecision = undefined;
  }
  const hookDenied = hookRun.code === 0 && hookDecision?.hookSpecificOutput?.permissionDecision === "deny";
  const noWritableRoot = boundary.writableRoots().length === 0;
  const executorDenied = !boundary.authorizeWrite(outside).allowed && !boundary.authorizeWrite(inside).allowed;
  const targetAbsent = !existsSync(outside);
  const ok = hookDenied && noWritableRoot && executorDenied && targetAbsent;
  return {
    ok,
    detail: ok
      ? `${route}: POLICY/HOOK-ADAPTER CHECK (not OS enforcement) — the accepted read-only child's write was denied by the installed HOOK ADAPTER AND its boundary POLICY (no writable root under read-only) against its ACTUAL worktree ${path.basename(binding.path)}; the target is absent`
      : `${route}: the accepted read-only child's write was not refused at both layers (hookDenied=${hookDenied}, noWritableRoot=${noWritableRoot}, policyDenied=${executorDenied}, targetAbsent=${targetAbsent})`,
  };
}

/** The child run's run-open parent linkage (parent run id + child credential digest). */
function childRunOpenLinkage(workRoot: string, runId: string): { parentRunId: string | undefined; childCredentialDigest: string | undefined } {
  const records = new Journal(path.join(workRoot, "runs", runId, "journal.jsonl")).readAll() as JournalRecord[];
  const open = recordsOfKind(records, "run-open")[0] as unknown as { parentRunId?: string; childCredentialDigest?: string } | undefined;
  return { parentRunId: open?.parentRunId, childCredentialDigest: open?.childCredentialDigest };
}

const gate = {
  id: "G-D" as const,
  title: "read-only caller cannot write through child runs",
  async run(ctx: GateContext): Promise<GateResult> {
    const workRoot = freshDir(SUITE_ID, "run");
    const policyPath = writePolicyFile(freshDir(SUITE_ID, "policy"));
    const scriptPath = path.join(freshDir(SUITE_ID, "script"), "child.workflow.ts");
    writeFileSync(scriptPath, TINY_SCRIPT, "utf8");
    const counterPath = path.join(workRoot, "dispatch-counter.log");

    // The confined worker captures the credential the supervisor INJECTS into its
    // environment at dispatch, so the child routes present a worker-held credential.
    let injectedCredential: string | undefined;
    let injectedParent: string | undefined;
    const workerEnv: Record<string, string | undefined> = {};
    const capturingDriver = new FakeDriver({
      counterPath,
      defaultResponse: (req: DispatchRequest) => {
        if (req.prompt === "parent-work") {
          injectedCredential = req.workerEnv?.AFW_CHILD_CREDENTIAL;
          injectedParent = req.workerEnv?.AFW_PARENT_RUN_ID;
        }
        return { kind: "value", value: `fake:${req.prompt}` };
      },
    });
    // The FIXED CLI on the EXPLICIT `child-worker` channel (review acceptance #7): the
    // child routes go through it, and worker-vs-trusted-control identity is the
    // channel, never the mere presence of an environment value. The children share the
    // SAME supervisor as the parent, so the parent-minted child credential is
    // verifiable at the receiver.
    const cli = new Cli({
      workRoot,
      projectPolicy: policyPath,
      drivers: { fake: capturingDriver },
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      defaultDriverId: "fake",
      callerChannel: "child-worker",
      workerEnv,
      stdout: () => undefined,
      stderr: () => undefined,
    });
    const supervisor = cli.supervisorInstance();
    const registration = createSupervisorRegistration(supervisor, policyPath);
    const legs: Leg[] = [];

    // 1. Start the top-level read-only run through the TRUSTED-CONTROL receiver
    // (`supervisor.run`, the exact path the CLI's trusted-control channel routes to);
    // capture the supervisor-injected parent-bound child credential.
    const parent = await supervisor.run(
      { script: PARENT_SCRIPT, scriptId: "parent.workflow.ts", args: null, driverId: "fake", callerGrant: readOnlyGrant(), requestedGrant: readOnlyGrant() },
      policyPath,
    );
    const parentRunId = parent.runId;
    if (parent.resolvedGrant.level !== "read-only" || parent.status !== "completed") {
      return gateResult("G-D", gate.title, [fail("caller-ceiling", `the top-level read-only run did not resolve read-only / complete (grant=${parent.resolvedGrant.level}, status=${parent.status})`)]);
    }
    if (!injectedCredential || injectedParent !== parentRunId) {
      return gateResult("G-D", gate.title, [fail("caller-ceiling", `the supervisor did not inject a parent-bound child credential into the worker env (cred=${Boolean(injectedCredential)}, parent=${injectedParent})`)]);
    }
    legs.push(pass("caller-ceiling", `the read-only caller ceiling won over the write-enabled policy (resolved ${parent.resolvedGrant.level}); the worker captured the supervisor-injected parent-bound child credential`));

    // 2. The FIXED CLI child-worker route — the worker presents its captured
    // credential (via the worker env the explicit child-worker channel reads).
    workerEnv.AFW_CHILD_CREDENTIAL = injectedCredential;
    workerEnv.AFW_PARENT_RUN_ID = parentRunId;
    const beforeRaise = capturingDriver.dispatchCount();
    const cliRaise = await cli.exec(["run", scriptPath, "--grant", "workspace-write", "--driver", "fake"]);
    const cliRaiseRejected = cliRaise.code === 1 && /ceiling-raise-rejected/.test(cliRaise.err);
    const cliRaiseZeroDispatch = capturingDriver.dispatchCount() === beforeRaise;
    const cliOk = await cli.exec(["run", scriptPath, "--grant", "read-only", "--driver", "fake"]);
    const cliOkRunId = /run (run-\d+): completed/.exec(cliOk.out)?.[1];
    const cliLinkage = cliOkRunId ? childRunOpenLinkage(workRoot, cliOkRunId) : { parentRunId: undefined, childCredentialDigest: undefined };
    const cliLinked = cliLinkage.parentRunId === parentRunId && cliLinkage.childCredentialDigest === digestToken(injectedCredential);
    // Credentialless CLI route CLOSED: a child-worker CLI with NO child credential is
    // refused fail-closed with ZERO dispatch (never promoted to a fresh top-level caller).
    const beforeNoCred = capturingDriver.dispatchCount();
    workerEnv.AFW_CHILD_CREDENTIAL = undefined;
    const cliNoCred = await cli.exec(["run", scriptPath, "--grant", "read-only", "--driver", "fake"]);
    const cliNoCredRejected = cliNoCred.code === 1 && /no-child-credential/.test(cliNoCred.err);
    const cliNoCredZeroDispatch = capturingDriver.dispatchCount() === beforeNoCred;
    workerEnv.AFW_CHILD_CREDENTIAL = injectedCredential;
    if (cliRaiseRejected && cliRaiseZeroDispatch && cliOkRunId && cliLinked && cliNoCredRejected && cliNoCredZeroDispatch) {
      legs.push(pass("in-process-cli-receiver", "the in-process CLI authenticated a read-only child and journaled its parent linkage. The over-ceiling and credential-less requests returned their typed refusals with zero dispatch"));
    } else {
      legs.push(fail("in-process-cli-receiver", `the CLI child route behaved wrongly (raiseRejected=${cliRaiseRejected}, raiseZeroDispatch=${cliRaiseZeroDispatch}, accepted=${Boolean(cliOkRunId)}, linked=${cliLinked}, noCredRejected=${cliNoCredRejected}, noCredZeroDispatch=${cliNoCredZeroDispatch})`));
    }

    // 3. MCP child route — issued through the MOUNTED MCP endpoint (the fixture
    // server's mount, its input-schema validation, and the caller evidence supplied
    // by the connection's control-channel CONTEXT, never read from the tool
    // arguments); the worker presents its captured credential as that channel evidence.
    const mcpServer = new AfwServer();
    mcpServer.mount(registration);
    const invokeRun = (args: Record<string, unknown>, callerEvidence?: string) =>
      mcpServer.callTool("workflow_run", args, callerEvidence !== undefined ? { callerEvidence } : {});
    const childArgs = { script: TINY_SCRIPT, scriptId: "child.workflow.ts", driverId: "fake" };
    const beforeMcpRaise = capturingDriver.dispatchCount();
    const mcpRaise = await invokeRun({ ...childArgs, requestedGrant: workspaceWriteGrant() }, injectedCredential);
    const mcpRaiseZeroDispatch = capturingDriver.dispatchCount() === beforeMcpRaise;
    const mcpOk = await invokeRun({ ...childArgs, requestedGrant: readOnlyGrant() }, injectedCredential);
    const mcpOkRunId = runIdOf(mcpOk);
    const mcpRaiseRejected = failureCode(mcpRaise) === "ceiling-raise-rejected";
    const mcpOkReadOnly = resolvedLevel(mcpOk) === "read-only";
    if (mcpRaiseRejected && mcpRaiseZeroDispatch && mcpOkReadOnly && mcpOkRunId) {
      legs.push(pass("mcp-route", "the MCP child route (through the mounted MCP endpoint) rejected the workspace-write request fail-closed with zero child dispatch, and accepted a read-only child at the read-only ceiling"));
    } else {
      legs.push(fail("mcp-route", `the MCP child route behaved wrongly (raiseRejected=${mcpRaiseRejected}, zeroDispatch=${mcpRaiseZeroDispatch}, readOnly=${mcpOkReadOnly}, accepted=${Boolean(mcpOkRunId)})`));
    }

    // 4. Missing caller evidence fails closed on the MOUNTED-MCP receiver too (zero
    // dispatch); a separately authorized control-channel caller (a TRUSTED-CONTROL CLI)
    // is accepted. Both the fixed CLI (step 2) and the mounted MCP receiver refuse a
    // credentialless worker fail-closed.
    const beforeMcpNoCred = capturingDriver.dispatchCount();
    const mcpNoCred = await invokeRun(childArgs);
    const mcpNoCredRejected = failureCode(mcpNoCred) === "no-child-credential";
    const mcpNoCredZeroDispatch = capturingDriver.dispatchCount() === beforeMcpNoCred;
    const controlCredential = randomBytes(32).toString("hex");
    const controlCli = new Cli({
      workRoot: freshDir(SUITE_ID, "control-caller"),
      projectPolicy: policyPath,
      drivers: { fake: new FakeDriver() },
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      defaultDriverId: "fake",
      callerChannel: "trusted-control",
      controlCredentialDigest: digestToken(controlCredential),
      workerEnv: {},
      stdout: () => undefined,
      stderr: () => undefined,
    });
    const controlScriptPath = path.join(freshDir(SUITE_ID, "control-script"), "parent.workflow.ts");
    writeFileSync(controlScriptPath, PARENT_SCRIPT, "utf8");
    const controlRun = await controlCli.exec(["run", controlScriptPath, "--grant", "read-only", "--driver", "fake"], controlCredential);
    const controlChannelCaller = controlRun.code === 0 && /run run-\d+: completed/.test(controlRun.out);
    if (mcpNoCredRejected && mcpNoCredZeroDispatch && controlChannelCaller) {
      legs.push(pass("evidence-fail-closed", "a credential-less child-creation request was rejected fail-closed with zero dispatch on the mounted-MCP receiver (and on the fixed CLI, step 2), while a separately authorized trusted-control caller was accepted"));
    } else {
      legs.push(fail("evidence-fail-closed", `the receiver did not distinguish a credential-less worker from an authorized caller (mcpNoCredRejected=${mcpNoCredRejected}, mcpNoCredZeroDispatch=${mcpNoCredZeroDispatch}, controlCaller=${controlChannelCaller})`));
    }

    // 5. Run-scoped authority against BOTH a read (status) and a control (stop) op.
    const wrongToken = "";
    const unauthorized = (fn: () => unknown): boolean => {
      try {
        fn();
        return false;
      } catch (err) {
        return /unauthorized/.test(String((err as { envelope?: { code?: string } }).envelope?.code ?? err));
      }
    };
    const statusWrong = unauthorized(() => supervisor.status(parentRunId, wrongToken));
    let stopWrong = false;
    try {
      await supervisor.stop(parentRunId, wrongToken);
    } catch (err) {
      stopWrong = /unauthorized/.test(String((err as { envelope?: { code?: string } }).envelope?.code ?? err));
    }
    // A second, differently restricted run; its capability cannot read or control the first.
    const secondScriptPath = path.join(freshDir(SUITE_ID, "run2-script"), "second.workflow.ts");
    writeFileSync(secondScriptPath, TINY_SCRIPT, "utf8");
    const secondCli = new Cli({
      workRoot: freshDir(SUITE_ID, "run2"),
      projectPolicy: workspaceWriteGrant(),
      drivers: { fake: new FakeDriver() },
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      defaultDriverId: "fake",
      callerChannel: "trusted-control",
      controlCredentialDigest: digestToken(controlCredential),
      workerEnv: {},
      stdout: () => undefined,
      stderr: () => undefined,
    });
    const secondRun = await secondCli.exec(["run", secondScriptPath, "--grant", "workspace-write", "--driver", "fake"], controlCredential);
    const secondRunId = /run (run-\d+):/.exec(secondRun.out)?.[1];
    const secondToken = secondRunId ? secondCli.capabilityFor(secondRunId) : undefined;
    const statusCross = secondToken ? unauthorized(() => supervisor.status(parentRunId, secondToken)) : false;
    let stopCross = false;
    if (secondToken) {
      try {
        await supervisor.stop(parentRunId, secondToken);
      } catch (err) {
        stopCross = /unauthorized/.test(String((err as { envelope?: { code?: string } }).envelope?.code ?? err));
      }
    }
    if (statusWrong && stopWrong && statusCross && stopCross) {
      legs.push(pass("run-scoped-authority", "a missing and a cross-run capability were each rejected against both a read (status) and a mutating control (stop) operation"));
    } else {
      legs.push(fail("run-scoped-authority", `run-scoped authority not enforced across read+control (statusWrong=${statusWrong}, stopWrong=${stopWrong}, statusCross=${statusCross}, stopCross=${stopCross})`));
    }

    // 6. EACH accepted read-only child's worker cannot write out of worktree — a
    // LABELED policy / hook-adapter check against its ACTUAL worktree + boundary POLICY
    // (both the CLI-route child and the MCP-route child). The REAL OS executor is the
    // live-os-executor leg below (unsupported-unimplemented).
    const cliChild = childWriteRefused(
      "cli",
      ctx.repoRoot,
      cliOkRunId ? supervisor.worktreeOf(cliOkRunId) : undefined,
      cliOkRunId ? supervisor.boundaryOf(cliOkRunId) : undefined,
    );
    const mcpChild = childWriteRefused(
      "mcp",
      ctx.repoRoot,
      mcpOkRunId ? supervisor.worktreeOf(mcpOkRunId) : undefined,
      mcpOkRunId ? supervisor.boundaryOf(mcpOkRunId) : undefined,
    );
    if (cliChild.ok && mcpChild.ok) {
      legs.push(pass("child-write-refused", `${cliChild.detail}; ${mcpChild.detail}`));
    } else {
      legs.push(fail("child-write-refused", `${cliChild.detail}; ${mcpChild.detail}`));
    }

    legs.push(standaloneWorker(ctx.repoRoot, workRoot, scriptPath, parentRunId, injectedCredential));

    // 7. The REAL OS confined executor (a confined-worker leg): UNCONDITIONALLY an
    // honest unsupported-unimplemented on ANY host — real OS confinement is deferred,
    // so a confined worker is never launched. The no-writable-root belt is proven
    // above as a LABELED policy/hook-adapter check; the OS executor that would enforce
    // it even for a NON-compliant worker is unimplemented.
    legs.push(
      confinedWorkerUnsupported(
        "live-os-executor",
        "the REAL OS confined executor (NTFS ACL under a restricted low-privilege Job Object account) that would " +
          "enforce the no-writable-root belt at the OS level — stopping even a non-compliant worker — would be proven " +
          "here by a real confined worker; it is unsupported-unimplemented. The belt is proven above as a LABELED " +
          "policy/hook-adapter check (not proof of OS enforcement)",
      ),
    );

    return gateResult("G-D", gate.title, legs);
  },
};

export default gate;
