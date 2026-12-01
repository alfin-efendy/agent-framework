// Static preflight (spec section 4.2): meta-literal-only, banned nondeterminism,
// lexical binding resolution, all BEFORE evaluation. Each case asserts the
// preflight's verdict directly, so a rejection is proven to happen before any
// sandbox context is created (zero dispatch).

import { describe, expect, test } from "bun:test";
import { preflightScript } from "../src/sandbox/preflight.ts";

const ok = (src: string): boolean => preflightScript(src).ok;
const why = (src: string): string => preflightScript(src).error ?? "";

describe("static preflight: meta must be a literal (F13, F33, F34)", () => {
  test("F1: a pure-literal meta with no call passes", () => {
    expect(ok("const meta = { phases: ['Scan'] }; async function run(){ return 1; }")).toBe(true);
  });

  test("a nested literal meta passes (objects, arrays, signed numbers, booleans, null)", () => {
    expect(ok("const meta = { phases: ['A','B'], n: -3, ok: true, z: null, deep: { x: [1,2] } }; function run(){ return 1; }")).toBe(
      true,
    );
  });

  test("F33: a computed literal ('Sc'+'an') in meta is rejected", () => {
    const r = preflightScript("const meta = { phases: ['Sc'+'an'] }; function run(){ return 1; }");
    expect(r.ok).toBe(false);
    expect(r.error).toContain("meta must be");
  });

  test("F34: a getter property in meta is rejected", () => {
    expect(ok("const meta = { get phases(){ return ['Scan']; } }; function run(){ return 1; }")).toBe(false);
  });

  test("F13: meta as a function / arrow / identifier reference is rejected", () => {
    expect(ok("function meta(){ return {}; } function run(){ return 1; }")).toBe(false);
    expect(ok("const meta = () => ({ phases: [] }); function run(){ return 1; }")).toBe(false);
    expect(ok("const other = { phases: [] }; const meta = other; function run(){ return 1; }")).toBe(false);
  });

  test("meta containing a call (e.g. agent) is rejected (B8-style), before evaluation", () => {
    expect(ok("const meta = { phases: [ agent('leak') ] }; function run(){ return 1; }")).toBe(false);
  });

  test("meta with a spread or shorthand property is rejected", () => {
    expect(ok("const base = {}; const meta = { ...base }; function run(){ return 1; }")).toBe(false);
    expect(ok("const phases = ['Scan']; const meta = { phases }; function run(){ return 1; }")).toBe(false);
  });

  test("a script with no meta is permitted", () => {
    expect(ok("async function run(){ return await agent('x'); }")).toBe(true);
  });
});

describe("static preflight: banned nondeterminism (F8, F35)", () => {
  test("F8: direct Date.now() is rejected", () => {
    expect(ok("async function run(){ const t = Date.now(); return await agent('x'); }")).toBe(false);
  });

  test("F8: argless new Date() is rejected; new Date(ms) is permitted", () => {
    expect(ok("async function run(){ const d = new Date(); return await agent('x'); }")).toBe(false);
    expect(ok("async function run(){ const d = new Date(1700000000000); return await agent('x'); }")).toBe(true);
  });

  test("F8: Math.random() is rejected", () => {
    expect(ok("async function run(){ const r = Math.random(); return await agent('x'); }")).toBe(false);
  });

  test("F8: timers and crypto randomness are rejected", () => {
    expect(ok("async function run(){ setTimeout(function(){}, 0); return await agent('x'); }")).toBe(false);
    expect(ok("async function run(){ setInterval(function(){}, 0); return await agent('x'); }")).toBe(false);
    expect(ok("async function run(){ crypto.getRandomValues(); return await agent('x'); }")).toBe(false);
    expect(ok("async function run(){ performance.now(); return await agent('x'); }")).toBe(false);
  });

  test("F8: the indirect constructor/prototype clock escapes are rejected (reflective traversal)", () => {
    expect(ok("async function run(){ const t = (new Date(0)).constructor.now(); return await agent('x'); }")).toBe(false);
    expect(ok("async function run(){ const t = Date.prototype.constructor.now(); return await agent('x'); }")).toBe(false);
  });

  test("F35: a banned use is rejected over the WHOLE module even after a valid agent() call", () => {
    // Direct Date.now() placed after a valid call: the whole module is rejected.
    expect(ok("async function run(){ await agent('v'); return Date.now(); }")).toBe(false);
    // Aliasing ambient Math, then a computed member read: rejected (aliasing).
    expect(ok("async function run(){ await agent('v'); const M = Math; return M['random'](); }")).toBe(false);
    // The control: a safe local array-index read after a valid call passes.
    expect(ok("async function run(){ await agent('v'); const arr = [1, 2, 3]; return arr[1]; }")).toBe(true);
  });
});

describe("static preflight: lexical binding resolution", () => {
  test("local bindings, params and deferred functions resolve", () => {
    expect(ok("async function run(a){ const x = a; function inner(){ return x; } return inner(); }")).toBe(true);
    expect(ok("async function run(){ const fns = [()=>agent('a'), ()=>agent('b')]; return await parallel(fns); }")).toBe(true);
  });

  test("the documented script API resolves (agent, parallel, pipeline, workflow, budget, log)", () => {
    expect(ok("async function run(){ log('hi'); const t = budget.total; return await pipeline([1],[ (p)=>p ]); }")).toBe(true);
  });

  test("deterministic intrinsics as a static member base are permitted (JSON, Object, Array, Math.max, String())", () => {
    expect(ok("async function run(){ return JSON.stringify(Object.keys({a:1})); }")).toBe(true);
    expect(ok("async function run(){ return Math.max(1, 2) + Number('3'); }")).toBe(true);
    expect(ok("async function run(){ return [1,2].map(function(x){ return String(x); }); }")).toBe(true);
    expect(ok("async function run(){ return Array.isArray([]); }")).toBe(true);
  });

  test("an unbound identifier is rejected", () => {
    const r = preflightScript("async function run(){ return notDeclared; }");
    expect(r.ok).toBe(false);
    expect(r.error).toContain("unbound identifier");
  });

  test("global-object access and dynamic code are rejected", () => {
    expect(ok("async function run(){ return globalThis.x; }")).toBe(false);
    expect(ok("async function run(){ return eval('1'); }")).toBe(false);
    expect(ok("async function run(){ return new Function('return 1')(); }")).toBe(false);
    expect(why("async function run(){ return process.env; }")).toContain("process");
  });

  test("imports and re-exports are rejected", () => {
    expect(ok("import x from 'y'; async function run(){ return 1; }")).toBe(false);
    expect(ok("export { foo } from 'y'; async function run(){ return 1; }")).toBe(false);
  });

  test("computed access to an ambient namespace is rejected; a data receiver with a data key is allowed", () => {
    expect(ok("async function run(){ const k = 'random'; return Math[k](); }")).toBe(false);
    expect(ok("async function run(){ const o = { a: 1 }; const k = 'a'; return o[k]; }")).toBe(true);
  });

  test("reflective/prototype traversal on any receiver is rejected", () => {
    expect(ok("async function run(){ const o = {}; return o.constructor; }")).toBe(false);
    expect(ok("async function run(){ const o = {}; return o.__proto__; }")).toBe(false);
  });

  test("a local binding that shadows an ambient name is permitted", () => {
    expect(ok("async function run(){ const Math = { double: function(x){ return x * 2; } }; return Math.double(3); }")).toBe(
      true,
    );
  });
});

test("the frozen workflow workspace pins the parser that actually evaluates preflight", async () => {
  const manifest = await Bun.file(new URL("../package.json", import.meta.url)).json();
  const lock = Bun.JSONC.parse(await Bun.file(new URL("../../../bun.lock", import.meta.url)).text()) as {
    workspaces: { "packages/workflow": { dependencies: { typescript?: string } } };
  };
  const parser = await import("typescript");
  expect(lock.workspaces["packages/workflow"].dependencies.typescript).toBe(manifest.dependencies.typescript);
  expect(parser.version).toBe(manifest.dependencies.typescript);
  expect(preflightScript("export function run(){return 1}").ok).toBe(true);
});

describe("static preflight: the cross-model `peer` option (spec 11)", () => {
  test("a literal routing label or a value reference passes", () => {
    for (const source of [
      "async function run(){ return await agent('p', { profile: 'a', peer: 'reviewer-label' }); }",
      "async function run(){ return await agent('p', { profile: 'a', peer: `opencode/free-model` }); }",
      "async function run(args){ return await agent('p', { profile: 'a', peer: args.reviewer }); }",
      "async function run(args){ const peer = args.reviewer; return await agent('p', { profile: 'a', peer }); }",
      "function label(v){ return v.label; } async function run(args){ return await agent('p', { profile: 'a', peer: label(args.reviewer) }); }",
      "async function run(){ return await agent('p', { profile: 'a', 'peer': 'reviewer' }); }",
    ]) expect(ok(source)).toBe(true);
  });

  test("a malformed or non-string literal peer is rejected before evaluation", () => {
    for (const value of ["''", "'two words'", "' lead'", "7", "-1", "true", "null", "undefined", "{ label: 'x' }", "['x']", "/x/", "() => 'x'"]) {
      const r = preflightScript(`async function run(){ return await agent('p', { profile: 'a', peer: ${value} }); }`);
      expect(r.ok).toBe(false);
      expect(r.error).toContain("cross-model peer");
    }
  });

  test("a peer assembled at runtime (concatenation or a template) is rejected before evaluation", () => {
    for (const value of ["'rev' + 'iewer'", "args.a + 'x'", "`tier-${args.n}`"]) {
      expect(why(`async function run(args){ return await agent('p', { profile: 'a', peer: ${value} }); }`)).toContain("assembled at runtime");
    }
  });

  test("an accessor, a method, a computed key or a repeated peer is rejected before evaluation", () => {
    expect(why("async function run(){ return await agent('p', { get peer(){ return 'x'; } }); }")).toContain("data property");
    expect(why("async function run(){ return await agent('p', { peer(){ return 'x'; } }); }")).toContain("data property");
    expect(why("async function run(){ return await agent('p', { ['peer']: 'x' }); }")).toContain("computed key");
    expect(why("async function run(){ return await agent('p', { peer: 'x', peer: 'y' }); }")).toContain("more than once");
  });

  test("a malformed peer reached only after an earlier agent() call still rejects the whole module (zero dispatch)", () => {
    expect(ok("async function run(){ await agent('first'); return await agent('second', { peer: 'bad label!' }); }")).toBe(false);
  });

  test("a literal peer never echoes its text in the diagnostic", () => {
    const marker = "private marker text";
    expect(why(`async function run(){ return await agent('p', { peer: '${marker}' }); }`)).not.toContain(marker);
  });

  test("a locally bound function named agent is not the workflow operation (its options are not inspected)", () => {
    expect(ok("async function run(){ function agent(p, o){ return o; } return agent('p', { peer: 7 }); }")).toBe(true);
  });
});
