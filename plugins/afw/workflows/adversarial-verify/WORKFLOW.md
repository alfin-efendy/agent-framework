# Adversarial verify

A producer makes a candidate and may state its own verdict; an independent
adversary then tries to break it. **Acceptance never rests on the producer's own
claim** — it rests on the adversary's independent verdict and, for a committed
effect, on the runtime's trusted pinned checker over the committed result (spec
section 7.4).

## Inputs (`args`)

- `task` (string): what to produce and attack.
- `roles.producer` (capability/tier label): the producing role.
- `roles.adversary` (capability/tier label): the independent attacking role.

## Roles it fans out

1. **Produce** — one call to the producer for a candidate and its self-verdict.
2. **Attack** — one call to the adversary for defects and an independent verdict.

## Verification

The output `accepted` is `true` only when the adversary's normalized verdict is
`accept`. The producer's `producerClaim` is recorded for transparency but never
feeds the decision. When this pattern produces a committed change, bind the produce
step to a playbook whose evidence level is `verified`, so the supervisor runs the
pinned checker over the committed diff and the worker never certifies its own
effect.

## Output contract

```json
{
  "pattern": "adversarial-verify",
  "task": "string",
  "producerClaim": "accept|revise|reject|escalate|abstain",
  "adversaryVerdict": "accept|revise|reject|escalate|abstain",
  "defects": ["string"],
  "accepted": true,
  "basis": "independent-adversary-and-trusted-checker"
}
```

Every verdict is from the closed vocabulary; an unknown or missing verdict (or a
worker failure, which returns `null`) is normalized to `escalate`.
