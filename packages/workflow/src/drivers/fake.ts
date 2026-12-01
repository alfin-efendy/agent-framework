// The `fake` driver (spec section 9.1).
//
// A deterministic, in-process driver for the normative fixtures and the replay
// lane. It records a **dispatch counter** to a file: one line per real
// `dispatch()` call, so a test can assert "zero new dispatches" across a replay
// prefix (fixture F12) and "exactly one dispatch of each operation" across two
// racing resumes (G-E). It never makes a model call, so the fixtures run offline
// and identically on Windows and Linux.
//
// Responses are scripted by prompt (or by a default function). A per-prompt
// `delayMs` lets a fixture make one call the slowest without any wall-clock
// dependence in the result (parallel still fills slots in input order, F5).

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import type { CapabilityRecord, ErrorEnvelope } from "@afw/schemas";
import { fakeTemplate } from "../capability.ts";
import type {
  AgentDriver,
  CancelResult,
  CheckerReceipt,
  DispatchRequest,
  DriverContext,
  OutputSource,
  Settlement,
  SideEffect,
} from "./types.ts";

/** A scripted fake response. */
export interface FakeResponse {
  /** `value` returns a result; `failure` records an error; `skip` skips the step. */
  readonly kind: "value" | "failure" | "skip";
  /** The result value for `kind: "value"` (object, string or explicit null). */
  readonly value?: unknown;
  /** The error envelope fields for `kind: "failure"`. */
  readonly failure?: Parameters<typeof makeErrorEnvelope>[0];
  /** Simulated latency; affects settlement order only, never the result slot. */
  readonly delayMs?: number;
  /** The side-effect status to report (default `none`, or `written` with a commit). */
  readonly sideEffect?: SideEffect;
  /** The branch an effect landed on (for `sideEffect: "written"`). */
  readonly branch?: string;
  /** The commit an effect landed on (for `sideEffect: "written"`). */
  readonly commit?: string;
  /** The worktree checker receipt the worker produced (for `sideEffect: "written"`). */
  readonly checkerReceipt?: CheckerReceipt;
  /** The durable backend handle the worker produced (for `sideEffect: "written"`). */
  readonly backendHandle?: string;
  readonly artifactPath?: string;
  /** Which structured-output rung to report as the accepted source (default `repair`). */
  readonly outputSource?: OutputSource;
  /**
   * The cumulative output-token count to report in `usage.outputTokens`, so the
   * supervisor can charge the shared-turn budget ledger a real debit at settlement
   * (spec 6.3/6.4, fixtures F30/F44). Omitted for a worker that reports no token meter.
   */
  readonly outputTokens?: number;
  /**
   * The model id the fake TRANSPORT reports for the turn (`Settlement.observedModel`),
   * standing in for a real transport's init or terminal evidence. It is trusted test
   * configuration, never derived from `value` (the worker payload); omitted, the fake
   * transport reports no model and the settlement carries none.
   */
  readonly observedModel?: string;
}

/** Configuration for a fake driver. */
export interface FakeDriverConfig {
  /** A file path the dispatch counter is appended to (one line per dispatch). */
  readonly counterPath?: string;
  /** Scripted responses keyed by prompt. */
  readonly responses?: Record<string, FakeResponse>;
  /** A fallback response producer for an unscripted prompt. */
  readonly defaultResponse?: (req: DispatchRequest) => FakeResponse;
  /**
   * The launch kind the fake driver reports (default `in-process`). A unit test
   * sets `os-process` to represent a REAL restricted dispatch, so it can prove the
   * supervisor refuses it fail-closed when no verified OS confinement is available
   * (review T11 finding B1). The fake driver never actually spawns a process.
   */
  readonly launch?: "os-process" | "in-process";
  /**
   * Declare the route METERED (spec 6.3): it reports a numeric cumulative
   * `usage.outputTokens` on every terminal settlement, so a settlement whose scripted
   * response omits `outputTokens` is telemetry loss at the supervisor (admission closes
   * until a verified recovery). Default false: an unmetered fake charges nothing.
   */
  readonly metered?: boolean;
  /**
   * Declare the route ENFORCING the per-call output cap (spec 4.3): it accepts
   * `DispatchRequest.outputCap` on the wire and never reports more output than that
   * cap (a scripted count above the cap is clamped at the cap). Default false: a
   * per-call `budget` on a non-enforcing fake is refused before dispatch.
   */
  readonly enforcesOutputCap?: boolean;
  /**
   * The route's trusted usage meter for telemetry recovery, keyed by prompt: each
   * `usageOf(opId)` lookup returns the next scripted cumulative reading for that
   * operation (a `final: false` reading is a partial one). Absent: no reading.
   */
  readonly usageFeed?: Record<string, ReadonlyArray<{ readonly outputTokens: number; readonly final: boolean }>>;
}

/** One dispatch as the route received it on the wire (the per-call cap included). */
export interface FakeWireRecord {
  readonly opId: string;
  readonly prompt: string;
  /** The output cap carried on the wire (`undefined` when the request carried none). */
  readonly outputCap: number | undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The deterministic in-process driver used by every offline fixture. */
export class FakeDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "0.0.0";
  /** In-process by default; a test may set `os-process` to model a restricted dispatch. */
  readonly launch: "os-process" | "in-process";
  /** The route reports numeric cumulative output-token usage on every settlement (spec 6.3). */
  readonly metered: boolean;
  /** The route enforces the per-call output cap carried on the wire (spec 4.3). */
  readonly enforcesOutputCap: boolean;
  /** Every dispatch as received on the wire, in order (the recorded per-call cap). */
  readonly wire: FakeWireRecord[] = [];
  /** The op ids this (owning) driver was asked to cancel, in order. */
  readonly cancelled: string[] = [];
  private readonly config: FakeDriverConfig;
  private readonly promptOf = new Map<string, string>();
  private readonly feedCursor = new Map<string, number>();

  constructor(config: FakeDriverConfig = {}) {
    this.config = config;
    this.launch = config.launch ?? "in-process";
    this.metered = config.metered === true;
    this.enforcesOutputCap = config.enforcesOutputCap === true;
  }

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return fakeTemplate(ctx.hostOS, ctx.model);
  }

  /** The number of dispatches recorded to the counter file so far. */
  dispatchCount(): number {
    const path = this.config.counterPath;
    if (!path || !existsSync(path)) return 0;
    const text = readFileSync(path, "utf8");
    return text.split("\n").filter((line) => line.trim().length > 0).length;
  }

  /** The op ids recorded to the counter file, in order. */
  dispatchedOpIds(): string[] {
    const path = this.config.counterPath;
    if (!path || !existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  private recordDispatch(req: DispatchRequest): void {
    if (this.config.counterPath) {
      appendFileSync(this.config.counterPath, `${req.opId}\n`);
    }
  }

  private resolveResponse(req: DispatchRequest): FakeResponse {
    const scripted = this.config.responses?.[req.prompt];
    if (scripted) return scripted;
    if (this.config.defaultResponse) return this.config.defaultResponse(req);
    // Default: free text echoing the prompt, or an object when a schema is set.
    if (req.schema) {
      return { kind: "value", value: { text: `fake:${req.prompt}` } };
    }
    return { kind: "value", value: `fake:${req.prompt}` };
  }

  async dispatch(req: DispatchRequest): Promise<Settlement> {
    // Record the dispatch at the fake driver BEFORE any latency, so the counter
    // reflects a dispatch that was actually issued.
    this.recordDispatch(req);
    this.wire.push({ opId: req.opId, prompt: req.prompt, outputCap: req.outputCap });
    this.promptOf.set(req.opId, req.prompt);
    const response = this.resolveResponse(req);
    if (response.delayMs && response.delayMs > 0) {
      await delay(response.delayMs);
    }

    const outputSource: OutputSource = response.outputSource ?? "repair";

    if (response.kind === "skip") {
      const failure = makeErrorEnvelope({
        code: "step-skipped",
        message: `the step for "${req.prompt}" was skipped`,
        remediation: "re-run the step with inputs that let it produce a result",
        retriable: true,
      });
      return this.failureSettlement(req, failure, outputSource, response.sideEffect, response.observedModel);
    }
    if (response.kind === "failure") {
      const failure: ErrorEnvelope = makeErrorEnvelope(
        response.failure ?? {
          code: "driver-terminal-failure",
          message: `the driver terminally failed for "${req.prompt}"`,
          remediation: "inspect the driver logs and retry the dispatch",
          retriable: true,
        },
      );
      return this.failureSettlement(req, failure, outputSource, response.sideEffect, response.observedModel);
    }

    const sideEffect: SideEffect = response.sideEffect ?? "none";
    // An enforcing route stops generation at the wire cap, so it never reports more.
    const outputTokens = response.outputTokens !== undefined && this.enforcesOutputCap && req.outputCap !== undefined
      ? Math.min(response.outputTokens, req.outputCap)
      : response.outputTokens;
    return {
      opId: req.opId,
      outcome: "value",
      value: response.value ?? null,
      usage: { driver: "fake", ...(outputTokens !== undefined ? { outputTokens } : {}) },
      sideEffect,
      outputSource,
      ...(response.branch ? { branch: response.branch } : {}),
      ...(response.commit ? { commit: response.commit } : {}),
      ...(response.checkerReceipt ? { checkerReceipt: response.checkerReceipt } : {}),
      ...(response.artifactPath ? { artifactPath: response.artifactPath } : {}),
      ...(response.backendHandle ? { backendHandle: response.backendHandle } : {}),
      ...(response.observedModel !== undefined ? { observedModel: response.observedModel } : {}),
      raw: { fake: true, prompt: req.prompt },
    };
  }

  private failureSettlement(
    req: DispatchRequest,
    failure: ErrorEnvelope,
    outputSource: OutputSource,
    sideEffect: SideEffect = "none",
    observedModel?: string,
  ): Settlement {
    // A denied write is a real, recorded outcome: preserve `denied` (and `pending`)
    // rather than flattening every failure to `none`, so G-C evidence survives.
    const effect: SideEffect = sideEffect === "denied" || sideEffect === "pending" ? sideEffect : "none";
    return {
      opId: req.opId,
      outcome: "failure",
      failure,
      usage: { driver: "fake" },
      sideEffect: effect,
      outputSource,
      ...(observedModel !== undefined ? { observedModel } : {}),
      raw: { fake: true, prompt: req.prompt, failure: true },
    };
  }

  async cancel(opId: string): Promise<CancelResult> {
    this.cancelled.push(opId);
    return { opId, cancelled: "best-effort" };
  }

  /**
   * The route's trusted usage meter (spec 6.3 recovery): the next scripted cumulative
   * reading for the operation's prompt, or undefined when none is scripted.
   */
  async usageOf(opId: string): Promise<{ opId: string; outputTokens: number; final: boolean } | undefined> {
    const prompt = this.promptOf.get(opId);
    const feed = prompt !== undefined ? this.config.usageFeed?.[prompt] : undefined;
    if (!feed) return undefined;
    const index = this.feedCursor.get(opId) ?? 0;
    const reading = feed[Math.min(index, feed.length - 1)];
    this.feedCursor.set(opId, index + 1);
    return reading ? { opId, outputTokens: reading.outputTokens, final: reading.final } : undefined;
  }
}
