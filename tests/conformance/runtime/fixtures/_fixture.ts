// The GATE-1 fixture module contract (spec section 5).
//
// Every row F1–F49 of the normative fixture table is a `Fixture`: it gathers a
// KNOWN-GOOD and a KNOWN-BAD reference, runs its `--self-test` FIRST (the guarantee
// predicate must ACCEPT the good evidence and REJECT the bad evidence, so no
// assertion is vacuous), and then asserts the row's full expected value and side
// effects. The runner (`run.ts`) imports the registry EXPLICITLY and requires
// exactly one passing result per id; the thin `bun:test` wrapper runs the same
// modules. `defineFixture` is the declarative builder; a row with multiple
// good/bad references passes arrays. Each row names the subject-index entry
// (section 5.A–5.L) it exercises.
//
// The two self-test controls are reported SEPARATELY (spec section 15: each
// platform must pass both controls). Every self-test evaluation decides both
// controls on their own evidence — `acceptedGood` (every known-good reference is
// accepted) and `rejectedBad` (every known-bad reference is rejected) — before it
// throws on the first failure, and records them into the observation scope the
// runner opens around a row (`observeSelfTestControls`). The scope follows the
// async call chain, so a row that wraps another row's `check()` (as F13 does) is
// still observed, and a row whose self-test never ran reports neither control.

import { AsyncLocalStorage } from "node:async_hooks";
import { fail } from "./_assert.ts";

/** The subject-index sections of spec 5.A–5.L. */
export const SUBJECTS = {
  "5.A": "Metadata and phase",
  "5.B": "Agent calls and structured output",
  "5.C": "Parallel groups",
  "5.D": "Pipelines",
  "5.E": "Independent limits",
  "5.F": "Child workflows",
  "5.G": "Args",
  "5.H": "Nondeterminism",
  "5.I": "Model and effort inheritance",
  "5.J": "Budget and deadlines",
  "5.K": "Replay and logging",
  "5.L": "Recovery, writer verification, isolation and approval",
} as const;

export type SubjectId = keyof typeof SUBJECTS;

/** The two self-test controls of one row, each decided on its own evidence. */
export interface SelfTestControls {
  /** At least one known-good reference exists and the guarantee accepted every one. */
  readonly acceptedGood: boolean;
  /** At least one known-bad reference exists and the guarantee rejected every one. */
  readonly rejectedBad: boolean;
}

/** The outcome of running a fixture's self-test (the good/bad reference counts and both controls). */
export interface SelfTestReport extends SelfTestControls {
  readonly id: string;
  readonly goodCount: number;
  readonly badCount: number;
}

/** One recorded self-test evaluation: the row it belongs to and its two controls. */
export interface ControlObservation extends SelfTestControls {
  readonly id: string;
}

const observationScope = new AsyncLocalStorage<ControlObservation[]>();

function recordControls(observation: ControlObservation): void {
  observationScope.getStore()?.push(observation);
}

/** The settled outcome of a row run inside an observation scope. */
export type ObservedRun<T> =
  | { readonly ok: true; readonly value: T; readonly controls: SelfTestControls }
  | { readonly ok: false; readonly error: unknown; readonly controls: SelfTestControls };

/**
 * The controls a row reports from its recorded evaluations: only the row's OWN
 * evaluations count, a control holds only when it held in every evaluation, and a
 * row whose self-test never ran reports neither control.
 */
export function controlsOf(id: string, observations: readonly ControlObservation[]): SelfTestControls {
  const own = observations.filter((o) => o.id === id);
  if (own.length === 0) return { acceptedGood: false, rejectedBad: false };
  return { acceptedGood: own.every((o) => o.acceptedGood), rejectedBad: own.every((o) => o.rejectedBad) };
}

/**
 * Run one row's `selfTest()` or `check()` inside a fresh observation scope and
 * return its outcome together with the two controls its self-test reported. The
 * controls are read when the work settles, so evaluations that land later (a row
 * abandoned by a timeout) never change a reported result.
 */
export async function observeSelfTestControls<T>(id: string, work: () => Promise<T>): Promise<ObservedRun<T>> {
  const observations: ControlObservation[] = [];
  try {
    const value = await observationScope.run(observations, work);
    return { ok: true, value, controls: controlsOf(id, [...observations]) };
  } catch (error) {
    return { ok: false, error, controls: controlsOf(id, [...observations]) };
  }
}

/** One row of the normative fixture table. */
export interface Fixture {
  readonly id: string;
  readonly subject: SubjectId;
  readonly title: string;
  /**
   * Run ONLY the self-test: gather the good and bad references and prove the
   * guarantee accepts every good and rejects every bad. Throws on failure.
   */
  selfTest(): Promise<SelfTestReport>;
  /**
   * Run the full check: the self-test FIRST, then the row's full expected value
   * and side-effect assertions. Throws on any failure.
   */
  check(): Promise<void>;
}

type OneOrMany<E> = E | readonly E[];

/** The declarative specification of a fixture row. */
export interface FixtureSpec<E> {
  readonly id: string;
  readonly subject: SubjectId;
  readonly title: string;
  /** The guarantee predicate THIS row establishes (the self-test criterion). */
  readonly guarantee: (evidence: E) => boolean;
  /** The known-good reference(s): the scenario the row asserts. */
  readonly good: () => Promise<OneOrMany<E>> | OneOrMany<E>;
  /** The known-bad reference(s): a control that violates THIS row's guarantee. */
  readonly bad: () => Promise<OneOrMany<E>> | OneOrMany<E>;
  /** The full expected value / side-effect assertions over the good reference(s). */
  readonly expected?: (goods: readonly E[]) => void | Promise<void>;
}

function asArray<E>(value: OneOrMany<E>): readonly E[] {
  return Array.isArray(value) ? (value as readonly E[]) : [value as E];
}

/** One side of the self-test: its gathered references, or the error gathering them raised. */
type Gathered<E> = { readonly refs: readonly E[] } | { readonly error: unknown };

async function gatherSide<E>(source: () => Promise<OneOrMany<E>> | OneOrMany<E>): Promise<Gathered<E>> {
  try {
    return { refs: asArray(await source()) };
  } catch (error) {
    return { error };
  }
}

/** The first failing reference of one control (a guarantee that throws decides nothing). */
type Verdict = { readonly held: true } | { readonly held: false; readonly fault: () => never };

/** Build a `Fixture` from a declarative specification. */
export function defineFixture<E>(spec: FixtureSpec<E>): Fixture {
  /**
   * Decide ONE control over its own references: `accept` is the verdict every
   * reference must receive (true for the good side, false for the bad side). The
   * control holds only with at least one reference and every verdict as required.
   */
  function control(side: Gathered<E>, accept: boolean, label: "good" | "bad"): Verdict {
    if ("error" in side) return { held: false, fault: () => { throw side.error; } };
    if (side.refs.length === 0) return { held: false, fault: () => fail(`${spec.id}: the self-test has no ${label} reference`) };
    for (let i = 0; i < side.refs.length; i++) {
      let accepted: boolean;
      try {
        accepted = spec.guarantee(side.refs[i]!);
      } catch (error) {
        return { held: false, fault: () => { throw error; } };
      }
      if (accepted !== accept) {
        const message = accept ? `rejected a good reference (#${i})` : `accepted a bad reference (#${i})`;
        return { held: false, fault: () => fail(`${spec.id}: the self-test ${message}`) };
      }
    }
    return { held: true };
  }

  /**
   * Gather both sides, decide both controls SEPARATELY, record them for the runner,
   * and only then throw the first failure (the good side first, as before).
   */
  async function runSelfTest(): Promise<{ goods: readonly E[]; report: SelfTestReport }> {
    const good = await gatherSide(spec.good);
    const bad = await gatherSide(spec.bad);
    const goodVerdict = control(good, true, "good");
    const badVerdict = control(bad, false, "bad");
    const controls = { acceptedGood: goodVerdict.held, rejectedBad: badVerdict.held };
    recordControls({ id: spec.id, ...controls });
    if (!goodVerdict.held) goodVerdict.fault();
    if (!badVerdict.held) badVerdict.fault();
    const goods = "refs" in good ? good.refs : [];
    const badCount = "refs" in bad ? bad.refs.length : 0;
    return { goods, report: { id: spec.id, goodCount: goods.length, badCount, ...controls } };
  }

  return {
    id: spec.id,
    subject: spec.subject,
    title: spec.title,
    async selfTest(): Promise<SelfTestReport> {
      return (await runSelfTest()).report;
    },
    async check(): Promise<void> {
      const { goods } = await runSelfTest(); // the self-test runs FIRST (spec section 5)
      if (spec.expected) await spec.expected(goods);
    },
  };
}
