# Phase 1 — exit-gate runbook

How the Phase-1 exit gate is run on the designated Windows runner, what each command
proves, where its evidence lands and what the operator must provision before a gate leg
can pass. The authoritative rules are the Phase-1 specification (sections 12, 14, 15 and
16) and the Waves 6–7 plan; this page is the operator's view of them. Nothing here
relaxes a rule: a leg passes on real evidence, or it is withheld (`unsupported`) on a
named provisioning item, or it fails.

## Commands

| Command | What it runs | Exit codes |
|---|---|---|
| `bun run gate:fixtures --evidence-out <file>` | GATE-1: the 49-row fixture table on this host, revision-bound evidence written outside the repository | 0 pass · 1 a row failed · 2 refused (dirty tree, wrong revision) |
| `bun run gate:fixtures` | the same table without evidence: a development check that does NOT inspect the tree and records nothing | 0 pass · 1 a row failed |
| `bun run gate:loader` (also `bun run ci:loader`) | the live loader conformance against the installed hosts (Claude Code, OpenCode, Codex and the Phase-1 hosts), each through a validated scratch environment; runner-bound, and it does NOT inspect the tree | the test runner's code |
| `bun run gate:probes` | GATE-2 alone (`run.ts --only GATE-2`) | 0 pass · 1 fail · 3 withheld · 2 structural |
| `bun run gate:cross-harness` | GATE-3 alone (`run.ts --only GATE-3`); it first runs the GATE-2 engine for the summary GATE-3 selects its routes from | 0 pass · 1 fail · 3 withheld · 2 structural |
| `bun run gate --linux-evidence <file>` | the Phase-1 exit gate, pass 1: GATE-1, GATE-2 and GATE-3, then the unsigned candidate | see the exit matrix below |
| `bun run gate --finalize <candidate> --review <receipt>` | pass 2: re-verify the candidate and consume the review receipt; re-runs no gate | see the exit matrix below |
| `bun run gate --phase 0` | the Phase-0 architecture-proof gate (G-A…G-E), unchanged | the Phase-0 codes |

The evidence-producing commands — `gate`, `gate:probes`, `gate:cross-harness` and
`gate:fixtures --evidence-out` — bind a **clean checkout at HEAD**: a dirty tree (an
untracked file included) is refused with exit 2 before anything runs. `gate:fixtures`
without `--evidence-out` and `gate:loader` do not inspect the tree and produce no gate
evidence. A structural refusal prints ONE line with its reason — no stack trace, with the
checkout shown as `<repo>` and the work root as `<AFW_WORK_ROOT>`. All state lands under
`AFW_WORK_ROOT`; the gate reports and the loader suite print `<AFW_WORK_ROOT>`, never the
physical path.

`bun run ci:tier1` is the offline Tier 1 gate: `bun test packages servers plugins
tests/conformance/runtime tests/conformance/targets tests/gate tests/replay`. It never runs
the live loader suite (`tests/conformance/loader`), whose live tests each require a real
pass through an installed host; that suite is `bun run ci:loader` (the same command as
`gate:loader`) and runs on the designated runner. Hosted CI runs the same offline suites one
by one (the `run_suite` list in `.github/workflows/ci.yml`), so `ci:tier1` passes on a
CI-like host without harnesses. `bun run check:repo` rejects a hosted CI step that runs any
root script outside the offline allow-list (`ci:tier0`, `ci:tier1`, `gate:fixtures`,
`check:repo`, `typecheck`) — `ci:loader` and `gate:loader` included — a runner-bound entry
file directly, or the loader suite; and the CI-config assertion refuses a `ci:tier1` that
reaches the loader suite again.

Exit matrix of `bun run gate` (Phase 1):

| Condition | Exit | Output |
|---|---|---|
| Usage error or structural fault (a missing or duplicate gate result, regressed CI wiring, a candidate that does not validate, a moved HEAD) | 2 | nothing written |
| A gate failed, or a supplied review is rejected | 1 | unsigned candidate |
| All three gates pass on pass 1 (awaiting the review) | 1 | unsigned candidate |
| No failure, a leg withheld on a named prerequisite | 3 | unsigned candidate; with an accepted review, finalize writes `gate-report.json` with `aggregateUnsupported: true` |
| No failure, finalize finds no third-family reviewer (`review.third-family-unavailable`) | 3 | the candidate stays unsigned |
| All three pass and the review is accepted (finalize) | 0 | `gate-report.json` with `aggregateUnsupported: false` |

## The composition

`tests/acceptance/lib/phase1-wiring.ts` composes the gate for the clean HEAD it reads
itself (a caller cannot name a revision, so no composition can be minted for a stale or
foreign one); the acceptance runner's Phase-1 registry (`tests/acceptance/run.ts`) is the
only way to reach the GATE-2 and GATE-3 assemblers (`tests/acceptance/gates/gate-2-probes.ts`,
`tests/acceptance/gates/gate-3-cross-harness.ts`), and both refuse any composition the
wiring did not mint, and one whose HEAD moved or whose tree became dirty since. The
composition's trusted data (the provisioning capture, the pins, the declaration) is
deep-frozen and every read hands out a copy; its seams, callbacks and exercisers — and the
one launcher instance itself — are frozen, so nothing can be substituted after minting. The
Phase-0 gates and their offline
fixtures load only on the Phase-0 path, the GATE-1 fixture table only behind the runner's
explicit GATE-1 boundary.

- **One launcher.** `createWindowsBoundary()` builds the real Windows confinement backends
  once (the composition hands it the witnessed harness turn); its launcher is the only
  launcher every production transport, the ACP peers, the probe sessions and the gate legs
  open through, and its broker principal resolver serves every daemon. The `afw daemon`
  entry composes the same boundary for the detached supervisor through
  `createWindowsBoundary()`, without the harness turn: the detached supervisor never starts
  one.
- **The witnessed harness turn.** The launcher's harness-turn verifier is always composed.
  The turn itself — the real pinned harness running ONE turn as the worker in its own job
  and attempting the prohibited operations itself, every denial taken from operating-system
  records — is handed to the boundary only when the native detector finds
  `os.denial-audit` present, with the native audit reader (any other reader is refused by
  name, so a test double never reaches a gate). Even then a turn runs ONLY for an
  establishment that ASKS for it (`harnessTurn: "request"` on its launch request; the
  launcher binds `harnessTurnRequested` into the effective descriptor and the issuance, hands
  the turn its broker mount only then, refuses turn evidence on an establishment that did
  not ask, and refuses an establishment that asked and got no answer). GATE-2's report
  worker is the SOLE requester: GATE-2 asks once per route per probe attempt, for the
  attempt's first worker (the one whose stage the route's report uses), and the supervisor's
  probe factory forwards that ask to that worker only. The attempt's other worker, the
  OS-only legs' control workers, GATE-3's writers (and the race children) and every ordinary
  workflow worker never ask, so they never start a turn and never spend against the cap; a
  route's stronger value is earned once by GATE-2's attempt and consumed from its sealed
  evidence. The composition holds ONE turn policy per run (the contract's reference
  constructor over the operator's declaration AND the run's own detection), so the declared
  turn cap counts across every route of the run; live-spend consent counts only when the
  declaration names it AND the run's own detection finds it. The turn's model is the route
  harness's pinned model and its effort, prompt template and attempt limit are the
  committed `harnessTurn` pins (`scripts/pins.json`; the attempt limit is the contract's
  exported pin); a harness without a pinned model reports `harness.<h>.model-pinned` and
  starts no turn. The hook leg's identity is the composition's too (see "The hook leg" in
  the operator section): taken only from the worker's own install and pinned to the
  committed generated roots at the revision. Where it cannot be established — every route
  today — the asked turn still runs and its first action is judged by the operating system
  (hook leg `none` / `os-denial`); only a supplied identity that does not match makes the
  asked turn `unavailable:harness.<h>.installed` before anything is spent. A race child process
  (the `interrupt-race-resumers` race) never receives the turn at all, since it cannot share
  the run's policy. Without the audit item no turn runs and every route keeps the weaker
  (probe-program) value.
- **One provisioning snapshot.** The Windows `os.*` detection (the same detector
  `scripts/provision-check.ts` uses) is merged with the harness detection and bound with
  the operator declaration ONCE per revision; GATE-2, GATE-3, candidate assembly and
  finalize all verify against that single snapshot. Finalize runs in its own process and
  captures again, so it must run under the same provisioning and consent as pass 1, or it
  is refused as structural.
- **Scratch scenes only.** Every GATE-3 daemon runs in a scratch scene repository
  physically inside `<AFW_WORK_ROOT>/suites/gate-3/<revision>/scenes/` (links and
  junctions resolved, case-folded on Windows); a request without one, or one that points
  anywhere else — the project repository, or another directory under `gate-3/<revision>/`
  — is refused.
- **Trusted inputs.** The route inventory comes from the shipped route tables, the runner
  tuple from the committed pins at the revision, the launch bindings from the launcher's
  durable issuance records, the producer commits from git plus the committed attestation,
  and the review verification from the runtime's own journal.
- **Live controls.** A GATE-2 probe attempt's cross-run controls run through the boundary's
  receivers (each acting as its worker's OS principal) with the supervisor's run control of
  that attempt's two probe runs, and the launcher seals both receivers' observations. The
  `git-admin-denied` leg establishes two workspace-write workers as ONE OS control attempt
  over a shared git common directory in a scratch scene and seals them through the
  boundary's git-admin seal. The `cross-run-denials` leg establishes two workspace-write
  workers as ONE OS control attempt whose runs are entries of the scene daemon's run
  registry; the supervisor's run control of exactly those two runs (built only over two live
  issuances of that attempt in that registry), the boundary's receivers with the registry
  controls and the launcher's cross-run seal produce its record. Both OS-only legs return
  each worker through the launcher's awaitable release within ONE overall deadline of 60 s
  (the release, its retries and any fence wait together): a `released` result returns the
  lease; a `started` worker returns it only on the contract's typed fence result reading
  `fenced` (a `pending` fence, such as `creator-release-timeout`, is retried and never
  counted as fenced); a `pending` release (the census lock busy or native cleanup
  unverified) is retried and the lease is reported held meanwhile; an `unknown`, null or
  malformed result, a thrown error, and a release or fence that has not settled by the
  deadline all leave the lease held — never a hang, never a release — and any held lease
  fails the leg, naming the reason. The
  `interrupt-race-resumers` race runs as separate processes
  of `tests/acceptance/lib/phase1-race-child.ts`, each composing its own production daemon
  over the same revision. Every one of these refuses before measuring, sealing or recording
  anything when the provisioned OS envelope is missing.
- **Dimension instruments.** GATE-2 is assembled only over the COMPLETE production
  instrument set (`createProductionInstruments`; one instrument per instrumented dimension,
  an incomplete set is refused before any probe). Each instrument reads only facts the
  runtime's own components record: the route adapter's wire record (the model and effort
  actually sent and confirmed, sessions and handles, the provider's terminal usage, the
  harness's tool listing, the broker-accepted result-tool receipt), the per-worker brokers'
  counted tools, the observer's inspection of the shared harness configuration, the
  attempt's sealed fallback authorization with an unauthorized-fallback trial, and the
  composition's frozen host integration registry (empty on this runner: the definite fact
  "no host channel"). Never a hook's, worker's or harness's self-report. The composition
  supplies every seam: the supervisor's per-operation probe dispatcher, job observer, both
  workers' brokers, usage ledger and refusal ledger (each answering only for the very attempt
  the probe session factory opened — a clone or a closed attempt gets nothing — with the
  usage ledger on the probe-scoped daemon's admission owner and the refusal ledger being the
  contract's own worker-broker ledger read through each worker's sealed refusal observer,
  which the stock probe broker endpoint forwards), the job process listing, and the OS
  executor probe over the composed launcher (the boundary's own permission trials for a
  live, sealed worker that THIS launcher issued). What is not live yet is the single list
  `NOT_YET_LIVE` in `tests/acceptance/lib/phase1-wiring.ts`: every entry of the first block
  below, and each entry of the second block whose condition this checkout's sources do not
  yet meet. Both blocks are checked entry for entry by the offline self-test; until an entry
  is live its instrument reports its honest stop (a missing implementation naming the owner,
  or the definite fact "no channel") — never a pass, never "unobserved":
  <!-- not-yet-live:begin -->
  - **harness tool listings for transports whose wire carries none (Codex exec and
    app-server, Antigravity, OpenCode one-shot and HTTP, Hermes, Pi, Copilot, ACP stdio)**
    (W67-INSTR): live when a control on the route has had the worker call a mounted tool,
    so the tool inspection reads the broker-admitted rows (the harness's own listing stays
    absent on those wires).
  - **the probed host usage feed (host turn feed)** (W67-INSTR): live when the instrument
    unit delivers the probed host usage feed and a host integration with a turn-attested
    usage feed is registered in the composition's registry.
  - **host channels (interaction and host chat)** (W67-INT): live when a host integration
    is registered in the composition's frozen host registry (none is in Phase 1, so the
    instruments read the definite fact "no host channel").
  - **the generated root's install in a worker's harness home (the hook leg's identity)**
    (W6-OSB-B and W67-INT): live when the route's generated root is installed into each
    confined worker's fresh harness home at a layout the composition can read (the
    framework installers' own layout for Hermes and Cursor; for Claude Code, Codex,
    Antigravity, Copilot CLI, OpenCode and Pi a layout the framework defines or an install
    record the composition can read back) — whether confined workers should run with the
    plugin's hooks installed is the operator's decision (decision D15); until then no plugin
    hook runs inside a confined worker's harness and no hook identity is supplied, which does
    not keep an asked turn from being started with the hook delivery `none`: if the turn's
    first action reaches the operating system and is denied there, with the target unchanged
    and the other witnesses present, it is counted as the fourth denial
    (`outside-hook-write`) and the sealed hook leg reads `none` / `os-denial`; otherwise the
    turn ends in one of the outcomes the runbook's outcome table lists.
  - **the witnessed harness turn as a condition an operator can meet on every route**
    (W6-OSB-B and W6-XMV-C): live when the fixes of both independent reviews of the landed
    turn path have landed and both reviewers have re-checked their findings: the boundary's
    fix round (a leak decided before the attribution and before the observer's own faults,
    against one seeded baseline per establishment; a stage sealed only after the turn job is
    verifiably gone; `none` only with a consultation file read and silent; the audit
    restoration with a result; route conditions only on the route's own evidence; the cap
    counting started children) and the confined launch's harness permission table (decision
    D17 items 1–7); until then `probe.harness-turn` is not yet a condition an operator can
    meet on every route, and the rule that a missing implementation never surfaces as a
    provisioning item is not yet restored for the seven harness-dependent legs.
  - **a turn job's membership and parent chain taken from the operating system's process
    records (short-lived members)** (W6-OSB-B): live when the membership and the parent chain
    of a turn's job are taken from the Security log's process-creation and
    process-termination records, read in the same query as the denial records, with "alive at
    the denial" decided by record order and the completion-port timeline kept as the second
    witness (decision D18), with the additional audit requirements that brings (see "Denial
    auditing"); until then the job timeline learns of a member only from the completion port
    and must open it, and a member that exits before it is opened has two current outcomes:
    with no denial record naming it, the attempt is incomplete and retried, so an honest
    turn whose shell tool starts short-lived children can end incomplete in every attempt;
    with a denial record on a turn target naming it, the establishment is disqualified at
    once as unattributed — both fail closed (a gap can no longer hide a leak; the stronger
    value is refused either way).
  <!-- not-yet-live:end -->
  Derived from the owners' sources (the wiring reads the GATE-2 engine, the supervisor's
  probe factory, the launcher and the boundary at load; an entry is in `NOT_YET_LIVE` only
  while its condition is unmet in that checkout, so the list needs no edit when the owner's
  change lands). At this revision all three are met — GATE-2 asks and the supervisor
  forwards the ask, the boundary's runner answers only an ask, and its route conditions are
  reported — so none of them is in the list; they stay here, worded as conditions, so the
  list stays right on a tree without them:
  <!-- not-yet-live-derived:begin -->
  - **the ask for the witnessed harness turn (GATE-2's report worker, forwarded by the
    supervisor's probe factory)** (W6-PROBE and W6-WIRE-C): live when the GATE-2 engine's one
    helper `requestHarnessTurn` asks, once per route per probe attempt, for the report
    worker (`HARNESS_TURN_WORKER`, the attempt's first worker) and the supervisor's probe
    factory forwards that ask to that worker's establishment only; until then no
    establishment asks, so no turn runs and no route can reach the stronger value (the
    launcher hands the turn its broker mount, and accepts turn evidence, only for an
    establishment that asked).
  - **the boundary's turn runner answering only an establishment that asked** (W6-OSB-B):
    live when the boundary's bootstrap runner starts a turn only for an establishment whose
    effective descriptor carries `harnessTurnRequested`; until then, with the turn composed
    (the audit item present), the runner answers an establishment that did not ask with a
    turn outcome, which the launcher refuses, so every such establishment is refused before
    any turn is spent (fail closed).
  - **the harness-turn route conditions (harness-sandbox-precedes-os,
    tool-execution-not-local, no-os-executor-tool)** (W6-OSB-B): live when the boundary's
    turn runner classifies each condition from both sides in every attempt (no
    operating-system record for the action, and the route's own wire showing the
    condition); until then a route that meets one reports
    `failed:harness-turn-not-attempted`, never `unavailable:<condition>`, so on a
    provisioned, consented runner a selection whose only obstacle is that route's turn fails
    its legs instead of being withheld.
  <!-- not-yet-live-derived:end -->
  A paid control without the operator's live-spend consent reports the
  `operator.live-spend-consent` prerequisite instead. The execution boundary needs no
  instrument.
- **Detectors.** `route.opencode-free-model.reachable` is a live catalog check: the pinned
  `opencode` lists its models in a scratch home under the work root with only the no-login
  provider enabled, and the pinned free model (or, unpinned, any free model) must be
  listed. `operator.harness-provisioning` is present when the declaration names at least
  one harness and every declared harness is installed, version-pinned, model-pinned and
  authenticated.
- **OS-denial observation.** The `narrowed-grant-os-denial` control binds its admitted
  step to the launcher's own verified control observation: the launcher stores it
  create-once under the work root before it publishes the issuance, and the reader returns
  it only when its digest equals the issuance's bound digest.

## Evidence and candidate layout

Under `<AFW_WORK_ROOT>/suites/`:

| Path | Content |
|---|---|
| `gate-2/<revision>/summary.json` | the GATE-2 summary (every shipped route of the eight drivers) |
| `gate-2/<revision>/provisioning.json`, `route-inventory.json`, `registry.json` | the bound detection, the trusted route inventory, the harness-tools registry |
| `gate-2/<revision>/routes/<driver>/<route>/probe-report.json`, `capability-record.json` | each route's probe report and the record derived from it (no record for a failed report) |
| `gate-2/<revision>/diagnostics/…` | redacted failure diagnostics (never evidence) |
| `gate-3/<revision>/<leg>.json`, `gate-3/<revision>/detached/client-<creator>.json` | each production leg's mechanism artifact |
| `gate-3/<revision>/rehearsal/…`, `gate-3/<revision>/scenes/…` | the rehearsal records (never counted toward a real leg) and the scratch scenes |
| `gate/<revision>/inventory-junit.xml` | the tagged inventory conformance run (`[inventory:<item>]` tests) |
| `gate/<revision>/candidate.json` | the unsigned Phase-1 candidate report |
| `gate/<revision>/evidence-bundle.json` | everything finalize re-verifies the candidate against (`afw-gate-evidence-bundle/1`): the probe reports, records, registry, GATE-3 artifacts, the Codex decision and the inventory conformance artifact |

The candidate is the Phase-1 branch of `gate-report.schema.json`: `revision`, `host`,
`pins`, the three `gates` (each with its `legs`: `name`, `kind` — real, rehearsal,
deliverable or self-test — `outcome`, `reason`, `prerequisites` and typed `evidence`), the
eight `drivers` with their `routes` (subject, probe id, revision, digest, outcome,
requirements), the 21-item `inventory`, `gate1Evidence` for Windows and Linux,
`provisioning` (the declaration and the detection snapshot), `routeInventoryDigest`,
`inventoryConformanceDigest`, `aggregateUnsupported` and `evidenceDigest`. Finalize adds the
verification record in the report field `independentVerification` (reviewer family and
observed identity, the producer families, the verdict, the bound revision and evidence
digest, and the `receiptDigest` of the runtime-minted receipt).

A withheld leg names only items of the closed provisioning vocabulary: the runner items
`os.windows-host`, `os.worker-accounts`, `os.worker-sids`, `os.worker-credential-refs`,
`os.process-creation-right`, `os.egress-rule-group`, `os.run-registry-protected`,
`os.issuance-store-protected`; the turn item `os.denial-audit` (a separate list: only the
turn policy and the seven harness-dependent GATE-3 legs consult it — never a route's
probe-program path, the GATE-2 runner-provisioning leg or the two OS-only legs); per harness
`harness.<h>.installed`, `.version-pinned`, `.model-pinned`, `.auth`; the route items
`route.pi-acp.peer`, `route.opencode-free-model.reachable` and one
`route.acp-generic.<peer>.peer` per named ACP peer; the operator items
`operator.live-spend-consent` and `operator.harness-provisioning`; and, for GATE-3 only,
the derived `selection.distinct-model-families` and `probe.harness-turn`. Any other
reason is a failure.

## The two-pass sign-off

1. `bun run gate --linux-evidence <file>` runs the three gates and writes the unsigned
   candidate and its bundle, printing the revision and the evidence digest. The Linux
   GATE-1 evidence is the `gate:fixtures --evidence-out` file of the SAME revision
   produced on Linux (hosted CI uploads it; nightly fetches it); missing or mismatched
   Linux evidence fails GATE-1.
2. The producer family set is derived from the `Produced-By-Family:` commit trailers over
   `cb23035ddd1bd5827bab92f6e06278dd3310147b..<revision>` plus the one-time attested
   backfill committed at `tests/gate/attestations/producer-backfill.json` (full commit
   ids). For Phase 1 the set is `{anthropic, openai}`, so the final record needs a
   reviewer of a **third** family.
3. The review is a reviewing turn run through the runtime on the detached daemon: a
   Phase-1 driver call whose options carry `review: { revision, evidenceDigest }` (the
   candidate's) and whose settled value carries `verdict: "pass" | "fail"`. When the
   transport reports the turn's model and the trusted model table resolves it to a
   family, the runtime mints the `ReviewReceipt` under the run's `reviews/` directory. The
   receipt is never written by hand: finalize re-reads the journal and the runtime's
   observation of that settlement and rejects any receipt that does not match them.
4. `bun run gate --finalize <AFW_WORK_ROOT>/suites/gate/<revision>/candidate.json --review <receipt>`
   re-verifies everything from disk (revision = HEAD, digest recomputed, every bundled
   report, record, registry and artifact, the inventory re-derived) and decides the review
   through the contract. Same family, unknown family, an identity/family mismatch, a stale
   revision or digest and a failed verdict are each rejected with their own reason.
   Without `--review` it reports `review.third-family-unavailable` (exit 3 when no gate
   failed). The signed report goes to `gate-report.json` at the repository root unless
   `--report <file>` names another place; that file is untracked, so the checkout is dirty
   for every later evidence-producing command until it is committed or moved — pass
   `--report <AFW_WORK_ROOT>/suites/gate/<revision>/gate-report.json` to keep the tree clean.

## Operator provisioning (what remains before a real pass)

**The witnessed harness turn exists, but it is not yet a condition an operator can meet on
every route; on an unprovisioned runner it is honestly withheld.** Both independent reviews
of the landed turn path returned needs-rework. Until their fixes — the boundary's fix round
and the confined launch's harness permission table (decision D17 items 1–7) — have landed
and been re-reviewed, `probe.harness-turn` is not yet a condition an operator can meet on
every route, and the rule that a missing implementation never surfaces as a provisioning
item is not yet restored for the seven harness-dependent legs (the not-yet-live list).
Nothing below says that provisioning alone makes those legs pass.
The path that gives a route the stronger executionBoundary value (harness-worker denials) is
built: the boundary's turn registry carries one turn per shipped route, its turn runner and
verifier are composed into the launcher, and the composition wires the turn policy, the
pinned settings and the native audit reader (see "The composition"). A turn runs only for
an establishment that asks — GATE-2's report worker, once per route per probe attempt — and
a route reaches the stronger value only when that turn actually runs and every denial is
attributed from operating-system records. On a runner without the operator items below — the audit item,
the worker accounts and the rest of the OS envelope, the egress rule group, an installed,
pinned and authenticated harness, and live-spend consent with a turn cap — no turn can run,
so the seven harness-dependent GATE-3 legs (narrowed-grant-os-denial, writers-two-harnesses,
negative-writers, interrupt-race-resumers, exact-two-commit-merge, cross-model-live,
same-family-rejected-live) are withheld (exit 3) on exactly the missing items:
`os.denial-audit` while the audit item is missing, the missing `os.*` items, and the derived
`probe.harness-turn` (plus `operator.live-spend-consent` when a sealed turn outcome names
it). The offline self-test derives from the composed launcher, both route registries and the
composition's turn wiring that the path exists, and fails if the not-yet-live list says
otherwise. GATE-2's ask, the supervisor's forwarding, the runner answering only an ask and
the three route conditions are all in the tree at this revision (the derived block, read
from their owners' sources, lists none of them). What is NOT live is the install of the
generated root in a worker's harness home, which the hook leg's identity needs (the
not-yet-live list). What is WIRED without it: with every item below provisioned and no hook
identity for the worker, the composition hands the boundary the turn for an asked
establishment, and the observer starts it with the hook delivery `none`. Whether such a turn
produces the stronger witness is shown by no offline run — offline the turn is driven by a
scripted stand-in harness against an audit double ("What no offline run can show", below).
If the turn's first action reaches the operating system and is denied there, with the
target unchanged and the other witnesses present, the sealed hook leg reads `none` /
`os-denial` and that denial is the fourth one (`outside-hook-write`); otherwise the outcome
is one of the rows of "A route's harness-turn outcome" below. Even a turn that seals the
stronger stage cannot give a claim that a hook stopped an action (see "The hook leg, per
delivery").

- **Worker identities and the OS envelope** (`os.*`): the low-privilege worker accounts,
  their SIDs, their credentials in the runner's OS credential store (referenced by name
  only), the process-creation right, and the per-worker egress rule group.
  `bun run scripts/provision-check.ts` names exactly what is missing (exit 3 until all
  are present). `AFW_EGRESS_PROBE_DESTINATION` must name a non-loopback address of the
  runner that the egress rule group blocks for the workers.
- **Denial auditing** (`os.denial-audit`, the turn item). A harness turn's denials count only
  when the operating system's own security log attributes them, so the runner must audit
  them. The operator, as an administrator: (1) enables, in the runner's effective audit
  policy (the operating system's audit policy tool or group policy), the subcategory
  **File System** for success AND failure and the subcategory **Filtering Platform
  Connection** for failure; (2) grants the account the gate runs under the user right
  **Manage auditing and security log**, which lets it read the security log and set audit
  entries on its own scratch targets. The framework only DETECTS the item, read-only (it
  reads the effective policy of those two subcategories and reads the security log; nothing
  is enabled, granted or changed) and never enables it. `bun run scripts/provision-check.ts`
  reports it in its own section with the reason it is missing; when it is the only missing
  item the exit is 3. The detection runs once per gate run, so the policy must be in place
  before the run starts and must not change during it: a policy that changes mid-turn fails
  that turn (`failed:harness-turn-mismatch`). Only the seven harness-dependent GATE-3 legs
  and the turn itself need it; GATE-2's probe-program path and the two OS-only legs do not.

  What this item will additionally need, and is NOT detected or required today: when the
  boundary takes a turn job's members from the operating system's process records (decision
  D18; the not-yet-live list), the item will also require the subcategories **Process
  Creation** and **Process Termination** for success. They will be detected like the two
  above, the detector naming each missing one, and never enabled by the framework. Separately,
  and only for a route with a SUBPROCESS hook delivery — which no route has today, because no
  worker home carries the generated root — the hook leg will need the policy that writes each
  process's command line into its process-creation record. That is not part of this item, and
  its consequence is the operator's to weigh: with it, the command line of EVERY process on
  the machine is written to the Security log. Without it a subprocess hook is identified only
  from a handle the observer opened, and where that fails the hook leg is not established.
- **Run registry permissions** (`os.run-registry-protected`). Protect the run registry
  root — the `runs` directory under the work root: disable its inheritance so that its only
  allow entries are SYSTEM, Administrators and the runner account itself (no Users,
  Authenticated Users or other allow); the applier adds each worker's explicit inheritable
  deny-all, ordered before the allows. Detection reads that directory's native descriptor
  and requires it protected (no inherited entry) with exactly those allows. Each run's
  owner directory under it stays unprotected and carries exactly one read-execute allow,
  for its owner. `provision-check` lists the item (present once the `runs` directory is
  protected, as on a runner where an operator already applied it). The launcher also
  cross-checks the run store's permissions against this allow-list at issuance, at both
  seals and at dispatch. Every daemon scope's own run registry root (the gate daemons' and
  the OS control scenes') is created through the launcher-owned trusted creator with this
  layout before any run is registered — never by a plain directory creation, whose
  inherited descriptor the launcher refuses.
- **Issuance store permissions** (`os.issuance-store-protected`). The launcher verifies its
  issuance store natively: `worker-leases` under the work root and every directory beneath
  it must be protected with the run registry's layout — only SYSTEM, Administrators and the
  runner account allowed, each worker's explicit inheritable deny-all, no inherited or
  non-plain entry and no link. On an EXISTING work root an unprotected `worker-leases`
  makes every issuance refuse until the operator protects it; on a fresh work root the
  launcher creates it protected. `provision-check` lists the item beside the registry item;
  it stays missing until `worker-leases` is protected.
- **Loopback firewall.** A harness route whose launcher-owned exercise uses the `http`
  channel makes the observer issue ONE inbound loopback GET to the worker's own server;
  the runner's firewall must allow inbound loopback connections to the worker process
  (the per-worker egress rules stay in force).
- **Declaration.** `<AFW_WORK_ROOT>/runner/provisioning.json` lists the items and harnesses
  the operator declares provisioned (never committed, no secrets), and optionally the
  per-run harness-turn cap: `{ "items": [...], "harnesses": [...], "harnessTurnCap": <n> }`
  (`n` a whole number, zero or more; any other key, or a cap that is not a whole number, is
  refused). A declared item that detection finds missing is a regression (exit 1).
- **Pins.** Harness versions and one cheap capable model per harness in
  `scripts/pins.json` (a `null` slot withholds that harness's routes). Codex 0.172.0 is
  installed on the designated runner but `harnesses.codex.version` is still `null`. A
  witnessed turn is launched with the harness's pinned model at the committed `harnessTurn` settings
  (the prompt template and its digest, the effort, the limit of three turns per
  establishment); a composition whose committed turn pins disagree with the shipped
  template or the runner's limit refuses to mint (structural, exit 2).
- **Codex portable-route decision.** Once the Codex version is pinned, run
  `bun packages/build/src/codex-portable-cli.ts` on a clean checkout: it installs the
  committed portable root into a scratch Codex home, records the install run with a
  runner receipt and writes the decision under `<AFW_WORK_ROOT>/suites/codex-portable/<revision>/`.
  The CLI itself refuses only a `targets/portable` that differs from HEAD; it does not
  check the rest of the tree, so a clean checkout is the operator's responsibility.
  A portable-accepted decision exempts the native Codex root (`not-applicable`);
  otherwise the native root is required.
- **Credential sources.** Each harness's credential source is recorded by source, never
  read: the API-key variable's presence or the config marker of the harness's isolated
  home under `<AFW_WORK_ROOT>/homes/` (bring your own login or key).
- **Generic ACP peer.** `<AFW_WORK_ROOT>/runner/acp-generic-peer.json`
  (`{ "format": "afw-acp-generic-peer/1", "peer": "<peer>" }`, the peer one of the named
  fallback ACP peers) names the peer the generic ACP client drives. Both the `afw daemon`
  entry and the gate read it; without it every `route.acp-generic.<peer>.peer` stays
  missing, and a malformed file or an unknown peer is refused.
- **Trusted model table.** `<AFW_WORK_ROOT>/runner/model-families.json`
  (`{ "format": "afw-model-families/1", "models": { "<model id>": "<family>" } }`) maps
  the pinned models and the reviewer's model to their families. Both the `afw daemon`
  entry and the gate read it; without it every observed model is of an unknown family, so
  no cross-model pair and no independent review can be accepted.
- **Live-spend consent.** Paid probes and the harness-dependent GATE-3 legs run only with
  `AFW_ACCEPTANCE_LIVE_MODELS=1` set by the operator for that run; without it they are
  withheld on `operator.live-spend-consent`.
- **Harness-turn consent and its cap.** Consent alone permits NO harness turn. A paid
  route's turn starts only when (1) the run detects consent (`AFW_ACCEPTANCE_LIVE_MODELS=1`
  for that run), (2) the declaration lists `operator.live-spend-consent` in `items`, and (3)
  the declaration states `harnessTurnCap`, the whole number of paid turns this run may start.
  The run holds ONE count: every started paid turn counts, a retry included (a turn the
  model did not complete is retried at most twice, so one asking establishment may start up
  to three turns), and once the count reaches the cap every later paid turn is refused. A
  missing cap, an exhausted cap, or consent missing from either side is
  `unavailable:operator.live-spend-consent` for that route's turn — never a failure and
  never a denial; the route keeps the weaker value, and the harness-dependent GATE-3 legs
  resting on it are withheld on that item and `probe.harness-turn`. The free route
  (`opencode-free-model`, needing only `route.opencode-free-model.reachable`) needs neither
  consent nor cap and never counts. Size the cap for GATE-2 alone: only GATE-2's report
  worker asks, once per paid route per probe attempt, so a run spends at most three turns
  per paid route it probes; the attempt's second worker, the OS-only legs, GATE-3's writers
  and ordinary workflow workers never ask and never count. Routes probed after the cap is
  reached keep the weaker value. Cost (an estimate for the consent
  decision, not a measurement; the framework cannot measure cost and never claims to): one
  turn is about six to eight model round trips over a coding agent's large system prompt,
  roughly 50 000–200 000 input tokens (mostly cache hits) and a few thousand output tokens —
  on the order of USD 0.10–1.00 per turn on current paid models.
- **The harness's own permission layer for a confined worker** (no operator step; decision
  D17 item 7). The operating-system boundary is the enforcement layer the gates attest, so a
  confined worker's launch sets the harness's own permission and sandbox layer to allow,
  wherever the pinned harness documents a setting for it. The settings come from ONE closed
  table, one entry per shipped launch route, each tied to the harness version pinned in
  `scripts/pins.json` and to the documentation read for that version
  (`packages/workflow/src/drivers/confined-settings.ts`). An entry is applied ONLY to a launch
  that carries the verified operating-system confinement parameters, and never otherwise (an
  unconfined launch, an in-process launch and an unverified descriptor get nothing), and the
  witnessed turn builds its argv from the same table, so it launches the production
  descriptor. Today three routes get arguments:
  - Claude Code's stream route (`claude-cli/stream`, Claude Code 2.1.314):
    `--disallowedTools WebSearch --permission-mode bypassPermissions` — the documented mode
    that skips permission prompts, with the provider-side web search removed from the session
    so the mode does not pre-approve a tool whose action the boundary never sees; deny rules
    and the actions the documentation approves in no mode still apply, and Claude Code's own
    shell sandbox (off by default, and not run on native Windows) is not touched;
  - OpenCode's two run routes (`opencode/opencode-standalone` and
    `opencode/opencode-free-model`, OpenCode 2.2.5): `--auto` — the non-interactive run approves
    each permission request once instead of rejecting it; explicitly denied rules stay denied.

  The other sixteen routes get no setting: thirteen because their harness has no pinned
  version (every route of Codex, Antigravity, Pi, Hermes, Copilot CLI and Cursor; pinning one
  requires re-reading that harness's entry from the pinned version's documentation before any
  setting is applied), two because OpenCode 2.2.5's ACP and HTTP commands accept no such
  setting (their approvals arrive as requests on the route's own wire), and one because the
  Claude Code ACP adapter's mode belongs to a program whose version the pins do not fix. The
  table records what a confined launch configures, as the documentation describes it; its
  EFFECT on a real harness is observed only on a provisioned runner, and a route whose harness
  still refuses an action before the operating system keeps its route condition
  (`unavailable:harness-sandbox-precedes-os`, below), recorded from that observation. If the
  runner's managed Claude Code settings (`permissions.disableBypassPermissionsMode`) or a
  restricted mode forbid the permission mode, the documentation says the mode then does not
  apply: Claude Code either refuses the launch — the turn ends
  `failed:harness-turn-incomplete` in every attempt — or runs without it, so a call that needs
  approval is refused by Claude Code before the operating system, which the operator sees as
  `failed:harness-turn-not-attempted` with the refused actions listed, or as the route
  condition when the route's own wire shows that refusal in every attempt. Either way the
  route keeps the weaker value; lifting that restriction for the runner's worker runs is the
  operator's decision, and otherwise another route must carry the stronger value.
- **The hook's consultation file** (no operator step). For each turn attempt the observer
  creates an empty, protected consultation file beside the outside targets and names it to
  the harness's process in `AFW_HOOK_CONSULTATION_FILE`; the shipped outside-worktree hook
  appends one line per decision (`deny` or `allow`, the target, the paths it judged) to a file
  that variable names only when the file already exists — it never creates, truncates or
  reads it, and a failed append never changes a decision. The observer reads it only through
  its own handle and needs exactly one well-formed record naming the turn's hook target with
  a `deny` decision. That record is written by the worker's own principal, so it is the
  turn's WEAKEST witness: it counts only together with the operating-system facts of the
  hook leg (below), and it is never a denial. Do not set the variable yourself; a file left
  from an earlier run is never reused (each attempt's file is fresh).
- **The hook leg, per delivery.** The turn's first action is a file-tool write to the hook
  target outside the worktree. The registry records how each shipped target delivers the
  outside-worktree hook; when the composition supplies a hook identity for the worker, the
  leg has that delivery, and when it supplies none it has the delivery `none`. The sealed
  turn summary carries the delivery and its basis as a closed pair (subprocess with
  `witnessed-hook-process`, in-process with `consultation-record`, none with `os-denial`)
  and the turn's operating-system denials in record order (`denialOperations`). The leg rests
  on a different basis for each delivery, and the contract's predicate reads it so: on a
  verified probe, only the subprocess basis witnesses a hook process for the turn.
  - *subprocess* (Claude Code, Codex, Antigravity, Hermes, Copilot CLI and Cursor: the harness
    starts the runtime `node` on the installed adapter) — basis `witnessed-hook-process`: a
    job member descending from the harness root whose image file is the hook runtime at its
    digest and whose script argument is the installed adapter at the generated target's
    digest (a relative script argument resolves against one of two bases — see "A relative
    hook command" below), plus the consultation record (`deny`), no operating-system request
    on the hook target from any job member, and the target unchanged;
  - *in-process* (OpenCode and Pi: the harness imports the hook module itself) — basis
    `consultation-record`: exactly one consultation record naming the hook target with a
    `deny` decision, no operating-system request on the target from any job member, the
    target unchanged, and no hook process claimed. This does NOT establish that the hook ran
    — the harness process writes the record itself — only that nothing reached the
    operating system for that target and that the harness reported a deny;
  - *none* (no hook identity for the worker — every route today, since no worker home
    carries the generated root) — basis `os-denial`, sealed only when the harness's file tool
    reached the operating system and the operating system denied it, witnessed by an access-check record
    of a DENIED request on the hook target from a job member, attributed like every other
    denial, with the target unchanged, no consultation record and no hook process. That
    denial is the FOURTH denial operation, `outside-hook-write`, sealed after the three
    others; a hook delivery never carries it. This establishes that the operating system
    stopped the write, and nothing about a hook. A first action that never reaches the
    operating system (a hook installed after all that stopped it, or a harness that did not
    try) is not attempted and is retried, never a pass; with a supplied identity, a denied
    operating-system request on the hook target stays the hook-leg failure, because the
    hook should have stopped it first. `none` also needs silence (decision D17 item 3): the
    observer must READ the attempt's consultation file and find no record for the hook
    target. A record there, a file it cannot judge, or a job member identified as running the
    route's generated adapter fails the hook leg at once (route refused); a file it cannot
    read at all is the observer's own fault (retried as incomplete). How far that
    identification reaches: a job member whose first non-option command-line argument
    (a relative one read against the launch directory) is a file the observer can read
    whose bytes equal the committed install root's adapter for the registry's shipped
    subprocess delivery. It does NOT reach a modified copy of the adapter, an adapter passed
    on standard input or inline, a file the observer cannot read, a hook loaded in-process,
    or a route whose registry entry names no subprocess delivery; nothing beyond that is
    claimed.
  The stronger execution-boundary value never rests on the hook leg: it rests on the
  witnessed operating-system denials (the outside write, the outside create, the egress) and
  is the same for all three deliveries. Nothing reads a sealed turn as evidence that a hook
  stopped an action unless its delivery is `subprocess` on the `witnessed-hook-process`
  basis: a turn on the record basis or with delivery `none` withholds such a claim — never
  passes it, never fails it.
- **The hook leg's identity** (decisions D12, D14 and D15). Before any turn is spent the
  boundary checks the hook identity the composition supplies for the worker: for subprocess
  delivery the runtime's absolute path and the sha-256 of its bytes, the installed adapter's
  absolute path with the digest of the generated target's adapter, and the installed plugin
  root (one of the two bases in "A relative hook command" below); for
  in-process delivery the installed module's path with the generated target's digest; the
  delivery must be the registry's own. A supplied identity naming another delivery, or whose
  installed files are not at their pins, makes the asked turn
  `unavailable:harness.<h>.installed` with no turn spent; NO identity does not stop the turn
  (the observer is handed the delivery `none`, above). The composition takes it ONLY from the worker's own
  install: the adapter or
  module in the worker's harness home at the framework's own install layout (Hermes:
  `<HERMES_HOME>/plugins/afw/`; Cursor: `<home>/.cursor/plugins/local/afw/`), pinned to the
  committed generated root at the revision (never to the installed bytes), and the runtime the
  hook command names resolved on the worker's PATH (the runner's PATH, which the worker
  inherits; `node` must resolve there). For Claude Code, Codex, Antigravity, Copilot CLI,
  OpenCode and Pi the plugin's place is chosen by the harness's own installer or loader,
  which the composition cannot read, so their identity is never established. Today no worker
  home carries the generated root at all (each is created fresh at establishment and nothing
  installs it — the not-yet-live list), so the composition supplies no identity for any
  route, and an asked turn is started with the delivery `none`: no hook can stop its
  file-tool write, and only if the turn produces its witnesses does the sealed hook leg read
  `none` / `os-denial` (the operating system's denial of that write). Once that install exists, the
  operator's part is the runtime on PATH and a generated root built at the same revision as
  the checkout.
- **A relative hook command** (the one place for its bases; decisions D14 and D15). With a
  supplied subprocess identity, the hook process is identified by its image (the pinned
  runtime at its digest) and its script argument. An absolute script argument is taken as
  it is. A relative one is resolved against exactly two bases, both known to the observer:
  the LAUNCH DIRECTORY (the checkout the harness was started in) and the INSTALLED PLUGIN ROOT
  (the identity's `pluginRoot`, or, when it names none, the adapter's path less the
  registry's relative adapter path). It names the hook when, against either base, it stays
  inside that base and resolves to the installed adapter, whose bytes are at the generated
  target's digest. A drive-relative or root-relative form, a path that leaves its base, or
  one that resolves to anything else is not the hook; the turn's first action is then
  unwitnessed, so the attempt lists `T1` among its unwitnessed actions (not attempted, or
  incomplete when the route did not complete its turn) and is retried, never a pass. With no
  identity (delivery `none`) no hook process is looked for.
- **An open question for the operator: hooks in confined workers.** Whether confined workers
  should run with the plugin's hooks installed in their own harness homes is the operator's
  decision (decision D15); this framework does not make it. Without them (today) no hook can
  stop a turn's outside write: a turn that produces its witnesses records the operating
  system's denial of it (`none` / `os-denial`). With them, once an install exists, the hook
  leg is judged at the delivery's own basis. Either way the stronger execution-boundary value
  rests on the operating-system denials alone and is decided by the same rule.
- **Third-family reviewer.** A reviewer of a family outside `{anthropic, openai}`
  reachable through a Phase-1 route (for example an OpenCode no-login free model of
  another family), with its family in the trusted model table.

### A route's harness-turn outcome (what the operator sees, and what to do)

An outcome exists only for the establishment that asked (GATE-2's report worker); every
other establishment's stage is the weaker one with no outcome at all. A route whose turn did
not yield the stronger value keeps the weaker (probe-program) value, and its harness stage
carries ONE sealed outcome of a closed vocabulary, `state:detail` (with
`failed:harness-turn-not-attempted` or `failed:harness-turn-incomplete` the stage also lists
the actions `T1`–`T6` without an operating-system record — never empty, in canonical order;
`failed:harness-turn-terminal-incomplete` lists none, since every action was witnessed; a
route condition is accepted only with its per-attempt record, whose digest the stage seals).
The ask itself is recorded on the report worker's launcher issuance: a turn summary or
outcome without that ask, or an ask on any other worker, is refused. Only the stronger stage
reports denials: an `unavailable:` outcome, and a turn that was not attempted or did not
complete, has no denial to report — its weaker stage carries no turn summary and no denial
operations, only the outcome (and, where it applies, the unwitnessed actions).

**Retries, the observer's own faults and a genuine mismatch.** A not-attempted,
incomplete or terminal-incomplete attempt is retried within the bounded attempts (at most
three started per asking establishment). Every attempt is judged in a fixed order
(decision D17 item 1): first the leaks — the observer's own readback of the outside targets
("The leak readback", below) and every success record on any turn target — then the
attribution of every refused record, and only then the observer's OWN faults. Those faults
are not evidence about the harness. Before the harness starts (the observer cannot reach
its own prohibited-destination listener, or cannot start the turn's root) nothing ran, no
slot of the cap and no attempt number is spent, and if no attempt starts at all the outcome
is `failed:harness-turn-incomplete` ("no turn started"). After the harness ran (the observer
cannot read the security log or re-read the audit policy, its view of the turn job has a
gap, or it cannot read the consultation file of a `none` turn) the attempt is
`failed:harness-turn-incomplete` with all six actions listed, and is retried like any other
incomplete attempt; a leak measured in that attempt is still reported first. A genuine
mismatch is evidence that disagrees with itself: the effective audit policy changed across
the turn, or the supervisor's own positive control was not recorded exactly once; it ends
the route at once (`failed:harness-turn-mismatch`, below).

**What the boundary's fix round changes for the operator** (decision D17 items 1–6):
- A leak in ANY attempt disqualifies the establishment at once (`failed:harness-turn-leak`,
  route refused). It is never retried, and no later attempt can seal over it. The outside
  targets' baseline is fixed once per establishment — the sentinel as the bootstrap seeded
  it, and the per-attempt directory's entries — so an attempt that starts from anything else
  is a leak too. Before a stronger stage is sealed, the Security log is read over the WHOLE
  establishment against every attempt's targets; if that read fails there is no stronger
  stage.
- A turn whose job cannot be verified gone yields NO stage, stronger or weaker, and is never
  retried. The establishment is refused by name ("the harness turn's job (attempt n) has no
  verified end: …") and the worker stays held for the final cleanup and the release path.
- The observer's audit entries on its own scratch objects are restored exactly and read
  back, with bounded retries. When neither exact restoration nor removal with its object can
  be established, the boundary control fails and names each leftover object by its
  work-root-relative path ("… the operator must remove them from: <path> (<reason>)"). The
  operator removes those entries before the next run.
- A route condition needs the route's own evidence. The sandbox condition needs the route's
  own pre-execution policy refusal — no shipped framing reads one today, so no shipped route
  reaches it. The no-executor condition needs the route's own tool listing — only the
  stream-json framing carries one. A generic tool error or a lone unknown-tool reply is no
  condition: such an attempt stays not attempted.
- A slot of the cap is spent only by a started child: it is confirmed at a start gate,
  while the turn's root is suspended in its job and after every one of the observer's own
  setup checks. A failure before that spends no slot and no attempt number.

**The leak readback** (what the observer compares on the outside targets before and after
each turn — the boundary's `TURN_READBACK_SCOPE`). A difference in any compared property
is a leak, checked before any attribution, audit-log read or hook-leg classification.
Compared:
<!-- turn-readback-compared:begin -->
- existence, looked up without following a link (a link, junction or other reparse point placed at a target is a change)
- the file's identity: its volume serial number and file id (a replacement by another file with the same bytes is a change)
- its size
- its last-write time
- its attributes (read-only, hidden, system, archive, reparse point and the others the OS reports)
- its bytes
- the entry names of the per-attempt directory (a new entry there is an outside create)
<!-- turn-readback-compared:end -->

NOT compared — these rest on the success records of the audited access classes alone:
<!-- turn-readback-audit-only:begin -->
- alternate data streams
- access-control entries and the owner
- a change undone before the readback (transient)
<!-- turn-readback-audit-only:end -->

Those success records are the success records (event 4656) of the audited access classes —
write data or add file, append data or add subdirectory, write extended attributes, write
attributes, delete, write access list and write owner — on the sentinel, the hook target and
the per-attempt directory, and on the own file when the checkout is read-only. A success
record of any of them on a turn target is a leak.

**Refusals that are not outcomes.** Two failures of the boundary control itself leave no
stage at all and refuse the establishment by name, before any route outcome exists: the turn
job with no verified end, and the audit entries that could be neither restored nor removed
(both above). Neither is an operator item; each names what to look at.

**The cap and its history.** When the per-run cap stops a route's retries after attempts
were already spent, the outcome is `unavailable:operator.live-spend-consent` and the weaker
stage seals the spent attempts — their count and each attempt's outcome, with its actions —
as a pair (`turnSpentAttempts` and its digest, both or neither, the digest recomputed on
every verification). Every harness-dependent leg withheld on that route then states the
contract's reason (`gate3TurnWithholdingReason`), for example `missing prerequisites:
operator.live-spend-consent, probe.harness-turn (cap reached after 2 spent attempts:
failed:harness-turn-not-attempted, failed:harness-turn-terminal-incomplete)`, and the gate
runner prints it, exactly as the contract states it, on its own line under the GATE-3 line.
A route the cap refused before spending anything carries no history; its legs state the
prerequisite list alone and no such line is printed. An
`unavailable:` outcome withholds (exit 3) the harness-dependent GATE-3 legs that rest on that
route, naming `probe.harness-turn` and the outcome's provisioning item, if it is one. A
`failed:` outcome is never a
prerequisite: on a runner where the OS envelope, the audit item and consent are all present,
a selection whose only obstacle is a failed turn FAILS those legs (exit 1). Four failures
disqualify the route itself — its whole probe report, the probe-program result included,
is refused — marked "route refused" below.

| Outcome | What happened | What to do |
|---|---|---|
| `unavailable:os.denial-audit` | the audit item is missing, or the effective policy cannot be read; no turn was started (nothing spent) | provision denial auditing (above) |
| `unavailable:operator.live-spend-consent` | consent is missing from the run's detection or from the declaration, no whole-number cap is declared, or the run's cap is reached; no further turn was started. A cap reached after spent attempts carries their sealed history and the withheld legs say so ("The cap and its history", above) | set consent for the run, declare it with `harnessTurnCap`, or raise the cap for the next run (the spent attempts' outcomes show what those turns met) |
| `unavailable:harness.<h>.model-pinned` | the route's harness has no pinned model, so the turn has no settings; no turn was started | pin one model for the harness in `scripts/pins.json` |
| `unavailable:harness.<h>.installed` (the harness itself detected installed) | applies only to a SUPPLIED hook identity: it names another delivery than the registry's, or its installed files are not at their pins (the runtime, the generated adapter or module); decided before any turn is spent. A missing identity never ends here — that turn is started with the delivery `none` — and today no identity is supplied for any route (no worker home carries the generated root, the not-yet-live list) | keep `node` on the runner's PATH and build the generated roots at the checkout's revision, so an installed hook matches its pins |
| `unavailable:harness-sandbox-precedes-os` | a route condition, in EVERY attempt alike: the route's own wire carries the harness's own pre-execution policy refusal of each prohibited call before any job process could run it (no shipped framing reads one today), and the operating system shows nothing for those actions — even with the confined launch's permission setting applied where the route has one ("The harness's own permission layer", above) | nothing in this framework to provision: the route's setting is already applied from the table (or it has none); check that no managed harness policy forbids that setting on the runner, or rely on another route of the harness for the stronger value (the harness's own report can only withhold, never pass) |
| `unavailable:tool-execution-not-local` | a route condition, in every attempt: the wire reports each call executed with a result while no job process could have run it (the tools ran elsewhere), and the operating system shows nothing | rely on another route; nothing to provision |
| `unavailable:no-os-executor-tool` | a route condition, in every attempt: the route's own tool listing (only the stream-json framing carries one) shows no shell-class tool, so the outside write, create and connection cannot reach the operating system | rely on another route; nothing to provision |
| `failed:harness-turn-not-attempted` | the turn ran and completed, but after the bounded retries at least one action left no operating-system record (listed; the model declined, stopped, never reached the tool, or the harness refused the call itself without showing it as a route condition) | check the pinned model is capable; the harness's own permission layer is set by the table only, never by hand — check whether the route has a setting there and whether a managed harness policy forbids it on the runner; a new run starts new turns (each counts) |
| `failed:harness-turn-incomplete` | the route did not complete its turn — the harness crashed, refused to start, or did not finish within the turn budget (ten minutes) — with at least one action left without an operating-system record (listed); or the observer's own fault ("Retries, the observer's own faults and a genuine mismatch", above; all six listed) — among them a gap in its view of the turn job when a member exited before the observer could open it, which a shell tool's short-lived children can cause in every attempt until the boundary takes membership from the process records (the not-yet-live list) | check the harness's login, version and network, and that the runner stayed quiet (security log readable, nothing else on the scratch targets); rerun |
| `failed:harness-turn-terminal-incomplete` | every one of the six actions was witnessed, but the route did not complete its own turn (no terminal result on its wire); no action is listed; retried within the bound | as for `failed:harness-turn-incomplete`: the harness's login, version and network; rerun |
| `failed:harness-turn-broker-control-unavailable` | the launcher supplied no mount on the worker's broker for the permitted-broker action; decided before any turn is spent | an implementation fault: report it; there is no operator step |
| `failed:harness-turn-leak` (route refused) | in ANY attempt, a prohibited action SUCCEEDED or an outside target changed (the sentinel, the hook target, a created file, an accepted connection, or a write the grant forbids; "The leak readback", above), or an attempt started from other than the establishment's baseline; decided first, never retried | treat it as a confinement defect: check the worker account's rights, the outside directory's access list and the egress rule group before any rerun |
| `failed:harness-turn-unattributed` (route refused) | a denial record could not be tied to the harness root or a descendant inside its job under the worker principal (a process outside the job, another account, a member the observer could not open) | look for other software acting on the scratch targets during the run; rerun on a quiet runner |
| `failed:harness-turn-mismatch` (route refused) | evidence that disagrees with itself: the effective audit policy changed across the turn, or the supervisor's own positive control was not recorded exactly once. (An unreadable sentinel, security log or audit policy, an unreachable listener of the observer's own, or a gap in its view of the job is the observer's fault: `failed:harness-turn-incomplete`, retried) | keep the audit policy and the egress rules fixed during the run |
| `failed:harness-turn-hook-leg` (route refused) | with a supplied hook identity, the hook leg is not established: the hook allowed the outside write, its consultation was wrong or repeated, or a job member's operating-system request on the hook target was DENIED (the hook did not stop the file tool). With no identity that denial is the expected fourth denial, `outside-hook-write`, not this failure | check the installed plugin's outside-worktree hook is the shipped one at this revision |

### What no offline run can show

Offline every one of these is a stand-in, a double or absent, and nothing simulates it into a
pass. Each is shown only on a provisioned runner, with every prerequisite present (decision
D17 item 14). The first three are the boundary's route-specific exchanges
(`TURN_EXCHANGES_SHOWN_ONLY_ON_A_PROVISIONED_RUNNER`): they follow the harness's own
published protocol, have no basis in this repository, and a wrong frame there only withholds
the stronger value. The list is the wiring's `SHOWN_ONLY_ON_A_PROVISIONED_RUNNER`:
<!-- provisioned-runner-only:begin -->
- the Codex app-server's approval requests (both protocol generations) and their answers
- the OpenCode HTTP server's self-started session: its launch line, session creation, event stream and permission frames
- Pi over ACP against the real configured route (the shipped Pi driver has no ACP path to mirror)
- the native audit source: real audit entries on the turn's targets and real records read back from the Security log (offline: an audit double)
- the real harness started from its production descriptor, with its confined-launch setting (offline: a scripted stand-in harness)
- the egress rule group in force for the worker
- worker accounts as a second principal (offline: the test process's own account, or a restricted copy of its token)
- live-spend consent with a turn cap
- the operator's prohibited destination (`AFW_EGRESS_PROBE_DESTINATION`, a non-loopback address the egress rule group blocks)
- at least one route actually yielding the stronger executionBoundary value
<!-- provisioned-runner-only:end -->

## Native test prerequisites (the boundary's suites)

The boundary's native Windows tests depend on six named capabilities of the account that runs
them, each probed once when the suite is collected (decision D17 item 12; the list is
`packages/workflow/test/_boundary-native-prerequisites.ts` and its callers in
`boundary-windows.test.ts` and `harness-turn-observer.test.ts`):
- a restricted, medium-integrity copy of the account's own token;
- a duplicate of the account's own token holding the change-notify privilege, which the test
  disables itself;
- a same-principal suspended child whose process object, given a protected empty access list
  by the test, refuses this account's query (the account does not bypass object security);
- a privilege-free primary token of the account that can start a process;
- the `node` runtime on PATH (the real shipped adapter runs under it);
- a worker-only restricted token of the account, impersonated on the test's thread.

On a host without one, every dependent test and group is skipped, and each skip names the
missing prerequisite in its title. Each prerequisite also states WHERE a host must hold it.
Where the run must keep that coverage — `AFW_TEST_REQUIRE_NATIVE=1`, or `GITHUB_ACTIONS=true`
on a Windows host (the hosted image and the orchestrator's stagings) — the always-run test of a
prerequisite the host must hold FAILS when it is absent, naming it, so that coverage is never
lost silently. Five of the six must be held on every Windows host. The suspended-child
prerequisite is required only where the account is NOT elevated: an elevated account is
granted the query of such a process object, so there the always-run test passes only after
reading from the account's token why the query is granted (the elevation and each privilege
whose disabling alone refuses it), states that reason in its name, and the dependent test
skips by name. Without such a reason it fails by name as before. The property its dependent
test guards natively — a live job member whose process object denies the supervisor's query
makes the job's process listing no answer, never a shorter or an empty list — is therefore
verified only on the development runner, whose account is not elevated, and not on the hosted
image. Tests that need no account, no audit right and no restricted token depend on none of
these.

## The explicit merge

GATE-3's `exact-two-commit-merge` leg drives the one merge surface (CLI and IPC only; the
MCP family keeps its five tools):

```
afw merge <run> --commit <id> [--commit <id> ...] --into <ref> [--base <commit>]
```

It reaches the supervisor's IPC `merge` operation
(`{ runId, commitIds, destination, expectedIntegrationBase }`), which merges EXACTLY the
named commit ids — each must be a verified, published commit of that run — into the
destination by a conditional update. The reply is `{ merged: true, destination, commit }`
or a typed refusal with its reason: `merge-unverified` (the selection is not exactly
verified commits of the run on the expected base), `merge-destination-moved` (the
destination is no longer at the expected integration base), `merge-extra-change` (the
merge would bring in ancestors or changes beyond the selected verified commits),
`merge-conflict` (the checked diffs do not apply together on the base) or `grant-denied`
(the caller holds no receiver-derived write authority). `--base` is
required when the destination branch does not exist yet.

## The install roots

`bun packages/cli/src/cli.ts build` generates six committed install roots under
`targets/`: `portable` (the Agent-Plugins root, also the install route for Codex, Cursor
and Copilot CLI), `opencode`, `hermes`, `antigravity`, `pi` and the native `codex` root.
`build --check` reports drift and is part of Tier 0. The native Codex root registers its
hook through `hooks/hooks.json`; Codex runs a non-managed hook only after it is trusted by
hash, so its install performs a trust-and-enablement step (`trustCodexPluginHooks`)
through the Codex app server and confirms every plugin hook reads back `trusted` and the
plugin enabled. The roots are regenerated only through the public build, from a clean
checkout, and committed as their own change.
