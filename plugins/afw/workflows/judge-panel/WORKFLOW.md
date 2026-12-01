# Judge panel

A panel of judges votes on one candidate in parallel. The decision is the panel's
**quorum**, not any single judge: the candidate is accepted only when the number of
`accept` ballots reaches the quorum. Otherwise the decision is the most common
non-accept verdict, and a tie or an all-zero panel escalates.

## Inputs (`args`)

- `task` (string): the candidate to judge.
- `judges` (array of capability/tier labels): one judge per label. Defaults to three
  judges when omitted.
- `quorum` (positive integer, optional): the number of `accept` ballots required.
  Defaults to a simple majority, `floor(n / 2) + 1`.

## Roles it fans out

- **Judge** — one call per judge, run with `parallel()`; each returns a verdict.

## Verification

Ballots are tallied across the closed vocabulary. `decision` is:

- `accept` when `tally.accept >= quorum`;
- otherwise the single most common non-accept verdict;
- `escalate` on a tie between non-accept verdicts or when no ballot was cast.

The decision is a function of the whole panel, never a single judge's claim.

## Output contract

```json
{
  "pattern": "judge-panel",
  "task": "string",
  "ballots": [{ "judge": "string", "verdict": "accept|revise|reject|escalate|abstain" }],
  "tally": { "accept": 0, "revise": 0, "reject": 0, "escalate": 0, "abstain": 0 },
  "quorum": 2,
  "decision": "accept|revise|reject|escalate|abstain"
}
```

`ballots` is in the same order as `judges`. A worker failure (`null`) is normalized
to `escalate`.
