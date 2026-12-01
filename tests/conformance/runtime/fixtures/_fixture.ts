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

/** The outcome of running a fixture's self-test (the good/bad reference counts). */
export interface SelfTestReport {
  readonly id: string;
  readonly goodCount: number;
  readonly badCount: number;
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

/** Build a `Fixture` from a declarative specification. */
export function defineFixture<E>(spec: FixtureSpec<E>): Fixture {
  async function gather(): Promise<{ goods: readonly E[]; bads: readonly E[] }> {
    const goods = asArray(await spec.good());
    const bads = asArray(await spec.bad());
    return { goods, bads };
  }

  function selfTest(goods: readonly E[], bads: readonly E[]): void {
    if (goods.length === 0) fail(`${spec.id}: the self-test has no good reference`);
    if (bads.length === 0) fail(`${spec.id}: the self-test has no bad reference`);
    goods.forEach((good, i) => {
      if (!spec.guarantee(good)) fail(`${spec.id}: the self-test rejected a good reference (#${i})`);
    });
    bads.forEach((bad, i) => {
      if (spec.guarantee(bad)) fail(`${spec.id}: the self-test accepted a bad reference (#${i})`);
    });
  }

  return {
    id: spec.id,
    subject: spec.subject,
    title: spec.title,
    async selfTest(): Promise<SelfTestReport> {
      const { goods, bads } = await gather();
      selfTest(goods, bads);
      return { id: spec.id, goodCount: goods.length, badCount: bads.length };
    },
    async check(): Promise<void> {
      const { goods, bads } = await gather();
      selfTest(goods, bads); // the self-test runs FIRST (spec section 5)
      if (spec.expected) await spec.expected(goods);
    },
  };
}
