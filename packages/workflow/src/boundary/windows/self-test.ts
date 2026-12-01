// The SAME-PRINCIPAL mechanism self-test (plan W6-OSB "offline-proven"; leg kind
// `deliverable`). It proves, on any Windows host (hosted CI included), that the Job
// Object mechanism the creator relies on works for real: a fresh job takes its limits,
// a child created SUSPENDED is assigned and confirmed in the job before it runs, the
// child's own attempt to break away is refused by the OS, the accounting query reports
// it, and closing the job handle kills it (kill-on-close).
//
// It runs the child under the SUPERVISOR's own principal, so it proves the mechanism and
// NEVER cross-principal confinement: its result is labelled `deliverable` with
// confinement `same-principal`, and nothing here can yield `os-enforced`.

import * as path from "node:path";
import { windowsApi } from "./ffi.ts";
import { confinedProcess, LineChannel } from "./process.ts";
import { JOB_LIMIT, JOB_UI_RESTRICT_ALL, WIN_ERROR, WindowsApiError, type WindowsApi, type WinHandle } from "./win-api.ts";

export interface SamePrincipalSelfTest {
  readonly kind: "deliverable";
  /** Always `same-principal`: the child runs as the supervisor, never as a worker identity. */
  readonly confinement: "same-principal";
  readonly passed: boolean;
  readonly reason?: string;
  readonly steps: {
    readonly limits: boolean;
    /** True when UI restrictions applied; `nested` when the supervisor's own job forbids UI limits on a nested job. */
    readonly uiRestrictions: boolean | "nested";
    readonly suspendedBeforeAssignment: boolean;
    readonly assignmentConfirmed: boolean;
    readonly childSawJob: boolean;
    readonly breakawayRefused: boolean;
    readonly accounting: { readonly totalProcesses: number; readonly activeProcesses: number };
    readonly killOnClose: boolean;
  };
}

const CHILD = [
  "const { windowsApi } = await import(process.env.AFW_SELFTEST_FFI);",
  "const api = windowsApi();",
  "const pipe = api.createPipe(false);",
  "let breakaway = 'allowed';",
  "try {",
  "  const c = api.createProcess({ application: process.execPath, argv: [process.execPath, '-e', '0'], environment: { SystemRoot: process.env.SystemRoot ?? '' },",
  "    cwd: process.cwd(), stdio: [pipe.child, pipe.child, pipe.child], breakawayFromParentJob: true });",
  "  api.terminateProcess(c.process, 1);",
  "} catch (error) { breakaway = error.code ?? 'error'; }",
  "process.stdout.write(JSON.stringify({ inJob: api.selfInJob(), breakaway }) + '\\n');",
  "await Bun.sleep(600000);",
].join("\n");

/**
 * Run the self-test (Windows only; elsewhere it reports the `os.windows-host` refusal and
 * never touches the OS). `platform` exists so the decision logic can be exercised over a
 * recording shim; the real run always uses this process's platform and the real API.
 */
export async function runSamePrincipalMechanismSelfTest(apiOf: () => WindowsApi = windowsApi,
  platform: string = process.platform): Promise<SamePrincipalSelfTest> {
  const empty = { limits: false, uiRestrictions: false as boolean | "nested", suspendedBeforeAssignment: false, assignmentConfirmed: false,
    childSawJob: false, breakawayRefused: false, accounting: { totalProcesses: 0, activeProcesses: 0 }, killOnClose: false };
  if (platform !== "win32") return { kind: "deliverable", confinement: "same-principal", passed: false, reason: "os.windows-host", steps: empty };
  const api = apiOf();
  const steps = { ...empty };
  let job: WinHandle | undefined;
  try {
    const selfInJob = api.selfInJob();
    const create = (breakaway: boolean, restricted: boolean) => {
      const fresh = api.createJob();
      api.configureJob(fresh, 4);
      if (restricted) api.restrictJobUi(fresh);
      const stdin = api.createPipe(true), stdout = api.createPipe(false), stderr = api.createPipe(false);
      try {
        const created = api.createProcess({
          application: process.execPath, argv: [process.execPath, "-e", CHILD],
          environment: { SystemRoot: process.env.SystemRoot ?? "", PATH: process.env.PATH ?? "", TEMP: process.env.TEMP ?? "", TMP: process.env.TMP ?? "",
            USERPROFILE: process.env.USERPROFILE ?? "", AFW_SELFTEST_FFI: path.join(import.meta.dir, "ffi.ts") },
          cwd: process.cwd(), stdio: [stdin.child, stdout.child, stderr.child], breakawayFromParentJob: breakaway,
        });
        return { job: fresh, created, stdin, stdout, stderr };
      } catch (error) {
        for (const h of [stdin.parent, stdout.parent, stderr.parent, fresh]) api.closeHandle(h);
        throw error;
      } finally {
        // The child's ends are closed exactly once, on success and on failure.
        for (const h of [stdin.child, stdout.child, stderr.child]) api.closeHandle(h);
      }
    };
    let launched;
    try { launched = create(selfInJob, true); steps.uiRestrictions = true; }
    catch (error) {
      // The supervisor's own job refuses breakaway: the child nests under it, and a nested job cannot carry UI limits.
      if (!(error instanceof WindowsApiError) || error.code !== WIN_ERROR.ACCESS_DENIED || !selfInJob) throw error;
      launched = create(false, false);
      steps.uiRestrictions = "nested";
    }
    job = launched.job;
    const limits = api.jobLimits(job);
    steps.limits = (limits.limitFlags & JOB_LIMIT.KILL_ON_JOB_CLOSE) !== 0 && (limits.limitFlags & JOB_LIMIT.ACTIVE_PROCESS) !== 0 &&
      (limits.limitFlags & (JOB_LIMIT.BREAKAWAY_OK | JOB_LIMIT.SILENT_BREAKAWAY_OK)) === 0 && limits.activeProcessLimit === 4 &&
      (steps.uiRestrictions !== true || limits.uiRestrictions === JOB_UI_RESTRICT_ALL);
    steps.suspendedBeforeAssignment = api.exitCode(launched.created.process) === undefined;
    api.assignToJob(job, launched.created.process);
    steps.assignmentConfirmed = api.inJob(launched.created.process, job);
    if (!steps.assignmentConfirmed) throw new Error("the OS did not confirm the job assignment");
    api.resumeThread(launched.created.thread);
    api.closeHandle(launched.created.thread);
    const child = confinedProcess(api, { process: launched.created.process, pid: launched.created.pid, stdin: launched.stdin.parent,
      stdout: launched.stdout.parent, stderr: launched.stderr.parent, job });
    const report = await new LineChannel(child).next(30_000);
    steps.childSawJob = report.inJob === true;
    steps.breakawayRefused = report.breakaway === WIN_ERROR.ACCESS_DENIED;
    const accounting = api.jobAccounting(job);
    steps.accounting = { totalProcesses: accounting.totalProcesses, activeProcesses: accounting.activeProcesses };
    api.closeHandle(job);
    job = undefined;
    // Kill-on-close needs AFFIRMATIVE native exit evidence: `exited` resolves only with
    // the exit code the OS reported for the process. A failed exit query (a rejection)
    // or no exit within the window is NOT a kill.
    const settled = await Promise.race([
      child.exited.then((code) => Number.isSafeInteger(code), () => false),
      Bun.sleep(10_000).then(() => false),
    ]);
    steps.killOnClose = settled;
    const passed = steps.limits && steps.suspendedBeforeAssignment && steps.assignmentConfirmed && steps.childSawJob && steps.breakawayRefused &&
      steps.accounting.activeProcesses >= 1 && steps.accounting.totalProcesses >= 1 && steps.killOnClose;
    return { kind: "deliverable", confinement: "same-principal", passed, steps, ...(passed ? {} : { reason: "a mechanism step failed" }) };
  } catch (error) {
    return { kind: "deliverable", confinement: "same-principal", passed: false, steps,
      reason: error instanceof WindowsApiError ? error.message : "the mechanism self-test failed" };
  } finally {
    if (job !== undefined) { try { api.closeHandle(job); } catch { /* already closed */ } }
  }
}
