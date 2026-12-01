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
//     accepted: boolean,       // true iff every lens returned "accept"
//     dissent: string[]        // the lenses that did not accept
//   }

const meta = { phases: ['Review'] };

const VERDICTS = ['accept', 'revise', 'reject', 'escalate', 'abstain'];

function normalizeVerdict(reply) {
  if (reply === null || typeof reply !== 'object') return 'escalate';
  const v = reply.verdict;
  return VERDICTS.indexOf(v) === -1 ? 'escalate' : v;
}

async function run(args) {
  const task = typeof args.task === 'string' ? args.task : '';
  const perspectives = Array.isArray(args.perspectives) && args.perspectives.length > 0
    ? args.perspectives.filter((p) => typeof p === 'string')
    : ['correctness', 'security', 'performance'];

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
    dissent: dissent
  };
}
