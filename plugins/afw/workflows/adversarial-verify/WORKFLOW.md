# Adversarial verify

A producer makes a candidate and may state its own verdict; an independent adversary
is then handed **the candidate** (not the task alone) and tries to break it.
**Acceptance never rests on the producer's own claim.**

- Without a committed effect, acceptance rests on the adversary's independent verdict.
- With a committed effect, acceptance **also** rests on a trusted, supervisor-run
  pinned checker over the committed result (spec §7.4) — a failing check blocks
  acceptance even when every verdict says `accept`.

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
   `outcome` is the supervisor's pinned-checker result, not a worker's claim.

## Verification

`accepted` is `true` only when the adversary's verdict is `accept` **and** the
trusted-checker gate passed (`checked`). For a non-effect run `checked` is true by
construction (there is no committed effect). For an effect run, `checked` is true only
when the pinned checker returns `outcome: "pass"`; a failing checker, or an effect
with no pinned checker, sets `checked` false and blocks acceptance regardless of the
verdicts. A producer failure returns `basis: "no-candidate"` and accepts nothing.

### What is deferred, and its prerequisite

The `Verify` step binds a playbook; the supervisor resolving an installed descriptor
and running its pinned checker over a real committed diff is exercised end-to-end on
real writers in **GATE-3 (wave 6)**. Offline the checker outcome is supplied by the
trusted host standing in for the supervisor, so the acceptance logic — a failing check
blocking two `accept` verdicts — is proven here.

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
