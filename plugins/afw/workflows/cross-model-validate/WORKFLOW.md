# Cross-model validate

A producer makes a result and a reviewer of a **different model family** validates
it. The family requirement is binding and checked **before any dispatch**: if the
two roles resolve to the same family, or either family is unknown, the workflow
refuses and issues zero agent calls. The reviewer is handed the producer's result
through the ordinary delivery path, which passes the credential-redaction boundary
(spec 13.1), so it only ever sees the credential-free, checked projection.

## Inputs (`args`)

- `task` (string): the work to produce and validate.
- `producer` `{ family, profile }`: the producing role's model family and
  capability/tier label.
- `reviewer` `{ family, profile }`: the reviewing role's model family and label.

Families and tiers are named; no concrete model version appears.

## Roles it fans out

1. **Produce** — one call to the producer (only when families are distinct).
2. **Validate** — one call to the reviewer with the produced result.

## Verification

- **Family distinctness** is enforced in the script: same or missing family returns
  `refused: true` with a `reason` and zero dispatch.
- When families differ, the reviewer's normalized verdict drives `accepted`
  (`accept` => accepted).

### What is deferred, and its prerequisite

Offline (Tier 1) this script's output contract and the **same-family refusal** are
proven against the fake driver. The **live** check of the *actual observed* producer
and reviewer identities (spec 3.1) — and its same-family negative control, which must
be rejected — run in **GATE-3 (wave 6)**. Prerequisite: a provisioned runner with two
distinct real model families authenticated (bring-your-own credentials). This script
checks declared families; the runtime verifies observed families on that real path.
It is required there, and it is not faked here.

## Output contract

```json
{
  "pattern": "cross-model-validate",
  "task": "string",
  "producerFamily": "string",
  "reviewerFamily": "string",
  "refused": false,
  "reason": "same-model-family | missing-model-family",
  "verdict": "accept|revise|reject|escalate|abstain",
  "accepted": false
}
```

`reason` appears only when `refused` is `true`; `verdict` appears only when it is
`false`.
