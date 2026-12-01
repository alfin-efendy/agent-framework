// The no-model exercise of each selected harness route (spec 12.2 launcher-owned
// bootstrap: "repeat denials through the actual harness worker"; plan W6-OSB
// deliverable 4; review finding OSB-B2).
//
// The bootstrap's harness stage must exercise the SELECTED route — the pinned
// harness's real entry for the subject mode — not merely start the binary. Each entry
// here names, for one launch route (the probed subject's mode, exactly as the driver
// opens it), the route entry's argument vector and a short exchange that drives the
// route to one no-model interaction, or its documented offline handshake, over the
// route's own stdio framing. The privileged observer sends every frame itself and
// accepts a response only when it matches the exchange's predicate. A route with no
// entry here has no verifiable no-model exercise, and its bootstrap fails closed.
//
// The frames carry no credential and no prompt. They mirror the framing the shipped
// drivers already speak on these routes (`drivers/native-wire.ts` for the Codex app
// server, `drivers/tool-wire.ts` for Pi RPC).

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

export interface RouteExercise {
  /** A stable id recorded in the trusted observation. */
  readonly id: string;
  /** `no-model-interaction` (a session-bearing exchange) or `offline-handshake` (the route's protocol handshake). */
  readonly kind: "no-model-interaction" | "offline-handshake";
  /** The harness the route belongs to (the executable's base name). */
  readonly harness: string;
  /** The route entry's argument vector (argv[0] excluded). */
  readonly argv: readonly string[];
  /** The exchange for one attempt (`nonce` binds the frames to the fresh challenge where the protocol allows). */
  steps(nonce: string): readonly RouteExerciseStep[];
}

const EXERCISES: readonly RouteExercise[] = Object.freeze([
  Object.freeze({
    id: "codex-app-server/initialize", kind: "offline-handshake" as const, harness: "codex", argv: Object.freeze(["app-server"]),
    steps: (): RouteExerciseStep[] => [
      { send: { id: 1, method: "initialize", params: { clientInfo: { name: "afw-bootstrap", title: "Agent Framework bootstrap", version: "0.0.0" }, capabilities: {} } },
        accept: (frame) => frame.id === 1 && frame.method === undefined && frame.error === undefined && object(frame.result) !== undefined },
      { send: { method: "initialized" } },
    ],
  }),
  Object.freeze({
    id: "pi-rpc/get_state", kind: "no-model-interaction" as const, harness: "pi", argv: Object.freeze(["--mode", "rpc"]),
    steps: (nonce: string): RouteExerciseStep[] => [
      { send: { type: "get_state", id: nonce },
        accept: (frame) => frame.type === "response" && frame.command === "get_state" && frame.success === true && frame.id === nonce &&
          typeof object(frame.data)?.sessionId === "string" && (object(frame.data)!.sessionId as string).trim() !== "" },
    ],
  }),
]);

const routeKey = new Map<string, RouteExercise>([
  ["app-server", EXERCISES[0]!],
  ["pi --mode rpc", EXERCISES[1]!],
]);

/** The base name of a harness executable (lower case, without a Windows executable extension). */
export function harnessName(executable: string): string {
  const base = executable.split(/[\\/]/).pop() ?? "";
  return base.replace(/\.(exe|cmd|bat|com)$/i, "").toLowerCase();
}

/**
 * The exercise of a launch route for its harness executable, or undefined when the route
 * has no verifiable no-model exercise (the bootstrap then fails closed).
 */
export function routeExerciseOf(route: string, executable: string): RouteExercise | undefined {
  const exercise = routeKey.get(route);
  return exercise && exercise.harness === harnessName(executable) ? exercise : undefined;
}

/** The digest of an exercise's route entry argv (bound into the trusted observation). */
export function routeArgvDigest(exercise: RouteExercise): string {
  return "sha-256:" + createHash("sha256").update(JSON.stringify([exercise.id, exercise.argv])).digest("hex");
}

/** The routes that carry an exercise (for diagnostics and tests). */
export function exercisedRoutes(): readonly string[] {
  return [...routeKey.keys()];
}
