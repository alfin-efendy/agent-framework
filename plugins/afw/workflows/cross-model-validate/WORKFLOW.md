# Cross-model validate

A producer makes a result and a reviewer of a **different model family** validates
it. The cross-family requirement is enforced by two independent gates.

## Inputs (`args`)

- `task` (string): the work to produce and validate.
- `producer` `{ label }`: the producing role's capability/tier label.
- `reviewer` `{ label }`: the reviewing role's capability/tier label.
- `registry` (array of `{ label, family }`): the **trusted** resolution of labels to
  model families. Families are resolved from this registry, never from a family a
  role asserts about itself. Labels and tiers are named; no concrete model version
  appears.

## Roles it fans out

1. **Produce** — one call to the producer (only when the two families resolve apart).
2. **Validate** — one call to the reviewer with the producer's checked evidence.

## Verification — two gates

1. **Trusted resolution (pre-dispatch).** Each role's label is resolved to a family
   through the registry. If a label does not resolve, or both roles resolve to the
   **same** family (even with different labels), the workflow returns `refused: true`
   with a `reason` and issues **zero** agent calls.
2. **Observed identity (post-dispatch).** The runtime/driver reports, on each
   settlement, the family that actually answered (the trusted transport — not the
   worker's own words). The workflow requires each observed family to match its
   resolved family and the two observed families to differ; otherwise `accepted` is
   false with a `reason` (`producer-identity-mismatch`, `reviewer-identity-mismatch`
   or `observed-same-family`).

The reviewer is handed **only** the producer's checked, credential-free evidence
projection: the producer's result returns through the redaction boundary (spec 13.1)
before it is delivered to the reviewer.

### What is deferred, and its prerequisite

Offline (Tier 1) this proves the resolution, the same-/missing-family refusal (zero
dispatch), the observed-identity checks, and the credential-free projection. The
**live** run with ACTUAL distinct real model families — the real observed-identity
check and its same-family negative control that must be rejected — runs in **GATE-3
(wave 6)**. Prerequisite: a provisioned runner with two authenticated real model
families (bring-your-own credentials). It is required there and is not faked here.

## Output contract

```json
{
  "pattern": "cross-model-validate",
  "task": "string",
  "producerLabel": "string",
  "reviewerLabel": "string",
  "producerFamily": "string",
  "reviewerFamily": "string",
  "refused": false,
  "reason": "missing-model-family | same-model-family | producer-identity-mismatch | reviewer-identity-mismatch | observed-same-family",
  "observedProducerFamily": "string",
  "observedReviewerFamily": "string",
  "verdict": "accept|revise|reject|escalate|abstain",
  "accepted": false
}
```

`refused` is true only for a pre-dispatch refusal. `reason` is present only when the
result is not accepted; `observed*Family` and `verdict` are present once their
dispatch has happened.
