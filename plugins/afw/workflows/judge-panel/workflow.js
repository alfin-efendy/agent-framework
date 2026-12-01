// Judge panel (spec section 11).
//
// A panel of judges independently votes on one candidate. The panel decision is
// the quorum of the ballots, not any single judge's opinion: the candidate is
// accepted only when the number of `accept` ballots reaches the quorum. When it
// does not, the decision is the most common non-accept verdict; a tie or an empty
// panel escalates. Judges are named by capability/tier through `args.judges`.
//
// Output contract (deterministic against the fake driver):
//   {
//     pattern: "judge-panel",
//     task: string,
//     ballots: [{ judge: string, verdict: <verdict> }],   // input order
//     tally: { accept, revise, reject, escalate, abstain },
//     quorum: number,
//     decision: <verdict>
//   }

const meta = { phases: ['Judge'] };

const VERDICTS = ['accept', 'revise', 'reject', 'escalate', 'abstain'];

function normalizeVerdict(reply) {
  if (reply === null || typeof reply !== 'object') return 'escalate';
  const v = reply.verdict;
  return VERDICTS.indexOf(v) === -1 ? 'escalate' : v;
}

async function run(args) {
  const task = typeof args.task === 'string' ? args.task : '';
  const judges = Array.isArray(args.judges) && args.judges.length > 0
    ? args.judges.filter((j) => typeof j === 'string')
    : ['judge-a', 'judge-b', 'judge-c'];

  // A majority quorum by default, overridable by an explicit integer in args.
  const quorum = Number.isInteger(args.quorum) && args.quorum > 0
    ? args.quorum
    : Math.floor(judges.length / 2) + 1;

  const ballots = await parallel(
    judges.map((judge) => async () => {
      const reply = await agent(
        'Judge the candidate and return a verdict: ' + task,
        {
          phase: 'Judge',
          profile: judge,
          schema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] }
        }
      );
      return { judge: judge, verdict: normalizeVerdict(reply) };
    }),
    { phase: 'Judge' }
  );

  // Count each verdict with a filter (no computed member access).
  const count = (verdict) => ballots.filter((b) => b.verdict === verdict).length;
  const tally = {
    accept: count('accept'),
    revise: count('revise'),
    reject: count('reject'),
    escalate: count('escalate'),
    abstain: count('abstain')
  };

  let decision;
  if (tally.accept >= quorum) {
    decision = 'accept';
  } else {
    // The most common non-accept verdict wins; a tie or an all-zero panel escalates.
    const nonAccept = [
      { verdict: 'reject', count: tally.reject },
      { verdict: 'revise', count: tally.revise },
      { verdict: 'abstain', count: tally.abstain },
      { verdict: 'escalate', count: tally.escalate }
    ];
    let best = 'escalate';
    let bestCount = -1;
    let tied = false;
    for (const entry of nonAccept) {
      if (entry.count > bestCount) { best = entry.verdict; bestCount = entry.count; tied = false; }
      else if (entry.count === bestCount && entry.count > 0) { tied = true; }
    }
    decision = (bestCount <= 0 || tied) ? 'escalate' : best;
  }

  return {
    pattern: 'judge-panel',
    task: task,
    ballots: ballots,
    tally: tally,
    quorum: quorum,
    decision: decision
  };
}
