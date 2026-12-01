// The QuickJS-NG WebAssembly sandbox (spec section 4).
//
// Workflow scripts run in QuickJS-NG compiled to WebAssembly — real isolation
// with memory and interrupt limits — because the read-only-caller proof must
// rest on a real boundary, not a permissive `node:vm`. The sandbox confines the
// **workflow script only**; the agent/harness worker processes that `agent()`
// dispatches run outside it, behind the separate OS execution boundary.
//
// The exposed surface is the full Workflow script API: `meta`, `args`, `agent()`,
// `parallel()`, `pipeline()`, `workflow()` (one nesting level), `budget` and
// `log()`. A SYNTAX-LEVEL static preflight (see `preflight.ts`) runs BEFORE the
// module is evaluated, so non-literal `meta` and banned nondeterminism are
// rejected with zero dispatch, even when they would only be reached after an
// earlier `agent()` call. The ledger (budget) and the scheduler/admission cap are
// INJECTED through the host callbacks; the sandbox only exposes the seam.
//
// `agent()` and `workflow()` are asynchronous across the host boundary: they
// return a guest promise the host settles when the driver/child returns. The
// event loop is pumped by resolving the in-flight host tasks and running the
// guest's pending jobs until the top-level promise settles.

import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import type { QuickJSContext, QuickJSHandle, QuickJSWASMModule } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-ng-wasmfile-release-sync";
import type { Redactor } from "@afw/compaction";
import type { LogicalPosition } from "../journal/identities.ts";
import { SANDBOX_PRELUDE } from "./prelude.ts";
import { hostToQuickJS } from "./marshal.ts";
import { preflightScript } from "./preflight.ts";
import { assertAuthorSchemaValid } from "../structured/author-schema.ts";
import { MAX_GROUP_ITEMS, MAX_NESTING_DEPTH } from "../contracts/limits.ts";
import { isRoutingLabel } from "../routing/label.ts";

let modulePromise: Promise<QuickJSWASMModule> | undefined;

/** Load (once) the QuickJS-NG WebAssembly module used for every sandbox run. */
export async function loadQuickJS(): Promise<QuickJSWASMModule> {
  if (modulePromise === undefined) {
    modulePromise = newQuickJSWASMModuleFromVariant(
      variant as Parameters<typeof newQuickJSWASMModuleFromVariant>[0],
    );
  }
  return modulePromise;
}

/** One `agent()` call marshalled out of the sandbox. */
export interface AgentCall {
  /** The resolved prompt. */
  readonly prompt: string;
  /**
   * The verbatim options object (may carry `schema`, `model`, `effort`, `phase`,
   * `peer`, ...). It is journaled and hashed into the call's input identity (spec 6.1),
   * so an admitted `peer` label is part of that identity.
   */
  readonly opts: Record<string, unknown>;
  /** Position in the call structure, assigned when `agent()` is invoked. */
  readonly callIndex: number;
  readonly position: LogicalPosition;
  /**
   * The cross-model `peer` label the call declared (spec 11), present only when the
   * call carries one, and only after the sandbox admitted it as a well-formed routing
   * label (`isRoutingLabel`). It equals `opts.peer`; the trusted side resolves it.
   */
  readonly peer?: string;
}

/** One child `workflow()` call marshalled out of the sandbox. */
export interface WorkflowCall {
  /** The child workflow source. */
  readonly script: string;
  /** The verbatim child args value. */
  readonly args: unknown;
  /** The verbatim child options object (may carry `permissions`, `budget`, ...). */
  readonly opts: Record<string, unknown>;
  /** Position in the call structure, assigned when `workflow()` is invoked. */
  readonly callIndex: number;
  readonly position: LogicalPosition;
}

/** The host's reply to an `agent()` or child `workflow()` call. A terminal failure/skip is `ok: false`. */
export type AgentReply = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

/** The host the sandbox dispatches `agent()`, `workflow()`, `budget` and `log()` to. */
export interface SandboxHost {
  /** Receiver-owned inspection policy for inputs, diagnostics, logs and delivery. */
  redactor: Redactor;
  /** Ordered completion of every parallel slot or pipeline stage, including pure stages. */
  groupOutcome?(event: {position: LogicalPosition; order: number; outcome: "value" | "null" | "failed"}): void;
  /** Dispatch one `agent()` call and settle it (never throws for a worker failure). */
  dispatch(call: AgentCall): Promise<AgentReply>;
  /**
   * A synchronous pre-dispatch admission gate (the injected budget ledger and
   * agent-count scheduler). Called at the `agent()` call site BEFORE any dispatch
   * is scheduled; throwing refuses the call before dispatch (budget exhaustion,
   * the per-tree agent cap, a per-call `budget` cap) so no dispatch is issued.
   */
  admit(call: AgentCall): void;
  /** Invoke a child workflow (one nesting level). Absent, `workflow()` is unavailable. */
  workflow?(call: WorkflowCall): Promise<AgentReply>;
  /** Supply all three budget operations together. An unconfigured read is refused. */
  budgetTotal?(): number | null;
  /** Record a script-visible spend read, returning a count or throwing a typed fault. */
  budgetSpent?(): number;
  /** Record a script-visible remaining balance, including Infinity for an unbounded ledger. */
  budgetRemaining?(): number;
  /** Record one `log()` call's verbatim arguments in call order. Absent → recorded in the result only. */
  log?(args: readonly unknown[]): void;
  /**
   * Optionally redact secrets (run capability / child-credential tokens, scoped
   * worker-env values) from a diagnostic string before it is surfaced to the guest.
   * The run redactor independently inspects the result.
   */
  redactDiagnostic?(text: string): string;
}

/** Options bounding a sandbox run. */
export interface SandboxOptions {
  /** Memory limit in bytes (default 32 MiB). */
  readonly memoryLimitBytes?: number;
  /** Maximum cumulative compute between host yields, in ms (default 5000). */
  readonly interruptAfterMs?: number;
  /**
   * The nesting depth of THIS script: 0 for a top-level run, 1 for a child
   * invoked via `workflow()`. A script at `MAX_NESTING_DEPTH` (1) is denied
   * `workflow()`, so the one-nesting-level rule holds and the authenticated
   * child-creation routes cannot reset it (spec 4.1, 6.6).
   */
  readonly nestingDepth?: number;
  readonly parentPath?: string;
}

/** The result of running a workflow script in the sandbox. */
export interface SandboxRunResult {
  /** The `meta` value the script declared (pure data), or undefined. */
  readonly meta: unknown;
  /** The resolved value of the workflow entrypoint, when it succeeded. */
  readonly value?: unknown;
  /** True when the script threw or rejected (banned nondeterminism, bad schema, preflight). */
  readonly failed: boolean;
  /** The error message when `failed`. */
  readonly error?: string;
  /** True when the failure was an invalid output schema (rejected before dispatch). */
  readonly invalidSchema?: boolean;
  /** True when the failure was the static preflight (rejected before evaluation). */
  readonly preflightFailed?: boolean;
  /** The `log()` lines recorded in call order (each is the call's verbatim arguments). */
  readonly diagnostics?: readonly string[];
  readonly logs?: readonly (readonly unknown[])[];
}

const DEFAULT_MEMORY_LIMIT = 32 * 1024 * 1024;
const DEFAULT_INTERRUPT_MS = 5000;

function wrapScript(prepared: string): string {
  return `(function () { "use strict";\n${prepared}\nreturn typeof run === 'function' ? run : globalThis.__afw_default; })()`;
}

function admittedArgs(host: SandboxHost, value: unknown): unknown {
  try {
    const inspected = host.redactor.admitArgs(value);
    if (inspected.kind === "admitted") {
      const snapshot: unknown = structuredClone(inspected.value);
      if (host.redactor.admitArgs(snapshot).kind === "admitted") return snapshot;
    }
  } catch { /* Inspection failures carry no input or exception into diagnostics. */ }
  throw new Error("credential-bearing-input");
}

/**
 * Run a workflow `source` in a fresh QuickJS sandbox. `args` is marshalled in as
 * the global `args`. The static preflight runs first (zero dispatch on rejection),
 * then the module is evaluated with only the deterministic prelude in scope, and
 * finally the host callbacks are installed and the entrypoint is invoked.
 */
export async function runSandbox(
  source: string,
  args: unknown,
  host: SandboxHost,
  opts: SandboxOptions = {},
): Promise<SandboxRunResult> {
  // Static preflight BEFORE any evaluation (spec 4.2): a rejection issues zero
  // dispatch and never creates a sandbox context.
  let input: unknown;
  try { input = admittedArgs(host, args ?? null); }
  catch { return { meta: undefined, failed: true, error: "credential-bearing-input", logs: [] }; }
  const depth = opts.nestingDepth ?? 0;
  const parent = opts.parentPath ?? "root";
  if (!Number.isInteger(depth) || depth < 0 || depth > MAX_NESTING_DEPTH ||
      (depth === 0) !== (parent === "root") || !/^[^/@\0]+$/.test(parent)) {
    return { meta: undefined, failed: true, error: "sandbox-parent-path-required", logs: [] };
  }
  const meter = [host.budgetSpent, host.budgetRemaining, host.budgetTotal];
  if (!host.admit || (meter.some(Boolean) && !meter.every(Boolean))) {
    return { meta: undefined, failed: true, error: "sandbox-admission-unavailable", logs: [] };
  }
  const preflight = preflightScript(source);
  if (!preflight.ok) {
    const error = preflight.error ?? "the workflow script failed the static preflight (spec 4.2).";
    return { meta: undefined, failed: true, error, preflightFailed: true, logs: [] };
  }

  const quickjs = await loadQuickJS();
  const ctx: QuickJSContext = quickjs.newContext();
  const inflight = new Set<Promise<void>>();
  const logs: (readonly unknown[])[] = [];
  const diagnostics: string[] = [];
  let nextCallIndex = 0;
  let deadline = Date.now() + (opts.interruptAfterMs ?? DEFAULT_INTERRUPT_MS);

  const redact = (text: string): string => {
    try {
      const projected = host.redactor.project(host.redactDiagnostic?.(text) ?? text, "log");
      if (projected.kind === "admitted") return projected.value;
    } catch { /* Only a constant diagnostic crosses a failed boundary. */ }
    return "diagnostic-unavailable";
  };

  /** Set a numeric guest global. */
  const setGlobalNumber = (name: string, value: number): void => {
    const handle = ctx.newNumber(value);
    ctx.setProp(ctx.global, name, handle);
    handle.dispose();
  };

  try {
    ctx.runtime.setMemoryLimit(opts.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT);
    ctx.runtime.setInterruptHandler(() => Date.now() > deadline);

    // Install `args`.
    const argsHandle = hostToQuickJS(ctx, input);
    ctx.setProp(ctx.global, "args", argsHandle);
    argsHandle.dispose();

    // Run constants the prelude reads at call time (item limit, nesting depth).
    setGlobalNumber("__afw_max_group_items", MAX_GROUP_ITEMS);
    setGlobalNumber("__afw_max_nesting_depth", MAX_NESTING_DEPTH);
    setGlobalNumber("__afw_nesting_depth", depth);

    // Run the prelude (bans + the full API as deterministic guest code). The host
    // callbacks it composes are NOT yet installed, so top-level code and `meta`
    // cannot reach an effect.
    const preludeResult = ctx.evalCode(SANDBOX_PRELUDE);
    if (preludeResult.error) {
      const message = String(ctx.dump(preludeResult.error));
      preludeResult.error.dispose();
      return { meta: undefined, failed: true, error: `sandbox prelude failed: ${message}`, logs };
    }
    preludeResult.value.dispose();

    const meta = preflight.meta;
    const literal = hostToQuickJS(ctx, meta ?? null);
    ctx.setProp(ctx.global, "__afw_meta_literal", literal);
    literal.dispose();
    const freezeResult = ctx.evalCode("__afw_freeze_meta(__afw_meta_literal)");
    if (freezeResult.error) {
      freezeResult.error.dispose();
      throw new Error("Could not bind the declared metadata.");
    }
    freezeResult.value.dispose();
    const evalResult = ctx.evalCode(wrapScript(preflight.source!), "workflow.js");
    if (evalResult.error) {
      const message = errorMessage(ctx.dump(evalResult.error));
      evalResult.error.dispose();
      return { ...classifyFailure(meta, redact(message)), logs, diagnostics };
    }
    const runHandle = evalResult.value;
    if (ctx.typeof(runHandle) !== "function") {
      runHandle.dispose();
      return {
        meta,
        failed: true,
        error:
          "the workflow script must define `run(args)` or an `export default` function; none was found.",
        logs,
      };
    }

    // Publish the declared phases for the prelude's phase validation.
    const phases =
      meta && typeof meta === "object" && Array.isArray((meta as { phases?: unknown }).phases)
        ? ((meta as { phases: unknown[] }).phases)
        : null;
    const phasesHandle = hostToQuickJS(ctx, phases);
    ctx.setProp(ctx.global, "__afw_phases", phasesHandle);
    phasesHandle.dispose();

    // Install the host callbacks (only now, so the entrypoint — not top-level code
    // or `meta` — can reach an effect).
    installHostCallbacks(ctx, host, {
      inflight,
      logs,
      redact,
      nextCallIndex: () => nextCallIndex++,
      parentPath: parent,
      diagnostics,
    });

    const argsForRun = hostToQuickJS(ctx, input);
    const callResult = ctx.callFunction(runHandle, ctx.undefined, argsForRun);
    argsForRun.dispose();
    runHandle.dispose();
    if (callResult.error) {
      const message = errorMessage(ctx.dump(callResult.error));
      callResult.error.dispose();
      return { ...classifyFailure(meta, redact(message)), logs, diagnostics };
    }

    const hostResultPromise = ctx.resolvePromise(callResult.value);
    callResult.value.dispose();

    // Pump: run guest jobs, then wait for the next in-flight host task, until the
    // top-level promise settles.
    deadline = Date.now() + (opts.interruptAfterMs ?? DEFAULT_INTERRUPT_MS);
    ctx.runtime.executePendingJobs();
    while (inflight.size > 0) {
      await Promise.race([...inflight]);
      deadline = Date.now() + (opts.interruptAfterMs ?? DEFAULT_INTERRUPT_MS);
      ctx.runtime.executePendingJobs();
    }

    const settled = await hostResultPromise;
    if (settled.error) {
      const message = errorMessage(ctx.dump(settled.error));
      settled.error.dispose();
      return { ...classifyFailure(meta, redact(message)), logs, diagnostics };
    }
    const value = ctx.dump(settled.value);
    settled.value.dispose();
    if (value === undefined) return { meta, failed: false, logs, diagnostics };
    const projection = host.redactor.project(value, "host-chat");
    if (projection.kind !== "admitted") return { meta, failed: true, error: "delivery-projection-failed", logs, diagnostics };
    return { meta, failed: false, value: projection.value, logs, diagnostics };
  } finally {
    // No guest jobs run during terminal cleanup. Already-issued host callbacks
    // finish and release their deferred handles while the context is still live.
    await Promise.allSettled([...inflight]);
    ctx.dispose();
  }
}

/** Extract an error message from a dumped guest error (object with `message`, or a value). */
function errorMessage(dumped: { message?: unknown } | string | unknown): string {
  if (typeof dumped === "object" && dumped && "message" in dumped) {
    return String((dumped as { message: unknown }).message);
  }
  return String(dumped);
}

interface HostCallbackContext {
  readonly inflight: Set<Promise<void>>;
  readonly logs: (readonly unknown[])[];
  readonly redact: (text: string) => string;
  readonly nextCallIndex: () => number;
  readonly parentPath: string;
  readonly diagnostics: string[];
}

/** Install `agent`, `workflow`, `budget` and `log` host callbacks as guest globals. */
function installHostCallbacks(
  ctx: QuickJSContext,
  host: SandboxHost,
  cb: HostCallbackContext,
): void {
  const track = (task: Promise<void>): void => {
    cb.inflight.add(task);
    void task.finally(() => cb.inflight.delete(task));
  };

  const position = (handle: QuickJSHandle): LogicalPosition => ({
    ...(ctx.dump(handle) as Omit<LogicalPosition, "parentPath">), parentPath: cb.parentPath,
  });
  if (host.groupOutcome) {
    let order = 0;
    const groupFn = ctx.newFunction("__afw_group_host", (handle, outcome) => {
      host.groupOutcome!({ position: position(handle), order: order++,
        outcome: ctx.getString(outcome) as "value" | "null" | "failed" });
    });
    ctx.setProp(ctx.global, "__afw_group_host", groupFn);
    groupFn.dispose();
  }
  function delivered(value: unknown): unknown {
    const projected = host.redactor.project(value, "model-delivery");
    if (projected.kind !== "admitted") throw new Error("delivery-projection-failed");
    return projected.value;
  }

  // agent(prompt, opts) — pre-dispatch schema rejection and admission, then dispatch.
  const agentFn = ctx.newFunction("__afw_agent_host", (promptHandle, optsHandle, positionHandle) => {
    const prompt = String(ctx.dump(promptHandle));
    const opts =
      optsHandle && ctx.typeof(optsHandle) === "object"
        ? (ctx.dump(optsHandle) as Record<string, unknown>)
        : {};
    // Reject an invalid output schema BEFORE any dispatch (F6). A thrown host
    // Error is converted to a guest exception at the `agent()` call site.
    if (opts && "schema" in opts && opts["schema"] !== undefined) {
      assertAuthorSchemaValid(opts["schema"]);
    }
    if ("budget" in opts && !host.budgetTotal) throw new Error("sandbox-budget-unavailable");
    // The cross-model `peer` (spec 11) must be a well-formed routing label; anything
    // else is refused at the call site BEFORE admission, so it costs zero dispatches.
    const peer = admittedPeer(opts);
    const call: AgentCall = {
      prompt, opts, callIndex: cb.nextCallIndex(), position: position(positionHandle), ...(peer !== undefined ? { peer } : {}),
    };
    // Pre-dispatch admission (injected budget ledger + agent-count cap). Throwing
    // refuses the call before any dispatch is scheduled (F19, F25, F39).
    host.admit(call);
    const deferred = ctx.newPromise();
    track(
      (async () => {
        try {
          const reply = await host.dispatch(call);
          const outValue = reply.ok ? reply.value ?? null : null;
          const outHandle = hostToQuickJS(ctx, delivered(outValue));
          deferred.resolve(outHandle);
          outHandle.dispose();
        } catch (err) {
          const errHandle = ctx.newString(cb.redact(`agent dispatch failed internally: ${String(err)}`));
          deferred.reject(errHandle);
          errHandle.dispose();
        }
      })(),
    );
    return deferred.handle;
  });
  ctx.setProp(ctx.global, "__afw_agent_host", agentFn);
  agentFn.dispose();

  // workflow(script, args, opts) — a child workflow (the depth guard is in the prelude).
  const workflowFn = ctx.newFunction("__afw_workflow_host", (scriptHandle, argsHandle, optsHandle, positionHandle) => {
    if (!host.workflow) {
      throw new Error("workflow() is not available: no child-workflow host is configured.");
    }
    const script = String(ctx.dump(scriptHandle));
    const childArgs = admittedArgs(host, argsHandle ? ctx.dump(argsHandle) : null);
    const opts =
      optsHandle && ctx.typeof(optsHandle) === "object"
        ? (ctx.dump(optsHandle) as Record<string, unknown>)
        : {};
    const call: WorkflowCall = { script, args: childArgs, opts, callIndex: cb.nextCallIndex(), position: position(positionHandle) };
    const workflow = host.workflow.bind(host);
    const deferred = ctx.newPromise();
    track(
      (async () => {
        try {
          const reply = await workflow(call);
          if (reply.ok) {
            const outHandle = hostToQuickJS(ctx, delivered(reply.value ?? null));
            deferred.resolve(outHandle);
            outHandle.dispose();
          } else {
            const errHandle = ctx.newString(cb.redact("child workflow failed terminally."));
            deferred.reject(errHandle);
            errHandle.dispose();
          }
        } catch (err) {
          const errHandle = ctx.newString(cb.redact(`child workflow failed internally: ${String(err)}`));
          deferred.reject(errHandle);
          errHandle.dispose();
        }
      })(),
    );
    return deferred.handle;
  });
  ctx.setProp(ctx.global, "__afw_workflow_host", workflowFn);
  workflowFn.dispose();

  // budget.spent() / budget.remaining() — ordered observations; may throw a typed fault.
  for (const [name, read] of [
    ["__afw_budget_spent", host.budgetSpent],
    ["__afw_budget_remaining", host.budgetRemaining],
    ["__afw_budget_total", host.budgetTotal],
  ] as const) {
    const fn = ctx.newFunction(name, () => {
      if (!read) throw new Error("sandbox-budget-unavailable");
      const amount = read.call(host);
      return amount === null ? ctx.null : ctx.newNumber(amount);
    });
    ctx.setProp(ctx.global, name, fn);
    fn.dispose();
  }

  // log(...args) — record in call order, relay verbatim, no control-flow effect.
  const logFn = ctx.newFunction("__afw_log_host", (argsHandle) => {
    const args = argsHandle ? (ctx.dump(argsHandle) as unknown[]) : [];
    const line = Array.isArray(args) ? args : [args];
    try {
      const projected = host.redactor.project(line, "log");
      if (projected.kind !== "admitted") throw new Error();
      cb.logs.push(projected.value);
      host.log?.(structuredClone(projected.value));
    } catch {
      cb.diagnostics.push("log-delivery-failed");
    }
  });
  ctx.setProp(ctx.global, "__afw_log_host", logFn);
  logFn.dispose();
}

/** The message a malformed `peer` option is refused with (a script error, never a family refusal). */
export const INVALID_PEER_MESSAGE =
  "invalid cross-model peer: the `peer` option must be a routing label (a profile, route or pinned-model name)";

/** The admitted `peer` label of an `agent()` call's options, or `undefined` when it declares none (throws when malformed). */
function admittedPeer(opts: Record<string, unknown>): string | undefined {
  if (!Object.hasOwn(opts, "peer")) return undefined;
  const peer = opts["peer"];
  if (!isRoutingLabel(peer)) throw new Error(INVALID_PEER_MESSAGE);
  return peer;
}

function classifyFailure(meta: unknown, message: string): SandboxRunResult {
  const invalidSchema = message.includes("invalid output schema");
  return {
    meta,
    failed: true,
    error: message,
    ...(invalidSchema ? { invalidSchema: true } : {}),
  };
}
