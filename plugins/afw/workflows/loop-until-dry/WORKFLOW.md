# Loop until dry

One worker finds-and-fixes in bounded rounds until there is nothing left to do. The
loop is bounded three ways so it always terminates: the worker reporting `dry`, a
round cap, and the remaining budget. It never loops forever and never runs a round it
cannot pay for.

## Inputs (`args`)

- `task` (string): the work to sweep.
- `roles.worker` (capability/tier label): the finding-and-fixing role.
- `maxRounds` (positive integer, optional): the round cap. Defaults to 8.
- `roundCap` (positive integer, optional): the per-round output-token cap. Defaults
  to 1. A round is started only when the remaining balance can cover this **whole**
  cap, and the cap travels on the wire (`agent(..., { budget: roundCap })`) so the
  runtime enforces it per round.

## Roles it fans out

- **Sweep** — one call to the worker per round, in sequence; each round sees the
  effect of the previous one.

## Verification

Before each round the workflow reads `budget.remaining()`; if a bounded balance
cannot cover a **full** round cap it stops with `terminated: "budget"` before
dispatching (so a round that needs N tokens never starts with fewer than N left).
Otherwise it dispatches a round — carrying the per-round cap on the wire — and records
`{ round, status, remaining }`. It stops with `terminated: "dry"` when the worker
reports `status: "dry"`, or `terminated: "max-rounds"` when the cap is reached. A
worker failure is treated as `dirty`, so the loop keeps trying within its bounds
rather than declaring success.

## Output contract

```json
{
  "pattern": "loop-until-dry",
  "task": "string",
  "rounds": 0,
  "terminated": "dry|max-rounds|budget",
  "history": [{ "round": 1, "status": "dirty|dry", "remaining": 0 }]
}
```

`rounds` is the number of rounds actually dispatched; `history` has one entry per
dispatched round, in order.
