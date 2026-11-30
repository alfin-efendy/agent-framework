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
// TypeScript — one of the tools this framework drives — is used purely as a
// parser here: the script is parsed as plain JavaScript and only its syntax tree
// is inspected. No type information is used and nothing is emitted.

import ts from "typescript";

/** The outcome of the static preflight over a workflow script. */
export interface PreflightResult {
  /** True when the script passed every preflight rule. */
  readonly ok: boolean;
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
  /** Allowed static members, or "*" for any non-reflective member. */
  readonly members: "*" | ReadonlySet<string>;
  /** Members rejected even when `members` is "*" (e.g. `Math.random`). */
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

const ALL_ERRORS: AmbientRule = { members: "*", callable: true, constructable: true };

/** Ambient namespaces/intrinsics allowed as the base of a member access. */
const AMBIENT: ReadonlyMap<string, AmbientRule> = new Map<string, AmbientRule>([
  ["JSON", { members: "*" }],
  ["Math", { members: "*", banned: new Set(["random"]) }],
  ["Object", { members: "*", banned: OBJECT_REFLECTIVE, callable: true, constructable: true }],
  ["Array", { members: "*", callable: true, constructable: true }],
  ["Number", { members: "*", callable: true }],
  ["String", { members: "*", callable: true }],
  ["Boolean", { members: "*", callable: true }],
  ["Date", { members: new Set(["parse", "UTC"]), banned: new Set(["now"]), constructable: true, newNeedsArgs: true }],
  ["Promise", { members: new Set(["all", "allSettled", "resolve", "reject"]), banned: new Set(["race", "any"]) }],
  ["RegExp", { members: "*", callable: true, constructable: true }],
  ["Map", { members: "*", constructable: true }],
  ["Set", { members: "*", constructable: true }],
  ["WeakMap", { members: "*", constructable: true }],
  ["WeakSet", { members: "*", constructable: true }],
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
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === "meta") {
      fail("meta must be a pure data literal, not a function (spec 4.2).");
    } else if (ts.isClassDeclaration(stmt) && stmt.name?.text === "meta") {
      fail("meta must be a pure data literal, not a class (spec 4.2).");
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === "meta") {
          if (decl.initializer === undefined || !isLiteralOfLiterals(decl.initializer)) {
            fail(
              "meta must be an object/array literal of literals (no call, member expression, " +
                "getter, template concatenation or identifier reference) — spec 4.2.",
            );
          }
        }
      }
    }
  }
  if (error !== undefined) return { ok: false, error };

  // --- Rule 2 + binding resolution: a scope-aware walk of the whole module. -----
  const scopes: Set<string>[] = [];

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
        } else if (ambient.members !== "*" && !ambient.members.has(member)) {
          fail(`${base.text}.${member} is not an allowlisted member (spec 4.2).`);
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
    if (ts.isWithStatement(node)) {
      fail("`with` statements are not permitted in a workflow script (spec 4.2).");
      return;
    }

    if (ts.isPropertyAccessExpression(node)) checkMember(node);
    if (ts.isElementAccessExpression(node)) {
      // A computed read requires a data receiver; the ambient case is reported
      // via the base identifier's `computed-base` position.
    }
    if (ts.isNewExpression(node)) checkNew(node);
    if (ts.isIdentifier(node)) checkRef(node.text, positionOf(node), node);

    const pushed = enterScopes(node, scopes);
    ts.forEachChild(node, walk);
    for (let i = 0; i < pushed; i += 1) scopes.pop();
  };

  walk(sf);
  return error === undefined ? { ok: true } : { ok: false, error };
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
      if (ts.isComputedPropertyName(prop.name)) return false; // a computed key is not a literal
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
function enterScopes(node: ts.Node, scopes: Set<string>[]): number {
  if (ts.isSourceFile(node)) {
    const scope = new Set<string>();
    collectVarHoist(node, scope);
    collectBlockDeclarations(node, scope);
    scopes.push(scope);
    return 1;
  }
  if (isFunctionLike(node)) {
    const scope = new Set<string>();
    if ((ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) && node.name) {
      scope.add(node.name.text); // a named function expression's own name is in scope inside it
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
    const scope = new Set<string>();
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
function collectBlockDeclarations(node: ts.Node, scope: Set<string>): void {
  const addFromStatement = (stmt: ts.Node): void => {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) collectBindingNames(decl.name, scope);
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      scope.add(stmt.name.text);
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      scope.add(stmt.name.text);
    }
  };

  if (ts.isSourceFile(node) || ts.isBlock(node)) {
    for (const stmt of node.statements) addFromStatement(stmt);
  } else if (ts.isCaseBlock(node)) {
    for (const clause of node.clauses) for (const stmt of clause.statements) addFromStatement(stmt);
  } else if (ts.isForStatement(node) && node.initializer && ts.isVariableDeclarationList(node.initializer)) {
    for (const decl of node.initializer.declarations) collectBindingNames(decl.name, scope);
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
function collectVarHoist(root: ts.Node, scope: Set<string>): void {
  const visit = (node: ts.Node): void => {
    if (node !== root && isFunctionLike(node)) return; // do not cross into a nested function
    if (ts.isVariableStatement(node)) {
      const isVar = (node.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) === 0;
      if (isVar) for (const decl of node.declarationList.declarations) collectBindingNames(decl.name, scope);
    } else if (ts.isVariableDeclarationList(node)) {
      const isVar = (node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) === 0;
      if (isVar) for (const decl of node.declarations) collectBindingNames(decl.name, scope);
    } else if (ts.isFunctionDeclaration(node) && node !== root && node.name) {
      scope.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
}

/** Add every bound name in a binding name/pattern (including destructuring) to `scope`. */
function collectBindingNames(name: ts.BindingName, scope: Set<string>): void {
  if (ts.isIdentifier(name)) {
    scope.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (ts.isOmittedExpression(element)) continue;
    collectBindingNames(element.name, scope);
  }
}
