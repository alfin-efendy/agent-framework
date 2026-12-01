// Advisor-executor (spec section 11).
//
// An advisor proposes a plan under a READ-ONLY grant and never executes; a separate
// executor carries the plan out. Keeping advice and effect apart means the party
// that decides what to do is not the party that can change the workspace. The
// executor's reported outcome is a claim — any committed effect is accepted only by
// the runtime's trusted supervisor-run checker over the committed result (bind a
// `verified` playbook). Roles are named by capability/tier through `args.roles`.
//
// Output contract (deterministic against the fake driver):
//   {
//     pattern: "advisor-executor",
//     task: string,
//     plan: string[],
//     executed: boolean,       // true iff the executor reported "accept"
//     status: <verdict>,       // the executor's normalized outcome
//     result: unknown,         // the executor's reported result (a claim)
//     note: string
//   }

const meta = { phases: ['Advise', 'Execute'] };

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
  const executed = status === 'accept';

  return {
    pattern: 'advisor-executor',
    task: task,
    plan: plan,
    executed: executed,
    status: status,
    result: result === undefined ? null : result,
    note: 'advisor read-only; executor effect accepted only via the trusted supervisor-run checker'
  };
}
