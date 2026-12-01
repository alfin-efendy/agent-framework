// Advisor-executor (spec section 11).
//
// An advisor proposes a plan under a READ-ONLY grant and never executes; a separate
// executor carries the plan out. Keeping advice and effect apart means the party
// that decides what to do is not the party that can change the workspace. The
// advisor's narrowing is a real grant the receiver enforces (its effective grant is
// the ceiling intersected with the read-only narrowing, so it cannot write); the
// executor keeps write authority.
//
// The executor's reported verdict is a CLAIM. A reported `accept` alone is never
// treated as a committed effect: when the run commits an effect (`args.effect: true`),
// `executed` is true only when the runtime's trusted supervisor-run checker returns a
// passing receipt bound to the EXACT committed result (spec 7.4) — bind it with a
// `verified`-evidence playbook (`args.checkerPlaybook`). An effect with no pinned
// checker is refused (fail closed). Roles are named by capability/tier through
// `args.roles`.
//
// Output contract (deterministic against the fake driver):
//   {
//     pattern: "advisor-executor",
//     task: string,
//     plan: string[],
//     status: <verdict>,       // the executor's normalized verdict (a claim)
//     checked: boolean,        // the trusted-checker gate (true when no effect)
//     executed: boolean,       // a VERIFIED effect: accept AND (effect ? checked : true)
//     result: unknown,         // the executor's reported result (a claim)
//     note: string
//   }

const meta = { phases: ['Advise', 'Execute', 'Verify'] };

const VERDICTS = ['accept', 'revise', 'reject', 'escalate', 'abstain'];

function normalizeVerdict(reply) {
  if (reply === null || typeof reply !== 'object') return 'escalate';
  const v = reply.verdict;
  return VERDICTS.indexOf(v) === -1 ? 'escalate' : v;
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((x) => typeof x === 'string') : [];
}

// A read-only grant literal: the advisor can inspect but cannot change anything.
// `permissions` can only narrow the receiver-derived ceiling (spec 4.3/7.6).
const READ_ONLY = { level: 'read-only', tools: { allow: [], deny: [] }, network: 'off' };

async function run(args) {
  const task = typeof args.task === 'string' ? args.task : '';
  const roles = (args && typeof args.roles === 'object' && args.roles !== null) ? args.roles : {};
  const advisor = typeof roles.advisor === 'string' ? roles.advisor : 'tier-deep';
  const executor = typeof roles.executor === 'string' ? roles.executor : 'tier-fast';
  const effect = args.effect === true;
  const checkerPlaybook = typeof args.checkerPlaybook === 'string' ? args.checkerPlaybook : '';

  const advice = await agent(
    'Advise a step-by-step plan for the task; do not execute anything: ' + task,
    { phase: 'Advise', profile: advisor, permissions: READ_ONLY,
      schema: { type: 'object', properties: { plan: { type: 'array', items: { type: 'string' } } }, required: ['plan'] } }
  );
  const plan = advice === null ? [] : stringList(advice.plan);

  const execution = await agent(
    'Execute exactly this plan and report the outcome: ' + JSON.stringify(plan),
    { phase: 'Execute', profile: executor,
      schema: { type: 'object', properties: { verdict: { type: 'string' }, result: { type: 'string' } }, required: ['verdict'] } }
  );
  const status = normalizeVerdict(execution);
  const result = (execution !== null && typeof execution === 'object') ? execution.result : null;
  const committed = (execution !== null && typeof execution === 'object' && typeof execution.result === 'string')
    ? execution.result : '';

  // A verdict alone is not a committed effect. For an effect run, acceptance rests on
  // the trusted supervisor-run checker's receipt, bound to the EXACT committed result.
  // No pinned checker for an effect => fail closed.
  let checked = true;
  if (effect) {
    if (checkerPlaybook === '') {
      checked = false;
    } else {
      const receipt = await agent(
        'Run the pinned checker over the executor\'s committed effect. Result: ' + committed,
        { phase: 'Verify', profile: executor, playbook: checkerPlaybook, commit: committed,
          schema: { type: 'object', properties: { outcome: { type: 'string' }, commit: { type: 'string' } }, required: ['outcome'] } }
      );
      checked = receipt !== null && typeof receipt === 'object'
        && receipt.outcome === 'pass' && receipt.commit === committed;
    }
  }

  const executed = status === 'accept' && checked;

  return {
    pattern: 'advisor-executor',
    task: task,
    plan: plan,
    status: status,
    checked: checked,
    executed: executed,
    result: result === undefined ? null : result,
    note: 'advisor read-only; executor effect accepted only via the trusted supervisor-run checker'
  };
}
