# Adversarial verify

A producer makes a candidate and may state its own verdict; an independent adversary
is then handed **the candidate** (not the task alone) and tries to break it.
**Acceptance never rests on the producer's own claim.**

- Without a committed effect, acceptance rests on the adversary's independent verdict.
- With a committed effect, acceptance **also** rests on a trusted, supervisor-run
  pinned checker over the committed result (spec §7.4). Its receipt is the supervisor's,
  not a worker's, and must be bound to the **exact** commit under review — acceptance
  requires `outcome: "pass"` **and** a receipt bound to that candidate. A failing check,
  a receipt bound to a different/stale commit, or an effect with no pinned checker all
  block acceptance even when every worker verdict says `accept`.

## Inputs (`args`)

- `task` (string): what to produce and attack.
- `roles.producer` / `roles.adversary` (capability/tier labels).
- `effect` (boolean, optional): whether the run commits an effect that must be
  checker-verified. Defaults to false.
- `checkerPlaybook` (string, optional): the `verified`-evidence playbook whose pinned
  checker the supervisor runs over the committed effect. Required when `effect` is
  true (an effect with no pinned checker is refused, fail closed).

## Roles it fans out

1. **Produce** — one call to the producer for a candidate and its self-verdict.
2. **Attack** — one call to the adversary, handed the candidate, for defects and an
   independent verdict.
3. **Verify** — (only when `effect` is true) a `checkerPlaybook`-bound step whose
   receipt is the supervisor's pinned-checker result, not a worker's claim. The step
   presents the candidate under review (`commit`), and the receipt carries the commit it
   was bound to.

## Verification

`accepted` is `true` only when the adversary's verdict is `accept` **and** the
trusted-checker gate passed (`checked`). For a non-effect run `checked` is true by
construction (there is no committed effect). For an effect run, `checked` is true only
when the pinned-checker receipt returns `outcome: "pass"` **and** is bound to the exact
candidate under review; a failing checker, a receipt bound to a different/stale commit,
or an effect with no pinned checker sets `checked` false and blocks acceptance
regardless of the verdicts. A producer failure returns `basis: "no-candidate"` and
accepts nothing.

### What is deferred, and its prerequisite

The `Verify` step binds a playbook; the supervisor resolving an installed descriptor
and running its pinned checker over a real committed diff is exercised end-to-end on
real writers in **GATE-3 (wave 6)**. Offline the checker receipt is supplied by the
trusted host standing in for the supervisor (the worker is never consulted for the
verified step), so the acceptance logic — a failing check, and a pass receipt bound to
the wrong commit, both blocking two `accept` verdicts — is proven here.

## Output contract

```json
{
  "pattern": "adversarial-verify",
  "task": "string",
  "producerClaim": "accept|revise|reject|escalate|abstain",
  "adversaryVerdict": "accept|revise|reject|escalate|abstain",
  "defects": ["string"],
  "checked": true,
  "accepted": false,
  "basis": "no-candidate | independent-adversary | independent-adversary-and-supervisor-checker"
}
```

Every verdict is from the closed decision vocabulary; an unknown or missing verdict
(or a worker failure, which returns `null`) is normalized to `escalate`.
