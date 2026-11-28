# Governance

How changes are gated, scored and controlled. These rules make the quality bar
fail closed: nothing passes by being skipped, crashing or going unmeasured.

## One aggregated CI gate

- There is **one aggregate gate** job and it is the only required check. A change
  classifier decides which packs and packages changed, but there are **no
  workflow-level path filters**, so a required workflow that is skipped leaves the
  check **pending**, never green. The aggregate collects a result for **every
  mandatory suite** and fails if any is **missing, skipped or `unsupported`** —
  missing mandatory coverage is a failure, never a silent pass.

## Risk tiers that fail closed

- Checks are organized into risk tiers. A higher-risk change must clear its tier's
  checks before it can merge. When a required check cannot run, the tier **fails
  closed**: the change does not merge on the absence of a verdict.

## Scoring: infrastructure, refusals and safety blocks are not failures — and not passes

- **Infrastructure failures, refusals and safety blocks are scored separately** from
  task failures and are **never counted as passes**. A harness or driver that is
  absent yields `unsupported` (recorded with a reason), never a pass.
- **A crashed cell counts as failed.** A cell (a single matrix point, fixture or
  check) that crashes is scored as a failure, not skipped and not excused.
- A worker that returns `null` still contributes a recorded outcome, so coverage
  survives aggregation.
- Evidence levels are recorded and kept distinct: `local-verified` (the designated
  Windows runner) versus `remote-verified` (hosted CI) are never conflated.

## The "no uplift" rule

- An addition that does **not beat the baseline** is rejected. A new instruction,
  playbook, grader or optimization that fails to measurably improve on the current
  baseline is not merged, so the surface never grows without a demonstrated gain.

## External integrations pinned and re-reviewed

- Every external integration is **pinned by ref and digest** and **re-reviewed
  periodically**. A pinned snapshot carries its source and a SHA-256 over
  line-ending-normalized content. All version numbers, model ids and dependency
  versions live in `scripts/pins.json`, chosen past a short post-release cool-down
  and pinned on the first green gate.

## Three-arm change control for instruction changes

- Any change to an instruction surface runs under **three-arm change control**:
  **baseline**, **main** and **candidate** arms are compared, and the candidate
  must beat the baseline (the "no uplift" rule) before it replaces main. When a
  tool contract changes, every instruction surface mentioning it changes in the
  same commit (the instruction-contract lint), and generated modules are committed
  and checked by diff.

## Self-tested graders and checkers

- **Every grader and checker is self-tested** with a **known-good and a known-bad**
  reference and a `--self-test` mode that must pass **before** the checker is
  trusted anywhere. A host that cannot run a checker reports `unverified`, never
  success. The same rule covers the static checks and the runtime fixtures.

## The independent cross-model sign-off

- Phase closure requires an **independent cross-model verification record** bound to
  the exact revision and evidence digest that passed the gates, carried in
  `gate-report.json`. An independent reviewer of a **different model family** records
  its verdict, its observed identity and the producer identity. The gate runner
  **rejects** a review that is absent, of the same model family as the producer,
  stale (bound to a different revision or digest) or failed. The sign-off
  **enumerates both** the delivered and the deferred emitters and validators, so
  closure drops nothing silently.
