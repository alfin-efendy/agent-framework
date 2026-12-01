// Adversarial verify (spec section 11).
//
// A producer makes a candidate and may state its own verdict; an independent
// adversary is then handed THE CANDIDATE (not the task alone) and tries to break
// it. Acceptance never rests on the producer's own claim.
//
//   - When no committed effect is involved, acceptance rests on the adversary's
//     independent verdict (the producer's claim is recorded, never used).
//   - When the run commits an EFFECT (`args.effect: true`), acceptance ALSO rests
//     on a trusted, supervisor-run pinned checker over the committed result (spec
//     7.4). That check is a `verified`-playbook step (`args.checkerPlaybook`): its
//     outcome is the supervisor's, not a worker's. A failing check blocks
//     acceptance even when every verdict says "accept"; an effect with no pinned
//     checker is refused (fail closed).
//
// Roles are named by capability/tier through `args.roles`.
//
// Output contract (deterministic against the fake driver):
//   {
//     pattern: "adversarial-verify",
//     task: string,
//     producerClaim: <verdict>,     // the producer's self-report (never used to accept)
//     adversaryVerdict: <verdict>,  // the independent adversary's verdict
//     defects: string[],
//     checked: boolean,             // the trusted-checker gate (true when no effect)
//     accepted: boolean,
//     basis: "no-candidate" | "independent-adversary" | "independent-adversary-and-supervisor-checker"
//   }

const meta = { phases: ['Produce', 'Attack', 'Verify'] };

const VERDICTS = ['accept', 'revise', 'reject', 'escalate', 'abstain'];

function normalizeVerdict(reply) {
  if (reply === null || typeof reply !== 'object') return 'escalate';
  const v = reply.verdict;
  return VERDICTS.indexOf(v) === -1 ? 'escalate' : v;
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((x) => typeof x === 'string') : [];
}

// The candidate the adversary and the checker must see: its artifact if present,
// otherwise the whole candidate serialized.
function candidateWork(candidate) {
  if (candidate !== null && typeof candidate === 'object' && typeof candidate.artifact === 'string') {
    return candidate.artifact;
  }
  return JSON.stringify(candidate);
}

async function run(args) {
  const task = typeof args.task === 'string' ? args.task : '';
  const roles = (args && typeof args.roles === 'object' && args.roles !== null) ? args.roles : {};
  const producer = typeof roles.producer === 'string' ? roles.producer : 'tier-deep';
  const adversary = typeof roles.adversary === 'string' ? roles.adversary : 'tier-deep';
  const effect = args.effect === true;
  const checkerPlaybook = typeof args.checkerPlaybook === 'string' ? args.checkerPlaybook : '';

  const candidate = await agent(
    'Produce a candidate for the task and report your own verdict: ' + task,
    {
      phase: 'Produce',
      profile: producer,
      schema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] }
    }
  );
  // A producer failure leaves nothing to verify: there is no candidate for the
  // adversary to see and no effect to check, so the run escalates with no acceptance.
  if (candidate === null) {
    return {
      pattern: 'adversarial-verify', task: task,
      producerClaim: 'escalate', adversaryVerdict: 'abstain', defects: [],
      checked: false, accepted: false, basis: 'no-candidate'
    };
  }
  const producerClaim = normalizeVerdict(candidate);
  const work = candidateWork(candidate);

  // The adversary is handed the CANDIDATE, not the task alone.
  const attack = await agent(
    'Adversarially attack this exact candidate; list defects and give an independent verdict. Candidate: ' + work,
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

  // For a committed effect, acceptance ALSO requires the trusted supervisor-run
  // checker (a `verified` playbook). Its `outcome` is the supervisor's, not the
  // worker's claim. No pinned checker for an effect => fail closed.
  let checked = true;
  if (effect) {
    if (checkerPlaybook === '') {
      checked = false;
    } else {
      const receipt = await agent(
        'Run the pinned checker over the committed effect. Candidate: ' + work,
        {
          phase: 'Verify', profile: producer, playbook: checkerPlaybook,
          schema: { type: 'object', properties: { outcome: { type: 'string' } }, required: ['outcome'] }
        }
      );
      checked = receipt !== null && typeof receipt === 'object' && receipt.outcome === 'pass';
    }
  }

  const accepted = adversaryVerdict === 'accept' && checked;
  const basis = effect ? 'independent-adversary-and-supervisor-checker' : 'independent-adversary';

  return {
    pattern: 'adversarial-verify',
    task: task,
    producerClaim: producerClaim,
    adversaryVerdict: adversaryVerdict,
    defects: defects,
    checked: checked,
    accepted: accepted,
    basis: basis
  };
}
