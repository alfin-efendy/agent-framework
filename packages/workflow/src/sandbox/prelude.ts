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
// The host supplies admitted args and frozen metadata before module evaluation.
// Dispatch, group events, budget reads and log delivery become available when
// the module finishes evaluating and the entrypoint is ready to run.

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

  // Keep a member frame while its synchronous work runs and re-enter that
  // frame for its queued continuations. Grouped user async functions are lowered
  // by the compiler so their awaits use these same promise continuations.
  var frame = { path: "", phase: undefined, group: undefined };
  function within(next, callback, self, args) {
    var previous = frame;
    frame = next;
    try { return callback.apply(self, args); } finally { frame = previous; }
  }
  var nativeThen = Promise.prototype.then;
  function bound(callback, current) {
    if (typeof callback !== "function") return callback;
    return function () { return within(current, callback, this, arguments); };
  }
  Object.defineProperty(Promise.prototype, "then", { value: function (fulfilled, rejected) {
    return nativeThen.call(this, bound(fulfilled, frame), bound(rejected, frame));
  }, configurable: false, writable: false });

  function declared(phase) {
    if (phase !== undefined && (!Array.isArray(__afw_phases) || __afw_phases.indexOf(phase) < 0)) {
      throw new Error("phase is not declared in meta.phases");
    }
    return phase;
  }
  var counts = new Map();
  function position(site) {
    var path = frame.path + site;
    var occurrence = counts.get(path) || 0;
    counts.set(path, occurrence + 1);
    return {callSite:path, occurrence:occurrence, group:frame.group};
  }
  function member(parent, kind, index, stage, phase) {
    var group = stage === undefined ? {kind:kind,index:index} : {kind:kind,index:index,stage:stage};
    var path = parent.callSite + "." + parent.occurrence + "." + index + "." + (stage === undefined ? "" : stage) + ".";
    return {path:path, phase:phase, group:group};
  }
  function report(parent, current, outcome) {
    if (typeof __afw_group_host !== "undefined") {
      __afw_group_host({callSite:parent.callSite,occurrence:parent.occurrence,group:current.group}, outcome);
    }
  }

  // Read own data descriptors, never getters or toJSON. Copy the exact admitted
  // structure before handing it to a host callback that uses QuickJS dump.
  function copyData(value, seen, depth) {
    if (value === null || typeof value === "string" || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))) return value;
    if (typeof value !== "object" || depth > 256 || seen.has(value)) throw new Error("invalid data");
    var array = Array.isArray(value);
    var proto = Object.getPrototypeOf(value);
    if (!array && proto !== Object.prototype && proto !== null) throw new Error("invalid data");
    seen.add(value);
    var result = array ? [] : Object.create(null);
    var keys = Reflect.ownKeys(value);
    if (array && keys.length !== value.length + 1) throw new Error("invalid data");
    for (var key of keys) {
      if (array && key === "length") continue;
      var descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== "string" || !descriptor.enumerable || !("value" in descriptor) ||
          (array && String(Number(key) >>> 0) !== key)) throw new Error("invalid data");
      Object.defineProperty(result, key, {value:copyData(descriptor.value,seen,depth+1), enumerable:true});
    }
    seen.delete(value);
    return result;
  }

  globalThis.__afw_read_data = function (receiver, key) {
    if (receiver === null || (typeof receiver !== "object" && typeof receiver !== "string")) {
      throw new Error("Indexed receiver must be script data");
    }
    var descriptor = Object.getOwnPropertyDescriptor(receiver, key);
    if (!descriptor) return undefined;
    if (!("value" in descriptor) || typeof descriptor.value === "function") throw new Error("Indexed value must be data");
    return descriptor.value;
  };

  function agent(site, prompt, opts) {
    var options = {};
    try { if (opts !== undefined) options = copyData(opts,new Set(),0); }
    catch (_) { throw new Error("invalid output schema or options: expected JSON data"); }
    var phase = declared(options.phase === undefined ? frame.phase : options.phase);
    if (phase !== undefined && options.phase === undefined) options = Object.assign({}, options, {phase:phase});
    return __afw_agent_host(prompt, options, position(site));
  }

  function checkItems(items) {
    if (!Array.isArray(items)) throw new Error("A group requires an array");
    if (items.length > __afw_max_group_items) throw new Error("A group accepts at most " + __afw_max_group_items + " items");
  }
  function parallel(site, fns, opts) {
    checkItems(fns);
    var phase = declared(opts && opts.phase !== undefined ? opts.phase : frame.phase);
    var parent = position(site);
    return Promise.all(fns.map(function (f, index) {
      var current = member(parent,"parallel",index,undefined,phase);
      var pending;
      try { pending = within(current, f, undefined, []); }
      catch (error) { report(parent,current,"failed"); return null; }
      return Promise.resolve(pending).then(function(value) {
        report(parent,current,value === null ? "null" : "value"); return value;
      },function(){ report(parent,current,"failed"); return null; });
    }));
  }
  function pipeline(site, items, stages, opts) {
    checkItems(items);
    if (!Array.isArray(stages)) throw new Error("A pipeline requires an array of stages");
    var phase = declared(opts && opts.phase !== undefined ? opts.phase : frame.phase);
    var parent = position(site);
    return Promise.all(items.map(async function(item,index) {
      var previous = item;
      for (var stage=0; stage<stages.length; stage++) {
        var current = member(parent,"pipeline",index,stage,phase);
        try { previous = await within(current,stages[stage],undefined,[previous,item,index]); }
        catch (error) {
          report(parent,current,"failed");
          return {__afwPipelineError:true,item:index,stage:stage,message:String(error && error.message || error)};
        }
        report(parent,current,previous === null ? "null" : "value");
      }
      return previous;
    }));
  }
  function workflow(site, script, args, opts) {
    if (__afw_nesting_depth >= __afw_max_nesting_depth) throw new Error("workflow() allows only one nesting level");
    var data;
    try { data = copyData(args === undefined ? null : args,new Set(),0); }
    catch (_) { throw new Error("credential-bearing-input"); }
    return __afw_workflow_host(script,data,opts || {},position(site));
  }
  var operations = {agent:agent,workflow:workflow,parallel:parallel,pipeline:pipeline};
  globalThis.__afw_site = function (name,site) { return operations[name].bind(undefined,site); };
  globalThis.__afw_freeze_meta = function freeze(value) {
    if (value !== null && typeof value === "object") {
      for (var key of Object.keys(value)) freeze(value[key]);
      Object.freeze(value);
    }
    return value;
  };

  // --- budget ----------------------------------------------------------------
  // budget.total is set by the host after evaluation. spent()/remaining() are
  // ordered observations recorded by the host ledger.
  globalThis.budget = {
    get total() { return __afw_budget_total(); },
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
