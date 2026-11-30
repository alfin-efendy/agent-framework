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
import type { QuickJSContext, QuickJSWASMModule } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-ng-wasmfile-release-sync";
import { SANDBOX_PRELUDE } from "./prelude.ts";
import { hostToQuickJS } from "./marshal.ts";
import { preflightScript } from "./preflight.ts";
import { assertAuthorSchemaValid } from "../structured/author-schema.ts";
import { MAX_GROUP_ITEMS, MAX_NESTING_DEPTH } from "../contracts/limits.ts";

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
  /** The verbatim options object (may carry `schema`, `model`, `effort`, `phase`, ...). */
  readonly opts: Record<string, unknown>;
  /** Position in the call structure, assigned when `agent()` is invoked. */
  readonly callIndex: number;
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
}

/** The host's reply to an `agent()` or child `workflow()` call. A terminal failure/skip is `ok: false`. */
export type AgentReply = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

/** The host the sandbox dispatches `agent()`, `workflow()`, `budget` and `log()` to. */
export interface SandboxHost {
  /** Dispatch one `agent()` call and settle it (never throws for a worker failure). */
  dispatch(call: AgentCall): Promise<AgentReply>;
  /**
   * A synchronous pre-dispatch admission gate (the injected budget ledger and
   * agent-count scheduler). Called at the `agent()` call site BEFORE any dispatch
   * is scheduled; throwing refuses the call before dispatch (budget exhaustion,
   * the per-tree agent cap, a per-call `budget` cap) so no dispatch is issued.
   * Absent, no pre-dispatch admission is applied by the sandbox.
   */
  admit?(call: AgentCall): void;
  /** Invoke a child workflow (one nesting level). Absent, `workflow()` is unavailable. */
  workflow?(call: WorkflowCall): Promise<AgentReply>;
  /** The run's token budget total (number) or `null` for no target. Absent → `null`. */
  budgetTotal?(): number | null;
  /** The accounted output tokens spent; an ordered observation. Absent → `0`. May throw a typed fault. */
  budgetSpent?(): number;
  /** The remaining balance (a number, or `Infinity` when unbounded). Absent → `Infinity`. May throw. */
  budgetRemaining?(): number;
  /** Record one `log()` call's verbatim arguments in call order. Absent → recorded in the result only. */
  log?(args: readonly unknown[]): void;
  /**
   * Optionally redact secrets (run capability / child-credential tokens, scoped
   * worker-env values) from a diagnostic string before it is surfaced to the guest.
   * Absent, the diagnostic is used verbatim.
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
  readonly logs?: readonly (readonly unknown[])[];
}

const DEFAULT_MEMORY_LIMIT = 32 * 1024 * 1024;
const DEFAULT_INTERRUPT_MS = 5000;

/**
 * Accept the ESM entrypoint shape a workflow file uses (`export const meta`,
 * `export default async function () {}`) alongside the plain `function run(args)`
 * form, by rewriting module syntax to classic-script declarations the QuickJS
 * sandbox evaluates. The default export becomes the `run` entrypoint when no
 * named `run` is present. Only `export`/entrypoint shaping is touched; the body
 * is unchanged.
 */
export function normalizeEntrypoint(source: string): string {
  let s = source;
  // `export default (async) function` → assign the default to a well-known global.
  s = s.replace(
    /\bexport\s+default\s+(async\s+)?function\b/g,
    (_m, asyncKw: string | undefined) =>
      `globalThis.__afw_default = ${asyncKw ? "async " : ""}function`,
  );
  // `export default <anything else>` (an arrow, a reference, an expression).
  s = s.replace(/\bexport\s+default\s+/g, "globalThis.__afw_default = ");
  // Strip the `export` keyword from named declarations, keeping the declaration.
  s = s.replace(/\bexport\s+(async\s+function|function|const|let|var|class)\b/g, "$1");
  // Drop re-export / named-export statements that declare nothing runnable.
  s = s.replace(/\bexport\s*\{[^}]*\}\s*(from\s*['"][^'"]*['"])?\s*;?/g, "");
  s = s.replace(/\bexport\s+\*\s+(as\s+\w+\s+)?from\s*['"][^'"]*['"]\s*;?/g, "");
  return s;
}

function wrapScript(source: string): string {
  return (
    `(function () {\n${normalizeEntrypoint(source)}\n` +
    `return { __meta: (typeof meta !== 'undefined' ? meta : undefined), ` +
    `__run: (typeof run !== 'undefined' ? run : ` +
    `(typeof globalThis.__afw_default !== 'undefined' ? globalThis.__afw_default : undefined)) };\n})()`
  );
}

/**
 * True when `value` is a pure JSON-shaped literal (defence in depth behind the
 * static preflight): object, array, string, finite number, boolean or null.
 */
function isPureData(value: unknown, depth = 0): boolean {
  if (depth > 256) return false;
  if (value === null) return true;
  const t = typeof value;
  if (t === "string" || t === "boolean") return true;
  if (t === "number") return Number.isFinite(value as number);
  if (Array.isArray(value)) return value.every((v) => isPureData(v, depth + 1));
  if (t === "object") {
    return Object.values(value as Record<string, unknown>).every((v) =>
      isPureData(v, depth + 1),
    );
  }
  return false;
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
  const preflight = preflightScript(source);
  if (!preflight.ok) {
    const error = preflight.error ?? "the workflow script failed the static preflight (spec 4.2).";
    return { meta: undefined, failed: true, error, preflightFailed: true, logs: [] };
  }

  const quickjs = await loadQuickJS();
  const ctx: QuickJSContext = quickjs.newContext();
  const inflight = new Set<Promise<void>>();
  const logs: (readonly unknown[])[] = [];
  let nextCallIndex = 0;
  let deadline = Date.now() + (opts.interruptAfterMs ?? DEFAULT_INTERRUPT_MS);

  const redact = (text: string): string => (host.redactDiagnostic ? host.redactDiagnostic(text) : text);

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
    const argsHandle = hostToQuickJS(ctx, args);
    ctx.setProp(ctx.global, "args", argsHandle);
    argsHandle.dispose();

    // Run constants the prelude reads at call time (item limit, nesting depth).
    setGlobalNumber("__afw_max_group_items", MAX_GROUP_ITEMS);
    setGlobalNumber("__afw_max_nesting_depth", MAX_NESTING_DEPTH);
    setGlobalNumber("__afw_nesting_depth", opts.nestingDepth ?? 0);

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

    // Evaluate the user script, capturing `meta` and the entrypoint.
    const evalResult = ctx.evalCode(wrapScript(source), "workflow.js");
    if (evalResult.error) {
      const message = String(ctx.dump(evalResult.error));
      evalResult.error.dispose();
      return { ...classifyFailure(undefined, message), logs };
    }
    const captured = evalResult.value;
    const metaHandle = ctx.getProp(captured, "__meta");
    let meta: unknown;
    try {
      meta = ctx.dump(metaHandle);
    } catch (err) {
      metaHandle.dispose();
      captured.dispose();
      return {
        meta: undefined,
        failed: true,
        error: `meta must be a pure data literal; reading it raised: ${String(err)}`,
        logs,
      };
    }
    metaHandle.dispose();

    // Defence in depth behind the static preflight: a non-data `meta` is rejected
    // before the workflow body runs, so no dispatch is ever issued.
    if (meta !== undefined && !isPureData(meta)) {
      captured.dispose();
      return {
        meta: undefined,
        failed: true,
        error: "meta must be a pure data literal (no functions, getters or effects).",
        logs,
      };
    }

    const runHandle = ctx.getProp(captured, "__run");
    captured.dispose();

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
    });

    const argsForRun = hostToQuickJS(ctx, args);
    const callResult = ctx.callFunction(runHandle, ctx.undefined, argsForRun);
    argsForRun.dispose();
    runHandle.dispose();
    if (callResult.error) {
      const message = errorMessage(ctx.dump(callResult.error));
      callResult.error.dispose();
      return { ...classifyFailure(meta, message), logs };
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
      return { ...classifyFailure(meta, message), logs };
    }
    const value = ctx.dump(settled.value);
    settled.value.dispose();
    return { meta, failed: false, value, logs };
  } finally {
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

  // agent(prompt, opts) — pre-dispatch schema rejection and admission, then dispatch.
  const agentFn = ctx.newFunction("__afw_agent_host", (promptHandle, optsHandle) => {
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
    const call: AgentCall = { prompt, opts, callIndex: cb.nextCallIndex() };
    // Pre-dispatch admission (injected budget ledger + agent-count cap). Throwing
    // refuses the call before any dispatch is scheduled (F19, F25, F39).
    if (host.admit) host.admit(call);
    const deferred = ctx.newPromise();
    track(
      (async () => {
        try {
          const reply = await host.dispatch(call);
          const outValue = reply.ok ? reply.value ?? null : null;
          const outHandle = hostToQuickJS(ctx, outValue);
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
  const workflowFn = ctx.newFunction("__afw_workflow_host", (scriptHandle, argsHandle, optsHandle) => {
    if (!host.workflow) {
      throw new Error("workflow() is not available: no child-workflow host is configured.");
    }
    const script = String(ctx.dump(scriptHandle));
    const childArgs = argsHandle ? ctx.dump(argsHandle) : null;
    const opts =
      optsHandle && ctx.typeof(optsHandle) === "object"
        ? (ctx.dump(optsHandle) as Record<string, unknown>)
        : {};
    const call: WorkflowCall = { script, args: childArgs, opts, callIndex: cb.nextCallIndex() };
    const workflow = host.workflow.bind(host);
    const deferred = ctx.newPromise();
    track(
      (async () => {
        try {
          const reply = await workflow(call);
          if (reply.ok) {
            const outHandle = hostToQuickJS(ctx, reply.value ?? null);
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
  const spentFn = ctx.newFunction("__afw_budget_spent", () =>
    ctx.newNumber(host.budgetSpent ? host.budgetSpent() : 0),
  );
  ctx.setProp(ctx.global, "__afw_budget_spent", spentFn);
  spentFn.dispose();

  const remainingFn = ctx.newFunction("__afw_budget_remaining", () =>
    ctx.newNumber(host.budgetRemaining ? host.budgetRemaining() : Infinity),
  );
  ctx.setProp(ctx.global, "__afw_budget_remaining", remainingFn);
  remainingFn.dispose();

  // budget.total — a value set after evaluation.
  const budgetObj = ctx.getProp(ctx.global, "budget");
  if (ctx.typeof(budgetObj) === "object") {
    const totalValue = host.budgetTotal ? host.budgetTotal() : null;
    const totalHandle = hostToQuickJS(ctx, totalValue);
    ctx.setProp(budgetObj, "total", totalHandle);
    totalHandle.dispose();
  }
  budgetObj.dispose();

  // log(...args) — record in call order, relay verbatim, no control-flow effect.
  const logFn = ctx.newFunction("__afw_log_host", (argsHandle) => {
    const args = argsHandle ? (ctx.dump(argsHandle) as unknown[]) : [];
    const line = Array.isArray(args) ? args : [args];
    cb.logs.push(line);
    if (host.log) host.log(line);
  });
  ctx.setProp(ctx.global, "__afw_log_host", logFn);
  logFn.dispose();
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
