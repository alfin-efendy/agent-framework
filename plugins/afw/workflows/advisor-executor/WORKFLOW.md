# Advisor-executor

An advisor proposes a plan under a **read-only** grant and never executes; a separate
executor carries the plan out. The party that decides what to do is kept apart from
the party that can change the workspace. The advisor's narrowing is a real grant the
receiver enforces — its effective grant is the ceiling intersected with the read-only
narrowing, so it cannot write, while the executor keeps write authority. The executor's
reported verdict is a **claim**: a committed effect is accepted only by the runtime's
trusted supervisor-run checker over the committed result (spec section 7.4).

## Inputs (`args`)

- `task` (string): the work to plan and perform.
- `roles.advisor` (capability/tier label): the planning role (read-only).
- `roles.executor` (capability/tier label): the acting role.
- `effect` (boolean, optional): whether the run commits an effect that must be
  checker-verified. Defaults to false.
- `checkerPlaybook` (string, optional): the `verified`-evidence playbook whose pinned
  checker the supervisor runs over the executor's committed result. Required when
  `effect` is true (an effect with no pinned checker is refused, fail closed).

## Roles it fans out

1. **Advise** — one call to the advisor, narrowed to a read-only grant
   (`{ level: "read-only", network: "off" }`), for a step-by-step plan. The advisor
   cannot change anything; a write attempt is refused by the enforcing boundary.
2. **Execute** — one call to the executor to carry out exactly that plan.
3. **Verify** — (only when `effect` is true) a `checkerPlaybook`-bound step whose receipt
   is the supervisor's pinned-checker result, bound to the executor's committed result.

## Verification

`status` is the executor's normalized verdict (a claim). A reported `accept` alone is
**never** a committed effect: `checked` is the trusted-checker gate (true by construction
when there is no effect), and `executed` is true only when `status` is `accept` **and**
`checked` holds. For an effect run, `checked` is true only when the pinned-checker receipt
returns `outcome: "pass"` bound to the exact committed result; a failing checker, a receipt
bound to a different commit, or an effect with no pinned checker sets `checked` false and
blocks execution regardless of the verdict.

## Output contract

```json
{
  "pattern": "advisor-executor",
  "task": "string",
  "plan": ["string"],
  "status": "accept|revise|reject|escalate|abstain",
  "checked": true,
  "executed": false,
  "result": null,
  "note": "advisor read-only; executor effect accepted only via the trusted supervisor-run checker"
}
```

A worker failure (`null`) normalizes to an `escalate` status, so a failed execution is
never reported as `executed`.
