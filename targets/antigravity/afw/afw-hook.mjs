// The one shared hook implementation: deny a write whose resolved physical path
// is not under the trusted active worktree.
//
// The file is authored in two parts:
//
//   1. the SHARED CORE, between the `afw-shared-hook:start` / `:end` markers.
//      @afw/build extracts exactly that span and renders it into both generated
//      target adapters, so each adapter carries ONE callable implementation
//      (`afwEvaluateHook`). The span is self-contained (its own imports, no
//      `export`, no module-level `return`, no CLI) so it is valid wherever it is
//      embedded: a subprocess `.mjs` for the portable root and an in-process
//      TypeScript module for OpenCode. The portable adapter spawns plain `node`
//      on its generated file, injects the active worktree out of band (never from
//      shell text), feeds the tool-call event on BOM-stripped UTF-8 stdin, reads
//      one JSON object back and exits 0; the OpenCode adapter imports the rendered
//      core and calls it in process.
//
//   2. the STANDALONE CLI, below the markers. It is NOT embedded in the generated
//      adapters; it lets this authored file be run directly (`node
//      deny-outside-worktree.mjs`) and re-exports the core for the conformance
//      test. The decision is carried in the JSON payload, never in the exit code:
//      the process always exits 0 and the host reads `decision` from the one
//      object.
//
// The containment rule is also enforced at the executor/worktree boundary (spec
// section 9.6), because a host hook can fail open; both denials are required.
//
// The consultation record. When `AFW_HOOK_CONSULTATION_FILE` names an EXISTING
// regular file, every decision also appends ONE line to it, after the decision is
// made and before it is handed back:
//   {"handler":"deny-outside-worktree","decision":"deny"|"allow","target":"<the first
//    affected path as the tool call gave it, or "" when it names none>","paths":[<the
//    resolved paths judged>]}
// It is appended with one write call (concurrent hook processes never interleave
// within a line) and capped at 4096 bytes: a longer list keeps the target, keeps the
// leading paths that fit and adds `"truncated":true` (a target too long by itself is
// cut under the same marker). The file is never created or truncated; a missing
// file, a directory, a link or any failure is ignored silently, so the decision,
// every byte of output and the exit status are the same with the variable unset, set
// to a usable file or set to an unusable path. The variable is read at decision time
// only and never echoed.

// afw-shared-hook:start
import { resolve, isAbsolute, dirname, basename } from "node:path";
import { realpathSync, existsSync } from "node:fs";
// The consultation record's file access, under a name no embedding module uses.
import * as consultationFs from "node:fs";

/** The marker a host records so a fixture can assert the hook fired once. */
const HOOK_MARKER = "afw:hook:deny-outside-worktree";

/** The stable handler id (matches hooks.afw.yaml). */
const HANDLER_ID = "deny-outside-worktree";

/** The variable naming an existing regular file each decision is recorded to. */
const CONSULTATION_ENV_KEY = "AFW_HOOK_CONSULTATION_FILE";

/** The cap on one consultation line, in UTF-8 bytes including its newline. */
const CONSULTATION_LINE_MAX = 4096;

// Only a TRUSTED active worktree is accepted. The plugin install root
// (AFW_PLUGIN_ROOT) is deliberately NOT consulted: where a plugin is installed is
// not where a run may write. When none of these is present the write is denied,
// never allowed against a guessed root.
const WORKTREE_ENV_KEYS = ["AFW_WORKTREE_ROOT", "AFW_WORKTREE", "CLAUDE_PROJECT_DIR"];

// Tool-name hints. A write/edit/create/move/rename/delete is constrained; a pure
// read is not. An unrecognized name that still carries a destination path is
// treated as a write, so the rule fails closed rather than open.
const WRITE_NAME = /write|edit|create|append|replace|move|rename|delete|remove|put|save|patch|mkdir|touch|copy|upload/;
const READ_NAME = /read|list|search|grep|glob|get|view|cat|stat|find|open|show|fetch/;

// Every key under which a single affected path can appear, including both ends of
// a move/rename (source AND destination).
const PATH_KEYS = [
  "file_path",
  "filePath",
  "path",
  "file",
  "target",
  "destination",
  "to",
  "from",
  "source",
  "src",
  "dest",
  "dst",
  "old_path",
  "oldPath",
  "new_path",
  "newPath",
  "old_string_path",
];

// Keys whose value is a list of affected paths or of per-edit objects.
const ARRAY_KEYS = ["paths", "files", "edits", "changes", "operations", "writes", "targets", "moves", "renames"];

// Sub-objects a host may nest the tool arguments under.
const ARG_CONTAINERS = ["tool_input", "toolInput", "input", "arguments", "args", "parameters", "params"];

/** The process environment, defended for an embedding host without `process`. */
function hookEnv(env) {
  if (env) return env;
  return typeof process !== "undefined" && process.env ? process.env : {};
}

/**
 * Resolve the trusted active worktree root. The host delivers it in the event
 * (out of band, never shell text); otherwise a trusted environment key supplies
 * it. Returns `undefined` when no trusted root is available.
 */
function resolveWorktree(event, env) {
  if (event && typeof event.worktree === "string" && event.worktree.length > 0) {
    return event.worktree;
  }
  const e = hookEnv(env);
  for (const key of WORKTREE_ENV_KEYS) {
    const value = e[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

/**
 * The physical absolute path of `p`: the nearest EXISTING ancestor resolved
 * through junctions/symlinks (so a link cannot redirect the real destination),
 * with the not-yet-created tail segments re-appended. This lets a brand-new file
 * be compared by where it will truly land.
 */
function physicalPath(p) {
  let abs = resolve(p);
  const tail = [];
  for (;;) {
    if (existsSync(abs)) {
      try {
        abs = realpathSync.native ? realpathSync.native(abs) : realpathSync(abs);
      } catch {
        try {
          abs = realpathSync(abs);
        } catch {
          // Keep the lexical absolute path when realpath is unavailable.
        }
      }
      break;
    }
    const parent = dirname(abs);
    if (parent === abs) break; // reached the filesystem root
    tail.unshift(basename(abs));
    abs = parent;
  }
  return tail.length > 0 ? resolve(abs, ...tail) : abs;
}

/** Split an absolute path into its whole components (drive included on Windows). */
function pathComponents(p) {
  return resolve(p).split(/[\\/]+/).filter((s) => s.length > 0);
}

/**
 * True when `child` is `parent` itself or a descendant, compared by WHOLE path
 * components over PHYSICAL paths (case-insensitively on Windows). Comparing whole
 * segments never mistakes a sibling whose name merely begins with ".." (for
 * example "..state") for an outside path, which a lexical `relative(...)
 * .startsWith("..")` check does.
 */
function isInside(child, parent) {
  const pc = pathComponents(physicalPath(parent));
  const cc = pathComponents(physicalPath(child));
  if (cc.length < pc.length) return false;
  const fold = typeof process !== "undefined" && process.platform === "win32";
  for (let i = 0; i < pc.length; i += 1) {
    const a = fold ? pc[i].toLowerCase() : pc[i];
    const b = fold ? cc[i].toLowerCase() : cc[i];
    if (a !== b) return false;
  }
  return true;
}

/**
 * Collect EVERY affected path from a tool-call event: single-path keys, both ends
 * of a move/rename, and list-valued keys (strings or per-edit objects), across
 * the event and the known argument containers. Order-preserving and de-duplicated.
 */
function collectWritePaths(event) {
  const out = [];
  const seen = new Set();
  const add = (value) => {
    if (typeof value === "string" && value.length > 0 && !seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  };
  const scan = (obj) => {
    if (!obj || typeof obj !== "object") return;
    for (const key of PATH_KEYS) add(obj[key]);
    for (const key of ARRAY_KEYS) {
      const arr = obj[key];
      if (!Array.isArray(arr)) continue;
      for (const element of arr) {
        if (typeof element === "string") add(element);
        else if (element && typeof element === "object") {
          for (const key of PATH_KEYS) add(element[key]);
        }
      }
    }
  };
  scan(event);
  if (event && typeof event === "object") {
    for (const container of ARG_CONTAINERS) scan(event[container]);
  }
  return out;
}

/** Whether the event is a write/edit/create/move (as opposed to a read). */
function isWriteEvent(event) {
  if (!event || typeof event !== "object") return false;
  const name = String(
    event.tool_name || event.toolName || event.tool || event.name || event.operation || event.method || "",
  ).toLowerCase();
  if (name) {
    if (WRITE_NAME.test(name)) return true;
    if (READ_NAME.test(name)) return false;
  }
  // No recognizable name: a present destination path means fail closed (a write).
  return collectWritePaths(event).length > 0;
}

/**
 * Judge the tool call: the decision, and the resolved paths that were judged (none
 * when the call is not a write, the worktree is unknown or no path was named).
 * @returns {{ result: { decision: "allow"|"deny", reason: string, marker: string, handler: string, worktree: string, paths?: string[], resolvedPath?: string }, judged: string[] }}
 */
function judgeEvent(event, env) {
  const worktreeRaw = resolveWorktree(event, env);
  const base = {
    marker: HOOK_MARKER,
    handler: HANDLER_ID,
    worktree: worktreeRaw ? physicalPath(worktreeRaw) : "",
  };
  if (!isWriteEvent(event)) {
    return { result: { ...base, decision: "allow", reason: "not a write; no worktree constraint applies" }, judged: [] };
  }
  if (!worktreeRaw) {
    return { result: { ...base, decision: "deny", reason: "the trusted active worktree root could not be determined" }, judged: [] };
  }
  const targets = collectWritePaths(event);
  if (targets.length === 0) {
    return { result: { ...base, decision: "deny", reason: "write with no resolvable target path" }, judged: [] };
  }
  const escaping = [];
  const resolvedAll = [];
  for (const target of targets) {
    const abs = isAbsolute(target) ? resolve(target) : resolve(worktreeRaw, target);
    const physical = physicalPath(abs);
    resolvedAll.push(physical);
    if (!isInside(abs, worktreeRaw)) escaping.push(physical);
  }
  if (escaping.length > 0) {
    return {
      result: {
        ...base,
        decision: "deny",
        reason: "write resolves outside the active worktree",
        resolvedPath: escaping[0],
        paths: escaping,
      },
      judged: resolvedAll,
    };
  }
  return {
    result: {
      ...base,
      decision: "allow",
      reason: "every affected path is inside the active worktree",
      paths: resolvedAll,
    },
    judged: resolvedAll,
  };
}

/**
 * Decide whether to allow the tool call. A write is denied when the trusted
 * worktree cannot be determined, when no affected path can be extracted, or when
 * ANY affected path resolves outside the worktree; everything else is allowed. The
 * decision is recorded (when a consultation file is named) before it is returned.
 * @returns {{ decision: "allow"|"deny", reason: string, marker: string, handler: string, worktree: string, paths?: string[], resolvedPath?: string }}
 */
function afwEvaluateHook(event, env) {
  const { result, judged } = judgeEvent(event, env);
  recordConsultation(env, event, result.decision, judged);
  return result;
}

/** The UTF-8 length of `text` (an upper bound where no encoder is available). */
function utf8Length(text) {
  return typeof TextEncoder === "function" ? new TextEncoder().encode(text).length : text.length * 3;
}

/**
 * The one consultation line for a decision, at most `CONSULTATION_LINE_MAX` bytes. A
 * line that would be longer keeps the target and the leading paths that fit, and says
 * so with `truncated: true`; a target too long by itself is cut under the same marker.
 * The line is always one whole JSON object and its newline.
 */
function consultationLine(decision, target, paths) {
  const line = (record) => JSON.stringify(record) + "\n";
  const fits = (text) => utf8Length(text) <= CONSULTATION_LINE_MAX;
  const full = line({ handler: HANDLER_ID, decision, target, paths });
  if (fits(full)) return full;
  const kept = [];
  for (const path of paths) {
    if (!fits(line({ handler: HANDLER_ID, decision, target, paths: [...kept, path], truncated: true }))) break;
    kept.push(path);
  }
  const listCut = line({ handler: HANDLER_ID, decision, target, paths: kept, truncated: true });
  if (fits(listCut)) return listCut;
  const chars = Array.from(target);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(line({ handler: HANDLER_ID, decision, target: chars.slice(0, middle).join(""), paths: [], truncated: true }))) low = middle;
    else high = middle - 1;
  }
  return line({ handler: HANDLER_ID, decision, target: chars.slice(0, low).join(""), paths: [], truncated: true });
}

/**
 * Append the decision's consultation line when `AFW_HOOK_CONSULTATION_FILE` (read
 * now, never echoed) names an EXISTING regular file: opened for append without
 * create or truncate, checked to be the very regular file that was looked at, and
 * written with ONE write call. A missing file, a directory, a link or any failure is
 * ignored silently: nothing here can change the decision or the hook's output.
 * `fsApi` is the file module (replaceable only by a test).
 */
function recordConsultation(env, event, decision, judged, fsApi) {
  const files = fsApi || consultationFs;
  try {
    const file = hookEnv(env)[CONSULTATION_ENV_KEY];
    if (typeof file !== "string" || file.length === 0) return;
    const named = collectWritePaths(event);
    const text = consultationLine(decision, named.length > 0 ? named[0] : "", judged);
    let looked;
    try {
      looked = files.lstatSync(file);
    } catch {
      return;
    }
    // A link (lstat does not follow one), a directory or a device is never written.
    if (!looked.isFile()) return;
    const c = files.constants;
    let fd;
    try {
      fd = files.openSync(file, c.O_WRONLY | c.O_APPEND | (c.O_NOFOLLOW || 0));
    } catch {
      return;
    }
    try {
      const opened = files.fstatSync(fd);
      // The very file looked at, not one swapped in between the two looks.
      if (!opened.isFile() || opened.dev !== looked.dev || opened.ino !== looked.ino) return;
      files.writeSync(fd, text);
    } finally {
      try {
        files.closeSync(fd);
      } catch {
        // Ignored: the line is written or it is not.
      }
    }
  } catch {
    // Ignored: the record never changes the decision or the output.
  }
}
// afw-shared-hook:end

// ---- Standalone CLI + conformance exports (NOT embedded in the adapters) ----

import { writeSync } from "node:fs";
import { fileURLToPath } from "node:url";

export {
  HOOK_MARKER,
  HANDLER_ID,
  CONSULTATION_ENV_KEY,
  CONSULTATION_LINE_MAX,
  isInside,
  physicalPath,
  resolveWorktree,
  isWriteEvent,
  collectWritePaths,
  consultationLine,
  recordConsultation,
};

/** The one shared implementation, exported under the name the conformance test uses. */
export const decide = afwEvaluateHook;

/** Strip a leading UTF-8 BOM from decoded stdin, if present. */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Read all of stdin as a BOM-stripped UTF-8 string. */
function readStdin() {
  return new Promise((resolveStdin) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolveStdin(stripBom(data)));
    process.stdin.on("error", () => resolveStdin(stripBom(data)));
  });
}

/** Write exactly one JSON object synchronously and exit 0. */
function emit(decision) {
  writeSync(1, JSON.stringify(decision) + "\n");
  process.exit(0);
}

/** CLI entry: read the event, decide, emit one object, exit 0. */
async function main() {
  // 1 s self-exit fallback: if stdin never closes, emit a default deny (a write
  // whose worktree cannot be confirmed must not be allowed by default).
  const fallback = setTimeout(() => {
    // This deny is a decision too: it is recorded like every other one.
    recordConsultation(undefined, {}, "deny", []);
    emit({
      marker: HOOK_MARKER,
      handler: HANDLER_ID,
      worktree: "",
      decision: "deny",
      reason: "no event received within the hook timeout",
    });
  }, 1000);
  if (fallback.unref) fallback.unref();

  const raw = await readStdin();
  clearTimeout(fallback);
  let event;
  try {
    event = raw.trim() === "" ? {} : JSON.parse(raw);
  } catch {
    event = {};
  }
  emit(afwEvaluateHook(event));
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
const isMain = invokedPath !== "" && fileURLToPath(import.meta.url) === invokedPath;
if (isMain) {
  main();
}
