# Advisor-executor

An advisor proposes a plan under a **read-only** grant and never executes; a separate
executor carries the plan out. The party that decides what to do is kept apart from
the party that can change the workspace. The executor's reported outcome is a claim —
a committed effect is accepted only by the runtime's trusted supervisor-run checker
over the committed result (spec section 7.4).

## Inputs (`args`)

- `task` (string): the work to plan and perform.
- `roles.advisor` (capability/tier label): the planning role (read-only).
- `roles.executor` (capability/tier label): the acting role.

## Roles it fans out

1. **Advise** — one call to the advisor, narrowed to a read-only grant
   (`{ level: "read-only", network: "off" }`), for a step-by-step plan. The advisor
   cannot change anything.
2. **Execute** — one call to the executor to carry out exactly that plan.

## Verification

`status` is the executor's normalized verdict and `executed` is `true` only when it
is `accept`. The executor's `result` is recorded as a claim, not as evidence of a
successful effect. To accept a committed change, bind the execute step to a playbook
whose evidence level is `verified`, so the supervisor runs the pinned checker over the
committed diff rather than trusting the executor's word.

## Output contract

```json
{
  "pattern": "advisor-executor",
  "task": "string",
  "plan": ["string"],
  "executed": false,
  "status": "accept|revise|reject|escalate|abstain",
  "result": null,
  "note": "advisor read-only; executor effect accepted only via the trusted supervisor-run checker"
}
```

A worker failure (`null`) normalizes to an `escalate` status, so a failed execution
is never reported as `executed`.
