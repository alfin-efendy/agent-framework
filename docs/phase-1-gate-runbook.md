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
  once; its launcher is the only launcher every production transport, the ACP peers, the
  probe sessions and the gate legs open through, and its broker principal resolver serves
  every daemon. The `afw daemon` entry composes the same boundary for the detached
  supervisor.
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
  `NOT_YET_LIVE` in `tests/acceptance/lib/phase1-wiring.ts`, reproduced here and checked
  entry for entry by the offline self-test; until an entry is live its instrument reports
  its honest stop (a missing implementation naming the owner, or the definite fact "no
  channel") — never a pass, never "unobserved":
  <!-- not-yet-live:begin -->
  - **harness-worker denials — the witnessed harness turn that gives a route the stronger
    executionBoundary value** (W6-OSB-B): live when the boundary ships the harness-turn
    route exercise and the composition supplies the launcher's harness-turn verifier; until
    then the seven harness-dependent GATE-3 legs (narrowed-grant-os-denial,
    writers-two-harnesses, negative-writers, interrupt-race-resumers, exact-two-commit-merge,
    cross-model-live, same-family-rejected-live) stay withheld on probe.harness-turn on ANY
    runner, provisioned or not — a missing implementation, not an operator item.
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
  <!-- not-yet-live:end -->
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
`os.issuance-store-protected`; per harness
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

**Not an operator item — a missing implementation first.** No production path produces
harness-worker denials yet (the witnessed harness turn that gives a route the stronger
executionBoundary value): the Windows composition's launcher has no harness-turn verifier
and the boundary has no harness-turn route exercise. Until the boundary unit ships both and
the composition wires the verifier, the derived prerequisite `probe.harness-turn` cannot be
met, so the seven harness-dependent GATE-3 legs (narrowed-grant-os-denial,
writers-two-harnesses, negative-writers, interrupt-race-resumers, exact-two-commit-merge,
cross-model-live, same-family-rejected-live) stay withheld on `probe.harness-turn` on ANY
runner, provisioned or not, with consent or without — and the Phase-1 exit gate cannot pass.
No provisioning below changes that. The offline self-test derives this from the composed
launcher and the boundary's route exercises and fails if the not-yet-live list says
otherwise.

- **Worker identities and the OS envelope** (`os.*`): the low-privilege worker accounts,
  their SIDs, their credentials in the runner's OS credential store (referenced by name
  only), the process-creation right, and the per-worker egress rule group.
  `bun run scripts/provision-check.ts` names exactly what is missing (exit 3 until all
  are present). `AFW_EGRESS_PROBE_DESTINATION` must name a non-loopback address of the
  runner that the egress rule group blocks for the workers.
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
  the operator declares provisioned (never committed, no secrets). A declared item that
  detection finds missing is a regression (exit 1).
- **Pins.** Harness versions and one cheap capable model per harness in
  `scripts/pins.json` (a `null` slot withholds that harness's routes). Codex 0.172.0 is
  installed on the designated runner but `harnesses.codex.version` is still `null`.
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
- **Third-family reviewer.** A reviewer of a family outside `{anthropic, openai}`
  reachable through a Phase-1 route (for example an OpenCode no-login free model of
  another family), with its family in the trusted model table.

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
