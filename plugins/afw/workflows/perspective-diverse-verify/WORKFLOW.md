# Perspective-diverse verify

Several reviewers examine the same work through distinct lenses at once. The work is
accepted only when **every** lens accepts; the lenses that do not accept are
recorded as dissent. Diversity is across perspectives, not models: each lens is a
capability/tier chosen for its viewpoint.

## Inputs (`args`)

- `task` (string): the work to review.
- `perspectives` (array of capability/tier labels): one lens per reviewer. Defaults
  to `["correctness", "security", "performance"]` when omitted.

## Roles it fans out

- **Review** — one reviewer per lens, run with `parallel()`. The barrier fills slots
  in input order and never rejects, so a failed lens becomes an `escalate` instead of
  sinking the whole review.

## Verification

`accepted` is `true` only when the normalized verdict of every lens is `accept`.
`dissent` lists, in input order, the lenses whose verdict was anything else.

## Output contract

```json
{
  "pattern": "perspective-diverse-verify",
  "task": "string",
  "reviews": [{ "perspective": "string", "verdict": "accept|revise|reject|escalate|abstain" }],
  "accepted": false,
  "dissent": ["string"]
}
```

`reviews` is in the same order as `perspectives`. A worker failure returns `null`
and is normalized to an `escalate` verdict, which counts as dissent.
