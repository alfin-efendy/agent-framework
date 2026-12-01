// The syntax-level static preflight (spec section 4.2).
//
// Before the workflow module is EVALUATED, this preflight parses the script
// source and enforces, over its parsed form, the two rules the spec requires so
// neither can be satisfied by a value computed at runtime and neither can occur
// after an effect (so a banned use reached only AFTER an earlier `agent()` call
// still rejects the whole module with ZERO dispatch):
//
//   1. `meta` must be a literal — an object/array literal of literals, with no
//      call, member expression, getter, template concatenation or identifier
//      reference (fixtures F13, F33, F34). This replaces the Phase-0
//      evaluation-time `isPureData` check, which a deterministic expression
//      could pass.
//   2. Banned nondeterminism is rejected statically — any reference in the
//      source to a banned primitive (`Date.now`, argless `new Date()`,
//      `Math.random`, timers, `performance.now`, host randomness/IO) is rejected
//      before evaluation (fixtures F8, F35).
//
// The same walk also checks every `agent()` call's options against the SUPPORTED
// OPTION FORMS (spec 11; documented for authors in plugins/afw/workflows/GUIDE.md,
// "Writing agent() options"), so every cross-model `peer` a call can declare is proven
// before evaluation: a `peer` is one string literal holding a routing label, declared
// once in a plain options literal written directly as the second argument. Options a
// peer could arrive through unprovably (a reference or computed value, a spread of
// anything but an inline literal, a computed key, an accessor, a `__proto__` key, a
// spread argument) and every other `peer` form (a reference, a label assembled at
// runtime, a wrapped or conditional literal, a repeated peer, or one inside a spread
// or a conditional options choice) are rejected before evaluation.
// The sandbox still validates the admitted label at the call site (defence in depth).
//
// The preflight resolves lexical bindings throughout the module, including
// deferred functions. It permits local bindings, the documented script API and
// an explicit allowlist of deterministic intrinsics. An ambient namespace may
// appear only as the base of a statically named, allowlisted member. Aliasing,
// destructuring or computed access to an ambient namespace, unbound identifiers,
// global-object access, dynamic code evaluation, imports and reflective/prototype
// traversal are all rejected. Member access on script data and a data-only
// computed key (for example an array index) remain available. An expression the
// checker cannot classify before evaluating the module is rejected.
//
// TypeScript parses the module as JavaScript. Only admitted code is prepared for
// the guest, with module-token edits, lexical call sites, and promise-based
// continuations for groups.

import ts from "typescript";
import { isRoutingLabel } from "../routing/label.ts";

/** The outcome of the static preflight over a workflow script. */
export interface PreflightResult {
  /** True when the script passed every preflight rule. */
  readonly ok: boolean;
  readonly source?: string;
  readonly meta?: unknown;
  /** A single, human-readable reason when `ok` is false. */
  readonly error?: string;
}

/** The documented workflow script API — always resolvable, never ambient. */
const SCRIPT_API: ReadonlySet<string> = new Set([
  "agent",
  "parallel",
  "pipeline",
  "workflow",
  "budget",
  "log",
  "meta",
  "args",
]);

/** Deterministic value globals (constants and pure functions) permitted as values. */
const VALUE_GLOBALS: ReadonlySet<string> = new Set([
  "undefined",
  "NaN",
  "Infinity",
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "encodeURIComponent",
  "decodeURIComponent",
  "encodeURI",
  "decodeURI",
  "structuredClone",
]);

/** Member names that are reflective/prototype traversal — rejected on any receiver. */
const REFLECTIVE_MEMBERS: ReadonlySet<string> = new Set([
  "constructor",
  "prototype",
  "__proto__",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

/** Ambient globals that are rejected outright, each with a reason. */
const BANNED_GLOBALS: ReadonlyMap<string, string> = new Map([
  ["setTimeout", "timers introduce nondeterministic ordering"],
  ["setInterval", "timers introduce nondeterministic ordering"],
  ["setImmediate", "timers introduce nondeterministic ordering"],
  ["clearTimeout", "timers are not available in a workflow script"],
  ["clearInterval", "timers are not available in a workflow script"],
  ["clearImmediate", "timers are not available in a workflow script"],
  ["queueMicrotask", "host microtasks are not available in a workflow script"],
  ["requestAnimationFrame", "host frame callbacks are not available"],
  ["cancelAnimationFrame", "host frame callbacks are not available"],
  ["performance", "performance.now() reads the ambient clock"],
  ["crypto", "crypto is a nondeterministic source"],
  ["globalThis", "global-object access is not permitted"],
  ["window", "global-object access is not permitted"],
  ["global", "global-object access is not permitted"],
  ["self", "global-object access is not permitted"],
  ["process", "host process access is not permitted"],
  ["require", "module imports are not permitted"],
  ["module", "module internals are not accessible"],
  ["exports", "module internals are not accessible"],
  ["eval", "dynamic code evaluation is not permitted"],
  ["Function", "dynamic code evaluation (the Function constructor) is not permitted"],
  ["Reflect", "reflection is not permitted"],
  ["Proxy", "proxies are not permitted"],
  ["WebAssembly", "host WebAssembly access is not permitted"],
  ["fetch", "host network access is not permitted"],
  ["XMLHttpRequest", "host network access is not permitted"],
  ["WebSocket", "host network access is not permitted"],
  ["Worker", "host workers are not permitted"],
  ["Atomics", "shared-memory atomics are not permitted"],
  ["SharedArrayBuffer", "shared memory is not permitted"],
  ["BigInt", "bigint is not representable across the workflow boundary"],
  ["Symbol", "symbols/reflection are not permitted"],
  ["Intl", "locale-dependent behaviour is nondeterministic"],
  ["navigator", "host environment access is not permitted"],
  ["document", "host DOM access is not permitted"],
  ["localStorage", "host storage access is not permitted"],
  ["sessionStorage", "host storage access is not permitted"],
  ["indexedDB", "host storage access is not permitted"],
]);

/** The rule for one ambient namespace/intrinsic that may appear as a member base. */
interface AmbientRule {
  readonly members: ReadonlySet<string>;
  readonly banned?: ReadonlySet<string>;
  /** May appear as the callee of a call expression, e.g. `String(x)`. */
  readonly callable?: boolean;
  /** May appear as the callee of a `new` expression, e.g. `new Map()`. */
  readonly constructable?: boolean;
  /** A `new` expression must pass at least one argument (argless `new Date()` is banned). */
  readonly newNeedsArgs?: boolean;
}

const OBJECT_REFLECTIVE: ReadonlySet<string> = new Set([
  "getPrototypeOf",
  "setPrototypeOf",
  "create",
  "defineProperty",
  "defineProperties",
  "getOwnPropertyDescriptor",
  "getOwnPropertyDescriptors",
  "getOwnPropertySymbols",
  "__proto__",
  "prototype",
  "constructor",
]);

const names = (list: string): ReadonlySet<string> => new Set(list.split(" "));
const ALL_ERRORS: AmbientRule = { members: new Set(), callable: true, constructable: true };

/** Ambient namespaces/intrinsics allowed as the base of a member access. */
const AMBIENT: ReadonlyMap<string, AmbientRule> = new Map<string, AmbientRule>([
  ["JSON", { members: names("parse stringify") }],
  ["Math", { members: names("E LN10 LN2 LOG10E LOG2E PI SQRT1_2 SQRT2 abs acos acosh asin asinh atan atanh atan2 cbrt ceil clz32 cos cosh exp expm1 floor fround hypot imul log log1p log2 log10 max min pow round sign sin sinh sqrt tan tanh trunc"), banned: new Set(["random"]) }],
  ["Object", { members: names("keys values entries fromEntries hasOwn is"), banned: OBJECT_REFLECTIVE, callable: true, constructable: true }],
  ["Array", { members: names("isArray from of"), callable: true, constructable: true }],
  ["Number", { members: names("isFinite isInteger isNaN isSafeInteger parseFloat parseInt MAX_SAFE_INTEGER MIN_SAFE_INTEGER EPSILON"), callable: true }],
  ["String", { members: names("fromCharCode fromCodePoint raw"), callable: true }],
  ["Boolean", { members: new Set(), callable: true }],
  ["Date", { members: new Set(["parse", "UTC"]), banned: new Set(["now"]), constructable: true, newNeedsArgs: true }],
  ["Promise", { members: new Set(["all", "allSettled", "resolve", "reject"]), banned: new Set(["race", "any"]) }],
  ["RegExp", { members: new Set(), callable: true, constructable: true }],
  ["Map", { members: new Set(), constructable: true }],
  ["Set", { members: new Set(), constructable: true }],
  ["WeakMap", { members: new Set(), constructable: true }],
  ["WeakSet", { members: new Set(), constructable: true }],
  ["Error", ALL_ERRORS],
  ["TypeError", ALL_ERRORS],
  ["RangeError", ALL_ERRORS],
  ["SyntaxError", ALL_ERRORS],
  ["ReferenceError", ALL_ERRORS],
  ["EvalError", ALL_ERRORS],
  ["URIError", ALL_ERRORS],
]);

/** The position an identifier reference occupies, which decides what is permitted. */
type Position =
  | "value" // a plain value reference (assignment, return, argument, element, ...)
  | "base" // the object of `base.member`
  | "computed-base" // the object of `base[expr]`
  | "callee" // the callee of `callee(...)`
  | "new-callee" // the callee of `new callee(...)`
  | "skip"; // a declaration name, property name or member name — not a reference

/** Run the static preflight over `source`. Returns the first failure, if any. */
export function preflightScript(source: string): PreflightResult {
  const sf = ts.createSourceFile(
    "workflow.js",
    source,
    ts.ScriptTarget.ES2023,
    /*setParentNodes*/ true,
    ts.ScriptKind.JS,
  );

  // A syntactically invalid script cannot be classified before evaluation.
  const diagnostics = (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
  if (diagnostics && diagnostics.length > 0) {
    const first = diagnostics[0]!;
    const message = ts.flattenDiagnosticMessageText(first.messageText, " ");
    return { ok: false, error: `the workflow script has a syntax error: ${message}` };
  }

  let error: string | undefined;
  const fail = (message: string): void => {
    if (error === undefined) error = message;
  };

  // --- Rule 1: `meta` must be a literal (checked at the module top level). ------
  type Edit = { start: number; end: number; value: string };
  const edits: Edit[] = [];
  const replace = (node: ts.Node, value: string): void => { edits.push({ start: node.getStart(sf), end: node.end, value }); };
  let meta: unknown;
  let metaDeclaration: ts.Identifier | undefined;
  for (const stmt of sf.statements) {
    // Strip only parsed module tokens. User strings and template contents are untouched.
    if (ts.isExportAssignment(stmt)) {
      for (const token of stmt.getChildren(sf)) {
        if (token.kind === ts.SyntaxKind.ExportKeyword) replace(token, "globalThis.__afw_default =");
        if (token.kind === ts.SyntaxKind.DefaultKeyword) replace(token, "");
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier) {
      replace(stmt, "");
    } else if (ts.canHaveModifiers(stmt)) {
      const mods = ts.getModifiers(stmt) ?? [];
      const isDefault = mods.some(mod => mod.kind === ts.SyntaxKind.DefaultKeyword);
      for (const mod of mods) {
        if (mod.kind === ts.SyntaxKind.ExportKeyword) replace(mod, isDefault ? "globalThis.__afw_default =" : "");
        if (mod.kind === ts.SyntaxKind.DefaultKeyword) replace(mod, "");
      }
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === "meta") {
      fail("meta must be a pure data literal, not a function (spec 4.2).");
    } else if (ts.isClassDeclaration(stmt) && stmt.name?.text === "meta") {
      fail("meta must be a pure data literal, not a class (spec 4.2).");
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === "meta") {
          if (metaDeclaration || !decl.initializer ||
              !(ts.isObjectLiteralExpression(decl.initializer) || ts.isArrayLiteralExpression(decl.initializer)) ||
              !isLiteralOfLiterals(decl.initializer)) {
            fail(
              "meta must be an object/array literal of literals (no call, member expression, " +
                "getter, template concatenation or identifier reference) — spec 4.2.",
            );
          } else {
            metaDeclaration = decl.name;
            meta = readLiteral(decl.initializer);
            replace(decl.initializer, "__afw_meta_literal");
          }
        }
      }
    }
  }
  if (error !== undefined) return { ok: false, error };

  // --- Rule 2 + binding resolution: a scope-aware walk of the whole module. -----
  // Scope entries retain initializers only where the classifier can prove their data shape.
  const scopes: Scope[] = [];
  const bindings = new Map<ts.Identifier, ts.Expression>();
  const accesses: ts.ElementAccessExpression[] = [];
  const inputRefs = new Set<ts.Identifier>();
  const unstable = new Set<ts.Expression>();
  let nextSite = 0;
  let hasGroup = false;

  const resolves = (name: string): boolean => scopes.some((s) => s.has(name));

  const checkRef = (name: string, position: Position, node: ts.Node): void => {
    if (position === "skip") return;
    if (resolves(name)) return; // a local binding shadows everything.
    if (SCRIPT_API.has(name)) return;
    if (VALUE_GLOBALS.has(name)) return;
    const banned = BANNED_GLOBALS.get(name);
    if (banned !== undefined) {
      fail(`${name} is banned in a workflow script: ${banned} (spec 4.2).`);
      return;
    }
    const ambient = AMBIENT.get(name);
    if (ambient !== undefined) {
      switch (position) {
        case "base":
          return; // the member access is validated where it is visited.
        case "callee":
          if (ambient.callable) return;
          fail(`${name} may appear only as the base of an allowlisted member access (spec 4.2).`);
          return;
        case "new-callee":
          if (ambient.constructable) return;
          fail(`${name} cannot be constructed in a workflow script (spec 4.2).`);
          return;
        case "computed-base":
          fail(`computed property access on the ambient namespace ${name} is not permitted (spec 4.2).`);
          return;
        default:
          fail(
            `the ambient namespace ${name} may appear only as the base of an allowlisted member ` +
              "access; aliasing it is not permitted (spec 4.2).",
          );
          return;
      }
    }
    void node;
    fail(`unbound identifier "${name}" is not permitted in a workflow script (spec 4.2).`);
  };

  const checkMember = (pae: ts.PropertyAccessExpression): void => {
    const member = pae.name.text;
    if (REFLECTIVE_MEMBERS.has(member)) {
      fail(`reflective/prototype access (".${member}") is not permitted (spec 4.2).`);
      return;
    }
    const base = pae.expression;
    if (ts.isIdentifier(base) && !resolves(base.text)) {
      const ambient = AMBIENT.get(base.text);
      if (ambient !== undefined) {
        if (ambient.banned?.has(member)) {
          fail(`${base.text}.${member} is banned in a workflow script (nondeterministic or unsafe) (spec 4.2).`);
        } else if (!ambient.members.has(member)) {
          fail(`${base.text}.${member} is not an allowlisted member (spec 4.2).`);
        } else if (!/^[A-Z][A-Z0-9_]*$/.test(member) &&
            !(ts.isCallExpression(pae.parent) && pae.parent.expression === pae)) {
          fail("An ambient member function requires a direct call.");
        }
      }
    }
  };

  const checkNew = (node: ts.NewExpression): void => {
    const callee = node.expression;
    if (ts.isIdentifier(callee) && !resolves(callee.text)) {
      const ambient = AMBIENT.get(callee.text);
      if (ambient !== undefined && ambient.newNeedsArgs && (node.arguments?.length ?? 0) === 0) {
        fail(
          `argless "new ${callee.text}()" reads the ambient clock and is banned; ` +
            "pass an explicit argument for a deterministic value (spec 4.2).",
        );
      }
    }
  };

  // The SUPPORTED `agent()` OPTION FORMS (spec 11; GUIDE.md "Writing agent() options").
  // Every cross-model `peer` a call can declare must be proven here, before the module
  // is evaluated, so no earlier call can have dispatched. The options argument is:
  //   - absent; or
  //   - a PLAIN OPTIONS LITERAL written directly as the second argument: every member a
  //     data property (`key: value`) or a shorthand (`key`) whose key is written plainly
  //     (a name, a string or a number), or a spread of an inline plain options literal
  //     — no other spread, no computed key, accessor, method or `__proto__` key; or
  //   - a conditional or parenthesised choice between plain options literals.
  // A `peer` is declared at most once, directly in the plain options literal written as
  // the second argument (never inside a spread, a conditional or parentheses, so it is
  // never chosen or merged at runtime), as ONE string literal holding a routing label.
  // Every other form is refused. Diagnostics name the restriction and never echo
  // script text.
  const checkAgentCall = (call: ts.CallExpression): void => {
    if (call.arguments.some(ts.isSpreadElement)) {
      fail("agent() arguments must be written directly, not passed through a spread: the options could carry a cross-model peer the preflight cannot prove (spec 11).");
      return;
    }
    const options = call.arguments[1];
    if (options === undefined) return;
    if (ts.isObjectLiteralExpression(options)) {
      checkOptionsLiteral(options, true);
      return;
    }
    const choices: ts.ObjectLiteralExpression[] = [];
    if (!collectOptionChoices(options, choices)) {
      fail("agent() options must be a plain object literal written at the call site, not a value referenced or computed at runtime: it could carry a cross-model peer the preflight cannot prove (spec 11).");
      return;
    }
    for (const choice of choices) checkOptionsLiteral(choice, false);
  };

  /** Check one plain options literal; `direct` when it is written directly as the agent() options. */
  const checkOptionsLiteral = (options: ts.ObjectLiteralExpression, direct: boolean): void => {
    let declared = false;
    for (const member of options.properties) {
      if (error !== undefined) return;
      if (ts.isSpreadAssignment(member)) {
        // Only an inline plain options literal (or a choice between them) may be spread:
        // its members are visible here, and it may not carry the peer.
        const spread: ts.ObjectLiteralExpression[] = [];
        if (!collectOptionChoices(member.expression, spread)) {
          fail("agent() options may spread only an inline plain options literal: a spread of a value referenced or computed at runtime could carry a cross-model peer the preflight cannot prove (spec 11).");
          return;
        }
        for (const inner of spread) checkOptionsLiteral(inner, false);
        continue;
      }
      const name = member.name;
      if (ts.isComputedPropertyName(name)) {
        fail("agent() options must write every key plainly, not as a computed key: it could name a cross-model peer the preflight cannot prove (spec 11).");
        return;
      }
      const key = ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : undefined;
      if (key === undefined) {
        fail("agent() options must write every key plainly, as a name, a string or a number (spec 11).");
        return;
      }
      if (key === "__proto__") {
        fail("agent() options must not name a __proto__ key: it could supply an inherited cross-model peer (spec 11).");
        return;
      }
      if (!ts.isPropertyAssignment(member) && !ts.isShorthandPropertyAssignment(member)) {
        fail(key === "peer"
          ? "The cross-model peer must be a data property, not an accessor or method (spec 11)."
          : "agent() options must be data properties, not accessors or methods (spec 11).");
        return;
      }
      if (key !== "peer") continue;
      if (!direct) {
        fail("The cross-model peer must be declared in a plain options literal written directly as the agent() options, not inside a spread, a conditional or a parenthesised options expression (spec 11).");
        return;
      }
      if (declared) {
        fail("The cross-model peer is declared more than once (spec 11).");
        return;
      }
      declared = true;
      if (ts.isShorthandPropertyAssignment(member)) {
        fail("The cross-model peer must be a single string literal label, not a binding reference resolved at runtime (spec 11).");
        return;
      }
      checkPeerValue(member.initializer);
    }
  };

  /** A `peer` value must be ONE string literal holding a routing label, written as is. */
  const checkPeerValue = (value: ts.Expression): void => {
    if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
      // The literal is never echoed: a preflight diagnostic carries no script text.
      if (!isRoutingLabel(value.text)) fail("The cross-model peer is not a routing label (spec 11).");
    } else if (ts.isParenthesizedExpression(value)) {
      fail("The cross-model peer must be a single string literal label written as is, not wrapped in parentheses (spec 11).");
    } else if (ts.isConditionalExpression(value) || (ts.isBinaryExpression(value) && CHOICE_OPERATORS.has(value.operatorToken.kind))) {
      fail("The cross-model peer must be a single string literal label, not one chosen by a condition at runtime (spec 11).");
    } else if (ts.isTemplateExpression(value) || (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken)) {
      fail("The cross-model peer must be a whole routing label, not one assembled at runtime (spec 11).");
    } else if (isNonStringLiteral(value)) {
      fail("The cross-model peer must be a routing label string (spec 11).");
    } else {
      fail("The cross-model peer must be a single string literal label: a value referenced or computed at runtime cannot be proven before evaluation (spec 11).");
    }
  };

  const positionOf = (id: ts.Identifier): Position => {
    const parent = id.parent;
    if (ts.isPropertyAccessExpression(parent)) {
      if (parent.name === id) return "skip"; // the `.member` name
      if (parent.expression === id) return "base";
    }
    if (ts.isElementAccessExpression(parent)) {
      if (parent.expression === id) return "computed-base";
      // the argument (key) is an ordinary value reference.
    }
    if (ts.isCallExpression(parent) && parent.expression === id) return "callee";
    if (ts.isNewExpression(parent) && parent.expression === id) return "new-callee";
    if (ts.isPropertyAssignment(parent) && parent.name === id) return "skip"; // object key
    if (ts.isBindingElement(parent) && parent.propertyName === id) return "skip"; // `{ key: local }` key
    if (ts.isPropertyAccessExpression(parent)) return "value";
    if (isDeclarationName(id)) return "skip";
    if (ts.isLabeledStatement(parent) || ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) {
      return "skip";
    }
    return "value";
  };

  const walk = (node: ts.Node): void => {
    if (error !== undefined) return;

    // Imports and dynamic code are rejected regardless of position.
    if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) {
      fail("module imports are not permitted in a workflow script (spec 4.2).");
      return;
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      fail("re-exporting from a module is not permitted in a workflow script (spec 4.2).");
      return;
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      fail("dynamic import() is not permitted in a workflow script (spec 4.2).");
      return;
    }
    if (ts.isExportSpecifier(node) && node.name.text === "meta" && node.propertyName && node.propertyName.text !== "meta") {
      fail("meta must be declared directly as an object/array literal (spec 4.2).");
      return;
    }
    if (ts.isWithStatement(node)) {
      fail("`with` statements are not permitted in a workflow script (spec 4.2).");
      return;
    }

    if (ts.isPropertyAccessExpression(node)) checkMember(node);
    if (ts.isElementAccessExpression(node)) accesses.push(node);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "agent" && !resolves("agent")) {
      checkAgentCall(node);
    }
    if (ts.isNewExpression(node)) checkNew(node);
    if (node.kind === ts.SyntaxKind.ThisKeyword) fail("The implicit receiver is unavailable in a workflow.");
    if (ts.isIdentifier(node)) {
      const position = positionOf(node);
      checkRef(node.text, position, node);
      if (node.text.startsWith("__afw_") || node.text === "__awaiter") fail("Reserved workflow binding.");
      const binding = scopes.findLast(scope => scope.has(node.text));
      const initial = binding?.get(node.text);
      if (initial) {
        bindings.set(node, initial);
        if (ts.isBinaryExpression(node.parent) && node.parent.left === node &&
            node.parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
            node.parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) unstable.add(initial);
      }
      if (!binding && node.text === "args") inputRefs.add(node);
      if (node.text === "meta" && node !== metaDeclaration &&
          (isDeclarationName(node) || (position !== "skip" && !isReadOnlyMetaUse(node)))) {
        fail("meta must be a single immutable literal declaration (spec 4.2).");
      }
      if (!binding && position !== "skip" && ["agent", "workflow", "parallel", "pipeline"].includes(node.text)) {
        if (position !== "callee") fail("A workflow operation requires a direct call site.");
        else {
          replace(node, `__afw_site("${node.text}", "site-${nextSite++}")`);
          if (node.text === "parallel" || node.text === "pipeline") hasGroup = true;
        }
      }
    }

    const pushed = enterScopes(node, scopes);
    ts.forEachChild(node, walk);
    for (let i = 0; i < pushed; i += 1) scopes.pop();
  };

  walk(sf);
  for (const [ref, initial] of bindings) {
    if (isMetaAlias(initial, bindings) && !isReadOnlyMetaUse(ref)) fail("Cannot modify a metadata alias.");
    if (unstable.has(initial)) bindings.delete(ref);
  }
  for (const access of accesses) {
    if (!isDataExpression(access.expression, bindings, inputRefs) || !isDataKey(access.argumentExpression, bindings)) {
      fail("An indexed read requires a data receiver and a scalar data key.");
      continue;
    }
    if (access.questionDotToken || !isReadOnlyIndexUse(access)) {
      fail("Unsupported optional or mutating indexed expression.");
      continue;
    }
    const start = access.expression.getStart(sf);
    edits.push({start, end:start, value:"__afw_read_data("});
    for (const token of access.getChildren(sf)) {
      if (token.kind === ts.SyntaxKind.OpenBracketToken) replace(token, ",");
      if (token.kind === ts.SyntaxKind.CloseBracketToken) replace(token, ")");
    }
  }
  if (error !== undefined) return { ok: false, error };
  let prepared = source;
  for (const edit of edits.sort((left, right) => right.start - left.start)) {
    prepared = prepared.slice(0, edit.start) + edit.value + prepared.slice(edit.end);
  }
  // Native await bypasses userland promise callbacks. Lower async functions to
  // generators in grouped scripts so every resumed job uses the member's frame.
  if (hasGroup) {
    prepared = ts.transpileModule(prepared, {
      compilerOptions: { target: ts.ScriptTarget.ES2016, module: ts.ModuleKind.None, alwaysStrict: true },
    }).outputText;
  }
  return { ok: true, meta, source: prepared };
}

/** Binary operators that choose between operands at runtime (a `peer` must not be chosen). */
const CHOICE_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

/**
 * Collect the plain options literals a conditional or parenthesised `agent()` options
 * expression chooses between. False when any branch is not (a choice between) object
 * literals — such options are refused.
 */
function collectOptionChoices(expr: ts.Expression, out: ts.ObjectLiteralExpression[]): boolean {
  if (ts.isParenthesizedExpression(expr)) return collectOptionChoices(expr.expression, out);
  if (ts.isConditionalExpression(expr)) {
    return collectOptionChoices(expr.whenTrue, out) && collectOptionChoices(expr.whenFalse, out);
  }
  if (!ts.isObjectLiteralExpression(expr)) return false;
  out.push(expr);
  return true;
}

/** True for a literal (or literal-like value) that is not a string: never a routing label. */
function isNonStringLiteral(value: ts.Expression): boolean {
  return ts.isNumericLiteral(value) || ts.isBigIntLiteral(value) || ts.isPrefixUnaryExpression(value) ||
    value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword || value.kind === ts.SyntaxKind.NullKeyword ||
    ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value) || ts.isRegularExpressionLiteral(value) ||
    ts.isFunctionExpression(value) || ts.isArrowFunction(value) || ts.isClassExpression(value) ||
    (ts.isIdentifier(value) && value.text === "undefined");
}

/** True when `node` is an object/array literal built only from literals. */
function isLiteralOfLiterals(node: ts.Expression): boolean {
  switch (node.kind) {
    case ts.SyntaxKind.StringLiteral:
    case ts.SyntaxKind.NumericLiteral:
    case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
    case ts.SyntaxKind.TrueKeyword:
    case ts.SyntaxKind.FalseKeyword:
    case ts.SyntaxKind.NullKeyword:
      return true;
    default:
      break;
  }
  // A signed numeric literal (`-1`, `+2`) is still a literal.
  if (ts.isPrefixUnaryExpression(node)) {
    const op = node.operator;
    if ((op === ts.SyntaxKind.MinusToken || op === ts.SyntaxKind.PlusToken) && ts.isNumericLiteral(node.operand)) {
      return true;
    }
    return false;
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.every((el) => !ts.isSpreadElement(el) && !ts.isOmittedExpression(el) && isLiteralOfLiterals(el));
  }
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.every((prop) => {
      if (!ts.isPropertyAssignment(prop)) return false; // shorthand/spread/getter/setter/method
      if (ts.isComputedPropertyName(prop.name) || prop.name.getText().replace(/[\x22\x27]/g, "") === "__proto__") return false; // a computed key is not a literal
      return isLiteralOfLiterals(prop.initializer);
    });
  }
  return false;
}

/** True when `id` is the NAME introduced by a declaration (not a reference to one). */
function isDeclarationName(id: ts.Identifier): boolean {
  const parent = id.parent;
  if (ts.isParameter(parent) && parent.name === id) return true;
  if (ts.isVariableDeclaration(parent) && parent.name === id) return true;
  if (ts.isBindingElement(parent) && parent.name === id) return true;
  if (ts.isFunctionDeclaration(parent) && parent.name === id) return true;
  if (ts.isFunctionExpression(parent) && parent.name === id) return true;
  if (ts.isClassDeclaration(parent) && parent.name === id) return true;
  if (ts.isClassExpression(parent) && parent.name === id) return true;
  if (ts.isMethodDeclaration(parent) && parent.name === id) return true;
  if ((ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent)) && parent.name === id) return true;
  if (ts.isPropertyDeclaration(parent) && parent.name === id) return true;
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) return true;
  return false;
}

/** Push the scope(s) a node introduces and return how many were pushed. */
type Scope = Map<string, ts.Expression | undefined>;

function enterScopes(node: ts.Node, scopes: Scope[]): number {
  if (ts.isSourceFile(node)) {
    const scope: Scope = new Map();
    collectVarHoist(node, scope);
    collectBlockDeclarations(node, scope);
    scopes.push(scope);
    return 1;
  }
  if (isFunctionLike(node)) {
    const scope: Scope = new Map();
    if ((ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) && node.name) {
      scope.set(node.name.text, undefined); // a named function expression's own name is in scope inside it
    }
    for (const param of node.parameters) collectBindingNames(param.name, scope);
    if (node.body !== undefined) collectVarHoist(node.body, scope);
    scopes.push(scope);
    return 1;
  }
  if (
    ts.isBlock(node) ||
    ts.isCaseBlock(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCatchClause(node)
  ) {
    const scope: Scope = new Map();
    collectBlockDeclarations(node, scope);
    scopes.push(scope);
    return 1;
  }
  return 0;
}

/** True for every node that owns a function scope (its params and hoisted vars). */
function isFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

/** Collect lexical declarations directly in a block-like node into `scope`. */
function collectBlockDeclarations(node: ts.Node, scope: Scope): void {
  const addFromStatement = (stmt: ts.Node): void => {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) collectBindingNames(decl.name, scope, (stmt.declarationList.flags & ts.NodeFlags.Const) ? decl.initializer : undefined);
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      scope.set(stmt.name.text, undefined);
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      scope.set(stmt.name.text, undefined);
    }
  };

  if (ts.isSourceFile(node) || ts.isBlock(node)) {
    for (const stmt of node.statements) addFromStatement(stmt);
  } else if (ts.isCaseBlock(node)) {
    for (const clause of node.clauses) for (const stmt of clause.statements) addFromStatement(stmt);
  } else if (ts.isForStatement(node) && node.initializer && ts.isVariableDeclarationList(node.initializer)) {
    for (const decl of node.initializer.declarations) collectBindingNames(decl.name, scope, decl.initializer && ts.isNumericLiteral(decl.initializer) ? decl.initializer : undefined);
  } else if (
    (ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
    ts.isVariableDeclarationList(node.initializer)
  ) {
    for (const decl of node.initializer.declarations) collectBindingNames(decl.name, scope);
  } else if (ts.isCatchClause(node) && node.variableDeclaration) {
    collectBindingNames(node.variableDeclaration.name, scope);
  }
}

/** Collect `var`-hoisted and nested function-declaration names into a function scope. */
function collectVarHoist(root: ts.Node, scope: Scope): void {
  const visit = (node: ts.Node): void => {
    if (node !== root && isFunctionLike(node)) return; // do not cross into a nested function
    if (ts.isVariableStatement(node)) {
      const isVar = (node.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) === 0;
      if (isVar) for (const decl of node.declarationList.declarations) collectBindingNames(decl.name, scope);
    } else if (ts.isVariableDeclarationList(node)) {
      const isVar = (node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) === 0;
      if (isVar) for (const decl of node.declarations) collectBindingNames(decl.name, scope);
    } else if (ts.isFunctionDeclaration(node) && node !== root && node.name) {
      scope.set(node.name.text, undefined);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
}

/** Add every bound name in a binding name/pattern (including destructuring) to `scope`. */
function collectBindingNames(name: ts.BindingName, scope: Scope, initializer?: ts.Expression): void {
  if (ts.isIdentifier(name)) {
    scope.set(name.text, initializer);
    return;
  }
  for (const element of name.elements) {
    if (ts.isOmittedExpression(element)) continue;
    collectBindingNames(element.name, scope);
  }
}

function readLiteral(node: ts.Expression): unknown {
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(readLiteral);
  if (ts.isObjectLiteralExpression(node)) {
    return Object.fromEntries(node.properties.map(property => {
      const {name, initializer} = property as ts.PropertyAssignment;
      return [(name as ts.Identifier | ts.StringLiteral).text, readLiteral(initializer)];
    }));
  }
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isPrefixUnaryExpression(node)) return Number(readLiteral(node.operand)) * (node.operator === ts.SyntaxKind.MinusToken ? -1 : 1);
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  return node.kind === ts.SyntaxKind.TrueKeyword;
}

function isReadOnlyMetaUse(id: ts.Identifier): boolean {
  let expr: ts.Expression = id;
  while ((ts.isPropertyAccessExpression(expr.parent) || ts.isElementAccessExpression(expr.parent) ||
      ts.isParenthesizedExpression(expr.parent)) && expr.parent.expression === expr) expr = expr.parent;
  const parent = expr.parent;
  if (ts.isCallExpression(parent) && parent.expression === expr) return false;
  if (ts.isBinaryExpression(parent) && parent.left === expr &&
      parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return false;
  return !ts.isPostfixUnaryExpression(parent) && !ts.isPrefixUnaryExpression(parent) && !ts.isDeleteExpression(parent);
}

function initializerOf(expr: ts.Expression, bindings: Map<ts.Identifier, ts.Expression>): ts.Expression {
  const seen = new Set<ts.Expression>();
  while (!seen.has(expr)) {
    seen.add(expr);
    if (ts.isParenthesizedExpression(expr)) expr = expr.expression;
    else if (ts.isIdentifier(expr) && bindings.has(expr)) expr = bindings.get(expr)!;
    else break;
  }
  return expr;
}

function isDataKey(expr: ts.Expression, bindings: Map<ts.Identifier, ts.Expression>): boolean {
  const value = initializerOf(expr, bindings);
  return ts.isNumericLiteral(value) || (ts.isStringLiteralLike(value) && !REFLECTIVE_MEMBERS.has(value.text));
}

function isDataExpression(
  expr: ts.Expression, bindings: Map<ts.Identifier, ts.Expression>, inputRefs: Set<ts.Identifier>,
  seen = new Set<ts.Expression>(),
): boolean {
  const value = initializerOf(expr, bindings);
  if (seen.has(value)) return false;
  seen.add(value);
  if (ts.isIdentifier(value)) return inputRefs.has(value);
  if (ts.isElementAccessExpression(value)) {
    return isDataExpression(value.expression, bindings, inputRefs, seen) && isDataKey(value.argumentExpression, bindings);
  }
  return (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value) || ts.isStringLiteralLike(value)) &&
    isLiteralOfLiterals(value);
}

function isReadOnlyIndexUse(access: ts.ElementAccessExpression): boolean {
  const parent = access.parent;
  if (ts.isBinaryExpression(parent) && parent.left === access &&
      parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return false;
  return !ts.isDeleteExpression(parent) && !ts.isPostfixUnaryExpression(parent) &&
    !(ts.isPrefixUnaryExpression(parent) && (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken));
}

function isMetaAlias(initial: ts.Expression, bindings: Map<ts.Identifier, ts.Expression>): boolean {
  let current = initial;
  const seen = new Set<ts.Expression>();
  while (!seen.has(current)) {
    seen.add(current);
    if (ts.isIdentifier(current) && current.text === "meta") return true;
    if (ts.isParenthesizedExpression(current) || ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
      current = current.expression;
    } else if (ts.isIdentifier(current) && bindings.has(current)) current = bindings.get(current)!;
    else break;
  }
  return false;
}
