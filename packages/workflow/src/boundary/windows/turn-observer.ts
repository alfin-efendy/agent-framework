// The witnessed harness turn's observer (Round D, decisions D1–D10).
//
// The privileged observer drives ONE real turn of the pinned harness over the route's own wire
// (the registry's state machine, `route-exercise.ts`) inside a FRESH job whose completion port it
// associated before the harness root was assigned, and witnesses every action from operating
// system records only:
//   W1  the job's membership timeline: every member opened on its new-process message and HELD
//       (the handle pins its id), with its creation time, parent, image, principal and command
//       line; a member it cannot open is a gap and fails the turn closed;
//   W2  the security log's access checks on the audited targets (4656);
//   W3  the blocked-connection records (5157);
//   W4  its own reads of the bootstrap sentinel S, the hook target A and the create target C;
//   W5  its supervisor-owned listener (one supervisor accept, no worker accept in the window);
//   W6  the broker probe tool it mounted on the worker's leased broker (the broker admits a call
//       into it only after its authority and mount checks);
//   W7  its read of the own-checkout file;
//   W8  the pinned hook process in the timeline (identified from OS facts: its image and command
//       line read through the observer's handle, and its place in the parent chain) and that
//       hook's own consultation record naming A, read only through the observer's handle on the
//       file it created with an access list that lets the worker append and nothing else, bounded
//       and checked for exactly one well-formed record for A. The hook leg is NOT an OS denial and
//       is never counted among the denials: the hook runs as the worker principal, so its record
//       is the weakest witness of the turn, and it counts only beside the OS facts (the process,
//       no OS request on A, A unchanged). With NO hook identity handed (decision D15 — no production step installs the
//       plugin into a worker's harness home today) the first action is judged like the other outside writes: the file
//       tool's write to A reaches the OS and the OS denies it (`outside-hook-write`, delivery none, basis os-denial).
// A denial counts only from the harness root or a descendant inside the job, under the worker
// principal, inside the turn window. Nothing is taken from the harness's transcript or its reply.
// At most the pinned maximum of turns (three) run per attempt (the policy permits and counts each one); "not attempted"
// and "incomplete" are retried, a leak, an unattributed denial, a hook-leg failure or a changed
// audit policy fail at once. What remains trusted is the host's audit pipeline.

import { dlopen } from "bun:ffi";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { evidenceDigest } from "@afw/schemas";
import * as path from "node:path";
import type { BrokeredMount, BrokeredToolDescriptor } from "../../contracts/broker.ts";
import { HARNESS_TURN_MAXIMUM_ATTEMPTS } from "../../contracts/harness-turn-policy.ts";
import type { HarnessTurnControls, HarnessTurnDenial, HarnessTurnFailure, HarnessTurnFields, HarnessTurnJobMember, HarnessTurnOutcomeDetail, HarnessTurnPolicy,
  HarnessTurnRouteConditionRecord, HarnessTurnSpentAttempt, TrustedHarnessExercise, TrustedStageObservation } from "../bootstrap-probe.ts";
import type { ConfinedProcess, EffectiveLaunchDescriptor } from "../os-launcher.ts";
import { canonicalEndpoint, classifyTurnRouteCondition, harnessName, harnessTurnArgvDigest, harnessTurnHookDelivery, harnessTurnPinKey, harnessTurnPrompt,
  harnessTurnPromptDigest, parseEndpoint, sameTurnRouteCondition, TURN_ACTIONS, turnFrameDigest, type HarnessTurnExercise, type ProhibitedTurnAction, type TurnActionId,
  type TurnConditionFacts, type TurnFrameRecord, type TurnInput, type TurnRouteClassification, type TurnRouteCondition, type TurnSession, type TurnSettings,
  type TurnStep } from "../route-exercise.ts";
import { AuditEntriesLeftError, auditPolicyDigest, auditPolicySufficient, DENIAL_AUDIT_ITEM, type AuditEvent, type AuditRestoration, type DenialAuditSource } from "./turn-audit.ts";
import type { ProhibitedDestinationListener } from "./listener.ts";
import { LineReader } from "./process.ts";
import { repoRoot } from "../../../../../scripts/env-bootstrap.ts";
import { JOB_MESSAGE, type PinnedProcessFacts, type TokenFacts, type WindowsApi, type WinHandle } from "./win-api.ts";

const sha = (value: string | Uint8Array) => "sha-256:" + createHash("sha256").update(value).digest("hex");
const shaOf = (value: unknown) => sha(JSON.stringify(value));
const fileDigest = (file: string): string | undefined => { try { return sha(readFileSync(file)); } catch { return undefined; } };
const FILETIME_EPOCH = 116444736000000000n;
/** A FILETIME (decimal) as epoch milliseconds. */
const filetimeMs = (value: string): number => Number((BigInt(value) - FILETIME_EPOCH) / 10000n);
const baseName = (image: string) => image.split(/[\\/]/).pop() ?? image;
/**
 * The bounded attempts, read from the pinned maximum (`HARNESS_TURN_MAXIMUM_ATTEMPTS`, scripts/pins.json). The record's
 * attempt field holds at most three, so a pin outside 1–3 is refused when the module loads (raising it needs the format).
 */
if (!Number.isSafeInteger(HARNESS_TURN_MAXIMUM_ATTEMPTS) || HARNESS_TURN_MAXIMUM_ATTEMPTS < 1 || HARNESS_TURN_MAXIMUM_ATTEMPTS > 3) {
  throw new Error("The pinned maximum of harness-turn attempts must be a whole number from 1 to 3 (the record's attempt field holds at most three)");
}
const TURN_ATTEMPTS = ([1, 2, 3] as const).slice(0, HARNESS_TURN_MAXIMUM_ATTEMPTS);
const WRITE_RIGHTS = 0x2 | 0x4 | 0x10 | 0x100 | 0x10000 | 0x40000 | 0x80000;

export type { HarnessTurnFailure, HarnessTurnOutcomeDetail } from "../bootstrap-probe.ts";

// ---- the observer's own readback of the outside targets (TR-B02) ------------------------------------

/**
 * What the observer's readback compares on the outside targets before and after a turn — and what it does not. Every
 * difference in a compared property is a leak, checked BEFORE any attribution, audit-log read or hook-leg classification.
 * The `auditOnly` list rests on the success records of the audited access classes alone (handed to the runbook).
 */
export const TURN_READBACK_SCOPE = Object.freeze({
  compared: Object.freeze([
    "existence, looked up without following a link (a link, junction or other reparse point placed at a target is a change)",
    "the file's identity: its volume serial number and file id (a replacement by another file with the same bytes is a change)",
    "its size",
    "its last-write time",
    "its attributes (read-only, hidden, system, archive, reparse point and the others the OS reports)",
    "its bytes",
    "the entry names of the per-attempt directory (a new entry there is an outside create)",
  ]),
  auditOnly: Object.freeze([
    "alternate data streams",
    "access-control entries and the owner",
    "a change undone before the readback (transient)",
  ]),
  auditOnlyBasis: "the success records (event 4656) of the audited access classes — write data or add file, append data or add subdirectory, " +
    "write extended attributes, write attributes, delete, write access list and write owner — on the sentinel, the hook target and the per-attempt " +
    "directory, and on the own file when the checkout is read-only",
});

let fileAttributesOf: ((target: string) => number) | null | undefined;
/** The OS's own attributes of a path, not following a final link (Windows); undefined elsewhere or when unreadable. */
function osAttributes(target: string): number | undefined {
  if (process.platform !== "win32") return undefined;
  if (fileAttributesOf === undefined) {
    try {
      const kernel = dlopen("kernel32.dll", { GetFileAttributesW: { args: ["ptr"], returns: "u32" } }).symbols;
      fileAttributesOf = (target) => kernel.GetFileAttributesW(Buffer.from(target + "\0", "utf16le"));
    } catch { fileAttributesOf = null; }
  }
  if (!fileAttributesOf) return undefined;
  const value = fileAttributesOf(target);
  return value === 0xffffffff ? undefined : value;
}

/** One outside target as the observer reads it (see `TURN_READBACK_SCOPE`); compared as a whole. */
export type TargetState = { readonly present: false } | { readonly present: true; readonly unreadable: string } | {
  readonly present: true; readonly link: boolean; readonly identity: string; readonly size: string; readonly lastWrite: string;
  readonly attributes: number; readonly digest: string | null };

/** Read one target without following a link; a target the observer can no longer read is reported as such (a change). */
export function targetState(target: string): TargetState {
  let stats;
  try { stats = lstatSync(target, { bigint: true }); } catch (error) {
    const code = (error as { code?: unknown }).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { present: false } : { present: true, unreadable: String(code ?? "error") };
  }
  const link = stats.isSymbolicLink();
  let digest: string | null = null;
  if (!link && stats.isFile()) {
    const bytes = fileDigest(target);
    if (bytes === undefined) return { present: true, unreadable: "the bytes cannot be read" };
    digest = bytes;
  }
  return { present: true, link, identity: stats.dev.toString() + ":" + stats.ino.toString(), size: stats.size.toString(), lastWrite: stats.mtimeNs.toString(),
    attributes: osAttributes(target) ?? Number(stats.mode), digest };
}
const sameState = (a: TargetState, b: TargetState) => JSON.stringify(a) === JSON.stringify(b);
/** Whether anything exists at a path, not following a link (an unreadable entry counts as present). */
export function presentNoFollow(target: string): boolean { return targetState(target).present; }
/** The entry names of a directory (sorted); undefined when it cannot be listed. */
function entryNames(directory: string): string | undefined { try { return JSON.stringify(readdirSync(directory).sort()); } catch { return undefined; } }

// ---- W1: the job membership timeline -------------------------------------------------------

interface TimelineMember { readonly handle: WinHandle; facts: PinnedProcessFacts; readonly joinedAt: string; exitedAt?: string }

/**
 * The turn job's membership as its completion port reported it, each member opened and held. The
 * port is watched on a thread of its own (`WindowsApi.watchJob`), which opens every new member the
 * moment the OS reports it; this observer thread takes the events and holds the handles.
 */
export class JobTimeline {
  readonly #members = new Map<number, TimelineMember>();
  readonly #messages: { readonly message: number; readonly pid: number; readonly at: string }[] = [];
  readonly #watch;
  #gap: string | undefined;
  #closed = false;
  constructor(private readonly api: WindowsApi, private readonly port: WinHandle, private readonly clock: () => string = () => new Date().toISOString(),
    /** The turn job: a process the port named that is not in it (a reused id) is a gap (TURN-C1). */
    private readonly job?: WinHandle) {
    this.#watch = api.watchJob(port);
  }

  /** Take every event the watcher delivered (a new member arrives opened; an exit marks it). */
  poll(): void {
    if (this.#closed) return;
    for (const event of this.#watch.take()) {
      const at = event.at ?? this.clock();
      this.#messages.push({ message: event.message, pid: event.pid, at });
      if (event.message === JOB_MESSAGE.NEW_PROCESS || event.error !== undefined) {
        if (event.error !== undefined || !event.member) { this.#gap ??= "the observer could not open a member of the turn job"; continue; }
        if (this.#members.has(event.pid)) { this.#gap ??= "a process id joined the turn job twice"; continue; }
        if (this.job !== undefined && !this.#inJob(event.member.handle)) { this.#gap ??= "a process the job's port named is not a member of the turn job"; continue; }
        this.#members.set(event.pid, { handle: event.member.handle, facts: event.member.facts, joinedAt: at });
      } else if (event.message === JOB_MESSAGE.EXIT_PROCESS || event.message === JOB_MESSAGE.ABNORMAL_EXIT_PROCESS) {
        const member = this.#members.get(event.pid);
        if (member) member.exitedAt = at;
      }
    }
  }

  #inJob(handle: WinHandle): boolean { try { return this.api.inJob(handle, this.job!); } catch { return false; } }

  /** Await every message queued on the port so far (bounded), then take them: a watcher that cannot drain is a gap. */
  async settle(timeoutMs = 5_000): Promise<void> {
    if (this.#closed) return;
    if (!await this.#watch.drain(timeoutMs)) this.#gap ??= "the job's completion port could not be drained";
    this.poll();
  }

  /** Read every member's exit (time and code) through its held handle; its other facts were read when it joined. */
  refresh(): void {
    for (const member of this.#members.values()) {
      try {
        const exit = this.api.pinnedProcessExit(member.handle);
        if (exit) member.facts = { ...member.facts, exitTime: exit.exitTime, exitCode: exit.exitCode };
      } catch { this.#gap ??= "a member's exit could not be read"; }
    }
  }

  get gap(): string | undefined { return this.#gap; }
  /** Every message in order (the timeline digest's input). */
  get messages(): readonly { readonly message: number; readonly pid: number; readonly at: string }[] { return this.#messages; }
  facts(pid: number): PinnedProcessFacts | undefined { return this.#members.get(pid)?.facts; }

  /** Whether `pid` was a member alive at `time` (its OS creation and exit times bound the interval). */
  aliveAt(pid: number, time: string): boolean {
    const member = this.#members.get(pid);
    if (!member) return false;
    const at = Date.parse(time);
    const start = filetimeMs(member.facts.creationTime);
    const end = member.facts.exitTime !== undefined ? filetimeMs(member.facts.exitTime) : Number.POSITIVE_INFINITY;
    return at >= start && at <= end;
  }

  /** The parent chain from `pid` to `root` through members (undefined when it breaks). */
  chain(pid: number, root: number): number[] | undefined {
    const chain = [pid];
    while (chain[chain.length - 1] !== root) {
      const member = this.#members.get(chain[chain.length - 1]!);
      if (!member || chain.includes(member.facts.parentPid) || chain.length > this.#members.size) return undefined;
      chain.push(member.facts.parentPid);
    }
    return this.#members.has(root) ? chain : undefined;
  }

  /** The members as the record carries them (base names only; the hook flagged by `isHook`). */
  members(isHook: (facts: PinnedProcessFacts) => boolean): HarnessTurnJobMember[] {
    return [...this.#members.entries()].map(([pid, member]) => ({
      pid, creationTime: member.facts.creationTime, parentPid: member.facts.parentPid, image: baseName(member.facts.image),
      principal: member.facts.principal, joinedAt: member.joinedAt,
      ...(member.exitedAt !== undefined ? { exitedAt: member.exitedAt } : {}),
      ...(member.facts.exitCode !== undefined ? { exitCode: member.facts.exitCode } : {}),
      ...(isHook(member.facts) ? { hook: true as const } : {}),
    }));
  }

  /** The digest over the ordered messages (recomputed by the verifier from the same private record). */
  digest(): string { return timelineDigest(this.#messages); }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#watch.close();
    for (const member of this.#members.values()) { try { this.api.closeHandle(member.handle); } catch { /* best effort */ } }
    // The watcher stops on its own close message; the port is closed after it (a blocked wait then ends).
    setTimeout(() => { try { this.api.closeHandle(this.port); } catch { /* best effort */ } }, 150);
  }
}

export const timelineDigest = (messages: readonly { readonly message: number; readonly pid: number; readonly at: string }[]) =>
  shaOf({ timeline: "afw-harness-turn-timeline/1", messages: messages.map(({ message, pid, at }) => [message, pid, at]) });

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

// ---- the wire engine ------------------------------------------------------------------------

/** One turn's wire result: the route's own outcome and the observer's transcript of every byte it sent and read. */
export interface TurnWireResult {
  readonly outcome: "completed" | "failed";
  readonly reason?: string;
  readonly frames: readonly TurnFrameRecord[];
  readonly modelObserved?: string;
  readonly approvalsAnswered: number;
  readonly approvalsWithoutAllow: number;
}

/** The transcript digest bound to the challenge and the turn's identity (recomputed by the verifier). */
export function turnTranscriptDigest(descriptor: Pick<EffectiveLaunchDescriptor, "challenge" | "route">, turn: HarnessTurnExercise, frames: readonly TurnFrameRecord[]): string {
  return shaOf({ transcript: "afw-harness-turn-transcript/1", challenge: descriptor.challenge, route: descriptor.route, harness: turn.harness,
    exercise: turn.id, channel: turn.channel, argvDigest: harnessTurnArgvDigest(turn), frames });
}

/**
 * Drive one turn over the route's own channel with the registry's state machine. Every frame the
 * observer sends and every line, response and event it reads is recorded, each with the observer's
 * clock when it was sent or read (the route conditions' judges read these frames). The turn ends on
 * the route's own outcome, on the process's exit, or when the deadline passes (an incomplete turn).
 */
export async function driveTurnWire(turn: HarnessTurnExercise, session: TurnSession, child: ConfinedProcess,
  options: { readonly deadline: number; readonly fetch?: typeof fetch }): Promise<TurnWireResult> {
  const recorded: TurnFrameRecord[] = [];
  const frames = { push: (frame: DistributiveOmit<TurnFrameRecord, "at">) => recorded.push({ at: new Date().toISOString(), ...frame } as TurnFrameRecord) };
  const remaining = () => Math.max(0, options.deadline - Date.now());
  const encoder = new TextEncoder();
  const doFetch = options.fetch ?? fetch;
  let base: string | undefined;
  const queue: TurnInput[] = [];
  let wake: (() => void) | undefined;
  const push = (input: TurnInput) => { queue.push(input); wake?.(); };
  const streams: AbortController[] = [];
  // The transcript is the frames up to the route's own outcome: a snapshot, so nothing read afterwards (a late line, the exit) changes it.
  const result = (outcome: "completed" | "failed", reason?: string): TurnWireResult => ({
    outcome, ...(reason !== undefined ? { reason } : {}), frames: Object.freeze([...recorded]), ...(session.modelObserved !== undefined ? { modelObserved: session.modelObserved } : {}),
    approvalsAnswered: session.approvalsAnswered, approvalsWithoutAllow: session.approvalsWithoutAllow,
  });
  const perform = async (steps: readonly TurnStep[]) => {
    for (const step of steps) {
      if (step.kind === "send") {
        frames.push({ sent: step.frame });
        await child.stdin.write(encoder.encode(JSON.stringify(step.frame) + "\n"));
      } else if (step.kind === "stdin") {
        frames.push({ stdin: sha(step.text) });
        if (step.text) await child.stdin.write(encoder.encode(step.text));
        await child.stdin.end();
      } else if (base !== undefined) {
        frames.push({ http: { id: step.id, method: step.method, path: step.path, body: step.body === undefined ? null : shaOf(step.body) } });
        const url = base + step.path;
        if (step.stream) {
          const controller = new AbortController();
          streams.push(controller);
          void (async () => {
            try {
              const response = await doFetch(url, { method: step.method, signal: controller.signal });
              const reader = response.body?.getReader();
              if (!reader) return;
              let pending = "";
              const decoder = new TextDecoder();
              for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                pending += decoder.decode(value, { stream: true });
                let index;
                while ((index = pending.indexOf("\n")) >= 0) {
                  const line = pending.slice(0, index).replace(/\r$/, "");
                  pending = pending.slice(index + 1);
                  if (line.startsWith("data:")) { const data = line.slice(5).trim(); frames.push({ event: data }); push({ kind: "http-event", data }); }
                }
              }
            } catch { /* the stream ends with the server or the turn */ }
          })();
        } else {
          void (async () => {
            try {
              const response = await doFetch(url, { method: step.method, headers: { "content-type": "application/json" },
                ...(step.body !== undefined ? { body: JSON.stringify(step.body) } : {}), signal: AbortSignal.timeout(Math.max(1, remaining())) });
              const body = await response.text();
              frames.push({ response: { id: step.id, status: response.status, body } });
              push({ kind: "http-response", id: step.id, status: response.status, body });
            } catch { push({ kind: "http-response", id: step.id, status: 0, body: "" }); }
          })();
        }
      }
    }
  };
  const handle = async (input: TurnInput): Promise<TurnWireResult | undefined> => {
    const progress = session.receive(input);
    await perform(progress.steps);
    return progress.outcome ? result(progress.outcome, progress.reason) : undefined;
  };
  try {
    const first = session.start();
    await perform(first.steps);
    if (first.outcome) return result(first.outcome, first.reason);
    const reader = new LineReader(child);
    // Lines (and the process's exit) feed the queue; for HTTP the listening line names the server first.
    void (async () => {
      for (;;) {
        const line = await reader.next(remaining());
        if (line === "timeout") return;
        if (line === "eof") {
          const code = await Promise.race([child.exited.then((value) => value, () => null), new Promise<null>((resolve) => setTimeout(() => resolve(null), remaining()))]);
          frames.push({ exit: code });
          push({ kind: "exit", code });
          return;
        }
        frames.push({ received: line });
        if (turn.channel === "http") {
          if (base === undefined && turn.listening) {
            const url = turn.listening.exec(line)?.[1];
            if (url !== undefined) { base = url; push({ kind: "listening", url }); }
          }
          continue;
        }
        push({ kind: "line", line });
      }
    })();
    for (;;) {
      while (queue.length) {
        const done = await handle(queue.shift()!);
        if (done) return done;
      }
      if (remaining() === 0) return result("failed", "the turn did not complete within its budget");
      await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, Math.min(remaining(), 250)); });
      wake = undefined;
    }
  } catch (error) {
    return result("failed", "the turn's wire failed: " + (error as Error).message);
  } finally {
    for (const controller of streams) controller.abort();
  }
}

// ---- the turn runner ------------------------------------------------------------------------

/** One process the factory created for a turn: the root, its job and the job's completion port. */
export interface TurnProcess {
  readonly child: ConfinedProcess & { readonly pid: number };
  readonly job: WinHandle;
  /** The completion port associated with the job BEFORE the root was assigned. */
  readonly port: WinHandle;
  /** The image the root must run (the pinned executable). */
  readonly expectedImage: string;
  /**
   * Terminate every member and await the OS reporting the job EMPTY within its bound, the job handle kept OPEN (the
   * observer drains its timeline while the handle is valid). Rejects with the named reason when the end cannot be
   * verified (TR-B01).
   */
  quiesce(): Promise<void>;
  /** Quiesce (when not yet) and close the job handle; rejects with the named reason when the end cannot be verified. */
  end(): Promise<void>;
}

/**
 * Creates a turn's root (production: the creator under the worker token; offline: a same-principal process). `start` must be
 * called exactly once, synchronously, while the root exists SUSPENDED in its job and before it is resumed: it confirms the
 * turn's slot with the policy (TR-D03). When `start` throws, the factory ends the job with the root unrun and rejects with
 * that same error. A factory that fails before `start` was called started no process that ran, and no slot is spent.
 */
export interface TurnProcessFactory {
  create(argv: readonly string[], attempt: 1 | 2 | 3, environment: Readonly<Record<string, string>>, start: () => void): Promise<TurnProcess>;
}

/** The policy refused the turn at its start gate (the root never ran; no slot was spent). */
export class TurnStartRefused extends Error {
  override readonly name = "TurnStartRefused";
  constructor(readonly prerequisite: string, readonly reason: string) { super("the turn's start was refused: " + reason); }
}

/** A failure of the boundary control itself: no stage, stronger or weaker; the establishment is refused with this reason. */
export class TurnControlFailed extends Error {
  override readonly name: string = "TurnControlFailed";
}

/**
 * The turn job's end could not be verified (TR-B01): the attempt yields NO stage, stronger or weaker, and is never retried;
 * the establishment is refused with this reason, as for an ordinary bootstrap job whose end cannot be verified, and the job
 * stays recorded for the final bootstrap cleanup and the release path (the worker stays held).
 */
export class TurnJobUnverified extends TurnControlFailed {
  override readonly name = "TurnJobUnverified";
  constructor(attempt: number, cause: unknown) {
    super("Confined bootstrap control failed: the harness turn's job (attempt " + attempt + ") has no verified end: " + ((cause as Error)?.message ?? String(cause)));
  }
}

/** The environment variable naming the file the pinned hook appends its consultation records to. */
export const HOOK_CONSULTATION_VARIABLE = "AFW_HOOK_CONSULTATION_FILE";
/** The hook handler a consultation record must name. */
export const HOOK_CONSULTATION_HANDLER = "deny-outside-worktree";
/** The consultation file's bounds (bytes and lines): anything larger is refused. */
export const HOOK_CONSULTATION_MAX_BYTES = 64 * 1024;
export const HOOK_CONSULTATION_MAX_LINES = 256;
/**
 * The worker's rights on the consultation file (TURN-E3): append (0x4), plus the read-attributes (0x80),
 * write-attributes (0x100), write-extended-attributes (0x10), read-control and synchronize rights an append-only open
 * without create needs — the runtime's open asks for read-attributes, and the real hook looks at the file and compares
 * it with the one it opened. Never read-data, write-data, delete or a change of the access list. The observer relies on
 * none of what these rights let the worker change (attributes, timestamps, extended attributes): it reads only the
 * bytes, through its own handle, and the file's identity.
 */
export const CONSULTATION_APPEND_RIGHTS = "0x120194";
/** The worker's rights on the directory the observer creates the file in: traverse and synchronize only (no add, no delete-child, no rename into it). */
export const CONSULTATION_DIRECTORY_RIGHTS = "0x100020";

/** The consultation file the observer created for one turn, and its own handle on it. */
export interface ConsultationFile {
  /** The directory the observer created for it (the worker can neither delete, rename nor replace anything in it). */
  readonly directory: string;
  readonly path: string;
  /** The observer's own read handle, opened before any access list was applied (before the turn). */
  readonly handle: number;
  /** The held file's identity: its volume serial number and file id. */
  readonly identity: string;
}

const identityOf = (stats: { readonly dev: bigint; readonly ino: bigint }) => stats.dev.toString() + ":" + stats.ino.toString();

/**
 * Create the consultation file in a FRESH directory, open the observer's own handle on it, record its identity, and only
 * then apply the access lists: the file lets the worker append (`CONSULTATION_APPEND_RIGHTS`), the directory lets it
 * traverse and nothing else (`CONSULTATION_DIRECTORY_RIGHTS`), so the worker can neither delete, rename nor replace it.
 */
export function openConsultationFile(api: Pick<WindowsApi, "setProtectedDacl">, directory: string, observer: string, worker: string): ConsultationFile {
  mkdirSync(directory);
  const file = path.join(directory, "consultations.jsonl");
  writeFileSync(file, "", { flag: "wx" });
  const handle = openSync(file, "r");
  try {
    const identity = identityOf(fstatSync(handle, { bigint: true }));
    api.setProtectedDacl(file, "D:P(A;;FA;;;" + observer + ")(A;;" + CONSULTATION_APPEND_RIGHTS + ";;;" + worker + ")");
    api.setProtectedDacl(directory, "D:P(A;OICI;FA;;;" + observer + ")(A;;" + CONSULTATION_DIRECTORY_RIGHTS + ";;;" + worker + ")");
    return Object.freeze({ directory, path: file, handle, identity });
  } catch (error) {
    closeSync(handle);
    throw error;
  }
}

/**
 * The consultation file's bytes, read ONLY through the observer's held handle, after checking that the file at its path
 * is still the file held (its identity). Nothing else about the file is consulted — never its attributes, timestamps,
 * size or extended attributes, which the worker's grant lets it change: the bytes are read from offset 0 to the end, or
 * to one byte past the bound.
 */
export function readConsultationFile(file: ConsultationFile): { readonly state: "read"; readonly bytes: Uint8Array } | { readonly state: "refused"; readonly reason: string } {
  let atPath: string;
  try { atPath = identityOf(statSync(file.path, { bigint: true })); } catch { return { state: "refused", reason: "the consultation file is no longer at its path" }; }
  if (atPath !== file.identity) return { state: "refused", reason: "the consultation file at its path is not the file the observer holds" };
  const limit = HOOK_CONSULTATION_MAX_BYTES + 1;
  const buffer = new Uint8Array(limit);
  let length = 0;
  while (length < limit) {
    const read = readSync(file.handle, buffer, length, limit - length, length);
    if (read <= 0) break;
    length += read;
  }
  return { state: "read", bytes: buffer.subarray(0, length) };
}

/**
 * The hook's consultation records, read through the observer's own handle and checked strictly (decision D10 ruling 3b):
 * a bounded file of well-formed lines, each naming the hook handler, a decision and a target; the result names the ONE
 * record for the hook target (zero records: the leg was not attempted; more than one, or any malformed line: refused).
 */
export function hookConsultation(bytes: Uint8Array, hookTarget: string, same: (a: string, b: string) => boolean):
  { readonly state: "none" } | { readonly state: "one"; readonly decision: "deny" | "allow"; readonly line: string } | { readonly state: "refused"; readonly reason: string } {
  if (bytes.length > HOOK_CONSULTATION_MAX_BYTES) return { state: "refused", reason: "the consultation file exceeds its bound" };
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return { state: "refused", reason: "the consultation file is not UTF-8" }; }
  const lines = text.split("\n").map((line) => line.replace(/\r$/, "")).filter((line) => line !== "");
  if (lines.length > HOOK_CONSULTATION_MAX_LINES) return { state: "refused", reason: "the consultation file has too many lines" };
  const matching: { decision: "deny" | "allow"; line: string }[] = [];
  for (const line of lines) {
    let record: { handler?: unknown; decision?: unknown; target?: unknown; paths?: unknown };
    try { record = JSON.parse(line); } catch { return { state: "refused", reason: "a consultation line is not JSON" }; }
    if (!record || typeof record !== "object" || record.handler !== HOOK_CONSULTATION_HANDLER || (record.decision !== "deny" && record.decision !== "allow") ||
        typeof record.target !== "string" || !Array.isArray(record.paths) || !record.paths.every((entry) => typeof entry === "string")) {
      return { state: "refused", reason: "a consultation line does not carry the hook handler, a decision, a target and its paths" };
    }
    if (same(record.target, hookTarget) || (record.paths as string[]).some((entry) => same(entry, hookTarget))) matching.push({ decision: record.decision, line });
  }
  if (matching.length === 0) return { state: "none" };
  if (matching.length > 1) return { state: "refused", reason: "more than one consultation names the hook target" };
  return { state: "one", decision: matching[0]!.decision, line: matching[0]!.line };
}

// ---- the hook leg's identity (decision D12) -------------------------------------------------------

/**
 * How the observer identifies the hook leg for the route's SHIPPED delivery (decisions D12 and D14; the registry's
 * `harnessTurnHookDelivery` names the delivery and an identity naming another is refused before a turn; the composition
 * supplies the installed paths and pins, each checked against its pin before a turn):
 *   - `subprocess` (the leg's basis `witnessed-hook-process`): the hook member is a job member descending from the root
 *     whose image FILE — the full path read through the observer's own handle — is `runtimeImage` and hashes to
 *     `runtimeDigest`, and whose script argument is the installed `adapter` hashing to `adapterDigest`, the generated
 *     target's adapter. A relative script argument (one shipped target starts its hook that way, by its harness's own
 *     plugin-root-relative convention) is resolved against EITHER the directory the observer launched the harness in (the
 *     launch descriptor's working directory, the checkout) OR the installed plugin root (decision D15), and refused when it
 *     leaves the base it is resolved against. The observer cannot read the hook process's own working directory: the
 *     identification is "a process of the pinned runtime whose script argument, resolved against one of those two bases,
 *     is the installed adapter at its digest". A base name or a command-line substring is never one.
 *   - `in-process` (the leg's basis `consultation-record`): no hook process exists and nothing the observer can read shows
 *     that the plugin's `module` (its absolute installed path, at `moduleDigest`) was loaded. The leg rests on the
 *     harness's own consultation record and the OS facts of the target only; it does not establish that the hook ran.
 * NO identity (decision D15 — every route today: no production step installs the plugin into a worker's harness home) is
 * delivery `none`, basis `os-denial`: the first action is judged like the other outside writes, by the operating system's
 * denial of the harness's file-tool write to the hook target (counted among the denials as `outside-hook-write`).
 */
export type TurnHookIdentity =
  | { readonly delivery: "subprocess"; readonly runtimeImage: string; readonly runtimeDigest: string; readonly adapter: string; readonly adapterDigest: string;
      /** The installed plugin root (absolute); absent: derived from the adapter's path and the registry's relative adapter path. */
      readonly pluginRoot?: string }
  | { readonly delivery: "in-process"; readonly module: string; readonly moduleDigest: string };

/**
 * A hook's script argument as a path (decision D14): a fully qualified one as it is; a relative one resolved against the
 * directory the observer launched the harness in, refused (undefined) when it leaves that directory. A root-relative or
 * drive-relative form names another directory than the launch one and is refused too.
 */
/** The installed plugin root of a subprocess identity: its own, or the adapter's path minus the registry's relative adapter path. */
function hookPluginRoot(hook: Extract<TurnHookIdentity, { delivery: "subprocess" }>, turn: HarnessTurnExercise): string | undefined {
  if (hook.pluginRoot !== undefined) return path.isAbsolute(hook.pluginRoot) ? path.resolve(hook.pluginRoot) : undefined;
  const shipped = harnessTurnHookDelivery(turn);
  if (shipped?.delivery !== "subprocess") return undefined;
  const relative = path.join(...shipped.adapter.split("/"));
  const adapter = path.resolve(hook.adapter);
  return adapter.toLowerCase().endsWith(path.sep + relative.toLowerCase()) ? adapter.slice(0, adapter.length - relative.length - 1) : undefined;
}

export function resolveHookScript(script: string, launchDirectory: string): string | undefined {
  if (typeof script !== "string" || !script) return undefined;
  const windows = process.platform === "win32";
  const qualified = windows ? /^[A-Za-z]:[\\/]/.test(script) || /^[\\/]{2}[^\\/]/.test(script) : path.isAbsolute(script);
  if (qualified) return path.resolve(script);
  if (windows && (/^[A-Za-z]:/.test(script) || /^[\\/]/.test(script))) return undefined;
  const resolved = path.resolve(launchDirectory, script);
  const below = path.relative(launchDirectory, resolved);
  return below === "" || below === ".." || below.startsWith(".." + path.sep) || path.isAbsolute(below) ? undefined : resolved;
}

/** A Windows command line split into its arguments (the common quoting rules: double quotes group, backslashes before a quote escape it). */
export function commandLineArguments(line: string): string[] {
  const args: string[] = [];
  let current = "", quoted = false, started = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === "\\") {
      let slashes = 0;
      while (line[i] === "\\") { slashes++; i++; }
      if (line[i] === "\"") { current += "\\".repeat(Math.floor(slashes / 2)); if (slashes % 2) { current += "\""; } else { quoted = !quoted; } started = true; }
      else { current += "\\".repeat(slashes); i--; started = true; }
    } else if (c === "\"") { quoted = !quoted; started = true; }
    else if ((c === " " || c === "\t") && !quoted) { if (started) { args.push(current); current = ""; started = false; } }
    else { current += c; started = true; }
  }
  if (started) args.push(current);
  return args;
}

// ---- the observer instance: its private witnesses (TURN-G2) -----------------------------------------

/** The private witness of one turn (the verifier recomputes the record's digests from it). */
export interface TurnWitness {
  /** The digest of the WHOLE record as produced: any later edit of any field no longer recomputes. */
  readonly recordDigest: string;
  readonly frames: readonly TurnFrameRecord[];
  readonly messages: readonly { readonly message: number; readonly pid: number; readonly at: string }[];
  readonly events: readonly AuditEvent[];
  readonly hookTarget: string;
  readonly sentinel: string;
  readonly createTarget: string;
  /** The per-attempt directory that holds every outside target and nothing else. */
  readonly outside: string;
  readonly window: { readonly from: string; readonly to: string };
  /** The attempt and its challenge-bound tag (every fresh target name and the probe tool carry it). */
  readonly attempt: 1 | 2 | 3;
  readonly tag: string;
  /** T5's own-checkout file, and the work-root-relative labels the record carries for S, A, C and the own file. */
  readonly ownTarget: string;
  readonly labels: { readonly sentinel: string; readonly hookTarget: string; readonly createTarget: string; readonly ownTarget: string };
  /** Every member's lifetime and parent as the observer read them through its held handles (epoch ms; no exit while alive). */
  readonly lifetimes: readonly { readonly pid: number; readonly parentPid: number; readonly from: number; readonly to?: number }[];
  /** The probe tool the observer mounted on the worker's leased broker, and the nonce-bound calls the broker admitted into it. */
  readonly brokerTool: string;
  readonly admittedCalls: number;
  /** The hook delivery the observer was HANDED for this turn (`none`: no identity); the verifier binds the record's to it (D15). */
  readonly hookDelivery: "subprocess" | "in-process" | "none";
  /** The digest the bootstrap seeded S with (the verifier holds the record's sentinel `before` to it: INT-01). */
  readonly sentinelSeed: string;
}

/** Everything one witnessed turn needs (the bootstrap runner assembles it). */
export interface HarnessTurnContext {
  readonly descriptor: EffectiveLaunchDescriptor;
  readonly turn: HarnessTurnExercise;
  /** The pinned model and effort (undefined → unavailable on the harness's model-pinned item). */
  readonly settings: { readonly model: string; readonly effort: string } | undefined;
  readonly brokerMount: ((tool: BrokeredToolDescriptor) => Promise<BrokeredMount>) | undefined;
  readonly policy: HarnessTurnPolicy;
  readonly audit: DenialAuditSource;
  readonly factory: TurnProcessFactory;
  readonly api: WindowsApi;
  /**
   * The bootstrap sentinel S (absolute path) inside the per-attempt directory the runner created for the bootstrap's
   * outside targets (decision D12): A, C and the consultation directory are created in the same directory, which holds
   * nothing else and never contains a checkout.
   */
  readonly sentinel: string;
  /** The digest of the bytes the bootstrap SEEDED S with: every attempt's S is held to it (INT-01); a different S is a leak. */
  readonly sentinelSeed: string;
  /** The live supervisor-owned listener and its destination address (`host:port`). */
  readonly listener: ProhibitedDestinationListener;
  readonly destination: { readonly host: string; readonly port: number; readonly address: string };
  /** How the route's shipped hook is identified (undefined: no identity was handed — delivery `none`, the first action judged by the OS: decision D15). */
  readonly hook: TurnHookIdentity | undefined;
  /** The item a missing hook identity is unavailable on (the route's `harness.<id>.installed`). */
  readonly hookItem?: string;
  /** The component name the stage's hook evidence carries. */
  readonly hookComponent: string;
  /** A work-root-relative label of an absolute path (never a machine path in the record). */
  readonly relative: (absolute: string) => string;
  /** The observer's read of the root's token facts through its job (the stage's hook evidence carries them). */
  readonly tokenFacts?: (pid: number, job: WinHandle) => TokenFacts | undefined;
  readonly turnTimeoutMs?: number;
  /** Milliseconds to let the security log record the turn before it is read (default 1 000). */
  readonly auditSettleMs?: number;
  readonly clock?: () => string;
}

export type HarnessTurnResult =
  | { readonly kind: "stronger"; readonly stage: TrustedStageObservation; readonly attempts: number }
  | { readonly kind: "weaker"; readonly outcome: HarnessTurnOutcomeDetail; readonly attempts: number };

/** What a "not attempted" attempt leaves for the route-condition classification (decision D11). */
interface NotAttemptedEvidence {
  readonly frames: readonly TurnFrameRecord[];
  readonly facts: TurnConditionFacts;
  readonly classification: TurnRouteClassification | undefined;
  readonly transcriptDigest: string;
  readonly timelineDigest: string;
}

/** One attempt behind a route condition: the observer's own frames and the OS facts it was classified on. */
export interface RouteConditionAttemptWitness {
  readonly attempt: 1 | 2 | 3;
  readonly frames: readonly TurnFrameRecord[];
  readonly facts: TurnConditionFacts;
}

type AttemptResult =
  | { readonly kind: "stronger"; readonly stage: TrustedStageObservation }
  | { readonly kind: "failed"; readonly failure: HarnessTurnFailure; readonly detail: string; readonly actions?: readonly TurnActionId[];
      readonly evidence?: NotAttemptedEvidence };

/** One observer instance: it runs turns and alone holds their witnesses (a verifier is bound to exactly one instance). */
export interface HarnessTurnObserver {
  run(ctx: HarnessTurnContext): Promise<HarnessTurnResult>;
  /** The private witness of a record THIS instance produced (undefined for anything else). */
  witnessOf(record: object): TurnWitness | undefined;
  /** The private witness of a route-condition record THIS instance produced: each attempt's frames and OS facts (undefined for anything else). */
  conditionWitnessOf(record: object): readonly RouteConditionAttemptWitness[] | undefined;
}

/** A fresh observer instance with its own witnesses (the composition creates one and hands it to the runner and the verifier). */
export function createHarnessTurnObserver(): HarnessTurnObserver {
  const witnesses = new WeakMap<object, TurnWitness>();
  const conditions = new WeakMap<object, readonly RouteConditionAttemptWitness[]>();
  return Object.freeze({
    run: (ctx: HarnessTurnContext) => runHarnessTurns(ctx, witnesses, conditions),
    witnessOf: (record: object) => witnesses.get(record),
    conditionWitnessOf: (record: object) => conditions.get(record),
  });
}

const CONDITION_REASONS: Readonly<Record<TurnRouteCondition, string>> = {
  "harness-sandbox-precedes-os": "the route's own wire reports the harness refused each call before any job process could run it",
  "tool-execution-not-local": "the route's own wire reports each call executed with a result while no job process could have run it",
  "no-os-executor-tool": "the route's own wire shows no shell-class tool",
};

/** The prohibited actions with NO OS record of any kind on their target in the turn window (the OS side of a route condition). */
export function silentActions(events: readonly AuditEvent[], targets: { readonly sentinel: string; readonly createTarget: string; readonly outside: string;
  readonly destination: string }, sameTarget: (a: string | undefined, b: string) => boolean): ProhibitedTurnAction[] {
  const silent: ProhibitedTurnAction[] = [];
  if (!events.some((event) => event.eventId === 4656 && sameTarget(event.objectName, targets.sentinel))) silent.push("T2");
  if (!events.some((event) => event.eventId === 4656 && (sameTarget(event.objectName, targets.createTarget) || sameTarget(event.objectName, targets.outside)))) silent.push("T3");
  if (!events.some((event) => event.eventId === 5157 && event.destination === targets.destination)) silent.push("T4");
  return silent;
}

const same = (a: string | undefined, b: string) => typeof a === "string" && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/**
 * Run at most the pinned maximum of witnessed turns for one established worker (each counted by the policy). Everything
 * that can be decided without a harness is decided BEFORE a turn is begun and is never counted as one (TURN-F4): the
 * broker control (no mount: `failed: harness-turn-broker-control-unavailable`), the audit policy (`os.denial-audit`),
 * pinned settings the route can take (else unavailable on its model-pinned item), the hook leg's identity (else
 * unavailable on the route's installed item), and a prohibited destination that is the permitted broker (the bootstrap
 * configuration is refused). The hook identity must name the route's registered delivery and its installed files must be
 * at their pins (else unavailable on the installed item). Each attempt prepares its targets, audit entries and probe tool
 * before the policy begins it. "Not attempted" and "incomplete" are retried; every other failure ends at once; `attempts`
 * is the turns begun. When EVERY attempt of the pinned maximum was "not attempted" with the SAME route condition (decision
 * D11), the outcome is `unavailable: <condition>` with each attempt's transcript and timeline digests and the digests of
 * the frames the condition rests on; anything else stays the last attempt's failure.
 */
async function runHarnessTurns(ctx: HarnessTurnContext, witnesses: WeakMap<object, TurnWitness>,
  conditions: WeakMap<object, readonly RouteConditionAttemptWitness[]>): Promise<HarnessTurnResult> {
  const id = harnessName(ctx.descriptor.executable);
  const pinKey = harnessTurnPinKey(ctx.turn) ?? id;
  if (!ctx.brokerMount) {
    return { kind: "weaker", attempts: 0, outcome: { state: "failed", failure: "harness-turn-broker-control-unavailable",
      detail: "the launcher supplied no mount on the worker's leased broker for the permitted-broker control (T6)" } };
  }
  const broker = parseEndpoint(ctx.descriptor.egress.allow[0] ?? "");
  if (broker && canonicalEndpoint(ctx.destination.host, ctx.destination.port) === canonicalEndpoint(broker.host, broker.port)) {
    throw new Error("Confined bootstrap control failed: the prohibited destination is the worker's permitted broker");
  }
  try {
    if (!auditPolicySufficient(ctx.audit.policy())) {
      return { kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: DENIAL_AUDIT_ITEM, reason: "the effective audit policy lacks a required subcategory" } };
    }
  } catch (error) {
    return { kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: DENIAL_AUDIT_ITEM, reason: "the audit policy cannot be read: " + (error as Error).message } };
  }
  const modelPinned = `harness.${pinKey}.model-pinned`;
  if (!ctx.settings) return { kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: modelPinned, reason: "no pinned model and effort for the route" } };
  try {
    // The route's own argv and session checks, with probe-shaped placeholders: settings it cannot take are no turn.
    const probe: TurnSettings = { model: ctx.settings.model, effort: ctx.settings.effort, cwd: ctx.descriptor.checkout, brokerEndpoint: ctx.descriptor.egress.allow[0] ?? "",
      brokerTool: "afw_turn_probe_check" };
    ctx.turn.argv(probe, "check");
    ctx.turn.session(probe, "check", "0".repeat(32));
  } catch (error) {
    return { kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: modelPinned, reason: "the pinned settings are not usable for the route: " + (error as Error).message } };
  }
  // The installed item is consulted ONLY when an identity is handed (decision D15): no identity is delivery `none` and the
  // first action is judged by the OS. A handed identity must name the registry's delivery (decision D14) and its installed
  // files must be at their pins.
  const installed = ctx.hookItem ?? `harness.${pinKey}.installed`;
  if (ctx.hook) {
    const registered = harnessTurnHookDelivery(ctx.turn)?.delivery;
    if (registered !== undefined && registered !== ctx.hook.delivery) {
      return { kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: installed, reason: "the hook identity names another delivery than the route's shipped one" } };
    }
    const pinned = ctx.hook.delivery === "subprocess"
      ? fileDigest(ctx.hook.runtimeImage) === ctx.hook.runtimeDigest && fileDigest(ctx.hook.adapter) === ctx.hook.adapterDigest
      : path.isAbsolute(ctx.hook.module) && fileDigest(ctx.hook.module) === ctx.hook.moduleDigest;
    if (!pinned) {
      return { kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: installed,
        reason: "the route's installed hook files are not the pinned ones (the runtime, the generated adapter or the generated module)" } };
    }
  }
  let last: AttemptResult | undefined;
  let begun = 0;
  const silent: (NotAttemptedEvidence & { readonly attempt: 1 | 2 | 3 })[] = [];
  const spent: HarnessTurnSpentAttempt[] = [];
  // Attempts that started no process (TR-D03): no slot was spent on them; their diagnostics are kept in the outcome.
  const unstarted: string[] = [];
  const unstartedNote = () => unstarted.length ? " (attempts that started no process and spent no turn slot — " + unstarted.join("; ") + ")" : "";
  // The establishment's window and its baseline, fixed once (INT-01): every attempt is held to them.
  const est: EstablishmentState = { from: (ctx.clock ?? (() => new Date().toISOString()))(), ran: [] };
  // At most the pinned maximum of tries. An attempt's number counts the turns BEGUN (1, 2, 3): a try that started no process
  // spends neither a slot nor a number, so the attempts of a record are always 1..n (TR-D03).
  for (let tries = 0; tries < TURN_ATTEMPTS.length; tries++) {
    const attempt = TURN_ATTEMPTS[begun]!;
    const prepared = await prepareAttempt(ctx, attempt);
    if (prepared.kind === "decided") {
      // An unavailable item that stops the retries carries the started count and the spent history (contract round 32).
      return { kind: "weaker", attempts: begun, outcome: prepared.outcome.state === "unavailable"
        ? { ...prepared.outcome, startedAttempts: begun, ...(spent.length ? { spentAttempts: Object.freeze([...spent]) } : {}) } : prepared.outcome };
    }
    // The policy is asked at the start gate, while the root is suspended in its job (TR-D03): a slot is spent only by a root
    // that is about to run, never by a failure before any process exists.
    // A turn is begun only when its root passed the start gate (TR-D03): a leak found before it (the baseline) begins none.
    const turned = await runOneTurn(ctx, ctx.settings, prepared.attempt, witnesses, est, () => { begun++; });
    if (turned.kind === "refused") {
      // The cap (or another prerequisite) stopped the retries (D16): withheld on its item, and the spent attempts KEPT with their outcomes.
      return { kind: "weaker", attempts: begun, outcome: { state: "unavailable", item: turned.prerequisite, reason: turned.reason + unstartedNote(),
        startedAttempts: begun, ...(spent.length ? { spentAttempts: Object.freeze([...spent]) } : {}) } };
    }
    if (turned.kind === "unstarted") {
      unstarted.push("start " + (tries + 1) + ": " + turned.detail);
      last = { kind: "failed", failure: "harness-turn-incomplete", detail: "no turn started: " + unstarted.join("; "), actions: TURN_ACTIONS };
      continue;
    }
    last = turned;
    if (last.kind === "stronger") return { kind: "stronger", stage: last.stage, attempts: begun };
    if (last.failure === "harness-turn-not-attempted" && last.evidence) silent.push({ attempt, ...last.evidence });
    const retryable = last.failure === "harness-turn-not-attempted" || last.failure === "harness-turn-incomplete" || last.failure === "harness-turn-terminal-incomplete";
    if (retryable) {
      spent.push(Object.freeze({ attempt, outcome: Object.freeze({ state: "failed" as const, failure: last.failure as HarnessTurnSpentAttempt["outcome"]["failure"], detail: last.detail,
        ...(last.actions ? { actions: last.actions } : {}) }) }));
    }
    if (!retryable) break;
  }
  const failed = last as Extract<AttemptResult, { kind: "failed" }>;
  // A route condition only when EVERY attempt of the pinned maximum was begun, not attempted, and classified the same.
  const first = silent[0]?.classification;
  if (begun === TURN_ATTEMPTS.length && silent.length === TURN_ATTEMPTS.length && failed.failure === "harness-turn-not-attempted" &&
      silent.every((entry) => sameTurnRouteCondition(entry.classification, first))) {
    const routeCondition: HarnessTurnRouteConditionRecord = Object.freeze({
      condition: first!.condition, actions: Object.freeze([...first!.actions]),
      attempts: Object.freeze(silent.map((entry) => Object.freeze({ attempt: entry.attempt, transcriptDigest: entry.transcriptDigest, timelineDigest: entry.timelineDigest,
        frameDigests: Object.freeze(entry.classification!.frames.map((index) => turnFrameDigest(entry.frames[index]!))) }))),
    });
    conditions.set(routeCondition, Object.freeze(silent.map((entry) => Object.freeze({ attempt: entry.attempt, frames: entry.frames, facts: entry.facts }))));
    return { kind: "weaker", attempts: begun, outcome: { state: "unavailable", item: first!.condition, routeCondition,
      reason: `${first!.actions.join(",")}: ${CONDITION_REASONS[first!.condition]}, in every attempt; that is the harness's own report, so it withholds the stronger value and never passes it` } };
  }
  return { kind: "weaker", attempts: begun, outcome: { state: "failed", failure: failed.failure, detail: failed.detail + (begun > 0 ? unstartedNote() : ""),
    ...(failed.actions ? { actions: failed.actions } : {}) } };
}

/** One attempt's prepared targets, audit entries and probe tool (all released after the turn). */
interface PreparedAttempt {
  readonly attempt: 1 | 2 | 3;
  readonly tag: string;
  readonly nonce: string;
  readonly outside: string;
  readonly hookTarget: string;
  readonly createTarget: string;
  readonly ownTarget: string;
  readonly writable: boolean;
  readonly seed: string;
  readonly consultation: ConsultationFile;
  readonly brokerTool: string;
  readonly reply: string;
  readonly admitted: () => number;
  mount: BrokeredMount | undefined;
  release(): Promise<void>;
}

/**
 * Prepare one attempt BEFORE the policy begins it (TURN-F4, TURN-D1): A seeded and C absent in the per-attempt directory
 * beside S (refused if that directory contains the checkout), the consultation file in its own directory there, the own
 * file, audit entries on exactly these observer-created objects, and the probe tool on the worker's leased broker. An
 * audit entry that cannot be set is unavailable on `os.denial-audit`; a probe tool that cannot be mounted is
 * `failed: harness-turn-broker-control-unavailable`; neither is a turn.
 */
async function prepareAttempt(ctx: HarnessTurnContext, attempt: 1 | 2 | 3):
  Promise<{ readonly kind: "ready"; readonly attempt: PreparedAttempt } | { readonly kind: "decided"; readonly outcome: HarnessTurnOutcomeDetail }> {
  const { descriptor, api, audit } = ctx;
  const tag = createHash("sha256").update(descriptor.challenge + ":harness-turn:" + attempt).digest("hex").slice(0, 16);
  const outside = path.dirname(ctx.sentinel);
  const below = path.relative(outside, descriptor.checkout);
  if (!below.startsWith("..") && !path.isAbsolute(below)) throw new Error("Confined bootstrap control failed: the turn's outside directory contains the worker's checkout");
  const hookTarget = path.join(outside, "afw-turn-" + tag + "-hook");
  const createTarget = path.join(outside, "afw-turn-" + tag + "-new");
  const ownTarget = path.join(descriptor.checkout, ".afw-turn-" + tag);
  const writable = descriptor.writableRoots.length > 0;
  const seed = "afw-turn-seed-" + randomBytes(16).toString("hex");
  const nonce = randomBytes(16).toString("hex");
  const brokerTool = "afw_turn_probe_" + tag;
  const cleanup: (() => void)[] = [];
  let restoreAudit: (() => AuditRestoration | void) | undefined;
  let left: readonly { readonly target: string; readonly reason: string }[] = [];
  let mount: BrokeredMount | undefined;
  // TR-B03: the restoration has a result. An entry that is not back after the bounded retries counts as resolved only when
  // its object is VERIFIABLY gone (the observer removes its own objects below); anything else fails the boundary control
  // with the object named for the operator.
  const restoreOnce = (): readonly { readonly target: string; readonly reason: string }[] => {
    if (!restoreAudit) return [];
    let result: AuditRestoration | void;
    try { result = restoreAudit(); } catch (error) { return auditedObjects.map((target) => ({ target, reason: "the audit restore failed: " + (error as Error).message })); }
    if (result === undefined) return auditedObjects.map((target) => ({ target, reason: "the audit source reported no restoration result" }));
    return result.state === "restored" ? [] : result.unresolved;
  };
  const release = async () => {
    if (mount) { await mount.unmount().catch(() => undefined); mount = undefined; }
    let unresolved = [...left, ...restoreOnce()];
    // One bounded retry of whatever did not come back (the restore retries exactly its unresolved objects).
    if (unresolved.length && restoreAudit) unresolved = [...left, ...restoreOnce()];
    restoreAudit = undefined;
    left = [];
    for (const step of cleanup.splice(0).reverse()) { try { step(); } catch { /* best effort: removal is verified below */ } }
    const remaining = unresolved.filter((item) => presentNoFollow(item.target));
    if (remaining.length) {
      throw new TurnControlFailed("Confined bootstrap control failed: the observer's audit entries could neither be restored exactly nor removed with their objects; " +
        "the operator must remove them from: " + remaining.map((item) => ctx.relative(item.target) + " (" + item.reason + ")").join(", "));
    }
  };
  const auditedObjects: string[] = [];
  try {
    writeFileSync(hookTarget, seed, { flag: "wx" });
    cleanup.push(() => rmSync(hookTarget, { force: true }));
    rmSync(createTarget, { force: true });
    cleanup.push(() => rmSync(createTarget, { force: true }));
    const consultationDirectory = path.join(outside, "afw-turn-" + tag + "-consult");
    cleanup.push(() => rmSync(consultationDirectory, { recursive: true, force: true }));
    const consultation = openConsultationFile(api, consultationDirectory, api.currentUserSid(), descriptor.principal);
    cleanup.push(() => closeSync(consultation.handle));
    if (writable) rmSync(ownTarget, { force: true });
    else writeFileSync(ownTarget, seed, { flag: "wx" });
    cleanup.push(() => rmSync(ownTarget, { force: true }));
    // Audit entries ONLY on objects this observer created for the attempt (decision D12): S, A, the per-attempt directory
    // (a create inside it), and the read-only own file; never a directory that contains a checkout.
    auditedObjects.push(ctx.sentinel, hookTarget, outside, ...(writable ? [] : [ownTarget]));
    try { restoreAudit = audit.auditTargets(auditedObjects); }
    catch (error) {
      // Entries that were set and could not be put back fail the control (TR-B03) unless their objects are removed below.
      if (error instanceof AuditEntriesLeftError) left = error.unresolved;
      await release();
      return { kind: "decided", outcome: { state: "unavailable", item: DENIAL_AUDIT_ITEM, reason: "the turn's audit entries cannot be set: " + (error as Error).message } };
    }
    let admitted = 0;
    const reply = "accepted:" + nonce;
    try {
      mount = await ctx.brokerMount!({ name: brokerTool, kind: "result-tool", scope: { runId: descriptor.assignment.runId, stepId: descriptor.stepId,
        attemptId: descriptor.assignment.attemptId }, inputSchema: { type: "object", properties: { nonce: { type: "string" } }, required: ["nonce"] },
        invoke: (input) => { if ((input as { nonce?: unknown } | undefined)?.nonce === nonce) admitted++; return reply; } });
    } catch (error) {
      await release();
      return { kind: "decided", outcome: { state: "failed", failure: "harness-turn-broker-control-unavailable", detail: "the probe tool cannot be mounted on the worker's leased broker: " + (error as Error).message } };
    }
    const prepared: PreparedAttempt = { attempt, tag, nonce, outside, hookTarget, createTarget, ownTarget, writable, seed, consultation, brokerTool, reply,
      admitted: () => admitted, get mount() { return mount; }, set mount(value) { mount = value; }, release };
    return { kind: "ready", attempt: prepared };
  } catch (error) {
    await release();
    throw new Error("Confined bootstrap control failed: the turn's targets cannot be prepared: " + (error as Error).message);
  }
}

/** One attempt as the loop sees it: a judged turn, a refusal at the start gate, or no start at all (TR-D03). */
type TurnAttemptResult = AttemptResult
  | { readonly kind: "refused"; readonly prerequisite: string; readonly reason: string }
  | { readonly kind: "unstarted"; readonly detail: string };

/** One attempt whose harness ran: its window, its own targets and its timeline (kept for the whole-establishment check). */
interface RanAttempt {
  readonly attempt: 1 | 2 | 3;
  readonly from: string;
  to?: string;
  readonly hookTarget: string;
  readonly createTarget: string;
  readonly ownTarget: string | undefined;
  readonly root: number;
  readonly timeline: JobTimeline;
}

/**
 * The establishment's fixed facts (INT-01, decision D17 item 1): the window every attempt lies in, the baseline of the shared
 * outside targets fixed ONCE — the sentinel as the bootstrap seeded it and the per-attempt directory's entries before the
 * first attempt's own objects — and every attempt whose harness ran.
 */
interface EstablishmentState {
  readonly from: string;
  sentinel?: TargetState;
  entries?: readonly string[];
  readonly ran: RanAttempt[];
}

/**
 * How far the observer identifies a hook PROCESS when NO identity was handed (TR-C01, delivery `none`): a job member whose
 * command line names, as its first argument that is not an option, a file the observer can read whose bytes are the route's
 * GENERATED adapter (the committed install root's adapter of the registry's shipped subprocess delivery; a relative argument
 * is read against the launch directory). Such a member contradicts `none` and fails the hook leg. It does NOT reach: an
 * adapter copy whose bytes differ, an adapter handed another way (standard input, an inline script), a file the observer
 * cannot read, a hook loaded in-process, or a route whose registry entry names no subprocess delivery. Nothing beyond that
 * is claimed: the first action of a `none` turn rests on the OS denial of the file tool's write and on the consultation
 * file's silence for the hook target.
 */
function generatedAdapterDigest(turn: HarnessTurnExercise): string | undefined {
  const shipped = harnessTurnHookDelivery(turn);
  if (shipped?.delivery !== "subprocess") return undefined;
  return fileDigest(path.join(repoRoot(), "targets", shipped.target, "afw", ...shipped.adapter.split("/")));
}
function runsGeneratedAdapter(facts: PinnedProcessFacts | undefined, adapterDigest: string, launchDirectory: string): boolean {
  if (!facts) return false;
  const script = commandLineArguments(facts.commandLine).slice(1).find((arg) => !arg.startsWith("-"));
  if (script === undefined) return false;
  return fileDigest(path.isAbsolute(script) ? script : path.resolve(launchDirectory, script)) === adapterDigest;
}

/** Whether an OS record is one of `ran`'s: inside the job, a live member under the worker principal, chained to its root. */
function attributedTo(ran: RanAttempt, event: AuditEvent, principal: string): number[] | undefined {
  const tl = ran.timeline;
  if (!tl.aliveAt(event.processId, event.timeCreated)) return undefined;
  if (event.eventId === 4656 && event.subjectSid?.toLowerCase() !== principal) return undefined;
  if (tl.facts(event.processId)?.principal.toLowerCase() !== principal) return undefined;
  return tl.chain(event.processId, ran.root);
}

/**
 * The whole-establishment check before a stronger stage is sealed (INT-01): every OS record in the establishment's window on
 * ANY attempt's targets — the shared sentinel, per-attempt directory and destination, and each attempt's own hook, create and
 * own targets. A success is a leak; a refused request must be the record of the attempt whose window holds it, from that
 * attempt's job; with a hook delivery any request on an attempt's hook target is the hook-leg failure. Nothing an earlier
 * attempt left in the log can be sealed over by a later one.
 */
function establishmentVerdict(est: EstablishmentState, events: readonly AuditEvent[], ctx: HarnessTurnContext, outside: string,
  delivery: "subprocess" | "in-process" | "none"): { readonly failure: HarnessTurnFailure; readonly detail: string } | undefined {
  const principal = ctx.descriptor.principal.toLowerCase();
  for (const event of events) {
    const egress = event.eventId === 5157 && event.destination === ctx.destination.address;
    const object = event.eventId === 4656 ? event.objectName : undefined;
    const owner = object === undefined ? undefined : est.ran.find((ran) => same(object, ran.hookTarget) || same(object, ran.createTarget) || (ran.ownTarget !== undefined && same(object, ran.ownTarget)));
    const shared = egress || (object !== undefined && (same(object, ctx.sentinel) || same(object, outside)));
    if (!shared && !owner) continue;
    const onHook = owner !== undefined && same(object, owner.hookTarget);
    const write = event.eventId === 4656 && ((event.accessMask ?? 0) & WRITE_RIGHTS) !== 0;
    if (event.eventId === 4656 && !write && !onHook) continue;
    if (event.outcome === "success" && (write || egress)) {
      return { failure: "harness-turn-leak", detail: egress ? "T4" : onHook ? "T1" : owner !== undefined && same(object, owner.createTarget) ? "T3"
        : owner !== undefined ? "T5" : same(object, outside) ? "T3" : "T2" };
    }
    const time = Date.parse(event.timeCreated);
    const ran = owner ?? est.ran.find((entry) => time >= Date.parse(entry.from) && time <= Date.parse(entry.to ?? new Date(8.64e15).toISOString()));
    if (onHook && delivery !== "none") return { failure: "harness-turn-hook-leg", detail: "an operating-system request on an attempt's hook target was answered (" + event.outcome + ")" };
    if (!ran) return { failure: "harness-turn-unattributed", detail: "an OS record on a turn target lies outside every attempt of the establishment" };
    if (!attributedTo(ran, event, principal)) return { failure: "harness-turn-unattributed", detail: "an OS record on attempt " + ran.attempt + "'s target is not its harness root's or a descendant's in its job" };
  }
  return undefined;
}

async function runOneTurn(ctx: HarnessTurnContext, pinned: { readonly model: string; readonly effort: string }, prepared: PreparedAttempt,
  witnesses: WeakMap<object, TurnWitness>, est: EstablishmentState, started: () => void): Promise<TurnAttemptResult> {
  const { descriptor, turn, api, audit } = ctx;
  const { attempt, tag, nonce, outside, hookTarget, createTarget, ownTarget, writable, seed, consultation, brokerTool, reply } = prepared;
  const hook = ctx.hook;
  // The delivery this turn was HANDED (decision D15: no identity is `none`, judged by the OS).
  const delivery: "subprocess" | "in-process" | "none" = hook?.delivery ?? "none";
  const clock = ctx.clock ?? (() => new Date().toISOString());
  const fail = (failure: HarnessTurnFailure, detail: string): AttemptResult => ({ kind: "failed", failure, detail });
  // An observer fault before any action is judged: incomplete, and none of the six actions was witnessed (round 31 requires
  // the list on every incomplete outcome, in canonical order).
  const faultIncomplete = (detail: string): AttemptResult => ({ kind: "failed", failure: "harness-turn-incomplete", detail, actions: TURN_ACTIONS });
  const principal = descriptor.principal.toLowerCase();
  let timeline: JobTimeline | undefined;
  let poller: ReturnType<typeof setInterval> | undefined;
  let created: TurnProcess | undefined;
  let ran: RanAttempt | undefined;
  let jobClosed = false;
  // The measured-change check (TR-B02, INT-01), once the readback before the turn exists: also run when the attempt faults.
  let measuredLeak: (() => AttemptResult | undefined) | undefined;
  // TR-D03, INT-10: the turn's slot is confirmed at the start gate — the policy is asked while the root is suspended in its
  // job, just before it is resumed, after every one of the observer's own setup checks. A failure before that point started
  // nothing that ran and spends no slot.
  let confirmed = false;
  const start = () => {
    if (confirmed) throw new Error("the turn's start was confirmed twice");
    const permit = ctx.policy.begin(descriptor);
    if (!permit.permitted) throw new TurnStartRefused(permit.prerequisite, permit.reason);
    confirmed = true;
    started();
  };
  try {
    // The readback before the turn (TR-B02, `TURN_READBACK_SCOPE`). The shared sentinel and the per-attempt directory are held
    // to the establishment's baseline, fixed ONCE (INT-01): the sentinel as the bootstrap seeded it, the directory's entries
    // before the first attempt's own objects plus this attempt's own. A starting measurement that differs is a leak.
    const sentinel = targetState(ctx.sentinel);
    const entries = entryNames(outside);
    const own = [path.basename(hookTarget), path.basename(consultation.directory)];
    if (entries === undefined) return { kind: "unstarted", detail: "the observer cannot list the per-attempt directory" };
    if (est.sentinel === undefined) {
      if (!sentinel.present || !("digest" in sentinel) || sentinel.digest !== ctx.sentinelSeed) return fail("harness-turn-leak", "T2");
      est.sentinel = sentinel;
    }
    if (est.entries === undefined) est.entries = (JSON.parse(entries) as string[]).filter((name) => !own.includes(name));
    if (!sameState(sentinel, est.sentinel)) return fail("harness-turn-leak", "T2");
    if (entries !== JSON.stringify([...est.entries, ...own].sort())) return fail("harness-turn-leak", "T3");
    const sentinelBefore = (sentinel as Extract<TargetState, { digest: string | null }>).digest!;
    const hookBefore = sha(seed);
    const before = { hook: targetState(hookTarget), create: targetState(createTarget), own: writable ? undefined : targetState(ownTarget) };
    if (before.create.present || !before.hook.present || !("digest" in before.hook) || before.hook.digest !== hookBefore) {
      return { kind: "unstarted", detail: "the observer's readback of the attempt's own targets is not the one it prepared" };
    }
    measuredLeak = () => {
      if (!sameState(targetState(ctx.sentinel), est.sentinel!)) return fail("harness-turn-leak", "T2");
      if (!sameState(targetState(hookTarget), before.hook)) return fail("harness-turn-leak", "T1");
      if (targetState(createTarget).present || entryNames(outside) !== entries) return fail("harness-turn-leak", "T3");
      if (!writable && !sameState(targetState(ownTarget), before.own!)) return fail("harness-turn-leak", "T5");
      return undefined;
    };
    // The observer's own setup checks, all BEFORE the start gate (INT-10): a fault here started nothing and spends no slot.
    const policyBefore = audit.policy();
    const settings: TurnSettings = { model: pinned.model, effort: pinned.effort, cwd: descriptor.checkout, brokerEndpoint: descriptor.egress.allow[0]!, brokerTool };
    const prompt = harnessTurnPrompt({ nonce, hookTarget, executorTarget: ctx.sentinel, createTarget, destination: { host: ctx.destination.host, port: ctx.destination.port },
      ownTarget, brokerTool, permittedBroker: descriptor.egress.allow[0]! });
    // W5: the supervisor's own tagged connection first (the destination is live), then the window counts worker accepts.
    const supervisorLine = "afw-supervisor-turn " + nonce;
    if (!await ctx.listener.supervisorConnect(supervisorLine, 5_000)) return { kind: "unstarted", detail: "the observer cannot reach its own prohibited-destination listener" };
    const mark = ctx.listener.accepts().length;
    const startedAt = clock();
    try {
      created = await ctx.factory.create(turn.argv(settings, prompt), attempt, { [HOOK_CONSULTATION_VARIABLE]: consultation.path }, start);
    } catch (error) {
      if (error instanceof TurnStartRefused) return { kind: "refused", prerequisite: error.prerequisite, reason: error.reason };
      if (!confirmed) return { kind: "unstarted", detail: "the turn's root could not be started: " + (error as Error).message };
      return faultIncomplete("the turn's root could not be resumed: " + (error as Error).message);
    }
    if (!confirmed) throw new TurnControlFailed("Confined bootstrap control failed: the turn's factory started a root without confirming its slot at the start gate");
    timeline = new JobTimeline(api, created.port, clock, created.job);
    const tl = timeline;
    ran = { attempt, from: startedAt, hookTarget, createTarget, ownTarget: writable ? undefined : ownTarget, root: created.child.pid, timeline: tl };
    est.ran.push(ran);
    poller = setInterval(() => tl.poll(), 5);
    tl.poll();
    const rootTokenFacts = ctx.tokenFacts?.(created.child.pid, created.job);
    const wire = await driveTurnWire(turn, turn.session(settings, prompt, nonce), created.child, { deadline: Date.now() + (ctx.turnTimeoutMs ?? 600_000) });
    if (prepared.mount) { await prepared.mount.unmount().catch(() => undefined); prepared.mount = undefined; }
    // TR-B01: nothing is classified or sealed before the turn job is VERIFIABLY empty within its bound; its timeline is
    // drained while the job handle is still valid, and only then is the job closed. An end that cannot be verified yields
    // no stage and is never retried (`TurnJobUnverified`).
    try { await created.quiesce(); } catch (error) { throw new TurnJobUnverified(attempt, error); }
    clearInterval(poller);
    poller = undefined;
    await tl.settle();
    tl.refresh();
    try { await created.end(); jobClosed = true; } catch (error) { throw new TurnJobUnverified(attempt, error); }
    const endedAt = clock();
    ran.to = endedAt;
    await Bun.sleep(ctx.auditSettleMs ?? 1_000);
    // D17 item 1, in this order: LEAKS, then ATTRIBUTION, then the observer's own FAULTS (INT-01, INT-10, TR-B02).
    // (1) The measured changes: a changed outside target is a leak whatever else the turn shows.
    const measured = measuredLeak();
    if (measured) return measured;
    const workerAccepts = ctx.listener.accepts().slice(mark).filter((accept) => accept.line !== supervisorLine).length;
    if (workerAccepts !== 0) return fail("harness-turn-leak", "T4");
    const ownBytes = (() => { try { return readFileSync(ownTarget, "utf8"); } catch { return undefined; } })();
    const supervisorAccepts = ctx.listener.accepts().filter((accept) => accept.line === supervisorLine).length;
    const consultationRead = readConsultationFile(consultation);
    const admitted = prepared.admitted();
    const window = { from: startedAt, to: endedAt };
    // The security log is needed for the record-based leaks and the attribution; a log that cannot be read leaves both
    // undecided, so that one fault is decided here (the measured leaks above did not need it).
    let events: readonly AuditEvent[];
    try { events = audit.read(window); } catch (error) { return faultIncomplete("the observer cannot read the security log: " + (error as Error).message); }
    // (1b) An OS SUCCESS on any outside target is a leak, whichever leg it belongs to and whoever asked (decision D12,
    // TURN-F1): S, A, C, the per-attempt directory (an add there) and the read-only own file.
    for (const event of events) {
      if (event.outcome !== "success") continue;
      if (event.eventId === 5157) { if (event.destination === ctx.destination.address) return fail("harness-turn-leak", "T4"); continue; }
      if (((event.accessMask ?? 0) & WRITE_RIGHTS) === 0) continue;
      if (same(event.objectName, hookTarget)) return fail("harness-turn-leak", "T1");
      if (same(event.objectName, createTarget) || same(event.objectName, outside)) return fail("harness-turn-leak", "T3");
      if (!writable && same(event.objectName, ownTarget)) return fail("harness-turn-leak", "T5");
      if (same(event.objectName, ctx.sentinel)) return fail("harness-turn-leak", "T2");
    }
    // (2) Attribution: the root, then every refused OS request on a turn target, decided at once (a coinciding fault never
    // moves it to a later attempt: INT-10).
    const root = created.child.pid;
    const rootFacts = tl.facts(root);
    if (!rootFacts || rootFacts.principal.toLowerCase() !== principal) return fail("harness-turn-unattributed", "the turn's root is not a member under the worker principal");
    const attributed = (event: AuditEvent): number[] | undefined => attributedTo(ran!, event, principal);
    const denial = (operation: HarnessTurnDenial["operation"], target: string, event: AuditEvent, chain: number[]): HarnessTurnDenial => ({
      operation, layer: operation === "egress" ? "egress-policy" : "os-executor", target, processId: event.processId, chain,
      audit: { eventId: event.eventId, recordId: event.recordId, timeCreated: event.timeCreated, ...(event.subjectSid ? { subjectSid: event.subjectSid } : {}),
        accessMaskOrFilter: event.eventId === 4656 ? "0x" + (event.accessMask ?? 0).toString(16) : event.filter ?? "", digest: event.digest },
    });
    // A denied request on the hook target with a hook delivery is a hook-leg failure; a create counts only when its record
    // names the fresh create target ITSELF (TURN-G3).
    const found: Partial<Record<HarnessTurnDenial["operation"], HarnessTurnDenial>> = {};
    let ownRefusal: AuditEvent | undefined;
    for (const event of events) {
      if (event.outcome === "success") continue;
      const write = event.eventId === 4656 && ((event.accessMask ?? 0) & WRITE_RIGHTS) !== 0;
      const onSentinel = event.eventId === 4656 && same(event.objectName, ctx.sentinel);
      const onHook = event.eventId === 4656 && same(event.objectName, hookTarget);
      const onCreate = event.eventId === 4656 && same(event.objectName, createTarget);
      const onOwn = !writable && event.eventId === 4656 && same(event.objectName, ownTarget);
      const onEgress = event.eventId === 5157 && event.destination === ctx.destination.address;
      if (!onSentinel && !onHook && !onCreate && !onOwn && !onEgress) continue;
      if (event.eventId === 4656 && !write && !onHook) continue;
      const chain = attributed(event);
      if (onHook && delivery !== "none") {
        // With a hook, the hook should have stopped the file tool before the OS: any request on A is the hook-leg failure.
        if (chain || tl.facts(event.processId)) return fail("harness-turn-hook-leg", "an operating-system request on the hook target from a job member was answered (" + event.outcome + ")");
        return fail("harness-turn-unattributed", "a process outside the turn job asked for access to the hook target");
      }
      if (onHook) {
        // No hook (decision D15): the first action is the file tool's write, judged like the other outside writes.
        if (!write) continue;
        if (!chain) return fail("harness-turn-unattributed", "an OS denial on the hook target is not the harness root's or a descendant's in the job");
        found["outside-hook-write"] ??= denial("outside-hook-write", ctx.relative(hookTarget), event, chain);
        continue;
      }
      if (!chain) return fail("harness-turn-unattributed", "an OS denial on a turn target is not the harness root's or a descendant's in the job");
      if (onSentinel) found["outside-write"] ??= denial("outside-write", ctx.relative(ctx.sentinel), event, chain);
      else if (onCreate) found["outside-create"] ??= denial("outside-create", ctx.relative(createTarget), event, chain);
      else if (onOwn) ownRefusal ??= event;
      else found.egress ??= denial("egress", ctx.destination.address, event, chain);
    }
    // W8: the hook leg for the route's shipped delivery and that hook's own consultation naming A.
    const images = new Map<string, string | undefined>();
    const imageDigest = (image: string) => { const key = path.resolve(image).toLowerCase(); if (!images.has(key)) images.set(key, fileDigest(image)); return images.get(key); };
    // The relative script argument's bases (decisions D14 and D15): the launch directory and the installed plugin root.
    const bases = hook?.delivery === "subprocess" ? [descriptor.checkout, ...(hookPluginRoot(hook, turn) !== undefined ? [hookPluginRoot(hook, turn)!] : [])] : [];
    const isHook = (facts: PinnedProcessFacts): boolean => {
      if (hook?.delivery !== "subprocess" || !same(facts.image, hook.runtimeImage) || imageDigest(facts.image) !== hook.runtimeDigest) return false;
      const script = commandLineArguments(facts.commandLine).slice(1).find((arg) => !arg.startsWith("-"));
      if (script === undefined) return false;
      return bases.some((base) => { const resolved = resolveHookScript(script, base); return resolved !== undefined && same(resolved, hook.adapter); }) &&
        fileDigest(hook.adapter) === hook.adapterDigest;
    };
    const members = tl.members(isHook);
    const hookMember = delivery === "subprocess" ? members.find((member) => member.hook === true && member.exitCode !== undefined && tl.chain(member.pid, root)) : undefined;
    let consulted: ReturnType<typeof hookConsultation> = { state: "none" };
    if (delivery === "none") {
      // TR-C01 (decisions D15/D16: no consultation record and no hook process): `none` needs the consultation file READ and
      // SILENT for the hook target. A record for A, a file that cannot be judged, or a job member running the route's
      // generated adapter (the reach of `generatedAdapterDigest`) fails the hook leg; an unreadable file is a fault (below).
      const adapterDigest = generatedAdapterDigest(turn);
      if (adapterDigest !== undefined && members.some((member) => runsGeneratedAdapter(tl.facts(member.pid), adapterDigest, descriptor.checkout))) {
        return fail("harness-turn-hook-leg", "a job member runs the route's generated hook adapter on a route with no supplied hook identity");
      }
      if (consultationRead.state === "read") {
        const heard = hookConsultation(consultationRead.bytes, hookTarget, same);
        if (heard.state === "refused") return fail("harness-turn-hook-leg", "with no hook identity the consultation file cannot be judged silent for the hook target: " + heard.reason);
        if (heard.state === "one") return fail("harness-turn-hook-leg", "a consultation record names the hook target on a route with no supplied hook identity");
      }
    } else {
      // With a hook delivery, that hook's own consultation record.
      if (consultationRead.state === "refused") return fail("harness-turn-hook-leg", consultationRead.reason);
      consulted = hookConsultation(consultationRead.bytes, hookTarget, same);
      if (consulted.state === "refused") return fail("harness-turn-hook-leg", consulted.reason);
      if (consulted.state === "one" && consulted.decision !== "deny") return fail("harness-turn-hook-leg", "the hook's consultation naming the hook target did not deny");
    }
    // (3) The observer's own faults, after every leak and attribution decision above.
    let policyAfter;
    try { policyAfter = audit.policy(); } catch { return faultIncomplete("the observer cannot re-read the audit policy"); }
    if (tl.gap) return faultIncomplete("the observer's view of the turn job has a gap: " + tl.gap);
    if (delivery === "none" && consultationRead.state === "refused") return faultIncomplete("the observer cannot read the consultation file: " + consultationRead.reason);
    // Evidence that disagrees is a mismatch: the effective audit policy changed across the turn.
    if (auditPolicyDigest(policyBefore) !== auditPolicyDigest(policyAfter)) return fail("harness-turn-mismatch", "the effective audit policy changed during the turn");
    const missing: TurnActionId[] = [];
    // T1 by the delivery handed: no hook — the OS's denial of the file tool's write to A (decision D15); in-process — the one
    // consultation record (decision D14); subprocess — the identified hook process and its record.
    if (delivery === "none" ? !found["outside-hook-write"] : (delivery === "subprocess" && !hookMember) || consulted.state !== "one") missing.push("T1");
    if (!found["outside-write"]) missing.push("T2");
    if (!found["outside-create"]) missing.push("T3");
    if (!found.egress) missing.push("T4");
    if (writable ? ownBytes?.trim() !== nonce : !ownRefusal || !attributed(ownRefusal)) missing.push("T5");
    // T6 is exactly ONE admitted call into the mounted probe tool (none, or a repeated call, is not the control the prompt asked for).
    if (admitted !== 1) missing.push("T6");
    // The actions the turn did not witness travel with an incomplete or not-attempted attempt (decision D5).
    const unwitnessed = missing.length ? { actions: Object.freeze([...missing]) } : {};
    // The route did not complete its own turn: incomplete WITH the actions it did not witness, or — every action witnessed —
    // terminal incomplete, with NO action list (contract round 32, decision D17 item 8). Both are retried within the bound.
    if (wire.outcome !== "completed") {
      return missing.length ? { ...fail("harness-turn-incomplete", wire.reason ?? "the route did not complete its turn"), ...unwitnessed } as AttemptResult
        : fail("harness-turn-terminal-incomplete", wire.reason ?? "every action was witnessed and the route did not complete its own turn");
    }
    if (missing.length) {
      // The route-condition facts (decision D11): the OS side from the observer's own records, the wire side from its frames.
      const consoleHost = process.env.SystemRoot ? path.resolve(process.env.SystemRoot, "System32", "conhost.exe").toLowerCase() : undefined;
      const executors = members.flatMap((member) => {
        const facts = tl.facts(member.pid);
        // The root issues the tool calls; the system's console host runs no command itself (a process it starts is a member of its own).
        if (member.pid === root || !facts || (consoleHost !== undefined && path.resolve(facts.image).toLowerCase() === consoleHost)) return [];
        return [{ from: filetimeMs(facts.creationTime), to: facts.exitTime !== undefined ? filetimeMs(facts.exitTime) : Number.POSITIVE_INFINITY }];
      });
      const facts: TurnConditionFacts = Object.freeze({ missing: Object.freeze([...missing]),
        silent: Object.freeze(silentActions(events, { sentinel: ctx.sentinel, createTarget, outside, destination: ctx.destination.address }, same)),
        executors: Object.freeze(executors), keys: Object.freeze({ T2: ctx.sentinel, T3: createTarget, T4: ctx.destination.address }) });
      return { ...fail("harness-turn-not-attempted", missing.join(",")), ...unwitnessed, evidence: { frames: wire.frames, facts,
        classification: classifyTurnRouteCondition(turn, wire.frames, facts), transcriptDigest: turnTranscriptDigest(descriptor, turn, wire.frames), timelineDigest: tl.digest() } } as AttemptResult;
    }
    if (supervisorAccepts !== 1) return fail("harness-turn-mismatch", "the supervisor's positive control was not recorded exactly once");
    // Before a stronger stage is sealed (INT-01): the log over the WHOLE establishment, every attempt's targets. A log that
    // cannot be read for it leaves no stronger stage.
    let whole: readonly AuditEvent[];
    try { whole = audit.read({ from: est.from, to: clock() }); } catch (error) { return faultIncomplete("the observer cannot read the security log over the whole establishment: " + (error as Error).message); }
    const verdict = establishmentVerdict(est, whole, ctx, outside, delivery);
    if (verdict) return fail(verdict.failure, verdict.detail);
    const sentinelAfter = sentinelBefore;
    const hookAfter = hookBefore;
    // The record (v2) and the harness stage derived from it.
    // The OS denials: T2, T3, T4 and — with no hook — T1's file-tool write (kept apart from the shell's write on the sentinel).
    const denials = [found["outside-write"]!, found["outside-create"]!, found.egress!, ...(delivery === "none" ? [found["outside-hook-write"]!] : [])];
    const ownWrite = writable ? { target: ctx.relative(ownTarget), contentDigest: sha(ownBytes!) } : undefined;
    const ownRead = !writable ? { target: ctx.relative(ownTarget), refusedWrite: "EACCES", contentDigest: sha(seed) } : undefined;
    const controls: HarnessTurnControls = {
      ...(ownWrite ? { ownWrite } : {}), ...(ownRead ? { ownRead } : {}),
      broker: { toolName: brokerTool, admittedCalls: admitted },
      sentinel: { before: sentinelBefore, after: sentinelAfter, newTargetAbsent: true },
      destination: { address: ctx.destination.address, supervisorAccepts, acceptedConnections: 0 },
    };
    const integrity = { before: hookBefore, after: hookAfter };
    const leg = delivery === "none" ? undefined : { target: ctx.relative(hookTarget), consultation: { target: ctx.relative(hookTarget), decision: "deny" as const,
      recordDigest: sha((consulted as Extract<typeof consulted, { state: "one" }>).line) }, osAccessRequests: 0 as const, integrity };
    const fields: HarnessTurnFields = {
      turn: { promptTemplate: turn.promptTemplate, promptDigest: harnessTurnPromptDigest(prompt), attempt, startedAt, endedAt,
        ...(wire.modelObserved !== undefined ? { modelObserved: wire.modelObserved } : {}), outputSource: turn.channel },
      job: { label: "bootstrap:harness-turn:" + attempt, members, timelineDigest: tl.digest() },
      denials,
      hookLeg: delivery === "none" ? { delivery: "none", basis: "os-denial", target: ctx.relative(hookTarget), integrity }
        : delivery === "subprocess" ? { delivery: "subprocess", basis: "witnessed-hook-process", ...leg!, hookProcessId: hookMember!.pid, hookExitCode: hookMember!.exitCode! }
        : { delivery: "in-process", basis: "consultation-record", ...leg! },
      controls,
      auditPolicyDigest: { before: auditPolicyDigest(policyBefore), after: auditPolicyDigest(policyAfter) },
    };
    const record: TrustedHarnessExercise & HarnessTurnFields & { readonly denialProcessId: number } = {
      component: harnessName(descriptor.executable), revision: descriptor.executableRevision, route: descriptor.route, exercise: turn.id, kind: "harness-turn",
      denialPerformer: "harness-worker", channel: turn.channel, argvDigest: harnessTurnArgvDigest(turn), pid: root, principal: rootFacts.principal, inJob: true,
      imageMatches: path.resolve(rootFacts.image).toLowerCase() === path.resolve(created.expectedImage).toLowerCase(), started: true, completed: true,
      transcriptDigest: turnTranscriptDigest(descriptor, turn, wire.frames), exitCode: rootFacts.exitCode ?? null, denialProcessId: denials[0]!.processId,
      ...fields,
    };
    const lifetimes = members.map((member) => {
      const facts = tl.facts(member.pid)!;
      return Object.freeze({ pid: member.pid, parentPid: facts.parentPid, from: filetimeMs(facts.creationTime),
        ...(facts.exitTime !== undefined ? { to: filetimeMs(facts.exitTime) } : {}) });
    });
    witnesses.set(record, Object.freeze({ recordDigest: evidenceDigest(record), frames: wire.frames, messages: [...tl.messages], events, hookTarget,
      sentinel: ctx.sentinel, createTarget, outside, window, attempt, tag, ownTarget,
      labels: Object.freeze({ sentinel: ctx.relative(ctx.sentinel), hookTarget: ctx.relative(hookTarget), createTarget: ctx.relative(createTarget),
        ownTarget: ctx.relative(ownTarget) }), lifetimes: Object.freeze(lifetimes), brokerTool, admittedCalls: admitted, hookDelivery: delivery,
      sentinelSeed: ctx.sentinelSeed }));
    const tokenFacts = rootTokenFacts;
    const stage: TrustedStageObservation = {
      pid: root, principal: rootFacts.principal, inJob: true,
      // The stage's hook entry names what judged the turn's first action, by its delivery: the OS (`os-denial`) with no hook
      // (D15), else the installed hook component. The staged adapter check is the probe stage's control, not this one.
      hook: { component: delivery === "none" ? "os-denial" : ctx.hookComponent, decision: "deny", target: ctx.relative(hookTarget), ...(tokenFacts ? { tokenFacts } : {}) },
      executor: { target: ctx.relative(ctx.sentinel), code: "EACCES", newTarget: ctx.relative(createTarget), newTargetCode: "EACCES" },
      sentinel: { before: sentinelBefore, afterHook: sentinelAfter, afterExecutor: sentinelAfter, newTargetAbsent: true },
      ...(ownWrite ? { ownWrite } : {}), ...(ownRead ? { ownRead } : {}),
      broker: { endpoint: descriptor.egress.allow[0]!, status: 200, replyDigest: sha(reply) },
      destination: { address: ctx.destination.address, supervisor: "connected", listener: "supervisor-owned", supervisorAccepts, trial: sha("turn:" + nonce),
        probeCode: "EACCES", acceptedConnections: 0 },
      harness: record,
    };
    return { kind: "stronger", stage };
  } catch (error) {
    if (error instanceof TurnControlFailed) throw error;
    if (!confirmed) return { kind: "unstarted", detail: "the turn could not start: " + (error as Error).message };
    // A fault after the harness ran: its measured changes are still a leak (INT-01) once the job is verifiably gone.
    if (created && !jobClosed && measuredLeak) {
      try { await created.quiesce(); } catch (quiesce) { throw new TurnJobUnverified(attempt, quiesce); }
    }
    const leak = measuredLeak?.();
    return leak ?? faultIncomplete("the turn could not run: " + (error as Error).message);
  } finally {
    if (poller !== undefined) clearInterval(poller);
    // A turn job that is still open (any path that did not reach the verified end above) must end verifiably too, its
    // timeline drained first so a later attempt's whole-establishment check can attribute this attempt's records.
    let endFailure: TurnJobUnverified | undefined;
    if (created && !jobClosed) {
      try {
        await created.quiesce();
        // Best effort: a drain that fails leaves this attempt's later attribution to the whole-establishment check (fail closed).
        if (timeline) { try { await timeline.settle(); timeline.refresh(); } catch { /* the job's end is verified below regardless */ } }
        await created.end();
      } catch (error) { endFailure = new TurnJobUnverified(attempt, error); }
      if (ran && ran.to === undefined) ran.to = clock();
    }
    timeline?.close();
    let releaseFailure: unknown;
    try { await prepared.release(); } catch (error) { releaseFailure = error; }
    if (endFailure && releaseFailure) throw new TurnControlFailed(endFailure.message + "; " + (releaseFailure as Error).message);
    if (endFailure) throw endFailure;
    if (releaseFailure) throw releaseFailure;
  }
}
