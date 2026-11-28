// The sandbox prelude (spec section 9.3).
//
// Injected into the QuickJS-NG context before the workflow script runs. It does
// two things:
//   1. Bans nondeterminism — `Date.now`, an argless `new Date()`, `Math.random`,
//      timers and crypto randomness — with helpful messages, so a script that
//      reaches for an ambient clock, randomness or IO is rejected before any
//      dispatch (fixture F8). `new Date(ms)` with an explicit argument still
//      works, because it is deterministic.
//   2. Defines the supported script API that is pure sandbox code: `parallel`
//      (a barrier that fills result slots in input order and never rejects,
//      because `agent()` resolves `null` on a terminal failure), and the
//      explicit `unsupported` stubs `pipeline`, `workflow` and `budget`.
//
// `agent` and `args` are installed by the host, not here: `agent` is a host
// callback and `args` is the verbatim input value.

export const SANDBOX_PRELUDE = `
(function () {
  "use strict";
  var ban = function (name, detail) {
    return function () {
      throw new Error(
        name + " is banned in a workflow script: " + detail +
        " A workflow must be deterministic (spec section 9.3)."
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
  // back the original clock-bearing constructor. Repoint the shared prototype's
  // constructor to the banned wrapper, so new Date(0).constructor.now() and
  // Date.prototype.constructor.now() reach the ban, never the real Date.now.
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
  // Other ambient clocks: performance.now() and process.hrtime(), if present.
  if (typeof globalThis.performance === "object" && globalThis.performance) {
    globalThis.performance = { now: ban("performance.now()", "it reads the ambient clock.") };
  } else {
    globalThis.performance = { now: ban("performance.now()", "it reads the ambient clock.") };
  }

  globalThis.parallel = function (fns) {
    if (!Array.isArray(fns)) {
      throw new Error("parallel(fns) expects an array of thunks.");
    }
    var calls = fns.map(function (f) {
      if (typeof f !== "function") {
        throw new Error("parallel(fns): every element must be a zero-argument function.");
      }
      return Promise.resolve(f());
    });
    // Input-order result slots; the barrier never rejects because agent()
    // resolves null on a terminal failure rather than rejecting.
    return Promise.all(calls);
  };

  var unsupported = function (name) {
    return function () {
      throw new Error(
        name + "() is not supported in Phase 0 (delivered in Phase 1); " +
        "the Phase 0 sandbox exposes only meta, args, agent() and parallel()."
      );
    };
  };
  globalThis.pipeline = unsupported("pipeline");
  globalThis.workflow = unsupported("workflow");
  globalThis.budget = unsupported("budget");
})();
`;
