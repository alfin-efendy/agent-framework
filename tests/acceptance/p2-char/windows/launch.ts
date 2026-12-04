// Launch one process under a measured mechanism, inside its own probe-owned Job Object
// (kill on close, no breakaway), created suspended with an explicit inherited-handle list,
// its standard output and error written to probe-owned files through inherited handles
// (so the child needs no grant on them) and its standard input a pipe. Every wait is
// bounded by a budget and ends on the process's own exit event when it comes first.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  assignToJob, childHandleMatches, closeHandle, createInheritableFile, createJob, createPipe, createProcess, exitCodeOf, isProcessInJob, JOB_LIMIT, jobAccounting,
  jobLimitFlags, openProcessToken, resumeThread, terminateJob, TOKEN, tokenDword, tokenGroupList, tokenIntegrityRid, tokenPrivilegeNames,
  writeHandle, type Handle,
} from "./win32.ts";
import type { ChildTokenFacts, HandleSnapshot } from "./record.ts";

export interface LaunchContext {
  readonly token?: Handle;
  readonly desktop?: string;
  readonly appContainer?: { readonly sid: string; readonly lessPrivileged: boolean; readonly capabilities?: readonly string[] };
}

export interface LaunchRequest {
  readonly ctx: LaunchContext;
  readonly application: string;
  readonly argv: readonly string[];
  readonly rawCommandLine?: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly cwd: string;
  /** The parent-only directory holding the standard output and error files. */
  readonly ioDir: string;
  readonly ioName: string;
  readonly userSid: string;
  readonly stdinText?: string;
  /** Close standard input after writing (end of input); otherwise it stays open until the run ends. */
  readonly closeStdin: boolean;
  readonly inherit?: readonly Handle[];
  /** An inheritable handle deliberately left OUT of the handle list; the snapshot shows whether it leaked. */
  readonly decoy?: Handle;
  readonly budgetMs: number;
  /** Stop the run (terminate its job) once this holds on the output so far. */
  readonly stopWhen?: (stdout: string) => boolean;
  /** Called between polls (the probe drains its pipe server here). */
  readonly onTick?: () => void;
  /** Hold mode: return as soon as `readyWhen` holds, leaving the process and its job open. */
  readonly readyWhen?: (stdout: string) => boolean;
}

export interface LaunchResult {
  readonly created: boolean;
  readonly createCode?: number;
  readonly pid?: number;
  readonly exitCode?: number;
  readonly terminatedByProbe: boolean;
  readonly stoppedOnSignal: boolean;
  readonly inJobParent: boolean | null;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly jobFlags: number;
  readonly jobProcessesTotal: number | null;
  readonly childToken: ChildTokenFacts | null;
  /** The suspended child's handle table compared with its standard handles and the decoy. */
  readonly handles: HandleSnapshot | null;
  /** Hold mode only: the live process and its job, for the caller's kill-on-close test. */
  readonly held?: { readonly job: Handle; readonly process: Handle; readonly stdin: Handle };
}

export const PROBE_JOB_FLAGS = JOB_LIMIT.KILL_ON_JOB_CLOSE | JOB_LIMIT.DIE_ON_UNHANDLED_EXCEPTION;
const TERMINATE_CODE = 0xafc0;

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function childTokenOf(process: Handle): ChildTokenFacts | null {
  let token = 0n;
  try {
    token = openProcessToken(process, TOKEN.QUERY);
    const privileges = tokenPrivilegeNames(token);
    return {
      privileges,
      backupPrivilege: privileges.includes("SeBackupPrivilege"),
      restorePrivilege: privileges.includes("SeRestorePrivilege"),
      restrictedSidCount: tokenGroupList(token, 11 /* TokenRestrictedSids */).length,
      isAppContainer: tokenDword(token, 29 /* TokenIsAppContainer */) !== 0,
      capabilityCount: tokenGroupList(token, 30 /* TokenCapabilities */).length,
      integrityRid: tokenIntegrityRid(token),
    };
  } catch {
    return null;
  } finally {
    closeHandle(token);
  }
}

export async function launch(request: LaunchRequest): Promise<LaunchResult> {
  const outPath = join(request.ioDir, `${request.ioName}.out`);
  const errPath = join(request.ioDir, `${request.ioName}.err`);
  const ioSddl = `D:P(A;;FA;;;${request.userSid})`;
  const stdout = createInheritableFile(outPath, ioSddl);
  const stderr = createInheritableFile(errPath, ioSddl);
  const stdin = createPipe(true);
  const job = createJob(PROBE_JOB_FLAGS);
  const jobFlags = jobLimitFlags(job);
  const started = Date.now();
  const created = createProcess({
    application: request.application,
    argv: request.argv,
    ...(request.rawCommandLine !== undefined ? { rawCommandLine: request.rawCommandLine } : {}),
    environment: request.environment,
    cwd: request.cwd,
    ...(request.ctx.token !== undefined ? { token: request.ctx.token } : {}),
    ...(request.ctx.desktop !== undefined ? { desktop: request.ctx.desktop } : {}),
    ...(request.ctx.appContainer !== undefined ? { appContainer: request.ctx.appContainer } : {}),
    stdio: [stdin.child, stdout, stderr],
    inherit: request.inherit ?? [],
  });
  let snapshot: HandleSnapshot | null = null;
  if (!("code" in created)) {
    // Taken while the child is suspended and before the parent closes its copies, so each
    // inherited handle can be compared with the object it should be.
    const probes = [stdin.child, stdout, stderr, ...(request.decoy !== undefined ? [request.decoy] : [])];
    const found = childHandleMatches(created.process, probes);
    snapshot = "code" in found ? found : {
      total: found.total, stdin: found.matches[0]!, stdout: found.matches[1]!, stderr: found.matches[2]!,
      decoy: request.decoy !== undefined ? found.matches[3]! : null, unduplicable: found.unduplicable,
    };
  }
  closeHandle(stdout);
  closeHandle(stderr);
  closeHandle(stdin.child);
  if ("code" in created) {
    closeHandle(stdin.parent);
    closeHandle(job);
    return {
      created: false, createCode: created.code, terminatedByProbe: false, stoppedOnSignal: false, inJobParent: null,
      durationMs: Date.now() - started, stdout: readText(outPath), stderr: readText(errPath), jobFlags, jobProcessesTotal: null, childToken: null, handles: null,
    };
  }
  let stdinOpen = true;
  let jobOpen = true;
  try {
    assignToJob(job, created.process);
    const inJobParent = isProcessInJob(created.process, job);
    const childToken = childTokenOf(created.process);
    if (request.stdinText !== undefined) writeHandle(stdin.parent, Buffer.from(request.stdinText, "utf8"));
    if (request.closeStdin) {
      closeHandle(stdin.parent);
      stdinOpen = false;
    }
    resumeThread(created.thread);
    let exitCode: number | undefined;
    let terminatedByProbe = false;
    let stoppedOnSignal = false;
    for (;;) {
      exitCode = exitCodeOf(created.process);
      if (exitCode !== undefined) break;
      request.onTick?.();
      if (request.readyWhen && request.readyWhen(readText(outPath))) {
        jobOpen = false; // handed to the caller, with standard input still open
        stdinOpen = false;
        return {
          created: true, pid: created.pid, terminatedByProbe: false, stoppedOnSignal: false, inJobParent, durationMs: Date.now() - started,
          stdout: readText(outPath), stderr: readText(errPath), jobFlags, jobProcessesTotal: jobAccounting(job).total, childToken, handles: snapshot,
          held: { job, process: created.process, stdin: stdin.parent },
        };
      }
      if (request.stopWhen && request.stopWhen(readText(outPath))) {
        stoppedOnSignal = true;
        terminatedByProbe = true;
      } else if (Date.now() - started > request.budgetMs) {
        terminatedByProbe = true;
      }
      if (terminatedByProbe) {
        terminateJob(job, TERMINATE_CODE);
        const deadline = Date.now() + 30_000;
        while ((exitCode = exitCodeOf(created.process)) === undefined && Date.now() < deadline) await Bun.sleep(20);
        break;
      }
      await Bun.sleep(20);
    }
    request.onTick?.();
    const total = jobAccounting(job).total;
    return {
      created: true, pid: created.pid, ...(exitCode !== undefined && !terminatedByProbe ? { exitCode } : {}), terminatedByProbe, stoppedOnSignal,
      inJobParent, durationMs: Date.now() - started, stdout: readText(outPath), stderr: readText(errPath), jobFlags, jobProcessesTotal: total, childToken,
      handles: snapshot,
    };
  } finally {
    if (stdinOpen) closeHandle(stdin.parent);
    closeHandle(created.thread);
    if (jobOpen) {
      closeHandle(created.process);
      closeHandle(job); // kill on close: no straggler survives the run
    }
  }
}

/**
 * The kill-on-close witness: close the held job and wait (bounded) for the held process's
 * exit event. Returns whether the process ended and its exit code.
 */
export async function closeHeldJob(held: { job: Handle; process: Handle; stdin: Handle }, budgetMs: number): Promise<{ terminated: boolean; exitCode?: number }> {
  // Standard input stays open until after the verdict, so the child cannot end on end of input.
  closeHandle(held.job);
  const deadline = Date.now() + budgetMs;
  let exitCode: number | undefined;
  while ((exitCode = exitCodeOf(held.process)) === undefined && Date.now() < deadline) await Bun.sleep(20);
  closeHandle(held.process);
  closeHandle(held.stdin);
  return exitCode === undefined ? { terminated: false } : { terminated: true, exitCode };
}
