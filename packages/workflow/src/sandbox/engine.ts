// The QuickJS-NG WebAssembly sandbox (spec section 9.3).
//
// Workflow scripts run in QuickJS-NG compiled to WebAssembly — real isolation
// with memory and interrupt limits — because the read-only-caller proof must
// rest on a real boundary, not a permissive `node:vm`. The sandbox confines the
// **workflow script only**; the agent/harness worker processes that `agent()`
// dispatches run outside it, behind the separate OS execution boundary.
//
// The exposed surface is exactly `meta`, `args`, `agent()` and `parallel()`.
// `pipeline()`, nested `workflow()` and `budget` throw an explicit `unsupported`
// error (see the prelude). Nondeterminism is banned (prelude). An `agent()` call
// whose `schema` is invalid is rejected **before** it is dispatched, so no
// dispatch is ever issued for it.
//
// `agent()` is asynchronous across the host boundary: it returns a guest promise
// that the host settles when the driver returns. The event loop is pumped by
// resolving the in-flight host tasks and running the guest's pending jobs until
// the top-level promise settles.

import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import type { QuickJSContext, QuickJSWASMModule } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-ng-wasmfile-release-sync";
import { SANDBOX_PRELUDE } from "./prelude.ts";
import { hostToQuickJS } from "./marshal.ts";
import { assertAuthorSchemaValid } from "../structured/author-schema.ts";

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
  /** The verbatim options object (may carry `schema`, `model`, `effort`, ...). */
  readonly opts: Record<string, unknown>;
  /** Position in the call structure, assigned when `agent()` is invoked. */
  readonly callIndex: number;
}

/** The host's reply to an `agent()` call. A terminal failure/skip is `ok: false`. */
export type AgentReply = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

/** The host the sandbox dispatches `agent()` calls to. */
export interface SandboxHost {
  dispatch(call: AgentCall): Promise<AgentReply>;
  /**
   * Optionally redact secrets (run capability / child-credential tokens, scoped
   * worker-env values) from a diagnostic string before it is surfaced to the guest.
   * The internal-dispatch-failure diagnostic the sandbox hands the guest passes
   * through this, so a capability token can never leak into workflow diagnostics or
   * a value the workflow catches and logs (review finding: redact the capability
   * token from diagnostics). Absent, the diagnostic is used verbatim.
   */
  redactDiagnostic?(text: string): string;
}

/** Options bounding a sandbox run. */
export interface SandboxOptions {
  /** Memory limit in bytes (default 32 MiB). */
  readonly memoryLimitBytes?: number;
  /** Maximum cumulative compute between host yields, in ms (default 5000). */
  readonly interruptAfterMs?: number;
}

/** The result of running a workflow script in the sandbox. */
export interface SandboxRunResult {
  /** The `meta` value the script declared (pure data), or undefined. */
  readonly meta: unknown;
  /** The resolved value of the workflow entrypoint, when it succeeded. */
  readonly value?: unknown;
  /** True when the script threw or rejected (e.g. banned nondeterminism, bad schema). */
  readonly failed: boolean;
  /** The error message when `failed`. */
  readonly error?: string;
  /** True when the failure was an invalid output schema (rejected before dispatch). */
  readonly invalidSchema?: boolean;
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
 * True when `value` is a pure JSON-shaped literal: object, array, string, finite
 * number, boolean or null — nothing executable (no function, getter side effect,
 * symbol or bigint). `meta` must be pure data, validated before the workflow body
 * runs, so phase metadata can never carry executable behaviour.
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
 * the global `args`; `agent()` is installed as a host callback that validates an
 * invalid output schema before dispatch and otherwise calls `host.dispatch`.
 */
export async function runSandbox(
  source: string,
  args: unknown,
  host: SandboxHost,
  opts: SandboxOptions = {},
): Promise<SandboxRunResult> {
  const quickjs = await loadQuickJS();
  const ctx: QuickJSContext = quickjs.newContext();
  const inflight = new Set<Promise<void>>();
  let nextCallIndex = 0;
  let deadline = Date.now() + (opts.interruptAfterMs ?? DEFAULT_INTERRUPT_MS);

  try {
    ctx.runtime.setMemoryLimit(opts.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT);
    ctx.runtime.setInterruptHandler(() => Date.now() > deadline);

    // Install `args`.
    const argsHandle = hostToQuickJS(ctx, args);
    ctx.setProp(ctx.global, "args", argsHandle);
    argsHandle.dispose();

    // The `agent()` host callback is defined here but installed only AFTER the
    // workflow's top-level code (including `meta`) has been evaluated and `meta`
    // validated as pure data. So top-level code cannot dispatch, and `meta` can
    // never be a getter/expression that triggers a host effect — it must be a
    // pure literal captured with no callback available.
    const agentFn = ctx.newFunction("agent", (promptHandle, optsHandle) => {
      const prompt = String(ctx.dump(promptHandle));
      const opts2 =
        optsHandle && ctx.typeof(optsHandle) === "object"
          ? (ctx.dump(optsHandle) as Record<string, unknown>)
          : {};
      // Reject an invalid output schema BEFORE any dispatch (F6).
      if (opts2 && "schema" in opts2 && opts2["schema"] !== undefined) {
        // Rejecting an invalid schema with a native throw: quickjs-emscripten
        // converts a thrown host Error into a guest exception at the call site,
        // so `agent()` throws before any dispatch is scheduled.
        assertAuthorSchemaValid(opts2["schema"]);
      }
      const call: AgentCall = { prompt, opts: opts2, callIndex: nextCallIndex++ };
      const deferred = ctx.newPromise();
      const task = (async () => {
        try {
          const reply = await host.dispatch(call);
          const outValue = reply.ok ? reply.value ?? null : null;
          const outHandle = hostToQuickJS(ctx, outValue);
          deferred.resolve(outHandle);
          outHandle.dispose();
        } catch (err) {
          // Redact any run secret (capability / child-credential token, scoped
          // worker-env value) from the diagnostic before it reaches the guest, so a
          // token can never surface in a value the workflow catches and logs.
          const raw = `agent dispatch failed internally: ${String(err)}`;
          const errHandle = ctx.newString(host.redactDiagnostic ? host.redactDiagnostic(raw) : raw);
          deferred.reject(errHandle);
          errHandle.dispose();
        }
      })();
      inflight.add(task);
      void task.finally(() => inflight.delete(task));
      return deferred.handle;
    });

    // Run the prelude (bans + parallel + stubs). `agent` is NOT yet a global.
    const preludeResult = ctx.evalCode(SANDBOX_PRELUDE);
    if (preludeResult.error) {
      const message = String(ctx.dump(preludeResult.error));
      preludeResult.error.dispose();
      agentFn.dispose();
      return { meta: undefined, failed: true, error: `sandbox prelude failed: ${message}` };
    }
    preludeResult.value.dispose();

    // Evaluate the user script, capturing `meta` and the entrypoint. With `agent`
    // absent, any top-level dispatch throws here (before any effect), and `meta`
    // is captured without a reachable callback.
    const evalResult = ctx.evalCode(wrapScript(source), "workflow.js");
    if (evalResult.error) {
      const message = String(ctx.dump(evalResult.error));
      evalResult.error.dispose();
      agentFn.dispose();
      return classifyFailure(undefined, message);
    }
    const captured = evalResult.value;
    const metaHandle = ctx.getProp(captured, "__meta");
    let meta: unknown;
    try {
      meta = ctx.dump(metaHandle);
    } catch (err) {
      metaHandle.dispose();
      captured.dispose();
      agentFn.dispose();
      return {
        meta: undefined,
        failed: true,
        error: `meta must be a pure data literal; reading it raised: ${String(err)}`,
      };
    }
    metaHandle.dispose();

    // `meta` must be a pure literal (data only); a non-data `meta` is rejected
    // before the workflow body runs, so no dispatch is ever issued.
    if (meta !== undefined && !isPureData(meta)) {
      captured.dispose();
      agentFn.dispose();
      return {
        meta: undefined,
        failed: true,
        error: "meta must be a pure data literal (no functions, getters or effects).",
      };
    }

    const runHandle = ctx.getProp(captured, "__run");
    captured.dispose();

    if (ctx.typeof(runHandle) !== "function") {
      runHandle.dispose();
      agentFn.dispose();
      return {
        meta,
        failed: true,
        error:
          "the workflow script must define `run(args)` or an `export default` function; none was found.",
      };
    }

    // Only now install `agent` as a global, so the entrypoint (which resolves the
    // free `agent` identifier at call time) can dispatch, while top-level code and
    // `meta` could not.
    ctx.setProp(ctx.global, "agent", agentFn);
    agentFn.dispose();

    const argsForRun = hostToQuickJS(ctx, args);
    const callResult = ctx.callFunction(runHandle, ctx.undefined, argsForRun);
    argsForRun.dispose();
    runHandle.dispose();
    if (callResult.error) {
      const dumped = ctx.dump(callResult.error) as { message?: unknown } | string;
      callResult.error.dispose();
      const message =
        typeof dumped === "object" && dumped && "message" in dumped
          ? String(dumped.message)
          : String(dumped);
      return classifyFailure(meta, message);
    }

    const hostResultPromise = ctx.resolvePromise(callResult.value);
    callResult.value.dispose();

    // Pump: run guest jobs, then wait for the next in-flight host task, until
    // the top-level promise settles.
    deadline = Date.now() + (opts.interruptAfterMs ?? DEFAULT_INTERRUPT_MS);
    ctx.runtime.executePendingJobs();
    while (inflight.size > 0) {
      await Promise.race([...inflight]);
      deadline = Date.now() + (opts.interruptAfterMs ?? DEFAULT_INTERRUPT_MS);
      ctx.runtime.executePendingJobs();
    }

    const settled = await hostResultPromise;
    if (settled.error) {
      const dumped = ctx.dump(settled.error) as { message?: unknown } | string;
      settled.error.dispose();
      const message =
        typeof dumped === "object" && dumped && "message" in dumped
          ? String(dumped.message)
          : String(dumped);
      return classifyFailure(meta, message);
    }
    const value = ctx.dump(settled.value);
    settled.value.dispose();
    return { meta, failed: false, value };
  } finally {
    ctx.dispose();
  }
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
