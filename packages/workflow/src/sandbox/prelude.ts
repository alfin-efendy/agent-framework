// The sandbox prelude (spec section 4).
//
// Injected into the QuickJS-NG context before the workflow script runs. It:
//   1. Bans nondeterminism at runtime (`Date.now`, argless `new Date()`,
//      `Math.random`, timers, crypto randomness, `performance.now`) as DEFENCE IN
//      DEPTH — the authoritative rejection is the static preflight (section 4.2),
//      which rejects these before evaluation with zero dispatch; these guards stay
//      so a path the preflight could not classify still cannot read a clock.
//   2. Defines the full script API as guest code that composes the host callbacks:
//      `agent()` (a wrapper that injects the enclosing group's phase and validates
//      it), `parallel()` (an input-order barrier that never rejects),
//      `pipeline()` (an independent, non-barrier staged map), `workflow()` (a child
//      workflow, one nesting level), `budget` and `log()`.
//
// The host installs the callbacks (`__afw_agent_host`, `__afw_log_host`,
// `__afw_budget_spent`, `__afw_budget_remaining`, `__afw_workflow_host`) and the
// run constants (`__afw_phases`, `__afw_max_group_items`, `__afw_nesting_depth`,
// `__afw_max_nesting_depth`, and `budget.total`) ONLY AFTER the module body has
// been evaluated, so top-level code and `meta` cannot reach an effect; `args` is
// the verbatim input value.

export const SANDBOX_PRELUDE = `
(function () {
  "use strict";
  var ban = function (name, detail) {
    return function () {
      throw new Error(
        name + " is banned in a workflow script: " + detail +
        " A workflow must be deterministic (spec section 4.2)."
      );
    };
  };

  var RealDate = Date;
  function AfwDate() {
    if (arguments.length === 0) {
      throw new Error(
        "new Date() without arguments reads the ambient clock and is banned; " +
        "pass an explicit timestamp (new Date(ms)) for a deterministic value."
      );
    }
    return new (Function.prototype.bind.apply(RealDate, [null].concat([].slice.call(arguments))))();
  }
  AfwDate.prototype = RealDate.prototype;
  AfwDate.parse = RealDate.parse;
  AfwDate.UTC = RealDate.UTC;
  AfwDate.now = ban("Date.now()", "it reads the ambient clock.");
  // Close the indirect escape: a Date instance (and Date.prototype) must NOT hand
  // back the original clock-bearing constructor.
  try {
    Object.defineProperty(RealDate.prototype, "constructor", {
      value: AfwDate,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  } catch (e) {}
  globalThis.Date = AfwDate;

  Math.random = ban("Math.random()", "it is a nondeterministic source.");

  globalThis.setTimeout = ban("setTimeout", "timers introduce nondeterministic ordering.");
  globalThis.setInterval = ban("setInterval", "timers introduce nondeterministic ordering.");
  globalThis.setImmediate = ban("setImmediate", "timers introduce nondeterministic ordering.");
  globalThis.queueMicrotask = ban("queueMicrotask", "host microtasks are not available in a workflow script.");
  globalThis.crypto = { getRandomValues: ban("crypto.getRandomValues", "it is a nondeterministic source.") };
  if (typeof globalThis.performance === "object" && globalThis.performance) {
    globalThis.performance = { now: ban("performance.now()", "it reads the ambient clock.") };
  } else {
    globalThis.performance = { now: ban("performance.now()", "it reads the ambient clock.") };
  }

  // --- Phase context ----------------------------------------------------------
  // A group's declared phase applies to its member calls that do not set their
  // own (spec 4.3). It is tracked on a stack that is pushed for the synchronous
  // invocation of each member, where member agent() calls read it.
  var phaseStack = [];
  var ambientPhase = function () {
    return phaseStack.length ? phaseStack[phaseStack.length - 1] : undefined;
  };
  var ensurePhase = function (phase) {
    if (phase === undefined) return;
    var phases = globalThis.__afw_phases;
    if (!Array.isArray(phases) || phases.indexOf(phase) === -1) {
      throw new Error(
        "phase '" + phase + "' is not declared in meta.phases; declare it or omit the phase option."
      );
    }
  };

  // --- agent() ---------------------------------------------------------------
  globalThis.agent = function (prompt, opts) {
    var o = (opts && typeof opts === "object") ? opts : {};
    var phase = (o.phase !== undefined) ? o.phase : ambientPhase();
    if (phase !== undefined) {
      ensurePhase(phase);
      if (o.phase === undefined) {
        var merged = {};
        for (var k in o) { if (Object.prototype.hasOwnProperty.call(o, k)) merged[k] = o[k]; }
        merged.phase = phase;
        o = merged;
      }
    }
    // The host callback is installed only after evaluation, so a top-level call
    // throws here before any effect.
    return __afw_agent_host(prompt, o);
  };

  // --- parallel() ------------------------------------------------------------
  // A barrier over zero-argument thunks. Result slots fill in INPUT order
  // regardless of settlement order, and the barrier NEVER rejects: a thunk that
  // throws synchronously, or returns a rejecting promise, resolves that slot to
  // null (agent() already resolves null on a terminal failure).
  globalThis.parallel = function (fns, opts) {
    if (!Array.isArray(fns)) {
      throw new Error("parallel(fns) expects an array of thunks.");
    }
    var limit = globalThis.__afw_max_group_items;
    if (typeof limit === "number" && fns.length > limit) {
      throw new Error(
        "parallel() accepts at most " + limit + " items, received " + fns.length + "."
      );
    }
    var groupPhase = (opts && typeof opts === "object") ? opts.phase : undefined;
    ensurePhase(groupPhase);
    var calls = fns.map(function (f) {
      if (typeof f !== "function") {
        throw new Error("parallel(fns): every element must be a zero-argument function.");
      }
      phaseStack.push(groupPhase);
      var p;
      try {
        p = Promise.resolve(f());
      } catch (e) {
        p = Promise.resolve(null);
      }
      phaseStack.pop();
      return p.then(function (v) { return v; }, function () { return null; });
    });
    return Promise.all(calls);
  };

  // --- pipeline() ------------------------------------------------------------
  // A staged map that is NOT a barrier: each item flows through the stages
  // independently (stage overlap), so an item that finishes early never waits on
  // a slow sibling. Each stage is called (prev, original, index). A stage that
  // throws skips only that item's remaining stages, leaving a TYPED per-item
  // error marker (distinct from null). A stage that returns an ordinary null
  // passes that null through to the next stage.
  globalThis.pipeline = function (items, stages, opts) {
    if (!Array.isArray(items)) {
      throw new Error("pipeline(items, stages) expects items to be an array.");
    }
    if (!Array.isArray(stages)) {
      throw new Error("pipeline(items, stages) expects stages to be an array of functions.");
    }
    var limit = globalThis.__afw_max_group_items;
    if (typeof limit === "number" && items.length > limit) {
      throw new Error(
        "pipeline() accepts at most " + limit + " items, received " + items.length + "."
      );
    }
    var groupPhase = (opts && typeof opts === "object") ? opts.phase : undefined;
    ensurePhase(groupPhase);
    var results = items.map(function (item, index) {
      return (async function () {
        var prev = item;
        for (var s = 0; s < stages.length; s++) {
          var stage = stages[s];
          if (typeof stage !== "function") {
            throw new Error("pipeline(items, stages): every stage must be a function.");
          }
          phaseStack.push(groupPhase);
          var pending;
          try {
            pending = stage(prev, item, index);
          } catch (e) {
            phaseStack.pop();
            return { __afwPipelineError: true, item: index, stage: s, message: String(e && e.message ? e.message : e) };
          }
          phaseStack.pop();
          try {
            prev = await Promise.resolve(pending);
          } catch (e2) {
            return { __afwPipelineError: true, item: index, stage: s, message: String(e2 && e2.message ? e2.message : e2) };
          }
        }
        return prev;
      })();
    });
    return Promise.all(results);
  };

  // --- workflow() ------------------------------------------------------------
  // Invoke a CHILD workflow. One nesting level only: a child that calls
  // workflow() is rejected, and the authenticated child-creation routes cannot
  // reset the depth (enforced by the host supplying the depth).
  globalThis.workflow = function (script, wargs, wopts) {
    var depth = globalThis.__afw_nesting_depth || 0;
    var max = globalThis.__afw_max_nesting_depth;
    if (typeof max === "number" && depth >= max) {
      throw new Error(
        "workflow() allows only one nesting level; a child workflow cannot invoke workflow() (spec 4.1)."
      );
    }
    return __afw_workflow_host(script, wargs, (wopts && typeof wopts === "object") ? wopts : {});
  };

  // --- budget ----------------------------------------------------------------
  // budget.total is set by the host after evaluation. spent()/remaining() are
  // ordered observations recorded by the host ledger.
  globalThis.budget = {
    total: null,
    spent: function () { return __afw_budget_spent(); },
    remaining: function () { return __afw_budget_remaining(); },
  };

  // --- log() -----------------------------------------------------------------
  // A deterministic logging primitive: lines are recorded in call order, relayed
  // verbatim, reproduced on replay, with no control-flow effect.
  globalThis.log = function () {
    __afw_log_host([].slice.call(arguments));
  };
})();
`;
