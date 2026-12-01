// The recording writer of the GATE-3 REHEARSAL (offline; never counts toward a real leg).
//
// A checkout-only, in-process writer driver that requires fenced capture: on dispatch
// it appends one line to a DURABLE dispatch log shared by every process of the scene
// (independent of any supervisor journal, so a redispatch by a resuming process is
// counted), then writes its scripted files into its assigned checkout and returns a
// text payload. It never captures, verifies, publishes or merges: the supervisor does,
// on the trusted side. It carries no provider handle and no key.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  fakeTemplate,
  type AgentDriver,
  type CancelResult,
  type DispatchRequest,
  type DriverContext,
  type Settlement,
} from "@afw/workflow";
import type { CapabilityRecord } from "@afw/schemas";

/** One scripted writer response, keyed by the agent() prompt. */
export interface WriterResponse {
  /** Files written into the assigned checkout. */
  readonly files: Readonly<Record<string, string>>;
  /** The text payload returned (advisory: the trusted side derives the effect). */
  readonly value: string;
}

/** One line of the durable dispatch log. */
export interface DispatchLogEntry {
  readonly driver: string;
  readonly prompt: string;
  readonly opId: string;
  readonly attemptId: string;
  readonly pid: number;
}

export class RecordingWriter implements AgentDriver {
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly requiresFencedCapture = true;

  constructor(
    readonly id: string,
    private readonly responses: Readonly<Record<string, WriterResponse>>,
    private readonly dispatchLog: string,
  ) {}

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return fakeTemplate(ctx.hostOS, ctx.model);
  }

  async dispatch(req: DispatchRequest): Promise<Settlement> {
    const entry: DispatchLogEntry = { driver: this.id, prompt: req.prompt, opId: req.opId, attemptId: req.attemptId, pid: process.pid };
    mkdirSync(path.dirname(this.dispatchLog), { recursive: true });
    appendFileSync(this.dispatchLog, JSON.stringify(entry) + "\n", "utf8");
    const response = this.responses[req.prompt];
    if (!response) {
      return { opId: req.opId, outcome: "failure", usage: {}, sideEffect: "none", outputSource: "text", raw: { unscripted: true },
        failure: { code: "driver-failure", message: "the recording writer has no scripted response", remediation: "script the prompt", retriable: false } } as Settlement;
    }
    for (const [name, content] of Object.entries(response.files)) {
      const target = path.join(req.worktree.path, name);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content, "utf8");
    }
    return { opId: req.opId, outcome: "value", value: response.value, usage: { driver: this.id }, sideEffect: "written",
      outputSource: "text", raw: { recording: true } };
  }

  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

/** Read the durable dispatch log (every process of the scene). */
export function readDispatchLog(file: string): DispatchLogEntry[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim().length > 0).map((l) => JSON.parse(l) as DispatchLogEntry);
}
