// The production composition root wires the real pieces (spec 8.1, 3.2, 6.6, 13.1).
//
// These suites drive the daemon `createWorkflowDaemon` — the one place concrete
// implementations are imported together — and prove it composes the real runtime:
//   - the eight concrete production drivers are registered and their capability
//     templates are reachable (spec 3.2);
//   - the cross-run budget admission authority is composed and the SandboxHost's
//     admit path reaches the scheduler's per-tree agent cap (spec 6.6);
//   - the credential-redaction boundary is injected at the framework-owned write
//     sites, so a seeded secret never reaches the returned value or any run-dir
//     file (spec 13.1);
//   - a real `os-process` driver is REFUSED offline (fail-closed), while the
//     recording/in-process path the trusted operator injects runs.
//
// Each test feeds the exact triggering input and fails on the wrong behaviour.

import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { run as libraryRun } from "../src/library.ts";
import { fakeTemplate } from "../src/capability.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot, workspaceWriteGrant } from "./helpers.ts";
import {
  createWorkflowDaemon,
  PRODUCTION_DRIVER_IDS,
  Scheduler,
  capabilityTemplates,
  runDir,
  type AgentDriver,
  type CancelResult,
  type DispatchRequest,
  type DriverContext,
  type Grant,
  type Settlement,
  type WorkflowDaemon,
} from "../src/index.ts";

// The default-budget sweep: a test or hook whose slowest plain duration (three runs on Windows, one on WSL2)
// was 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit
// budget of at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const WRITE: Grant = workspaceWriteGrant();

const daemons: WorkflowDaemon[] = [];
// Hook budget: it closes every daemon the test opened; the file's setup and hooks together took at most 1 ms plain on Windows and 0 ms on WSL2.
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.close();
}, BUDGET_30_S);
function track(daemon: WorkflowDaemon): WorkflowDaemon {
  daemons.push(daemon);
  return daemon;
}

/**
 * A recording, in-process driver the trusted operator injects as service
 * configuration. It records each real dispatch and returns a scripted value, so a
 * composition test can run the offline path without any model call.
 */
class RecordingDriver implements AgentDriver {
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly dispatched: string[] = [];
  constructor(
    readonly id = "rec",
    private readonly respond: (req: DispatchRequest) => unknown = (req) => `rec:${req.prompt}`,
  ) {}
  async capability(ctx: DriverContext): Promise<ReturnType<typeof fakeTemplate>> {
    return fakeTemplate(ctx.hostOS, ctx.model);
  }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    this.dispatched.push(req.opId);
    return {
      opId: req.opId, outcome: "value", value: this.respond(req),
      usage: {}, sideEffect: "none", outputSource: "text", raw: { prompt: req.prompt },
    };
  }
  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

/** Build an offline daemon: the eight production drivers plus an injected recording driver. */
async function offlineDaemon(
  label: string,
  rec: RecordingDriver,
  opts: { readonly credentialSeeds?: readonly string[] } = {},
): Promise<{ daemon: WorkflowDaemon; workRoot: string }> {
  const workRoot = freshWorkRoot(label);
  const daemon = track(
    await createWorkflowDaemon({
      workRoot,
      projectPolicy: WRITE,
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      drivers: { [rec.id]: rec },
      ...(opts.credentialSeeds ? { credentialSeeds: opts.credentialSeeds } : {}),
    }),
  );
  return { daemon, workRoot };
}

/** Recursively list every file under a directory. */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(full));
    else if (statSync(full).isFile()) out.push(full);
  }
  return out;
}

describe("the daemon composes the eight drivers and their capability templates (spec 3.2)", () => {
  test("every production driver id is registered and its capability template is reachable", async () => {
    const { daemon } = await offlineDaemon("comp-drivers", new RecordingDriver());
    const templates = capabilityTemplates();
    for (const id of PRODUCTION_DRIVER_IDS) {
      expect(daemon.driverIds).toContain(id); // the production driver is composed
      expect(templates[id]).toBeDefined(); // its capability template is reachable
      expect(templates[id]!.driver).toBe(id); // and it is the right driver's record
    }
    expect(PRODUCTION_DRIVER_IDS.length).toBe(8);
    // The injected recording driver is present too (trusted service configuration).
    expect(daemon.driverIds).toContain("rec");
  });
});

describe("the budget admission authority reaches the SandboxHost (spec 6.6)", () => {
  test("the composed cross-run admission owner is the supervisor's, and the admit path enforces the per-tree cap", async () => {
    const rec = new RecordingDriver();
    const { daemon } = await offlineDaemon("comp-budget", rec);

    // The daemon exposes the SAME cross-run admission authority the supervisor owns
    // (the budget admission seam the daemon wires, spec 6.2/6.6).
    expect(daemon.admissionOwner).toBe(daemon.supervisor.admissionOwnership());

    // The SandboxHost's admit path reaches the scheduler's per-tree agent cap: a
    // fan-out beyond the cap has the excess refused BEFORE dispatch (none dropped).
    const script =
      "async function run(){ return await parallel([()=>agent('a'),()=>agent('b'),()=>agent('c'),()=>agent('d')]); }";
    const result = await daemon.supervisor.run(
      {
        script, scriptId: "budget", args: null, driverId: "rec", callerGrant: WRITE,
        scheduler: new Scheduler({ maxConcurrency: 2, perTreeCap: 3 }), treeId: "t",
      },
      WRITE,
    );
    const slots = result.value as unknown[];
    expect(slots.length).toBe(4);
    expect(slots.filter((s) => s === null).length).toBe(1); // the 4th agent refused at admission
    expect(rec.dispatched.length).toBe(3); // exactly the admitted three reached the driver
  });
});

describe("the credential-redaction boundary is injected at every write site (spec 13.1)", () => {
  test("a seeded secret in worker evidence is absent from the returned value and every run-dir file", async () => {
    const secret = `SEEDED-CREDENTIAL-${randomUUID()}`;
    // The recording worker tries to leak the seeded secret in its settlement text.
    const rec = new RecordingDriver("rec", () => `leaked token=${secret}`);
    const { daemon, workRoot } = await offlineDaemon("comp-redact", rec, { credentialSeeds: [secret] });

    const result = await daemon.supervisor.run(
      { script: "async function run(){ return await agent('p'); }",
        scriptId: "redact", args: null, driverId: "rec", callerGrant: WRITE },
      WRITE,
    );
    expect(result.status).toBe("completed");
    // The seeded secret is scrubbed from the value the runtime admitted and returned.
    expect(JSON.stringify(result.value ?? null)).not.toContain(secret);

    // And it is absent from every framework-owned write under the run directory
    // (journal, report, cards, decisions) — the redactor reached each write site.
    const dir = runDir(workRoot, result.runId);
    const files = filesUnder(dir);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(readFileSync(file, "utf8")).not.toContain(secret);
    }
  });
});

describe("a real os-process driver is refused offline while the recording path runs (fail-closed)", () => {
  test("a production os-process driver is refused `execution-boundary-unavailable`; the in-process driver completes", async () => {
    const rec = new RecordingDriver();
    const { daemon } = await offlineDaemon("comp-gate", rec);

    // The in-process recording driver (trusted service configuration) runs.
    const ok = await daemon.supervisor.run(
      { script: "async function run(){ return await agent('p'); }",
        scriptId: "ok", args: null, driverId: "rec", callerGrant: WRITE },
      WRITE,
    );
    expect(ok.status).toBe("completed");
    expect(ok.value).toBe("rec:p");

    // A real os-process production driver (claude-cli) is refused fail-closed: the
    // default boundary is not os-enforced, so no worker is launched unconfined.
    let code: string | undefined;
    try {
      await daemon.supervisor.run(
        { script: "async function run(){ return await agent('p'); }",
          scriptId: "gated", args: null, driverId: "claude-cli", callerGrant: WRITE },
        WRITE,
      );
    } catch (err) {
      code = (err as { envelope?: { code?: string } }).envelope?.code;
    }
    expect(code).toBe("execution-boundary-unavailable");
  });
});

test("public creation refuses a registered recording driver selector", async () => {
  const rec = new RecordingDriver();
  const { daemon } = await offlineDaemon("public-driver-policy", rec);
  daemon.registerHostIntegration("composition-host", WRITE);
  // The host is attested at the CONNECTION (a session), not a self-presented wire string.
  const open = (opts: Parameters<typeof daemon.openControlClient>[0]) =>
    daemon.openControlClient({ ...opts, hostEvidence: "composition-host" });
  await expect(libraryRun("async function run(){ return 1; }", {
    open,
    params: { driverId: rec.id, scriptId: "explicit-driver" },
  })).rejects.toThrow("driver-ineligible");
  expect(rec.dispatched).toHaveLength(0);
});
