// Adversarial verify (spec section 11).
//
// A producer makes a candidate for the task and may state its own verdict. An
// independent adversary then tries to break the candidate and returns its own
// verdict and the defects it found. Acceptance rests on the adversary's
// independent verdict (and, for a committed effect, on the runtime's trusted
// pinned checker over the committed result) and NEVER on the producer's own
// claim. Roles are named by capability/tier through `args.roles`.
//
// Output contract (deterministic against the fake driver):
//   {
//     pattern: "adversarial-verify",
//     task: string,
//     producerClaim: <verdict>,     // the producer's self-report (not trusted)
//     adversaryVerdict: <verdict>,  // the independent adversary's verdict
//     defects: string[],
//     accepted: boolean,            // true iff adversaryVerdict === "accept"
//     basis: "independent-adversary-and-trusted-checker"
//   }

const meta = { phases: ['Produce', 'Attack'] };

const VERDICTS = ['accept', 'revise', 'reject', 'escalate', 'abstain'];

// A worker reply is a claim, not a fact: fold anything outside the closed
// vocabulary (including a `null` worker failure) to `escalate`, which fails
// toward human review rather than silently passing.
function normalizeVerdict(reply) {
  if (reply === null || typeof reply !== 'object') return 'escalate';
  const v = reply.verdict;
  return VERDICTS.indexOf(v) === -1 ? 'escalate' : v;
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((x) => typeof x === 'string') : [];
}

async function run(args) {
  const task = typeof args.task === 'string' ? args.task : '';
  const roles = (args && typeof args.roles === 'object' && args.roles !== null) ? args.roles : {};
  const producer = typeof roles.producer === 'string' ? roles.producer : 'tier-deep';
  const adversary = typeof roles.adversary === 'string' ? roles.adversary : 'tier-deep';

  const candidate = await agent(
    'Produce a candidate for the task and report your own verdict: ' + task,
    {
      phase: 'Produce',
      profile: producer,
      schema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] }
    }
  );
  const producerClaim = normalizeVerdict(candidate);

  const attack = await agent(
    'Adversarially attack the candidate; list defects and give an independent verdict: ' + task,
    {
      phase: 'Attack',
      profile: adversary,
      schema: {
        type: 'object',
        properties: { verdict: { type: 'string' }, defects: { type: 'array', items: { type: 'string' } } },
        required: ['verdict']
      }
    }
  );
  const adversaryVerdict = normalizeVerdict(attack);
  const defects = attack === null ? [] : stringList(attack.defects);

  // Acceptance derives ONLY from the independent adversary verdict, never from
  // the producer's self-claim. A committed effect additionally requires the
  // runtime's trusted supervisor-run checker (bind a `verified` playbook).
  const accepted = adversaryVerdict === 'accept';

  return {
    pattern: 'adversarial-verify',
    task: task,
    producerClaim: producerClaim,
    adversaryVerdict: adversaryVerdict,
    defects: defects,
    accepted: accepted,
    basis: 'independent-adversary-and-trusted-checker'
  };
}
