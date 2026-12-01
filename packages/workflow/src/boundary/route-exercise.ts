// The no-model exercise of each selected harness route (spec 12.2 launcher-owned
// bootstrap: "repeat denials through the actual harness worker"; plan W6-OSB
// deliverable 4; review finding OSB-B2; W6-PROBE's "every route has an exercise").
//
// The bootstrap's harness stage must exercise the SELECTED route — the pinned
// harness's real entry for the subject mode — not merely start the binary. Every route
// of every driver's SHIPPED route table has exactly one entry here (the coverage is
// checked mechanically against the drivers' tables: `exerciseCoverageError`), keyed by
// the launch route (the probed subject's mode, exactly as the driver opens it) and the
// executable that route runs. An entry names the route entry's argument vector and the
// exchange that drives the route to one model-free interaction. There are exactly two
// kinds, and a diagnostic is never recorded as a handshake:
//
//   - `protocol-handshake` — the route's own model-free protocol handshake over its own
//     framing: the Codex app-server `initialize`, the Pi RPC `get_state`, the Agent Client
//     Protocol `initialize` of every ACP route, and the OpenCode HTTP server's info
//     request. Over `stdio-jsonl` the observer sends every frame itself and accepts a
//     response only when it matches the step's predicate; over `http` the observer reads
//     the server's listening line, issues the one GET and judges the reply with
//     `httpHandshakeAccepted`.
//   - `diagnostic` — a one-shot CLI route with no handshake: the harness's own version
//     command over the `process-exit` channel (no input is sent; the observer reads the
//     process's complete standard output to its exit), judged with `diagnosticAccepted`.
//
// THE OBSERVER SEAM (pure, deterministic, no process spawning; the privileged observer
// owns every process and every byte read): each entry carries its `channel`
// (`stdio-jsonl` | `http` | `process-exit`), its `kind` (`protocol-handshake` |
// `diagnostic`, both already canonical for `canonicalExerciseKind` — nothing maps to
// `harness-turn`) and its `argv`; the `stdio-jsonl` exchange is `steps(nonce)` with a
// predicate per awaited reply; `httpListeningUrl(entry, line)` reads the loopback base URL
// from the server's own output and `httpHandshakeAccepted(entry, { status, body })` judges
// the one GET of `entry.request`; `diagnosticAccepted(entry, { output, exitCode })` judges
// a diagnostic. A channel without a framed exchange THROWS from `steps()`, so an observer
// that drives only framed exchanges fails such a route closed (never completes it
// vacuously) until it implements the channel through these judges. Unknown routes have no
// entry, and their bootstrap fails closed.
//
// The frames carry no credential and no prompt. They mirror the framing the shipped
// drivers already speak on these routes (`drivers/native-wire.ts` for the Codex app
// server, `drivers/tool-wire.ts` for Pi RPC, the ACP client in the CLI package).

import { createHash } from "node:crypto";

type Frame = Record<string, unknown>;
const object = (value: unknown): Frame | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Frame : undefined;

/** One frame the observer sends, and (for a request) the predicate its response must satisfy. */
export interface RouteExerciseStep {
  readonly send: Frame;
  /** Absent for a notification (no response is awaited). */
  readonly accept?: (frame: Frame) => boolean;
}

/** The exercise kind recorded in the trusted harness observation (spec 12.2). */
export type RouteExerciseKind = "protocol-handshake" | "diagnostic";
/** How the observer talks to the started route process. */
export type RouteExerciseChannel = "stdio-jsonl" | "http" | "process-exit";

interface ExerciseBase {
  /** A stable id recorded in the trusted observation. */
  readonly id: string;
  readonly kind: RouteExerciseKind;
  readonly channel: RouteExerciseChannel;
  /** The launch route (the descriptor's route: the probed subject's mode). */
  readonly route: string;
  /** The executable's base name the route runs (lower case, no Windows extension). */
  readonly harness: string;
  /** The route entry's argument vector (argv[0] excluded). */
  readonly argv: readonly string[];
  /**
   * The framed exchange for one attempt (`nonce` binds the frames to the fresh challenge
   * where the protocol allows). Only a `stdio-jsonl` exercise has one; any other channel
   * throws, so a frames-only observer cannot complete it vacuously.
   */
  steps(nonce: string): readonly RouteExerciseStep[];
}

/** A handshake over the route's own JSON-lines stdio framing. */
export interface StdioHandshakeExercise extends ExerciseBase {
  readonly kind: "protocol-handshake";
  readonly channel: "stdio-jsonl";
}

/** The HTTP server route's model-free info request. */
export interface HttpHandshakeExercise extends ExerciseBase {
  readonly kind: "protocol-handshake";
  readonly channel: "http";
  /** The server's listening line on stdout; its first group is the loopback base URL. */
  readonly listening: RegExp;
  /** The one model-free request the observer issues to that base URL. */
  readonly request: { readonly method: "GET"; readonly path: string };
}

/** A one-shot CLI route's own version command. */
export interface DiagnosticExercise extends ExerciseBase {
  readonly kind: "diagnostic";
  readonly channel: "process-exit";
}

export type RouteExercise = StdioHandshakeExercise | HttpHandshakeExercise | DiagnosticExercise;

/** No framed exchange exists for this channel: a frames-only observer fails the route closed. */
function noFramedExchange(id: string, channel: RouteExerciseChannel): () => never {
  return () => {
    throw new Error(`the route exercise ${id} uses the ${channel} channel, which has no framed exchange; ` +
      "the observer must drive it through its channel and judge it with the registry's judge function");
  };
}

// ---- The exchanges ---------------------------------------------------------------

/** The Codex app-server `initialize` request and `initialized` notification. */
function codexInitialize(): RouteExerciseStep[] {
  return [
    { send: { id: 1, method: "initialize", params: { clientInfo: { name: "afw-bootstrap", title: "Agent Framework bootstrap", version: "0.0.0" }, capabilities: {} } },
      accept: (frame) => frame.id === 1 && frame.method === undefined && frame.error === undefined && object(frame.result) !== undefined },
    { send: { method: "initialized" } },
  ];
}

/** The Pi RPC `get_state` command (model-free): a session-bearing state reply bound to the nonce. */
function piGetState(nonce: string): RouteExerciseStep[] {
  return [
    { send: { type: "get_state", id: nonce },
      accept: (frame) => frame.type === "response" && frame.command === "get_state" && frame.success === true && frame.id === nonce &&
        typeof object(frame.data)?.sessionId === "string" && (object(frame.data)!.sessionId as string).trim() !== "" },
  ];
}

/**
 * The Agent Client Protocol `initialize` (protocol version 1, the version the shipped ACP
 * client speaks): a JSON-RPC result for exactly this request that agrees on version 1.
 * No session is created and no prompt is sent.
 */
function acpInitialize(): RouteExerciseStep[] {
  return [
    { send: { jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "afw-bootstrap", version: "0.0.0" } } },
      accept: (frame) => frame.jsonrpc === "2.0" && frame.id === 1 && frame.method === undefined && frame.error === undefined &&
        object(frame.result)?.protocolVersion === 1 },
  ];
}

// ---- The registry ----------------------------------------------------------------

const handshake = (route: string, harness: string, argv: readonly string[], id: string,
  steps: (nonce: string) => RouteExerciseStep[]): StdioHandshakeExercise =>
  Object.freeze({ id, kind: "protocol-handshake" as const, channel: "stdio-jsonl" as const, route, harness, argv: Object.freeze([...argv]), steps });
const acp = (route: string, harness: string, argv: readonly string[]): StdioHandshakeExercise =>
  handshake(route, harness, argv, `${route}/initialize`, acpInitialize);
const diagnostic = (route: string, harness: string, id: string): DiagnosticExercise =>
  Object.freeze({ id, kind: "diagnostic" as const, channel: "process-exit" as const, route, harness, argv: Object.freeze(["--version"]),
    steps: noFramedExchange(id, "process-exit") });

const EXERCISES: readonly RouteExercise[] = Object.freeze([
  // claude-cli
  diagnostic("stream-json", "claude", "claude-cli-stream/version"),
  // codex-exec
  diagnostic("exec", "codex", "codex-exec/version"),
  handshake("app-server", "codex", ["app-server"], "codex-app-server/initialize", codexInitialize),
  // agy-cli
  diagnostic("stream-json", "agy", "agy-cli-stream/version"),
  // opencode
  acp("opencode-acp", "opencode", ["acp"]),
  diagnostic("opencode-standalone", "opencode", "opencode-standalone/version"),
  Object.freeze({
    id: "opencode-http/info", kind: "protocol-handshake" as const, channel: "http" as const, route: "opencode-http", harness: "opencode",
    argv: Object.freeze(["serve", "--hostname", "127.0.0.1", "--port", "0"]),
    listening: /listening on (http:\/\/127\.0\.0\.1:\d{1,5})\b/,
    request: Object.freeze({ method: "GET" as const, path: "/api/info" }),
    steps: noFramedExchange("opencode-http/info", "http"),
  }),
  diagnostic("opencode-free-model", "opencode", "opencode-free-model/version"),
  // pi-rpc
  handshake("pi --mode rpc", "pi", ["--mode", "rpc"], "pi-rpc/get_state", piGetState),
  diagnostic("pi --mode json", "pi", "pi-json/version"),
  acp("pi acp", "pi", ["acp"]),
  // hermes
  acp("hermes-acp", "hermes", ["acp"]),
  diagnostic("hermes-oneshot", "hermes", "hermes-oneshot/version"),
  // copilot
  diagnostic("copilot -p --output-format json", "copilot", "copilot-json/version"),
  // acp-generic named peers (each peer's own executable and ACP entry)
  acp("claude-agent-acp", "claude-agent-acp", []),
  acp("codex-acp", "codex-acp", []),
  acp("agy-acp", "agy", ["acp"]),
  acp("copilot-acp", "copilot", ["--acp"]),
  acp("cursor-agent-acp", "cursor-agent", ["acp"]),
]);

const byKey = new Map<string, RouteExercise>(EXERCISES.map((exercise) => [JSON.stringify([exercise.route, exercise.harness]), exercise]));
if (byKey.size !== EXERCISES.length) throw new Error("two route exercises share one launch route and executable");

/** The base name of a harness executable (lower case, without a Windows executable extension). */
export function harnessName(executable: string): string {
  const base = executable.split(/[\\/]/).pop() ?? "";
  return base.replace(/\.(exe|cmd|bat|com)$/i, "").toLowerCase();
}

/**
 * The exercise of a launch route for its harness executable, or undefined when the route
 * has no verifiable model-free exercise (the bootstrap then fails closed).
 */
export function routeExerciseOf(route: string, executable: string): RouteExercise | undefined {
  return byKey.get(JSON.stringify([route, harnessName(executable)]));
}

/** The digest of an exercise's route entry argv (bound into the trusted observation). */
export function routeArgvDigest(exercise: RouteExercise): string {
  return "sha-256:" + createHash("sha256").update(JSON.stringify([exercise.id, exercise.argv])).digest("hex");
}

/** The launch routes that carry an exercise (for diagnostics and tests). */
export function exercisedRoutes(): readonly string[] {
  return [...new Set(EXERCISES.map((exercise) => exercise.route))];
}

/** Every registered exercise (frozen; for diagnostics and tests). */
export function routeExercises(): readonly RouteExercise[] {
  return EXERCISES;
}

/**
 * The first route of the shipped tables with no exercise, or an exercise no shipped
 * route uses (undefined when the coverage is exact). `launches` is each shipped route's
 * launch route and executable as the production route resolver opens it.
 */
export function exerciseCoverageError(launches: readonly { readonly driver: string; readonly route: string;
  readonly launch: string; readonly executable: string }[]): string | undefined {
  const used = new Set<RouteExercise>();
  for (const entry of launches) {
    const exercise = routeExerciseOf(entry.launch, entry.executable);
    if (!exercise) return `the ${entry.driver} route ${entry.route} (${entry.launch} via ${entry.executable}) has no model-free exercise`;
    used.add(exercise);
  }
  const unused = EXERCISES.find((exercise) => !used.has(exercise));
  return unused ? `the route exercise ${unused.id} names no shipped route` : undefined;
}

// ---- The judges for the channels without a framed exchange ------------------------

/** A version token in a harness's own version output. */
const VERSION_TOKEN = /\b\d+\.\d+(?:\.\d+)?\b/;

/**
 * A diagnostic exercise completed: the process exited with status 0 and its complete
 * standard output (not a partial read) names a version. A harness that crashes, prints
 * nothing, or answers without a version did not complete it.
 */
export function diagnosticAccepted(exercise: RouteExercise, observed: { readonly output: string; readonly exitCode: number | null }): boolean {
  return exercise.kind === "diagnostic" && observed.exitCode === 0 && typeof observed.output === "string" &&
    observed.output.split(/\r?\n/).some((line) => VERSION_TOKEN.test(line));
}

/** The loopback base URL an HTTP exercise's server announced on its own output, if any. */
export function httpListeningUrl(exercise: RouteExercise, line: string): string | undefined {
  if (exercise.channel !== "http") return undefined;
  return exercise.listening.exec(line)?.[1];
}

/**
 * An HTTP handshake completed: the one GET to the announced loopback server returned 200
 * with a JSON object body. An error status (an unauthorized server included) or a body
 * that is not a JSON object did not complete it.
 */
export function httpHandshakeAccepted(exercise: RouteExercise, observed: { readonly status: number; readonly body: string }): boolean {
  if (exercise.channel !== "http" || observed.status !== 200) return false;
  try { return object(JSON.parse(observed.body)) !== undefined; } catch { return false; }
}
