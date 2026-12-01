// Perspective-diverse verify (spec section 11).
//
// Several reviewers examine the same work through distinct lenses in parallel
// (for example a correctness lens, a security lens and a performance lens). Each
// lens returns a verdict from the closed vocabulary. The work is accepted only
// when EVERY lens accepts; any other lens verdict is recorded as dissent. The
// lenses are named by capability/tier through `args.perspectives`.
//
// Output contract (deterministic against the fake driver):
//   {
//     pattern: "perspective-diverse-verify",
//     task: string,
//     reviews: [{ perspective: string, verdict: <verdict> }],  // input order
//     accepted: boolean,       // true iff there is >=1 lens and every lens accepts
//     dissent: string[],       // the lenses that did not accept
//     escalated: boolean       // true when no usable reviewer remained (never accepts)
//   }
//
// Accepting work with NO independent review is a defect: when the caller supplies a
// perspectives list that yields no usable lens, the workflow escalates (accepted
// false) and dispatches nothing, rather than silently passing.

const meta = { phases: ['Review'] };

const VERDICTS = ['accept', 'revise', 'reject', 'escalate', 'abstain'];

function normalizeVerdict(reply) {
  if (reply === null || typeof reply !== 'object') return 'escalate';
  const v = reply.verdict;
  return VERDICTS.indexOf(v) === -1 ? 'escalate' : v;
}

async function run(args) {
  const task = typeof args.task === 'string' ? args.task : '';
  // An absent list falls back to the default lenses; an explicit list is taken as
  // given (and filtered to usable, non-empty labels) — it is NOT replaced by the
  // defaults, so an explicitly bad list cannot silently borrow real reviewers.
  const perspectives = args.perspectives === undefined
    ? ['correctness', 'security', 'performance']
    : (Array.isArray(args.perspectives)
        ? args.perspectives.filter((p) => typeof p === 'string' && p.length > 0)
        : []);

  // No usable reviewer => escalate; accept nothing and dispatch nothing.
  if (perspectives.length === 0) {
    return {
      pattern: 'perspective-diverse-verify', task: task,
      reviews: [], accepted: false, dissent: [], escalated: true
    };
  }

  // One reviewer per lens, in parallel; the barrier fills slots in input order
  // and never rejects, so a failing lens becomes an `escalate` rather than
  // sinking the whole review. Each thunk returns its own labelled review so no
  // indexed join of replies and lenses is needed.
  const reviews = await parallel(
    perspectives.map((lens) => async () => {
      const reply = await agent(
        'Review the work through the ' + lens + ' lens and return a verdict: ' + task,
        {
          phase: 'Review',
          profile: lens,
          schema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] }
        }
      );
      return { perspective: lens, verdict: normalizeVerdict(reply) };
    }),
    { phase: 'Review' }
  );

  const dissent = reviews.filter((r) => r.verdict !== 'accept').map((r) => r.perspective);
  const accepted = dissent.length === 0;

  return {
    pattern: 'perspective-diverse-verify',
    task: task,
    reviews: reviews,
    accepted: accepted,
    dissent: dissent,
    escalated: false
  };
}
