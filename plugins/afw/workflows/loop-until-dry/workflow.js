// Loop until dry (spec section 11).
//
// A single worker finds-and-fixes in bounded rounds until it reports nothing left
// to do ("dry"), the round cap is reached, or the remaining budget would not cover
// another round. Each round is one `agent()` call; the loop is bounded three ways
// so it always terminates deterministically. The worker is named by capability/
// tier through `args.roles.worker`.
//
// Output contract (deterministic against the fake driver):
//   {
//     pattern: "loop-until-dry",
//     task: string,
//     rounds: number,                         // rounds actually dispatched
//     terminated: "dry" | "max-rounds" | "budget",
//     history: [{ round: number, status: "dirty" | "dry", remaining: number }]
//   }

const meta = { phases: ['Sweep'] };

async function run(args) {
  const task = typeof args.task === 'string' ? args.task : '';
  const roles = (args && typeof args.roles === 'object' && args.roles !== null) ? args.roles : {};
  const worker = typeof roles.worker === 'string' ? roles.worker : 'tier-fast';
  const maxRounds = Number.isInteger(args.maxRounds) && args.maxRounds > 0 ? args.maxRounds : 8;
  // Each round is bounded by an enforceable PER-ROUND output-token cap; a round is
  // only started when the remaining balance can cover that whole cap (not merely a
  // positive balance), and the cap travels on the wire so the runtime enforces it.
  const roundCap = Number.isInteger(args.roundCap) && args.roundCap > 0 ? args.roundCap : 1;

  const history = [];
  let terminated = 'max-rounds';
  let round = 0;

  while (round < maxRounds) {
    // Stop before dispatching if the remaining balance cannot cover a FULL round's
    // cap. An unbounded ledger reports Infinity, so this never fires in standalone.
    const remaining = budget.remaining();
    if (remaining !== Infinity && remaining < roundCap) { terminated = 'budget'; break; }

    round = round + 1;
    const reply = await agent(
      'Find and fix the remaining issues (round ' + round + '): ' + task,
      {
        phase: 'Sweep',
        profile: worker,
        budget: roundCap,
        schema: {
          type: 'object',
          properties: { status: { type: 'string' }, remaining: { type: 'integer' } },
          required: ['status']
        }
      }
    );

    const status = (reply !== null && typeof reply === 'object' && reply.status === 'dry') ? 'dry' : 'dirty';
    const left = (reply !== null && typeof reply === 'object' && Number.isInteger(reply.remaining)) ? reply.remaining : 0;
    history.push({ round: round, status: status, remaining: left });

    if (status === 'dry') { terminated = 'dry'; break; }
  }

  return {
    pattern: 'loop-until-dry',
    task: task,
    rounds: round,
    terminated: terminated,
    history: history
  };
}
