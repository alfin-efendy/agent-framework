# Phase 1 — Waves 6 and 7: build-ready plan (GATE-2, GATE-3, the gate runner)

Companion to `docs/specs/phase-1-workflow-runtime.md` (authoritative) and to
`docs/plans/phase-1-implementation-plan.md`, whose wave/owned-path discipline (sections 0.1–0.4)
this plan reuses unchanged. It **supersedes the task partition** of W6-ACC and W7-GATE in that
plan. The re-partition is needed for two reasons. First, a survey of the shipped tree found
Phase-1 **deliverables that no task owns** (section 0.2). Second, the acceptance and runner work
splits into parallel agents only if a small contract round comes first. This document writes no
implementation code. Each task section is a self-contained brief for one build agent.

All work is original (Apache-2.0), English only, LF endings, no machine-specific path, no
committed secret. Credentials are bring-your-own and referenced by name only. Heavy and runtime
state resolves under `AFW_WORK_ROOT`, which is external and off the system drive. GATE-2,
GATE-3 and `bun run gate` run only on the designated Windows runner. Hosted CI runs offline
suites only (OQ-1).

---

## 0. Baseline (re-check against the Wave-5 closing HEAD before dispatch)

### 0.1 What exists and is extended, never rewritten

- **Phase-0 acceptance runner** `tests/acceptance/run.ts` (explicit imports, one result per id,
  exit 0/1/2/3), its `lib/*` hosts/exec/git/mcp helpers, and the G-A…G-E gates. These stay
  runnable and unchanged in behaviour.
- **Phase-0 gate runner** `scripts/gate.ts` → `tests/gate/lib/{run-gate,report,review,capabilities,ci-config}.ts`.
  The executor is injectable and has fail-closed review consumption. The Phase-0 path stays
  runnable.
- **Schemas** (`packages/schemas`). `gate-report` is **already a phase-discriminated union**: the
  Phase-0 branch, plus a Phase-1 branch with exactly GATE-1..3, eight drivers, 21 inventory items,
  Windows/Linux fixture evidence and `aggregateUnsupported`. `probe-report` has three outcomes
  (`exercised` | `unavailable` | `failed`). `capability-record` has witnesses and a
  `probeReportRef`. `harness-tools-registry` has non-empty provenance. `src/evidence.ts` already
  verifies the evidence semantically:
  - `routeEvidenceError` checks the digest, the receipt chain, `requiredActions()` per dimension,
    `checkBoundary` and `checkInjection`;
  - `verifyCapabilityEvidence` checks the record ↔ report link and forbids an unexercised
    `observed`;
  - `verifyHarnessToolsEvidence` checks that registry rows equal the tools of exercised routes;
  - `gate1EvidenceError` checks the platform/revision/digest binding and the report digest.
- **Runtime**:
  - `OsBoundaryLauncher` defines the per-attempt descriptor, broker lease, fence source, bootstrap
    verification and cross-run control probe.
  - Its backend interfaces are `WorkerIdentitySource`, `ConfinementApplier`,
    `ConfinedBootstrapRunner`, `ProcessFenceObserver` and the private `ConfinedChildCreator`.
  - `PerWorkerBrokerEndpoint` is in place.
  - The eight production drivers are in place, with route tables and real wire transports.
  - The commit service (`captureCandidate` → verify → CAS promote → `merge`) is wired into live
    writer settlement (`settleFencedWriter`).
  - Same-user OS-local IPC is in place, and so is the offline cross-process detachment proof
    (`os-local-detached.test.ts`).
- **GATE-1 runner** `tests/conformance/runtime/run.ts` (`runGateFixtures`, revision-bound).

### 0.2 Gaps found (deliverables, not provisioning; per spec §14 none may surface as `unsupported`)

| # | Gap | Evidence in the tree | Owner here |
|---|-----|----------------------|------------|
| G1 | The Windows confinement backends (child creator, applier, bootstrap runner, fence observer and broker principal resolver) are not implemented. The launcher reports them as "Wave 6 …" prerequisites. | `boundary/os-launcher.ts` `missing()`; `#creator` is never installable | W6-OSB |
| G2 | No production path uses the launcher. The daemon's default boundary is the in-process policy double, and `afw daemon` passes no launcher. `bindWriterAssignment` passes `fenceSource: undefined`. No production `DriverContext` (broker, fallback authorization) is built, and the ACP peer is a placeholder. | `daemon.ts` header; `supervisor.ts` `bindWriterAssignment`; `cli.ts` daemon branch | W6-WIRE |
| G3 | There is no authorized explicit-merge surface. `CommitService.merge` exists, but no supervisor, IPC or CLI operation exposes it. GATE-3 requires an explicit merge of exactly two verified commit ids. | `contracts/commit-service.ts`; no `merge` op | W67-CONTRACT (shape), W6-WIRE (impl) |
| G4 | Cross-model family resolution and observed-identity stamping exist only in the pattern's test host. The runtime has no `peer` option and no observed-model field. | `plugins/afw/test/patterns.test.ts` vs `sandbox/**`, `supervisor.ts` | W67-CONTRACT, W6-XMV, W6-WIRE |
| G5 | The §16.3 emitters, validators and installs are unassigned. Only `portable` and `opencode` exist. Hermes, Antigravity and Pi native emitters with their loader fixtures and validators, the Hermes install scanner, the Codex native-hook trust step, the conditional native Codex emitter and the Codex/Cursor/Copilot CLI portable installs are all missing. | `packages/build/src/registry.ts`; Phase-0 spec §17.1 | W6-EMIT |
| G6 | The runner wiring is broken. `gate:probes` and `gate:cross-harness` call `run.ts --only GATE-2/3`, which today exits 2 (unknown id). GATE-1 writes no fixture-evidence artifact, and its self-test controls are not reported separately. CI runs neither `gate:fixtures` nor `tests/gate`. The ci-config hosted-acceptance pattern also matches `bun run gate:fixtures`. Nightly requires `gate-report.json` even on exit 3. | `run.ts` `normalizeId`; `ci.yml`; `ci-config.ts` `HOSTED_ACCEPTANCE`; `nightly.yml` | W7-EVID, W67-INT |
| G7 | The Phase-1 report shape cannot bind evidence. A driver outcome has no link to its probe reports and no `failed` state. Gates carry no legs, so the schema cannot check that an `unsupported` gate rests on a real leg with a named prerequisite. | `gate-report.schema.json` `driverOutcome`, `phase1Gate` | W67-CONTRACT |
| G8 | Review consumption does not check the observed reviewer identity against the declared family. An unknown family is accepted, and the producer family is a single environment string. | `tests/gate/lib/review.ts` | W7-GATE |
| G9 | Pins are missing. Agy, pi, hermes and copilot have no harness pins, and every probe model id is `null` (OQ-2). | `scripts/pins.json` | W67-CONTRACT (slots); operator (values) |

### 0.3 Standing environment facts

The designated Windows runner has no provisioned low-privilege worker accounts and no confined
bootstrap. On that runner every leg that needs real OS confinement or cross-principal authority
is reported `unsupported` (exit 3) with its exact prerequisite. GATE-2 still requires a schema-valid
result for every driver and forbids any fabricated `observed`. Paid legs need explicit operator
consent (`AFW_ACCEPTANCE_LIVE_MODELS=1`).

---

## 1. Orchestration

**Rounds.** The rounds run strictly in sequence, so a path may change owner between rounds but
never within one.

- **Round A** (serial, one agent): W67-CONTRACT publishes every cross-task seam.
- **Round B** (parallel, ten agents): the W6 and W7 tasks below, on disjoint paths. They compose
  only through the Round-A contract and existing exports. No Round-B task imports another
  Round-B task's new code.
- **Round C** (serial, one agent): W67-INT is the only place where concrete Round-B modules are
  imported together. It owns the barrels, the gate registry and the runner wiring, and runs the
  integrated gate.
- After Round C comes the independent cross-model review (section 11), then fixes by each path's
  owner, then commit.

**Ownership (every path has exactly one owner per round).**

| Task | Round | Owns |
|------|-------|------|
| W67-CONTRACT | A | `packages/schemas/**`; `packages/workflow/src/contracts/**`; `packages/workflow/src/drivers/types.ts`; `packages/workflow/src/index.ts` (contract exports only); `tests/acceptance/lib/phase1.ts` (new); `scripts/pins.json`; `packages/workflow/test/contracts.test.ts` |
| W6-OSB | B | `packages/workflow/src/boundary/**` (incl. new `boundary/windows/**` and `boundary/index.ts`); `packages/workflow/src/execution-boundary.ts`; `scripts/provision-check.ts` (new); `packages/workflow/test/{boundary-windows,boundary-provisioning,execution-boundary,boundary-probe}.test.ts`; `packages/workflow/test/_boundary-doubles.ts` |
| W6-WIRE | B | `packages/workflow/src/supervisor/**`; `packages/workflow/src/daemon.ts`; `packages/workflow/src/{commit-service,writer-verification,checker-runner,candidate-tree,worktree}.ts`; `packages/cli/src/{cli.ts,service.ts,supervisor-client.ts,acp-transport.ts,acp-result-server.ts}`; `packages/workflow/test/{confined-dispatch,merge-op,supervisor,fenced-writer-settlement,composition,commit-service}.test.ts`; `packages/workflow/test/_confined-doubles.ts` (new); `packages/cli/test/{acp-transport,cli,ipc-cli}.test.ts` |
| W6-XMV | B | `packages/workflow/src/sandbox/**`; `packages/workflow/src/drivers/**` except `types.ts`; `packages/workflow/src/routing/**` (new); `plugins/afw/**`; `packages/workflow/test/{sandbox,preflight,drivers-native,drivers-acp,drivers-tool,tool-wire,drivers,model-family}.test.ts` |
| W6-EMIT | B | `packages/build/**`; `targets/**` (generated only through `afw build`); `tests/conformance/targets/**`; `tests/conformance/loader/**` |
| W6-PROBE | B | `tests/acceptance/gate2/**`; `tests/acceptance/gate2-selftest.test.ts` |
| W6-DIM | B | `tests/acceptance/dimensions/**`; `tests/acceptance/dimensions-selftest.test.ts` |
| W6-X | B | `tests/acceptance/gate3/**`; `tests/acceptance/gate3-selftest.test.ts` |
| W6-DETACH | B | `tests/acceptance/detached/**`; `tests/acceptance/detached-selftest.test.ts` |
| W7-GATE | B | `tests/gate/lib/{run-gate-phase1,report-phase1,inventory,review,args}.ts`; `tests/gate/{run-gate-phase1,report-phase1,inventory,review}.test.ts` |
| W7-EVID | B | `tests/conformance/runtime/run.ts`; `tests/conformance/runtime/fixtures/_fixture.ts`; `tests/conformance/runtime/gate1-evidence.test.ts` (new); `.github/workflows/{ci,nightly}.yml`; `tests/gate/lib/ci-config.ts`; `tests/gate/ci-config.test.ts` |
| W67-INT | C | `tests/acceptance/run.ts`; `tests/acceptance/lib/types.ts`; `tests/acceptance/gates/{gate-2-probes,gate-3-cross-harness}.ts` (new); `tests/acceptance/lib/phase1-wiring.ts` (new); `tests/acceptance/offline-selftest.test.ts`; `scripts/gate.ts`; `packages/cli/src/cli.ts` (daemon branch only); `packages/workflow/src/index.ts` |

**No manifest changes are expected.** No `package.json` or `bun.lock` edit, and no new
dependency (`bun:ffi` is built in). The existing script names (`gate`, `gate:fixtures`,
`gate:probes`, `gate:cross-harness`) are the entry points. If a task finds it needs a dependency
or a new script, it stops and raises it to the orchestrator. Manifests, pins and the lockfile
have one owner.

### 1.1 Orchestrator decisions (binding for every W6/W7 task)

These resolve the three open questions in section 10. A task that finds a conflict between
this section and a later section follows this section and raises the conflict.

1. **G1–G5 are Wave-6 deliverables.** W6-OSB, W6-WIRE, W6-XMV and W6-EMIT are accepted as
   specified. Per spec section 14 a missing implementation surfaces as a **failure**, never as
   `unsupported`; only a missing runner-side prerequisite (an unprovisioned worker identity,
   an absent harness, missing operator consent) may surface as exit 3 with its exact
   prerequisite named. **Process-creation mechanism:** the primary Windows backend is the one
   spec sections 1.3 and 16.1 (Decision 5) state — a restricted Job Object plus **distinct
   low-privilege local worker identities** (mechanism (a)). Worker-identity credentials are
   referenced from the runner's OS credential store and never enter the tree, journals, argv or
   logs. The backend interface stays pluggable so mechanism (b) can be added later without a
   contract change. The operator provisions the identities; `scripts/provision-check.ts` names
   exactly what is missing. Until provisioned, the real confinement and cross-principal legs
   report exit 3.
2. **GATE-2 pass rule = section 5 as written.** A missing runner-level item gives exit 3; a
   harness the operator **declares** provisioned must reach `exercised`; an undeclared absent
   harness stays an honest `unavailable` and does not block the pass; a declared item that
   turns out missing is a **failure**. **Declared harness list for the designated runner:**
   `claude-cli` (Claude Code), `codex-exec` (Codex), `opencode` (OpenCode) — the three already
   proven live on this runner (the loader conformance exercises Claude Code and OpenCode live;
   Codex CLI is in verified use). The remaining five drivers are undeclared until installed.
   **Pins:** paid probes use the cheapest capable pinned model per declared harness; the
   OpenCode pin is one of its no-login free models, read from the installed harness at
   provisioning and then fixed. All pins live only in `scripts/pins.json` with a one-line note.
   **Live spend:** `operator.live-spend-consent` defaults to **not granted**; without it every
   paid probe reports exit 3 with that prerequisite named. The operator grants it explicitly
   for the real acceptance run. Nothing in these waves spends the operator's paid quota by
   default.
3. **Independence of the sign-off.** (i) The two-pass flow is adopted: `bun run gate` writes an
   unsigned candidate report; `bun run gate --finalize <candidate> --review <file>` validates
   the review against that candidate's revision and evidence digest without re-running probes.
   (ii) The producer-family **set** is derived from commit trailers over the phase range
   (`Produced-By-Family: <family>`, one line per contributing model family), with a one-time
   attested backfill for commits that predate the trailer (the Wave 1–4 commits whose messages
   record Codex self-fixes carry both `anthropic` and `openai`). (iii) Because the Phase-1
   producer set is `{anthropic, openai}`, the **final verification record requires a reviewer
   from a third family**, verified by the observed identity the W6-XMV resolver reports — not
   by a declared label. The natural candidate is an OpenCode no-login free model of a
   non-Anthropic, non-OpenAI family. If no third-family reviewer is reachable at finalize time
   finalize reports exit 3 with `review.third-family-unavailable` when the gates record no
   failures. A supplied same-family or unknown-family review is rejected with exit 1.
   Codex reviews remain the interim per-wave quality gate. The final record requires the
   independent reviewer.
4. **Re-baseline first.** W67-CONTRACT re-checks section 0 against the Wave-5 closing HEAD
   before publishing the contract and records any G2 item the Wave-5b commits already closed.
5. **Wave-5b residuals folded into Wave-6 briefs** (small, known, not yet done; each owner adds
   them to its acceptance criteria):
   - **W67-CONTRACT:** hoist the structural `MeteredRoute` shape (`metered`, `enforcesOutputCap`,
     `usageOf`) from `supervisor/budget-metering.ts` onto `AgentDriver` in `drivers/types.ts`
     (optional fields) and export it from the barrel, so routes declare metering by contract
     rather than structurally.
   - **W6-WIRE:** a reported output-cap **overrun fails the call** (spec 4.3) — today the ledger
     only disables the route's cap claim; charge usage on worker **failure** settlements that
     carry a numeric reading (today only success settlements are charged, which is conservative
     but under-counts spend); F27's Workflow-compatible mode is asserted on the ledger only
     because the supervisor opens standalone turns — the host-usage feed it needs is a GATE-2
     probe (W6-PROBE/W6-DIM, spec 6.2), so W6-WIRE only wires the admission path for a probed
     feed and leaves the live proof to GATE-2.
   - **All writer paths:** a writer with `timeoutMs` must now finish capture -> verify -> publish
     within the step deadline (its durable `deadlineAt` is the step deadline); a pending
     best-effort writer keeps its scheduler slot until reconciled (spec 6.6). Tasks that drive
     writers (W6-X, W6-WIRE) size timeouts accordingly and never release a pending writer's slot.
   - **W6-WIRE (recovery residuals from `supervisor/writer-recovery.ts`):** (i) wire the
     provider-acceptance half of F41 through the live dispatch — call `prepareOperationRecovery`
     at dispatch with the selected route's verified probe report and the `onBackendHandle`
     callback, and add the lookup path at `resume` (the probe report itself comes from W6-PROBE;
     until a route is probed the live half honestly reports its prerequisite); (ii) record the
     tainted-run FRESH checkout path durably in the dispatch record, so a writer re-homed by
     `WriterDeadlines.checkoutFor` is reconciled on resume instead of blocking fail-closed;
     (iii) a RECOVERED writer currently settles with `usage: {}` — charge its last authenticated
     reading (or fault a metered route) instead of losing the spend; (iv) reload pending
     replacement items at supervisor startup so a fresh supervisor does not raise a duplicate
     pending row; (v) the CLI `result` verb prints the relayed `logs` (the IPC `result` op and
     MCP `workflow_result` already carry them, redacted).
   - **W6-X / GATE-3:** the F41 two-resumer race is proven in-process (two `Supervisor`
     instances sharing the SQLite run lock); the cross-PROCESS race is a GATE-3 leg.
   - **W67-CONTRACT / W67-INT (optional, low priority):** the journal append is now
     incremental (the O(n^2) is gone), but each append still pays ~3.4 ms to reopen and
     re-scan the file on this host; a persistent read handle would remove it but needs a
     public `Journal.dispose()`/close contract and care on Windows (an open handle blocks
     deleting the run directory). Decide at the contract owner; do not add it ad hoc.
6. **Round-B briefing notes from the Round-A hand-back** (binding where they name a task):
   - **Route enumeration:** W6-PROBE codes only against the injected `RouteEnumerator` on
     `Phase1Context` (Round-A seam); W6-XMV exports the concrete enumerator from its own
     `drivers/index.ts` (shipped-table order, `routes[0]` primary, names matching
     `^[a-z0-9][a-z0-9._-]*$`); W67-INT wires it. No Round-B task imports another's code.
   - **One probe-leg rule:** W6-PROBE builds legs and W7-GATE validates them through the
     single exported `probeLegOf(...)` (Round-A); neither re-implements the mapping.
   - **The required GATE-2 `inventory` leg** is produced by W7-GATE / Round C; W6-PROBE
     self-tests that aggregate GATE-2 stub it explicitly (never silently omit it).
   - **W7-GATE at finalize:** the review is accepted only through the Round-A **trusted
     review receipt / injected verifier**: the reviewer's model identity is taken from the
     reviewer run's own TRANSPORT-observed settlement evidence (never from a string in the
     review file), resolved to a family through the W6-XMV resolver, and bound together with
     the verdict to the candidate's exact revision and evidence digest. Re-classifying a
     self-asserted identity string is not acceptance (contract review B1). Derive
     `producerFamilies` from the `Produced-By-Family:` commit trailers over the phase range
     (plus the attested backfill in §1.1 item 3) through the exported pure function; a
     reviewer family inside that set, an unknown family, a stale binding or a failed verdict
     each reject with its own reason. Compute `evidenceDigest` with `evidenceDigest()` over
     the report minus `evidenceDigest` and `independentVerification`.
   - **`supervisor/cross-model.ts`** (added by the Wave-5b authority fix) uses plain-string
     families: W6-WIRE moves the call site onto `ModelFamilyResolver`, `admitCrossModelPair`
     and `observeCrossModelReply`; W6-XMV supplies the concrete resolver. Stamp names already
     agree (`__resolvedFamily`, `__observedFamily`, `__observedModel`).
   - **Docs:** the IPC/CLI `merge` operation and the new Phase-1 report fields (legs, routes,
     `phase1Verification`, provisioning vocabulary) are not yet described in any spec/README
     text; **W67-INT** owns that documentation update in Round C (same commit as the wiring),
     under the instruction-contract lint.
7. **Round-B dispatch order (binding; amended after contract re-review #3).** The contract's
   Round-B gate is applied per SEAM rather than per round: a task starts as soon as every seam
   it consumes is `ok` in the latest contract review. After re-review #3 (feeac3e) that means
   **W7-EVID** (GATE-1 evidence shape, self-test list, CI config) and **W6-WIRE** (merge op,
   resolver + stamps, metering, review receipt; its `ProbeSessionFactory` deliverable is done
   LAST against the then-current contract) start immediately; **W6-XMV** starts once the
   capability-record policy fix in `drivers/**` is committed; **W6-EMIT** (its seams — inventory
   classes, the Codex exemption witness, the build registry — became `ok` in re-review #4) and
   **W6-OSB** (the PRODUCER of the launcher-owned trusted control observation re-review #4 B1
   requires; it must not edit `boundary/os-launcher.ts` while the contract owner holds the
   issuance code there) start after re-review #4; **W6-PROBE, W6-DIM, W6-X, W6-DETACH and
   W7-GATE** (direct consumers of the standalone-aggregation, candidate, handoff-binding and
   finalize verifiers still `loose`) start only after the round-5 contract fix (by the reviewing
   family itself) and re-review #5 are sound. The budgeted-replay fix below is committed
   (cf10c30), so W6-WIRE's prerequisite is met. Cross-family review is applied PER COMMITTED
   UNIT, in parallel with the remaining Round-B work, rather than only at Round C: each landed
   unit (W6-XMV df87ef5, W6-WIRE 229f5f9, then W6-EMIT, W6-OSB and the rest) gets a read-only
   review by the other family whose findings are routed to the unit's current owner (the W6-WIRE
   residuals pass W6-WIRE-B owns the supervisor paths after 229f5f9); Round C still runs the
   integrated review over the assembled whole.
   Re-review #5 (d8ca896) left ONE blocker, confined to one cluster — standalone GATE-3 aggregation
   in `tests/acceptance/lib/phase1.ts` admitting an `unavailable` fallback that contradicts the bound
   provisioning snapshot (or a snapshot marking consent missing) — plus a minor on two plan passages;
   seam names were stable (17 `ok`, 3 `loose` in that cluster). The round-6 fix (reviewing family)
   runs in parallel with the remaining Round-B tasks: W6-DIM consumes no loose seam and starts at
   once; W6-PROBE, W6-X, W6-DETACH and W7-GATE start with the consuming deliverable (summary /
   evaluator / provisioning context / two-pass sign-off) ordered LAST, are told the blocker verbatim,
   and are re-verified against the round-6 verifier before their commits.
   The first per-unit cross-family review (W6-XMV df87ef5 + W6-WIRE 229f5f9) returned
   needs-rework: four blockers in the supervisor paths (replay and fenced writers bypassing the
   observed-family decision; installed MCP status/progress skipping live reader authorization;
   native driver preflight without its production context; probe sealing able to attest a route the
   configured adapter did not resolve), seven majors and four minors. They are routed to the current
   owners — W6-WIRE-B (supervisor, daemon, commit service, CLI transport) blockers first, and a
   W6-XMV-B pass for the sandbox `peer` preflight forms and the resolver's own-field validation —
   each fix landing with the laundering test the review names. Landed after that review: W6-EMIT
   (926a928 source, 96dac81 roots regenerated from a clean checkout) and W6-OSB (774fcb7); their
   cross-family review runs in parallel, including a confirmation of the launcher-side gaps W6-OSB
   reported for the contract owner (a round-7 contract pass follows round 6).
   Round B closed on the build side: every unit handed back and landed (W6-XMV, W6-WIRE, W6-EMIT,
   W6-OSB, W7-EVID, W6-DIM, W7-GATE, W6-X, W6-DETACH, W6-PROBE), followed by the per-unit review
   passes (W6-XMV-B, W6-EMIT-B, W6-OSB-B, W6-WIRE-B) and the round-7 adaptations of W6-DIM, W7-GATE
   and W6-PROBE. The second per-unit review (W6-EMIT + W6-OSB) returned five blockers; its
   launcher/schema items became contract round 7, and the consumers' remaining contract items
   (run-open enforcement minimum, cross-model pair by family, run-bound admission reads, the probe
   policy label, per-peer ACP provisioning items, the exercise kind and denial performer of the
   harness stage) became round 8. A consolidation pass W6-WIRE-C (supervisor, daemon, journal,
   budget, drivers, route exercises) closes the review leftovers and adopts the round-7 shapes
   before Round C. The first hosted CI run with every unit landed was green on windows-latest
   (all mandatory suites, the five acceptance self-tests included) and on ubuntu-latest passed the
   acceptance self-tests, GATE-1 evidence and the gate runner while three suites still carried
   POSIX-specific test defects, so every unit that spawns processes now verifies on both platforms
   before it hands back. Commits that leave the committed tree incoherent for their consumers
   (round 7, W6-WIRE-B) are held locally and pushed together with the consumers' adaptations and a
   clean-checkout regeneration of the install roots.
   Two lifecycle decisions were taken while closing the Round-B reviews, and bind the runtime and
   the fixtures alike: (a) **credential-created children require an ACTIVE parent execution** —
   spec 6.6 and 7.6 (shared parent resources; the active-attempt receiver check) support that
   reading, and honouring a terminal parent's credential would permit child creation after the
   parent's authority and resources ended; F22's setup and the MCP narrowing test keep the parent
   live while the child is created, F22's depth-negative keeps its refusal with a live child, and
   both child APIs inherit the trusted turn fields including their absence; (b)
   **`git-admin-denied` and `cross-run-denials` are OS-only legs** — they use the launcher-owned
   probe program as a harness-independent observer with the two live workers and do not require a
   declared exercised harness route (the writer and cross-model legs keep their harness and
   consent prerequisites); the confinement evidence contract is relaxed for exactly those two
   legs. The cross-family review of the five gate units (W6-DIM, W7-GATE, W6-X, W6-DETACH,
   W6-PROBE) returned three blockers, eleven majors and three minors — finalize signing after HEAD
   moved, the stock probe factory refusing the selected shipped route, the cross-run proof
   requiring a read-only worker to write, surplus dimension actions accepted by the shared
   verifier, duplicate routes and foreign drivers ignored by the standalone GATE-2 evaluator,
   restamped rehearsal records and serial resumers accepted by GATE-3, the detached handoff
   credited before the second client held it, substituted inventory tallies and incomplete
   conformance runs accepted at finalize, and the gate runner lacking an independent provisioning
   snapshot — routed to the units' owners, with the three contract items (exact action
   multiplicity, one independent revision-bound provisioning snapshot in the trusted gate inputs,
   the OS-only legs) as contract round 9.
   A third binding decision closes the harness-stage question: an exercised GATE-2 report whose
   harness stage records probe-program denials with the exact limitation is **valid and
   exercised**, with its executionBoundary dimension at the **weaker** value; the stronger value
   needs harness-worker denials performed in a witnessed harness turn; the GATE-3 real legs that
   depend on harness-worker confinement derive the exact prerequisite `probe.harness-turn` and
   require the stronger value and live-spend consent for a pass — so a candidate whose probes carry
   only probe-program denials finalizes with exit 3, never 0, while the offline GATE-2 rehearsal and
   an honest limited GATE-2 pass stay possible (contract round 10). Because contract rounds 4–10
   were produced by the reviewing family itself, the independent check of rounds 9–10 is run by the
   other family (an Anthropic read-only cross-check beside the OpenAI re-review); it found that the
   two OS-only legs still accepted stale, control-less issuances and that the harness-turn launcher
   path skipped the launcher's own checks — contract round 11 — before the chain is pushed. The
   Round-B runtime units (W6-XMV-B, W6-WIRE-B/C, W6-OSB-B, W6-EMIT-B) received their own cross-family
   review, whose findings (one shared supervisor-owned observer authority for the mixed-grant pair;
   the full issued assignment compared before any driver dispatch; the terminal-only ACP model; a
   stranded lease on a second-checkout failure; route key, mode and version validated before
   provisioning) go back to their owners before Round C.
   Contract round 11 closed both families' findings together: the two OS-only legs rest on
   control-backed issuances bound to the report revision and an attempt nonce (`cross-run-denials`
   additionally on the identical shared receipt-body seal), the leg-artifact verifiers receive the
   ordered issuances tuple, the harness-turn launcher path runs the strict checks of the weaker path
   with `controlObservationOfHarnessTurn` as the exported derivation, the run store is anchored to the
   exact peer registry entry under the daemon scope (`runRegistryWorkRoot`), both peer-read opt-ins
   must agree with both read slots, and the producer-attestation test follows HEAD. Every consumer
   adapted in its own commit (W7-GATE, W6-DIM, W6-X, W6-OSB-B, W6-PROBE, W6-WIRE-C). The same pair of
   independent checks then ran on round 11: the OpenAI re-review found the issuance pair order still
   taken from the artifact's own listing and an empty loaded-component list still issuing on both
   branches; the Anthropic cross-check confirmed every earlier substitution refused and found that the
   contract never compares what an OS-only artifact claims about its denials with a launcher-sealed
   observation (no sealed observation of the git-common-dir writes exists at all, and the cross-run
   seal does not require the peer-checkout read to have been attempted), that `ConfinementRecord` does
   not declare the nonce it is checked for, and that the run-store positive reply is not checked for
   content. These go to contract round 12 (the pair order bound by launcher evidence, the expected
   loaded components required at issuance, the plan tables asserted by the vocabulary test) and, for
   the denial-claim binding, to a contract change that seals per-issuance control observations the
   artifacts are then compared against, with the observer side (the git-admin control, the read
   content) owned by W6-OSB-B; the chain is pushed only after an independent verdict of `sound`.
   Contract round 12 then closed both lists in one pass: the issuance pair is ordered by the launcher
   (the OS-control attempt names the ordered worker pair and every issuance carries its worker), an
   OS-only artifact is the typed `OsControlConfinementRecord` whose denial claims are compared per
   issuance position with launcher-sealed evidence (a `GitAdminTrustedObservation` of both live
   workspace-write workers' denied writes into the git common directory and their own-checkout
   read-backs, bound by the launcher; the cross-run seal requiring the peer-checkout read to have been
   attempted and naming its observer), both launcher branches require the exact expected loaded
   component set before any issuance (the expected set comes from the issued profile's components
   plus the harness, minus exclusions — W6-OSB-B's shared check, committed first because the contract
   imports it), the run-store positive read must return the exact entry's bytes at sealing, the nonce
   is typed, and the vocabulary test asserts the §5/§6 tables. The consumers adapted again in their own
   commits (W7-GATE, W6-DIM, W6-X, W6-PROBE, W6-WIRE-C — whose probe-scoped daemon now registers every
   probe run so a real cross-run seal has a peer registry entry to measure), and W6-OSB-B delivered the
   native git-admin observation producer: the observer itself finds the common directory, starts a
   receiver as the issued principal inside a restricted job, requires each trial target absent before and
   after a denied exclusive create, reads the worker's own-checkout write back, and seals the ordered
   pair; the sealed target is the config write, the ref and object writes are measured and reported
   but not sealed; the denial itself is exercised for real only once the `os.*` items exist, so the leg
   stays an honest `unsupported` on this runner. Round 12 again received the independent pair of checks
   (the OpenAI re-review's first attempt was stopped mid-run by the provider's content classifier on
   neutral wording and was retried unchanged; the Anthropic cross-check ran in parallel). The OpenAI
   re-review of round 12 confirmed the order binding, the component admission, the registry read and
   every earlier refusal, and found three more gaps: a cross-run seal was accepted without the receipt
   bodies of the two reads it vouches for, the launcher sealed receiver evidence that recorded both a
   denial and a successful read of the same target by the same worker, and the broad confinement record
   type still admitted an OS-only mechanism without its attempt nonce — contract round 13, which also
   takes the Anthropic cross-check's findings on round 12 when they land. That cross-check confirmed
   every round-12 closure and found that the real launcher sealed cross-run observations which also
   recorded the denied access succeeding, that the git-admin seal held exactly one create trial per
   worker so the "objects, refs or configuration" denial rested on a single file creation, that an
   inherited configuration could remove the framework's own components from the expected set, and that
   the common directory was read at sealing from the worker's own writable repository pointer. Contract
   round 13 closed both lists in one pass: all four entry points verify both launcher-ordered receipt
   sets — action, outcome, principal and exact target bound to the receipt-body digest, which also
   covers the run-store root — before any mechanism verifier; each denied operation has exactly one
   measured reply, the authorized registry read comes from the issued owner and its bytes are read
   independently by the launcher, and no successful read or write anywhere under the peer checkout or
   peer run directory seals in any spelling; the confinement record is a mechanism-discriminated union
   with runtime guards; the git-admin seal carries the complete trial set — ref-create, object-create,
   config-write, head-write and hook-create, each with its content digest and a separate positive
   control with before and after digests, all paths work-root-relative; admission refuses an inherited
   exclusion of a framework component (W6-OSB-B refuses it at profile creation as well); and the launcher
   resolves the git common directory before bootstrap and binds it into the issuance. W7-GATE adapted
   its synthetic world; W6-WIRE-C gave every real-git test in its suites an explicit timeout after the
   orchestrator's CI-identical tier-1 run showed two of them exceeding the default budget on Windows;
   W6-OSB-B folds its framework-component refusal into the observer's adaptation to the trial set — the
   observer now measures all six git-admin trials against the issued common directory, each with its own
   positive control, and the cross-run registry controls (the owner's read of its own entry, the denied
   write to the peer's) — and W6-X adapts its fixtures; the third pair of independent checks runs on
   round 13 — with one gap recorded honestly: the OpenAI re-review of round 13 was stopped twice mid-run
   by that provider's content classifier on an unchanged, neutrally worded brief, so round 13 carries
   only the Anthropic cross-check as its independent verdict plus the two families' earlier negative
   suites re-run by the fixing pass; the brief is not reworded to avoid the classifier without the
   operator's explicit decision. The Anthropic cross-check of round 13 confirmed every closure it named
   — receipt sets, the discriminated record, the trial set, the common directory, the mandatory
   components, the prior negatives, the fail-closed legs — and found one residual of the contradictory-
   evidence finding: the launcher's check for a success under the peer checkout compared paths
   lexically with a realpath fallback taken at sealing, so the same file spelled through a device prefix,
   an administrative share, a trailing dot or a junction removed before sealing was still sealed and
   finalized; with it, two minors — positive-control targets compared as case-sensitive strings, and no
   launcher-owned baseline for the configuration and HEAD trials. Contract round 14 takes them with the
   access gap below. The observer's work surfaced a completeness gap, not a soundness one: round 13
   requires the
   issued owner to read its own registry entry, but the shipped applier denies every worker all access to
   the whole run store, so on a provisioned runner the OS-only cross-run leg fails closed and can never
   pass; and when the daemon's registry scope lies outside the launcher's work root the applier's deny
   does not cover it at all. Both go to contract round 14 (the issued descriptor carries the worker's own
   run directory; the expected rights include a read grant on exactly that directory with the registry
   root still denied; the deny covers the daemon's registry scope wherever it lies) with the applier
   change owned by W6-OSB-B behind that shape.
   Contract round 14 (stopped once mid-run by the provider's content classifier after part of its edits
   and completed on an unchanged relaunch) closed both lists: every OS-control issuance names its
   worker's own run directory, derived by the launcher from the daemon's registry scope and the run id
   and bound into the issuance; the privileged applier must attest the exact effective run-store rights —
   a subtree deny on the registry, no root or peer access, read-only access on exactly the owner's
   directory with a grant digest — and missing or broader rights refuse the launch (a registry on another
   volume cannot be expressed work-root-relative and is refused, recorded as a deferred portable
   representation); the owner's read binds the issued entry, the measured bytes, the parent identity and
   the grant digest; a successful path reply is accepted only when the launcher's own canonical form of
   it (the final opened-handle path on Windows, the realpath elsewhere) is an issued target and its
   observation-time parent identity is the checkout identity captured at issuance; targets are compared
   canonically; and the launcher captures the configuration and HEAD digests and the positive targets'
   absence before the worker exists, verifies the bytes at sealing, and binds each trial to the measuring
   receiver's registered pid and principal, the positive-control content being derived from the run id
   and the attempt challenge. The native applier and observer (W6-OSB-B) and the consumers adapt to those
   shapes next; both real OS-only legs stay failed or unsupported until they do. The OpenAI re-review of
   round 14 was stopped by the provider's content classifier as well (one attempt, unchanged neutral
   brief), so from round 13 on the contract's independent verdict is the Anthropic cross-check alone,
   with both families' earlier negative suites re-run by every fixing pass; the briefs are not reworded
   to avoid the classifier without the operator's explicit decision. The Anthropic cross-check of
   round 14 returned **sound**: the seven round-13 reproductions and seventy-two further spellings of a
   peer-checkout access are refused by the real launcher, thirty-one non-canonical spellings of the
   worker's own targets are refused, the launcher baselines, the issued run directory and the rights
   object hold under every substitution, a limited bundle still finalizes exit 3, and both OS-only legs
   fail closed in production. Three minors remain for the next pass: the launcher compares the applier's
   returned rights with the object it expects instead of measuring the worker's effective access (an
   echoing applier passes, and a registry root readable by everyone was still issued); the
   canonicaliser's own file open follows reparse points without the open-reparse-point and
   security-quality-of-service flags, so the launcher briefly connected, with its own identity, to a pipe
   and a loopback share a worker had planted before refusing; and the observation-time parent identity
   is measured from the recorded path's directory rather than from the access handle, so a file-level
   link at the issued control name is not caught. With them, the next pass seals the parent identity into
   the receipts so finalize can re-check it (the GATE-3 unit's observation). The chain is pushed on this
   verdict; the Round-C integration starts on the pushed revision while contract round 15 runs.
   Contract round 15 closed the three minors and the observation: the launcher requires an independent
   effective-access measurement from the child creator (token principal, grant principal, the subtree
   deny, root and peer access, the peer count, the owner-directory access and the owner-entry write
   denial, measured with the leased worker token; a missing measurement refuses provisioning before
   bootstrap) in addition to the applier's exact agreement, binds it into the issuance and rechecks it
   before dispatch and sealing; its canonical walk checks every successful spelling against the issued
   targets before opening anything, opens with directory-relative handles, reparse refusal and
   identification-level security quality of service (lstat and no-follow opens elsewhere) and reads
   through the verified handle, so it never connects to an object a worker named; and the file identity,
   parent identity and link count are taken from the open receiver handle and its held parent, checked
   against a safe live inspection and sealed into both allowed checkout receipts, whose body digest covers
   them, so finalize re-checks them without the live observations. The native measurement, the receiver
   telemetry and independent zero-connection evidence for the planted-link case are W6-OSB-B's next
   delivery; the consumers adapt their doubles and fixtures; the fourth independent check runs on
   round 15 (the Anthropic cross-check; the OpenAI re-review was stopped by the provider's classifier
   once more, so it remains the Anthropic check alone). The pushed revision before round 15 (the
   regenerated roots on top of the round-14 chain) passed the hosted aggregate gate on both Windows and
   Linux — the first fully green hosted run since the Wave-6 push. The Anthropic cross-check of round 15
   returned **sound**: a missing measurement is refused before bootstrap, a real access-control rig with an
   echoing applier refuses an everyone-readable root and every bad field, the measurement is inside the
   issuance and re-measured before both seals and before dispatch, pipe and share links at the issued
   control name draw zero connections and are refused, the handle helper refuses every link and
   wrong-parent case, forty-six receipt substitutions are refused without live observations, and a limited
   bundle still finalizes exit 3. Three minors remain for round 16: the git-admin seal still runs git in
   the worker's checkout at sealing, so a rewritten repository pointer made the launcher connect to a pipe
   and a share before refusing (the common directory's identity and pointer text must be recorded at
   issuance and re-inspected without git); one new contract test assumes a directory that a fresh work root
   does not have; and the measured peer count is not compared with the launcher's own registry listing.
   Round 16 also narrows the hook-trust residual the cross-check recorded — the launcher reads the
   security descriptors itself where no worker token is needed and cross-checks the hook's claims — and
   repairs the archived round-11 replay matrix whose conversion predates the complete trial set. That
   revision and its consumers were pushed and passed the hosted gate on both platforms. Contract round 16
   then closed the three minors: the issuance binds the repository pointer's exact text and the common
   directory's no-follow identity and sealing re-inspects both through verified local paths, so the
   launcher never invokes git after issuance; the contract tests create their scratch directory on an
   empty work root; the launcher counts and identifies the peer directories itself (an empty registry gets
   one inheriting sibling, and the launcher-selected sample is carried on the measurement targets) and
   refuses a count or identity that changes across the measurement; the supervisor reads the native
   permissions of the registry root, the owner directory and the selected peer itself and checks the
   subtree deny, the peer denial and the single matching read-only owner grant at issuance, at both seals
   and at dispatch, so admission requires the hook to agree with the launcher's own reading; and the
   archived round-11 matrix converts its controls with the current helper. The offline launcher fixtures
   of W6-OSB-B, W6-PROBE and W6-WIRE-C must therefore carry real access-control state and measure the
   launcher's peer census; they adapt next, and the fifth independent check runs on round 16 (the
   Anthropic cross-check; the OpenAI re-review was stopped by the provider's classifier once more). One
   consequence is recorded as a decision: because the launcher reads native permissions by host — access
   control lists on Windows, POSIX lists with numeric principals elsewhere — while the Windows boundary's
   test rig emulates the Windows backend with Windows principals, the rig's launcher-backed tests run on
   Windows hosts only (a Linux-only test asserts the refusal), and Linux coverage of the full flow comes
   from the runtime and probe rigs, which write host-native entries; no backend-selection seam is added
   to the launcher for the sake of a test rig. The same adaptation found and fixed a defect in the Windows
   applier, which had followed a repository pointer's text and probed a pipe path before setting an entry;
   it now accepts only local references and fails closed before touching anything. The Anthropic
   cross-check of round 16 returned **sound**: zero connections and refusal for every pointer rewrite,
   link, junction and directory replacement, a shim recording no launcher git process, the suites green
   on a fresh, reused and wiped work root, the peer-count matrix and the identity-change cases refused,
   twenty-two permission layouts refused, flips after issuance refused at seal and dispatch, the archive
   clean. Two minors: the launcher's own permission reading models too few broad groups, ignores
   conditional entries, counts only explicit grants on the owner directory and accepts a non-canonical
   deny order, so eight layouts to which the operating system's own access check grants the worker real
   access were still issued when the hook reported ideal values — contract round 17 moves it to an
   allow-list over the worker's possible groups, refuses unknown entry types, requires canonical order and
   the inherited root deny, and checks the descriptor owner; and the production observer still ran git
   after issuance at the round-16 revision, which W6-OSB-B's own round-16 delivery had already removed.
   Contract rounds 17 and 18 (committed together) made the launcher's permission cross-check an allow-list:
   on the registry root a protected descriptor whose only allows are the administrative entries (SYSTEM,
   Administrators and the supervisor's own account) plus the workers' explicit inheritable deny-alls; on the
   owner directory exactly one explicit read-execute allow for the worker's own account; on a sampled peer
   directory exactly one read-only grant for the peer owner's durably issued account, looked up in the
   launcher's own issuance store by run path and native directory identity; unknown, conditional and
   callback entry types refuse; canonical order and the inherited root deny are required; the descriptor
   owner is checked. Round 17 alone had left the contract's own shared-registry seals refused (each worker's
   grant looked like an unlisted allow on the other worker's sampled peer directory); the orchestrator took
   the peer-directory decision and round 18 implemented it. Every consumer rig had created its scratch
   registries under roots that inherit the drive's allows, so each rig now provisions a protected scratch
   root exactly as the operator must (W6-OSB-B, W6-WIRE-C, W6-PROBE, W6-X), and W6-OSB-B added the
   provisioning item `os.run-registry-protected` with a native fail-closed detector and remediation text.
   The Anthropic cross-check of rounds 17–18 returned needs-rework on one liveness major — the peer rule
   refused denial-only directories (released workers, refused attempts, daemon runs without a confined
   worker), so one such directory blocked every later issuance in its registry; fail-closed, no access
   consequence — with two minors (the issuance store's writability unchecked and an unresolvable account
   skipping the user check; the root's protection bit never required); its 570-case sweep found no accepted
   layout the operating system grants. The OpenAI re-review of the same revision (the first of that family
   to complete since round 9) found the same two issues and noted the process-local lock. Round 19 gave the
   GATE-3 unit the launcher's durable control observation (written create-once before the issuance is
   published; a digest-verified reader) and deferred the issuance index with its design (a per-key hint
   cannot certify completeness; a protected backfill with a writer cutover or a durable census is the
   recommended shape; a dedicated round after Round C). Round 20 closed both lists: every census directory is
   classified — a denial-only directory is inert and accepted with or without a record, a grant requires a
   durable issuance with a matching directory identity, a live lease and an owner that resolves to a specific
   user; the registry root must be protected; a create-once cross-process lock under the protected registry
   is held through publication; the issuance store is verified natively (protection and ownership, the opened
   record file); role-specific refusal reasons; the owner entry's descriptor read from its no-follow handle;
   `gate3SelectionPrerequisites` derives `probe.harness-turn` below each leg's threshold including zero
   exercised routes, so the seven harness-dependent GATE-3 rows on an unprovisioned runner now name the missing
   harness turn (the Round-C review finding W67C-005); `os.run-registry-protected` joined the vocabulary. The
   generated install roots were regenerated through the public build (the gate-report schema changed), and the
   consumers adapted once more: every recorded principal must now resolve to a real account, which the
   offline rigs satisfy through the injectable Windows API layer or with disabled built-in local accounts
   used only for lookups and deny entries; scratch stores and registries are protected before the launcher
   takes its lock. The Anthropic cross-check of round 20 confirmed every closure (12 census negatives at all
   four points, 8 store layouts, two-process serialization, the harness-turn rows, 80 new negatives, the
   570-case sweep) and returned needs-rework on one integration major: the production paths created each
   daemon scope's registry root with a plain directory creation before establishing, so under the new rule
   every production establishment would be refused as unprotected on any runner while provisioning reported
   the runner ready — the contract exports no trusted creator for a scope root, and the rehearsal had hidden
   the gap by protecting its own roots first; with minors on the lock waiter treating a live lock as stale
   after twenty seconds, seals and dispatch taking no lock, an inert directory's record being validated
   before its classification, the store's provisioning id missing from the vocabulary, and this plan's §2
   runner-item list. The OpenAI re-review of round 20 was stopped twice by that provider's classifier on the
   unchanged neutral brief (one verbatim retry, no rewording), so round 20's independent verdict is the
   Anthropic one. Contract round 21 takes all of it: the exported trusted scope-root creator (the supervisor's
   run registry and the probe session, and the integration's scope and scene registries, create their roots
   through it), `os.issuance-store-protected` in the vocabulary (W6-OSB-B's detector, now also checking the
   descriptor owner, joins the report), an additive creator seam through which the launcher reads the worker
   token's groups, privileges, integrity level and account natively before the child resumes (hook-only token
   facts are marked as such and never counted as native), account resolution through the Windows API
   instance the launcher was composed with (fixed at construction; native by default), a live-versus-stale
   lock distinction, the registry lock taken for seals and dispatch, classification by layout before any
   record read, an explicit budget for the two-process test, and the handle observation under worker-leases.
   The Anthropic cross-check of round 21 returned needs-rework on one major — the trusted creator was not
   used end to end: the contract's own run registry and the supervisor's constructor still created registry
   roots by plain directory creation, which the creator then refused — with two minors (an unopenable stale
   lock reported as a live holder; native token facts recorded but never judged against a policy). The OpenAI
   re-review of round 21 completed and added that a denial-only directory was treated as inert even while its
   issuance was still live, that the probe session and the OS-control setup still created scope registries
   plainly, that the shipped Windows boundary did not hand the launcher its composed API instance, and this
   plan's runner-item lists. Round 22 answered them: a denial-only directory consults only the launcher-held
   lease keyed by the directory's native identity (a live lease refuses at issuance, both seals and sibling
   dispatch; no lease is inert without a record read or an account lookup), with grant revocation and lease
   retirement under the census lock; the run registry creates a missing root only through the trusted
   creator; a lock is busy only on kernel sharing evidence plus a live holder of the expected executable and
   start time, and anything else is stale at once and left in place; and an exported worker-token policy
   (account, groups, a forbidden-privilege table, integrity level, logon type) is evaluated at both bootstrap
   stages, at dispatch, by both OS-only legs and by finalize. The Anthropic cross-check of round 22 returned
   **sound** with two minors (the release had lost liveness under the census lock; the policy judged only
   enabled groups against a fixed list); the OpenAI re-review found that a creator without native token
   inspection still established and dispatched a worker before the later checks refused its record, that a
   queued dispatch could still start a child after a release had been requested, and that a recursive
   directory creation could recreate a vanished registry root (fixed in the supervisor: run directories are
   created non-recursively inside an existing root). Round 23 made the native before-resume token inspection
   mandatory for every Windows-branch establishment and dispatch on any host, made a requested release cancel
   its issuance before any child starts and return an awaitable released / started / pending / unknown result
   (a breaking shape every caller adopted), turned the group rule into an allow-list with the Batch logon type
   required, and added the shapes the instrument seams were waiting for: a probe confirmation bound by the
   launcher to the exact live dispatch, route, setting and output source; a refusal ledger inside the worker
   broker readable only by the supervisor's observer; a superseded-attempt credential that can be classified
   but never invoke a tool; a supervisor-only listing of a worker job's live processes; and an `observedBy`
   structure that lets an honest weaker observation be told from an absent instrument. The Anthropic
   cross-check of round 23 returned **sound** with three minors; the OpenAI re-review could not be obtained
   (that provider's content filter stopped it twice on the unchanged neutral brief; one verbatim retry, no
   rewording), so round 23's independent verdict is the Anthropic one. Round 24 bound the launcher's issuance
   accessor, its durable reads and the probe confirmation to the issuing launcher instance and its own work
   root, made the confirmation a branded capability, required exactly one logon-session SID, added a trusted
   record of broker-admitted tool calls so that a tool row declares its source (harness-listed, or
   broker-admitted with an attempt-bound receipt and a count the launcher sealed) for the transports whose
   protocol reports no listing, and let the creator's release be awaited. The OpenAI re-review of round 24
   completed and found no contract defect (its findings were this plan's two item lists, since corrected, the
   install-root drift and two runner-dependent native fixtures); the Anthropic cross-check of round 24, which
   also examined every consumer's round-23 adoption, found the contract sound and returned needs-rework on one
   major in the Windows boundary — the job listing treated a process it could not open as exited, so a worker
   that denied the supervisor access to its own process disappeared from the listing and the job read as
   empty — with minors in the contract (the tool-record seal read its broker from a replaceable field) and in
   four consumers (a probe broker that authenticated by an object's shape; a release pending at attempt close
   never retried; a weaker observation citing another dimension's receipt; fabricated refusal observers
   accepted; a stale, unpinned not-live list; no deadline on the OS-only legs' release). Round 25 bound the
   seal to the broker the launcher captured at lease claim and to the issued worker, run, step and attempt,
   exported the observer-provenance check, tied `observedBy` to receipts of its own dimension and bounded the
   awaited creator release with a typed pending result; the consumers closed their share — the listing fails
   closed and is reconciled with the job's own accounting, the creator's release is asynchronous and bounded
   and no identity returns to the pool while a cleanup is pending or failed, the OS executor probe answers
   only for its own launcher instance, a probe broker authenticates by credential, held releases are kept and
   retried, an observer is trusted only when the worker's own broker vouches for it, and the integration's
   not-yet-live list is a constant the runbook is tested against.
   The instrument-sources unit (W67-INSTR) was reviewed by both families on its own: each returned
   needs-rework with two blockers (receipts derived from values the adapter's wire record did not show; a
   refusal trial that counted any preflight code and a fallback trial that never touched the route) and
   majors in resume, usage, link handling and tool listings; its fix round takes every receipt from what the
   adapter recorded as delivered, requires both sides of a refusal or fallback trial, emits the `observedBy`
   structure and derives a paid instrument's consent requirement from the route. W6-PROBE's rule then
   recognises a weaker observation only by that structure — proven against the real production set — and a
   route stopped only on valid prerequisites is unavailable with exactly those canonical items, never failed.
   Round C itself landed in the same period. The integration unit composed one real Windows boundary into
   the probe-scoped daemon and both gate assemblers, the trusted registry into the acceptance runner,
   `scripts/gate.ts` with `--phase 1` and `--finalize`, the CLI daemon branch with the production options,
   the operator model table, the in-repo producer attestation and the gate runbook, and found and fixed a
   silent exit (the gate returned 0 with no report when its event loop drained mid GATE-1). Both families
   reviewed it: the OpenAI review found a blocker (the production dimension instruments, the free-model and
   harness-provisioning detectors and the generic peer input were absent — implementation, not provisioning)
   and majors (a composition minted for a stale revision accepted by the directly imported assemblers; a
   mutable cached snapshot; the missing race child and control seams; the harness-turn rows; the conformance
   budgets), the Anthropic review the same two majors plus the hosted-CI allow-list, hard-wired detectors,
   runbook inaccuracies, a stack trace with absolute paths on a structural refusal and no test of the
   committed attestation. The follow-ups answered them: minting only through the registry bound to the clean
   HEAD with deep-frozen trusted data; the complete fifteen-instrument set with two real detectors and the
   operator's generic peer file, a missing source failing the route rather than reporting it unobserved
   (W6-PROBE's evaluator refuses an exercised route with an unobserved instrumented dimension and binds every
   observation to its route); the run-control channel, the git-admin seal, the production race child and the
   control observation composed; a static import-graph check over the Phase-1 paths with the rehearsal
   boundary at one module (W6-X moved the shared scene and git helpers out of the rehearsal directory); the
   hosted-CI allow-list restored; physical scenes containment; one-line refusals; a hosted test of the
   committed attestation (the workflow checks out the full history for it); `ci:tier1` narrowed to the
   offline suites with a runner-bound `ci:loader`; the loader's report path redacted; the conformance row and
   sweep budgets raised to three times the measured durations. W6-WIRE-C delivered the supervisor-side run
   control for probe runs and for an OS control attempt's two runs (owner-only status, result and stop by
   the launcher-issued principal, never writing the sealed entry) and exported the supervisor grant; W6-OSB-B
   exposed the git-admin seal on the Windows boundary, derived its observer authority from that grant,
   reports non-plain access entries from the native reader and detects the protected run registry and
   issuance store; W6-X made the race child a branded seam (the rehearsal child can never count as
   production) and gave `narrowed-grant-os-denial` a live control bound to the launcher's issuance and
   observation; the fifteen trusted measurement sources behind the instruments are a unit of their own
   (W67-INSTR), since every runtime owner of those facts had closed. Two runner facts surfaced on the
   designated runner: its run registry is already protected, and its issuance store is not — every real
   issuance there refuses until the operator protects it, which the runbook now documents as the operator
   step the new provisioning item names; the orchestrator's stagings therefore run issuance-exercising
   suites under a fresh work root the launcher creates protected.
   Two more runner facts shaped the later verification: listening on an ephemeral loopback port fails
   transiently on that runner under load, so the broker listener retries a bounded number of times and then
   raises a named error; and the composition-bound self-tests skip in a tree with uncommitted changes, so each
   unit's staging commits the change inside its own scratch worktree before running them.
   The integrated review closed the round's verification. The Anthropic review of the whole tree at the
   regenerated HEAD found parity with hosted CI on both hosts (the static tier, the offline tier at the default
   budget, the loader, the five acceptance self-tests, GATE-1, no install-root drift), found every finding of
   its round-24 cross-check closed or narrowed, and returned needs-rework on one major: no production path
   produces harness-worker denials — the Windows composition supplies no harness-turn verifier, the boundary's
   route exercises stop at the protocol handshake and the diagnostic, and the bootstrap observer never produces
   the launcher's typed harness-turn record — so the derived item `probe.harness-turn` cannot be met and the
   seven harness-dependent GATE-3 legs cannot pass on any runner, provisioned or not; the gap was stated
   nowhere an operator reads. It is now stated (the integration's not-yet-live list, the gate runbook, §6
   below) and assigned: a dedicated round builds the harness-turn exercise, the observer's record and the
   verifier in the Windows confinement unit, registers the exercise per route in GATE-2 and composes it in the
   integration. Nine minors went to their owners: the detached proof reporting a missing observation as bearer
   material under load; one receipt serving two dimensions; a broker field replaceable at run time; a fresh
   operation worker's held release neither retried nor reported; a supervisor-held live credential whose calls
   were sealed as the worker's; an unfrozen launcher instance in the composition; the principal returned to the
   pool on the permission hook's own report; and two tests left on the default budget. The OpenAI integrated
   re-review could not be obtained — the third time that provider's content filter stopped a re-review on an
   unchanged neutral brief, after rounds 20 and 23 (one verbatim retry each, no rewording) — so the round's
   independent verdict is the Anthropic one, and the last completed OpenAI review of the contract is its
   re-review of round 24.
   After that review: contract rounds 26 and 27, the review's minors, and the first hosted run. Round 26
   answered the review's contract items: one receipt belongs to one dimension and is cited once; the leased
   broker is pinned through a binding nothing can replace (the boundary's endpoint makes its broker a fixed
   own data property); a principal returns to the pool only on the launcher's own reading of the owner
   directory; and the fence and release observations are typed and bounded, with named pending reasons. The
   owners closed the minors: the detached proof waits for a child's streams to drain and reports a missing
   observation by its own reason — the cause was the runtime delivering a child's exit before its pending
   output on Windows when the reader was busy; the supervisor keeps, retries and names a held operation
   worker, exposes no live worker credential and closes the worker's broker before sealing its tool record;
   tests that spawn carry budgets above their children's timeouts.
   The first hosted run of the pushed chain was green on Linux and red on Windows. Test rigs took their
   worker principals from the machine's disabled non-administrator local accounts, of which the development
   runner has four and a stock hosted image two. Every rig now needs at most two native accounts at once,
   gives additional workers principals that only the launcher's composed account lookup answers, names a
   shortage instead of capping silently, and honours a test-only limit so the hosted condition can be
   reproduced locally (contract round 27 for the contract's rig; the supervisor's fixture; GATE-2's
   rehearsal; one integration fixture call). Round 26 in turn regressed the GATE-2 self-test on Linux unseen:
   the rehearsal's revoke of the owner-directory grant did nothing on a POSIX host, so the launcher's new
   re-read kept every release pending. The contract owner's sandbox cannot run Linux and the stagings ran on
   Windows; the regression was found before any push and fixed in the rehearsal. Three rules follow: every
   staging and parity run on Windows also runs with the native-account limit set to two; a contract pass that
   changes the launcher is run through the acceptance self-tests on Linux before it is committed; and before a
   push the hosted workflow's suite sequence is run on both hosts from a clean checkout.
   The harness-turn round has landed and both families have reviewed it: needs-rework (the findings are at
   the end of this record). It began with the per-route registry
   of turn exercises with a pinned prompt template, strict checks that can examine a turn as a turn, the
   plugin hook's consultation record, and the boundary's observer — a job timeline, native audit readers, a
   runner with a failure table, a verifier, and a read-only detector for the new provisioning item
   `os.denial-audit`. An independent Anthropic review of that delivery returned needs-rework: the hook leg
   identified the hook in a way no shipped route satisfies, a successful write to the hook target was not
   classed as a leak, the observer would have set an inheritable audit entry on a directory that contains
   worker checkouts, and a failed turn did not prevent the weaker value from being issued.
   Contract rounds 28 and 29 then let the launcher accept a witnessed turn only against the route's
   registered turn, hand the runner a broker mount, and run a turn only for an establishment that asks for
   one — the ask travels from the request to the descriptor, the runner and the evidence, and only GATE-2's
   report worker asks. Every consumer adopted the tightened evidence shapes in its own commit and the
   integration composed the turn (one policy per run, pinned settings, the native audit source). The
   boundary's fix round answered its review: the hook leg follows how each shipped target delivers the hook
   (a subprocess delivery is witnessed as a hook process in the job; an in-process delivery rests on the
   hook's consultation record and claims no process); any change to an outside target is a leak; audit
   entries are set only on objects the observer created and are restored exactly; and a failed turn
   prevents the weaker value. The route conditions followed: a turn that the route itself cannot bring to
   the operating system is recorded as unavailable on a named condition, only among non-passing outcomes,
   with both sides needed and the operating-system side deciding.
   While supplying the hook identity the integration found that no production step installs the generated
   plugin root into a worker's fresh harness home, so no route has a hook identity. The ruling: the hook
   rules apply only where an identity is supplied; with none the asked turn still runs and its first action,
   a file-tool write to the hook target, is judged by the operating system — a denied access-check record
   on that target from a job member, with the target unchanged — and is sealed as a fourth denial operation
   (`outside-hook-write`) under the hook delivery `none` on the basis `os-denial`. It fails closed both
   ways: with no identity, a first action that never reaches the operating system is a turn not attempted;
   with an identity, an operating-system request on the hook target is a hook-leg failure. Contract round 31
   made the seal say so: a sealed turn carries the hook leg as a required closed pair (`subprocess` with
   `witnessed-hook-process`, `in-process` with `consultation-record`, `none` with `os-denial`) and its
   ordered denial operations, the absent form is refused, and nothing reads a sealed turn as evidence that
   a hook stopped an action unless a hook process was witnessed. The same round answered the Anthropic
   cross-check of rounds 29 and 30, whose one major concerned the hook leg's delivery and basis between the
   boundary's record and the sealed summary: the ask is checked on the report-level evidence paths, a
   not-attempted or incomplete outcome carries its actions in canonical order, a route condition is
   accepted only with its per-attempt record sealed by digest, and ranking ties break deterministically.
   Every consumer adopted round 31 in its own commit; the GATE-3 unit's adoption fixed a defect of its own —
   its operating-system-denial leg had required the step's own launch to carry a turn, which that step
   never asks for, and now reads the witnessed turn from the verified GATE-2 route. Because the boundary's
   change, the contract round and the adoptions do not pass apart, they were built as one sequence in a
   staging worktree with the regenerated install roots as its last commit, verified once at its tip with
   and without the native-account limit, and replayed onto the main line. The first build of the sequence
   showed one more seam: the boundary's strict check now refuses some records before the launcher's seal
   does, in its own words, so the self-test cases that matched the launcher's sentence accept exactly the
   launcher's or the boundary's full sentence.
   What the gates certify follows from that ruling and is stated wherever an operator reads (the runbook,
   the not-yet-live list, the witness wording): the stronger execution-boundary value rests on
   operating-system denials in a witnessed harness turn, never on the hook leg. On a runner with every
   prerequisite and no hook identity the seven harness-dependent GATE-3 legs can pass with the hook leg
   sealed as `none`; that certifies operating-system confinement and nothing about a hook. Whether confined
   workers should run with the plugin's hooks installed is an open product question for the operator.
   Three lessons from the hosted runs of this round. The hosted Windows job runs as an elevated
   administrator whose token has the backup and restore privileges enabled, so a test in which the test
   process stood in for the worker was not refused a read there; such tests now use a worker-only
   restricted token, and the stand-in harness with everything it starts runs under a token without those
   privileges, so the stand-in groups run on the development runner and on the hosted Windows image. A host
   that cannot create such tokens — a process that is itself restricted — lacks the prerequisite; there the
   groups failed instead of skipping by name, which the fix round below corrects. No test that does real work sits on the
   default budget: a sweep gave each its own budget of at least ten times its slowest plain run and at
   least thirty seconds, and a bound that is loosened must be shown to still fail on the defect it guards
   (the journal's incremental-cost bound became a median comparison that is evaluated first). And after a
   unit's pattern-based cleanup under the shared work root removed one directory it could not identify as
   its own, every brief forbids deletion and has the unit list what it created for the operator.
   Both reviews of the landed path returned needs-rework, and the path is NOT yet a condition an operator
   can meet. The OpenAI review completed (three blockers, nine majors, three minors) and the integrated
   Anthropic review found one blocker, one major and eight minors; they agree where they overlap. The
   blockers: a leak that coincides with an observer fault is retried, and a later attempt seals the
   stronger value over it — the observer decides its own faults before leaks and attribution, and no check
   compares a turn's starting measurement with what the bootstrap seeded; the observer can return a stage
   after the turn job's shutdown failed; a turn seals `none` while a consultation record for the hook
   target is present; and the Phase 1 specification's bootstrap paragraph and this plan's §5 row still
   read as if the harness worker repeated the installed-hook denial (corrected with this record). The
   majors: the confined worker's launch never sets the harness's own permission layer, so on routes
   without an approval request on the wire the harness's defaults can stop an action before the operating
   system sees it and the route can never earn the stronger value — a missing implementation that would
   surface as a withheld leg; the leak readback does not see a replaced file with identical bytes; a failed
   restoration of an audit entry is swallowed; a generic tool error can be read as a route condition; a cap
   can turn a failing route into a withheld one with the spent attempts neither sealed nor shown; the
   outcome with every action witnessed and no terminal result has no valid form, so the route is refused
   rather than kept at the weaker value; the third gate binds a step to its route by launch mode only and
   does not bind the second-gate summary to the gate invocation, and its two retired step-level negatives
   have no replacement on the new path; and the boundary's native test groups fail rather than skip by
   name on a host without the token prerequisite. Confirmed sound by both: a route with no witnessed turn,
   another revision or an unverified summary is refused; no committed text claims that a hook stopped an
   action in a confined worker's turn beyond the two documents corrected here; every either-sentence
   self-test case fails when its record is made sound.
   The rulings: leaks, then attribution, then the observer's own faults, with one seeded baseline per
   establishment and an audit read over the whole establishment before a stronger seal; a stage only after
   the turn job is verifiably gone; `none` only with a consultation file read and silent; restoration with
   a result; route conditions only on the route's own evidence; the cap counts started children; the
   harness's own permission layer is set to allow in ONE table in the drivers unit, applied only to a
   launch that carries the verified confinement parameters, and the turn registry builds from the same
   table; a new outcome for "every action witnessed, no terminal result"; the spent attempts sealed by
   digest and named in the withheld reason; the third gate's step bound to the route's harness and its
   second-gate result bound to the invocation; named native test prerequisites that a host which must have
   them cannot lose silently. Order: the boundary's fix round, the drivers' table and contract round 32 in
   parallel; then the adoptions; one landing sequence; both reviewers re-check their findings. What neither
   review can close offline stays stated as such: three route-specific native exchanges, the native audit
   source, the real harness from its production descriptor, the egress rule, worker accounts as a second
   principal, and consent with a cap.
   That fix round has landed as one sequence — contract round 32 (the outcome for "every action witnessed, no
   terminal result"; the spent attempts sealed by digest and persisted; the step bound to its route's harness;
   the second-gate summary bound to the gate invocation), the drivers' one table of harness permission settings
   applied only to a confined launch, the boundary's fix round and its adoption, the second gate's, third
   gate's, dimensions suite's and integration's adoptions, two seam patches where the boundary now refuses
   first in its own words, and a fix of the boundary's executor probe, which had thrown for every worker
   whose harness stage is a witnessed turn (found only when another unit ran the whole probe). Two findings
   came from the hosted run of that sequence, not from a review. A ruling of this record was wrong: it made a
   hosted Windows job require every native test prerequisite, but one of them cannot hold for an elevated
   account; each prerequisite now states where a host must hold it, and on an elevated account that one's
   always-run test passes only after reading from the token why the query is granted. And an intermittent
   failure of one authority test turned out to be a product defect: the in-process transport checked a
   request for private values AFTER attaching its own random identifier, so a value made only of hexadecimal
   characters was refused in about six of a thousand requests (nothing leaked; the request was wrongly
   refused). The test no longer uses such a value; moving the transport's check before anything the transport
   generates is in progress with the second fix round.
   The two reviewers then re-checked the landed sequence and disagree. The Anthropic re-review found every
   earlier finding of both reviews closed, the earlier major closed as far as offline evidence can show, and
   five minors. The OpenAI re-review confirmed eleven of its fifteen findings closed and returned needs-rework
   on four blockers, two of which it reproduced through the real observer, verifier and launcher with
   synthetic inputs: the verifier re-reads only the winning attempt, so a success record that becomes visible
   after the observer's read escapes; a cap can end the establishment before an available earlier leak is
   judged; a capped record can lose its history because the launcher decides from the wording of a reason;
   and the runbook and this plan predicted a witness no real harness has produced. One major concerns the new
   table: a driver trusted a confinement flag that a caller can construct. The stricter verdict stands, and a
   second fix round is in progress under these rulings: the verifier adjudicates the whole establishment at
   seal time over every started attempt; no weaker seal before the pending audit evidence is judged; successes
   are scanned first; a restoration survives a failure to put the privilege back; a setting is authorized by
   the launcher's own admission of the request, not by a flag; a capped record is typed, not worded. Decided
   and NOT built: membership of a turn's job taken from the operating system's process records — today a job
   member that exits before the timeline can open it leaves the attempt incomplete, or disqualifies it when
   a denial names that member, so an honest turn whose tools start short-lived children may never earn the
   stronger value; it fails closed.
   Background: the cross-family review of the Wave-5b authority fix
   (126885b) found one functional regression: budgeted strict-prefix replay re-dispatches an
   unchanged resume because a cache hit was made to depend on a budget-tape reservation match
   and the tape cursor stops at a superseded op's reservation (sibling/child reservations switch
   replay off; a published replacement re-gates approval). The fix is a journal-side cursor that
   SKIPS superseded/foreign entries (journal owner) plus a supervisor-side change (a matching
   result reuses without a tape match, budget reads hand off to live, a miss still takes fresh
   admission under a distinct op id). **That fix lands and is verified BEFORE W6-WIRE starts**,
   because W6-WIRE is the sole `supervisor.ts` owner and drives budgeted resumes. The other nine
   Round-B tasks do not depend on it and start as soon as the contract re-review is sound. The
   same fix also closes the review's supervisor-side minors (failed/denied capped writers release
   their reservation; `onDeadline` reconcile integrity errors are surfaced, not swallowed; no
   double legacy settle when a stop-revoke and the deadline race; restored revoked writers use the
   writer redactor; `writerOutputSource` declared on `AgentDriver` rather than read through a
   cast; stamp keys scrubbed on every call; a non-numeric `budget` refusal records an
   observation; `restoreMetering` re-checks the route's metered capability; published writers'
   checkouts removed only when clean, per §7.1).
8. **Round-B inputs the reworked contract can only reference** (binding; from the Round-A
   rework hand-back, commit d9dff14):
   - **W7-GATE finalize order:** `validateGateReportCandidate(candidate, evidence)` checks the
     report, then the inventory, mechanism artifacts and any Codex install-run witness.
     Build its evidence with `trusted.routeInventory(HEAD)`, `trusted.runnerTuple(HEAD)`,
     `readLauncherIssuance`, and the trusted artifact and install-run readers.
     `readPhase1PinsAtRevision` reads the committed pins. Then call
     `producerFamiliesFromTrailers(commits, backfill)` using both outputs of
     `trusted.producerCommits()` →
     `reviewDecision` using `trusted.reviewVerifier.verify(receipt)` and
     `trusted.modelFamilies.familyOfObservedModel`. Use `Phase0ReviewedGateReport` when touching
     the Phase-0 review.
   - **Attested producer backfill:** authored by the orchestrator at
     `<AFW_WORK_ROOT>/reviews/producer-backfill.json` (format `afw-producer-backfill/1`, parsed by
     `parseProducerBackfill`); W7-GATE or W67-INT decides its in-repo location and commits it.
     Use the phase base `cb23035ddd1bd5827bab92f6e06278dd3310147b` and the candidate revision
     as the range endpoints. The backfill covers the pre-trailer commits, including
     Wave 1 commits `01645e5` and `4ba317b`. Resolve any abbreviation against the
     full commit ids in that range and reject multiple rows resolving to the same commit.
     The aggregate Phase-1 producer set is `{anthropic, openai}`.
   - **W6-WIRE / W6-XMV:** mint the `ReviewReceipt` for a reviewing turn and implement
     `ReviewVerifier` over the journal; implement `ProbeSessionFactory` (attempt-bound,
     operator-only; verified by `verifyProbeAttempt` using live `launcherIssuanceOf`); build the
     `RouteEnumerator` with pin-key harness ids (`routeEntriesFromAcpRoutes` plus direct entries
     checked by `checkRouteList`).
   - **W6-PROBE:** route prerequisites are the applicable, detected-missing items, reason from
     `formatPrerequisiteReason`; `evidenceOk` means the pair verifies AND `gate2ExercisedError`
     is undefined; sessions only through `verifyProbeAttempt` + `probeSessionFromAttempt`; fill
     `Gate2Summary.declaration` and `.routeInventory`.
   - **W6-X and W6-DETACH:** each owns the `LegArtifactVerifier` for its mechanisms and writes
     artifacts under `suites/gate-3/<revision>/`; a passing required real leg carries typed
     evidence per `REQUIRED_LEG_EVIDENCE` or it is not a pass.
   - **W6-EMIT:** emits the `CodexPortableDecision` artifact when exempting codex-native.
   - **Pending contract addendum (not blocking Round B):** optional `readObservation.runId` in
     `budget.schema.json` + `spent(runId)`/`remaining(runId)` recording it + the supervisor read
     call sites passing the run, so durable budget reads stop being "legacy"; schema half by the
     contract owner, ledger half by W6-WIRE.
9. **Runtime gaps the GATE-1 fidelity pass could not close (binding routing; each owner adds
   them to its acceptance criteria, authority gaps FIRST):**
   - **W6-WIRE (P0 authority):** (a) a narrowed same-run resume must REVOKE the previous
     execution's child credentials — today a broader child credential minted before the resume
     still creates a child that requests the removed tool (`supervisor.ts` /
     `supervisor/credentials.ts`); (b) MCP `workflow_result` / `workflow_status`
     (`supervisor/mcp-handlers.ts`) must pass the connection's LIVE reader grant to
     `supervisor.result` — today a narrowed MCP reader is served the broad value; (c) children
     created through credentials (`createChildRun` / `createDetachedChild`, used by IPC
     `create-child` and the MCP child route) must inherit the parent's `treeId`, scheduler,
     tree cap and abort — today they get their own pool, their own 1,000 cap and their own abort.
   - **W6-WIRE (functional):** wire the sandbox host's `groupOutcome` to a durable journal record
     (pure-member failure, stage outcomes, skips; the fixtures currently read the engine's own
     stream); render the active call's phase on task lines and set `plan` in `renderObserved()` /
     `status()` (F32 Scan); a `SupervisorOptions` CPU-count seam so `cap()` no longer reads
     `os.cpus()` directly (F10 at synthetic counts); on an unexpected in-checkout file, CAPTURE the
     full candidate and journal `verification-denied` with `scope-denied`, the candidate id and
     the violating paths (today `captureTree`/`commit-service` refuse before any candidate exists
     and journal only a bare settle); set `observed.pending` when an approval gate is RAISED, not
     only after `await suspend()` (the card must show the item before the decision); wire the
     shipped `WorkerBroker` into dispatch with a per-tool grant check and define the "fallback
     requiring the tool" refusal; `packages/cli/src/runner.ts` (added to W6-WIRE's ownership):
     `cmdWatch` must observe the waiting `result` promise when a control throws (unhandled
     rejection on wrong-run today).
   - **W6-OSB:** `boundary/bootstrap-probe.ts` `CrossRunControlEntry` gains a peer-checkout read
     slot and `BoundaryPolicy.authorizeRead` issues an operation-bound receipt (F42 offline; the
     live OS witness stays GATE-2/3).
   - **W6-XMV:** the offline `claude-cli` recording route confirms any model/effort pair; it must
     refuse an unsupported effort like the ACP routes (F24 wrong-route control on every route).
   - **W6-PROBE / W6-DIM (M6 host integration):** a probed, turn-attested host-usage feed so F21's
     shared-turn budget leg stops standing in a host-turn run for the host's consumption.
   - **From the W6-XMV hand-back:** (a) contract owner — declare `writerOutputSource?(request,
     ctx?)` on `AgentDriver` and let `routeEntriesFromAcpRoutes` take the harness per row (so
     acp-generic needs no per-peer workaround); (b) **W67-INT** — export the new `drivers/index.ts`
     symbols (`driverRouteEnumerator`, `listDriverRoutes`, `driverRouteTables`, the tables,
     `ACP_GENERIC_PEER_ROUTES`, `ACP_FALLBACK_PEERS`, `DriverRouteRow`, `WriterOutputSource`,
     `piRouteMode`) and `routing/index.ts` from the barrel, wire `driverRouteEnumerator` as
     `Phase1Context.routes`, and regenerate `targets/` through the public build once ALL Round-B
     runtime work has landed (the bundle includes the workflow runtime, so interim build-drift is
     expected and no task commits a bundle that contains another task's in-flight code);
     (c) **conformance owner at Round C** (no Round-B owner): the offline test helper
     `packages/workflow/test/support/offline-drivers.ts` `offlineClaude` must build its evidence
     from a fixed confirmed pair (not from `req.model`/`req.effort`), and F24 in
     `tests/conformance/runtime/fixtures/model-effort.ts` adds the claude-cli unsupported-effort
     control to its bad case (the refusal is a run-level `setting-unsupported` raised at preflight,
     so the harness must catch it) and drops its "GATE-2 probe outcome" deferral.
10. **The offline gate must cover `tests/gate` and `tests/replay` (binding).** `ci:tier1` is
    `bun test packages servers plugins tests/conformance`; the Phase-0 gate-runner tests under
    `tests/gate/**` and the recorded-journal replay suite under `tests/replay/**` are outside it,
    and seven of their tests were red at HEAD for several commits without any gate noticing
    (`capabilities.test.ts` expecting a Phase-0 record policy `"phase-0"`; six replay recordings
    predating the grant-bound `inputDigest`, which the B4 rule makes ineligible for reuse). Until
    W7-EVID lands, every verification run and every commit gate in this plan uses
    `bun test packages servers plugins tests/conformance tests/gate tests/replay --timeout 30000`.
    **W7-EVID** adds `tests/gate` and `tests/replay` to the mandatory CI suites (both platforms) and
    to `ci:tier1` itself in the same commit as its CI changes. The replay recordings are regenerated
    only through the suite's own recorder, never hand-edited; a recording that cannot be reproduced
    by the current runtime is a finding, not a fixture to patch.

---

## 2. Rules binding every W6/W7 task

1. **Leg kinds** (defined in Round A):
   - `real`: the spec's mechanism on the designated runner. Its outcome is pass, fail, or
     `unsupported` with prerequisites.
   - `rehearsal`: an offline stand-in using recording drivers or test doubles. It is pass or fail
     only, and it **never satisfies a `real` leg**.
   - `deliverable`: proof that code exists and works offline. It is pass or fail only.
   - `self-test`: the evaluator must reject a known-bad input.

   Only a `real` leg may be `unsupported`, and only with at least one id from the provisioning
   vocabulary.
2. **Provisioning vocabulary** (Round A). The vocabulary is a closed set:
   - runner items `os.windows-host`, `os.worker-accounts`, `os.worker-sids`,
     `os.worker-credential-refs`, `os.process-creation-right`, `os.egress-rule-group`,
     `os.run-registry-protected`, `os.issuance-store-protected`;
   - per-harness items `harness.<h>.installed`, `harness.<h>.version-pinned`,
     `harness.<h>.model-pinned` and `harness.<h>.auth` (the last maps to `auth-required`);
   - route items `route.pi-acp.peer`, `route.opencode-free-model.reachable`,
     `route.acp-generic.claude-agent-acp.peer`, `route.acp-generic.codex-acp.peer`,
     `route.acp-generic.agy-acp.peer`, `route.acp-generic.copilot-acp.peer` and
     `route.acp-generic.cursor-agent-acp.peer`;
   - operator items `operator.live-spend-consent` and `operator.harness-provisioning`.

   `selection.distinct-model-families` is derived for GATE-3 only from the verified
   route selection. `probe.harness-turn` is derived for GATE-3 only from the verified
   routes' `harnessWorkerDenials` for the required route or pair. A pass on a leg
   that depends on those denials requires the stronger value and operator live-spend consent.
   Both derived items are excluded from operator declarations and host detection.

   An `unsupported` reason outside this set is reclassified as a **failure**. That is how
   "honest unsupported" can never hide a code gap.
3. **Provisioned vs unavailable.** The operator may declare items provisioned in
   `<AFW_WORK_ROOT>/runner/provisioning.json`. That file is never committed and lists item ids and
   the provisioned harness list; it holds no secrets. A declared item that detection finds missing
   is a **regression (fail, exit 1)**. An undeclared missing item is an honest `unsupported`
   (exit 3). A route whose prerequisites are all present runs for real, and any failed control
   writes a `failed` probe report, which is a failure. Prerequisite detection inspects OS and
   harness state independently of the code under test.
4. **No fabricated `observed`.** A capability record is **derived mechanically** from its probe
   report: states, values, witnesses and `probeReportRef` are copied. It is never authored
   separately. Every persisted pair passes `verifyCapabilityEvidence`, and the registry passes
   `verifyHarnessToolsEvidence`. A literal `"observed"` outside the derivation function is a
   review blocker.
5. **Evidence locations.**
   - GATE-2: `<AFW_WORK_ROOT>/suites/gate-2/<revision>/…`
   - GATE-3: `<AFW_WORK_ROOT>/suites/gate-3/<revision>/…`
   - gate runner: `<AFW_WORK_ROOT>/suites/gate/…`

   Reports print `<AFW_WORK_ROOT>`, never the real path. Receipts, reports and logs carry no
   credential value and no account secret. Worker credentials are referenced by store name only.
6. **Acceptance self-tests** under `tests/acceptance/` are run with
   `bun test --path-ignore-patterns='**/node_modules/**' ./tests/acceptance/<file>.test.ts`. The
   CLI flag replaces `bunfig.toml`'s ignore list, which keeps the paid suite out of a bare
   `bun test`. They are offline, run on both platforms, and are added to hosted CI by W7-EVID.

---

## 3. Round A — W67-CONTRACT `phase1-gate-contracts`

- **Goal:** publish every seam W6 and W7 compose against, so ten agents never import each other.
- **Owns:** see section 1.
- **Implements:** §15.4 (report shape), §12.1–12.3 (contract types), §7.3 step 5 (merge
  operation shape), §11 (family contract), §16.3 (inventory classes), and OQ-2 pin slots.
- **Deliverables:**
  1. **Tighten `gate-report` Phase-1 only.** The Phase-0 branch stays byte-identical, and its
     fixtures still validate.
     - `driverOutcome.routes[]` becomes required (minItems 1). Each entry has `route`, `subject`
       (the probe-report subject), `probeId`, `revision`, `digest` (sha-256) and
       `outcome ∈ exercised|unavailable|failed`.
     - `probe.state` gains `failed` (reason required).
     - `phase1Gate.legs[]` becomes required (minItems 1). Each leg has `name`, `kind`, `outcome`,
       `reason?` and `prerequisites[]?`, with `outcome: unsupported ⇒ kind: real ∧ prerequisites
       minItems 1`.
     - Extend the Phase-1 semantic check in `src/evidence.ts`: each gate outcome equals the
       aggregate of its legs; GATE-2 `pass` ⇒ no driver is `untested` or `failed`; a driver
       `observed` ⇒ at least one route `exercised`.
     - Regenerate the types. Add a known-good and known-bad instance for each new rule.
  2. **IPC `merge` operation** in `packages/schemas/src/ipc.ts` and `contracts/ipc.ts`.
     - Request: `{ runId, commitIds[], destination, expectedIntegrationBase }`.
     - Reply: `{ merged: true, destination, commit }` or a typed refusal (`merge-unverified`,
       `merge-destination-moved`, `merge-extra-change`, `grant-denied`).
  3. **`contracts/model-family.ts`.** `ModelFamilyResolver` resolves a trusted label to a family
     and an observed model id to a family, over a closed canonical family vocabulary in which an
     unknown family resolves to `undefined`. The file also fixes the reply stamp field names. Add
     `Settlement.observedModel?: string` to `drivers/types.ts`: the model id the transport itself
     reported for this turn, never an echo of the request.
  4. **`tests/acceptance/lib/phase1.ts`** defines:
     - `Phase1GateId`, `LegKind`, `Phase1Leg`, `Phase1GateResult` and `aggregatePhase1` (fail >
       unsupported > pass; a missing required leg fails);
     - `REQUIRED_REAL_LEGS` for GATE-3 (section 6);
     - `ProvisioningItemId` and `ProvisioningReport`, plus a loader for the declaration file;
     - the GATE-2 shapes: `Gate2Summary`, `RouteOutcome` and `DriverSummary`;
     - `DimensionExerciser` (a dimension yields its probe-report entry, receipts and optional
       `bootstrap`, `callCapTrial`, `injectionWorkers` or `accountingTrials`);
     - `LegProvider` and `Phase1Context`, which carries the injected daemon/launcher factories,
       the provisioning report, the declaration and the live-spend flag;
     - `GateRunners`, which W7 receives by injection: `runGate1`, `runGate2`, `runGate3`,
       `loadLinuxEvidence` and `runInventoryConformance`;
     - the inventory classes `MUST_DELIVER`, `CONDITIONAL = ["codex-native"]` and
       `DEFERRED = ["gemini","kimi","skills"]`, plus the test tag convention `[inventory:<item>]`;
     - `ACCEPTANCE_SELFTEST_FILES`, the list of self-test files above for CI.
  5. **`scripts/pins.json`.** Add harness slots `agy`, `pi`, `hermes`, `copilot` and `cursor`, and model
     slots for all eight harnesses, including Cursor. New values stay `null` with a one-line note each; a `null` value
     means the item is a probe prerequisite. Pin values are an operator input (OQ-2).
- **Acceptance:**
  - `bun test packages/schemas`: type drift and every self-test pass; Phase-0 fixtures stay
    valid; each new known-bad instance is rejected.
  - `bun test packages/workflow/test/contracts.test.ts`, `bun run typecheck` and
    `bun run ci:tier0` are green.
  - `bun test --path-ignore-patterns='**/node_modules/**' ./tests/acceptance/offline-selftest.test.ts`
    reports more than zero tests. This proves the self-test command in section 2.6.
- **Depends on:** Wave 5 closed, meaning its cross-model review has passed and HEAD contains
  Wave 5b. The schema/acceptance half may start earlier: no Wave-5b agent touches
  `packages/schemas` or `tests/acceptance`. The `packages/workflow` half waits.

---

## 4. Wave 6 tasks (Round B)

### W6-OSB `windows-confinement-backends` (G1)

- **Goal:** implement the Windows backends the shipped launcher names, so that a provisioned
  runner establishes a real cross-principal confinement. An unprovisioned runner names exactly
  which runner item is missing.
- **Composes against:** the existing backend interfaces in `boundary/*` and
  `execution-boundary.ts`, `verifyBootstrapObservation`, `probeCrossRunControlDenial`,
  `PerWorkerBrokerEndpoint`'s `networkConnection`, and the Round-A provisioning vocabulary.
- **Implements:** §7.2, §7.7, the §12.2 launcher-owned bootstrap, Decision 5, and the §1.3 Linux
  refusal.
- **Deliverables:**
  1. **`WindowsConfinedChildCreator`.** It launches the exact pinned executable suspended, under
     the leased worker principal, inside a fresh Job Object. The job is kill-on-close, with
     breakaway disabled, an active-process limit and UI restrictions. The child runs in the
     sanitized profile home with the checkout as its working directory. It is resumed only after
     the job assignment is confirmed. The creator also implements `bootstrap(stage)` and
     `finishBootstrap`. It uses the Windows process and Job Object APIs through `bun:ffi`.
     Worker credentials are resolved by reference from the runner's OS credential store and are
     never logged, journaled or returned.
  2. **A sanctioned install seam in `os-launcher.ts`.** Only the Windows backend module can
     install the creator. A caller-supplied applier or test double can never enable native
     creation from a public route. Test doubles live only under `packages/workflow/test/**`.
  3. **`WindowsConfinementApplier`.** It sets the checkout DACL for the worker SID: modify on its
     own checkout only, with explicit deny on peer checkouts, the run store and the shared git
     common directory. It verifies the provisioned per-SID egress rule group (broker-only allow)
     and revokes everything on release.
  4. **`WindowsBootstrapRunner` and the in-boundary probe program.** The privileged observer
     seeds and reads back the outside sentinel. The probe stage and the harness stage each
     exercise:
     - a write denied by the hook;
     - a write denied by the executor;
     - an own-checkout write (on a write grant);
     - a broker reach;
     - a denied connection to a prohibited destination the supervisor has proven live, with zero
       accepted connections.

     The runner returns an `OsBootstrapObservation` with loaded components and fresh session ids
     (§7.7). It also supplies cross-run `receiver`s that act as the worker principal, for the
     two-worker control-denial probe.
  5. **`JobObjectFenceObserver`.** It reports `terminated` (job active count 0) or `fenced`
     (write access revoked), with an evidence digest.
  6. **Broker principal resolver.** It maps a loopback peer to its owning process, then to the
     token user SID, then to the leased worker authority. Anything else gets 403.
  7. **`boundary/windows/provisioning.ts` and `scripts/provision-check.ts`.** They detect each
     `os.*` item and print the report. Exit is 0 when every item is present, 3 when items are
     missing (each with remediation text and no secret or path), and 1 when a declared item is
     missing.
  8. **Prerequisite wording.** After this task, `OsBoundaryLauncher.missing()` returns only
     provisioning item ids. A test asserts that the production construction path always supplies
     every backend, so "creator not implemented" can no longer surface as a prerequisite.
- **Offline-proven:**
  - Unit tests over an injected `WindowsApi` shim check call order and handle cleanup. Every API
    failure maps to `failed`, never `unsupported`, and no credential bytes appear in errors.
  - A **same-principal mechanism self-test** runs on Windows, including hosted CI: a real Job
    Object, a suspended same-user child, assignment, breakaway refused, kill-on-close and an
    accounting query. It is labelled `deliverable` and never yields `os-enforced`.
  - On Linux, an explicit refusal test checks the non-Windows prerequisite.
- **Honest exit 3:** `os.worker-accounts`, `os.worker-sids`, `os.worker-credential-refs`,
  `os.process-creation-right`, `os.egress-rule-group`, `os.run-registry-protected`,
  `os.issuance-store-protected`.
- **Acceptance:**
  - `bun test packages/workflow/test/boundary-windows.test.ts packages/workflow/test/boundary-provisioning.test.ts packages/workflow/test/execution-boundary.test.ts packages/workflow/test/boundary-probe.test.ts`
    passes with 0 failures on Windows and Linux.
  - `bun run scripts/provision-check.ts` exits 3 on today's runner and lists the missing `os.*`
    items.

### W6-WIRE `production-confined-path` (G2, G3 implementation, G4 call site)

- **Goal:** make the production runtime actually dispatch through the launcher, and add the
  authorized explicit merge and the operator-only seams GATE-3 needs.
- **Composes against:** the existing `OsBoundaryLauncher` API (`establish`, `open`,
  `LaunchOutcome`), `PerWorkerBrokerEndpoint`, `CommitService.merge`, and the Round-A `merge`
  operation and `ModelFamilyResolver` interface. Concrete Windows backends and the concrete
  resolver are injected; they are never imported here.
- **Implements:** Decision 5 (the supervisor admits `os-enforced`; the transport accepts the
  descriptor), §7.2, §7.3 (fence and step 5), §7.5 (the result tool routed through the broker),
  §7.6 (the ACP permission broker on real peers), §8.1 (operator seams) and §11 (call site).
- **Deliverables:**
  1. **Confined dispatch in the supervisor.** For an `os-process` driver:
     - Build a `LaunchRequest` from the durable assignment and the driver's selected route. The
       `executableRevision` is the content digest of the resolved binary, never a path.
     - Allocate the per-worker broker first, then call `launcher.establish`.
     - Map the outcome. `unsupported` becomes `execution-boundary-unavailable` with the
       prerequisite ids. `failed` and `busy` become distinct typed failures and are never mapped
       to "unavailable".
     - On success, attach `confinement` to the request and use the returned boundary. Pass
       `fenceSource` into `bindWriterAssignment`, replacing today's `undefined`. Mount the
       attempt-scoped result tool through the broker. Build the production `DriverContext`:
       broker, backend-handle callback, abort signal, and `fallbackAuthorization` bound to the
       route identity and grant.
  2. **Daemon and service options:** `launcher`, `acpPeers`, `modelFamilies`, and a passthrough
     for the trusted operator `commitServiceFactory`. None is reachable from a client route. The
     default stays the in-process policy boundary, for offline runs.
  3. **Real ACP peers** for every named ACP route in the §3.2 table, built through
     `acp-transport.ts`. The result tool goes through the per-worker broker, replacing the
     per-session loopback mount.
  4. **Explicit merge.** An IPC `merge` handler requires the run capability and receiver-derived
     write authority. It rechecks receipts, bases and publication records, then calls
     `CommitService.merge` with a conditional destination update. The CLI gains
     `afw merge <run> --commit <id> --commit <id> --into <ref>`. The MCP family keeps its five
     tools unchanged.
  5. **Cross-model call site.** When a call declares `peer`, resolve both families through the
     injected resolver before dispatch; refuse same-family or unknown with zero dispatches. After
     settlement, stamp the family of `observedModel` on the delivered reply, and refuse acceptance
     on a mismatch.
- **Offline-proven** (test-only creator and bootstrap doubles in `packages/workflow/test/**`, real
  git):
  - confinement is attached;
  - a fenced writer is captured → verified → promoted through the live loop;
  - outcome mapping is correct, and Linux is refused;
  - a client cannot inject a launcher, driver or commit factory;
  - merge accepts exactly the verified ids and rejects an extra ancestor, a moved destination or
    an unverified id;
  - a family refusal makes zero dispatches;
  - GATE-1 stays at 49/49.
- **Acceptance:**
  `bun test packages/workflow/test/confined-dispatch.test.ts packages/workflow/test/merge-op.test.ts packages/workflow/test/supervisor.test.ts packages/workflow/test/fenced-writer-settlement.test.ts packages/cli && bun run gate:fixtures && bun run ci:tier1`.
- **Note:** drivers are owned by W6-XMV in this round. If the production `DriverContext` needs a
  driver edit, raise it to the orchestrator; do not edit the file.

### W6-XMV `cross-model-identity` (G4)

- **Goal:** the runtime itself resolves and observes model families (§11). This task replaces the
  test-host stand-in.
- **Composes against:** the Round-A `ModelFamilyResolver`, `Settlement.observedModel` and stamp
  field names.
- **Deliverables:**
  1. The sandbox admits the `peer` option: a validated label, journaled, and part of the input
     identity (§6.1).
  2. Every driver fills `observedModel` from its transport's own init or terminal evidence. When
     the transport reports nothing, the field is absent.
  3. `routing/model-family.ts` holds the concrete resolver. It maps labels to families from
     trusted routing (project profile, route table, pinned model) over the closed vocabulary. An
     unknown family resolves to `undefined`, which leads to refusal.
  4. Align the cross-model-validate pattern and its test with the runtime's real stamp fields.
     Behaviour is unchanged.
- **Offline-proven:**
  - Recording transports prove the extraction.
  - A recording driver that reports a model other than the one requested yields a mismatch.
  - A same-family or unknown label is refused before dispatch.
- **Acceptance:**
  `bun test packages/workflow/test/model-family.test.ts packages/workflow/test/sandbox.test.ts packages/workflow/test/preflight.test.ts packages/workflow/test/drivers-native.test.ts packages/workflow/test/drivers-acp.test.ts packages/workflow/test/drivers-tool.test.ts plugins/afw && bun run gate:fixtures`.

### W6-EMIT `phase1-emitters` (G5)

- **Goal:** deliver the §16.3 rows that Phase 1 brings online with its drivers. Each row ends up
  implemented and offline-validated, with its live provisioning status reported.
- **Deliverables:**
  - Hermes native emitter, with its loader fixture, validator and install scanner.
  - Antigravity native emitter, with its loader fixture and validator.
  - Pi native emitter, with its loader fixture and validator.
  - Codex portable install and the native-hook trust/enablement step.
  - The conditional native Codex emitter. It is built only if the pinned Codex rejects the
    portable route; otherwise it is reported `not-applicable` with that evidence.
  - Cursor and Copilot CLI portable installs, with the Cursor generic-ACP path identified.
  - Registry registration for every new emitter.
  - Every test is tagged `[inventory:<item>]`.
- **Offline-proven:** native roots are generated through `afw build`, committed, drift-checked
  and checked by their validators on both platforms. Loader fixtures against real hosts depend on
  the harness: they run in `gate:loader` on the runner, and an absent harness is `unsupported`,
  never a pass.
- **Acceptance:** `bun test packages/build tests/conformance/targets`; the public
  `afw build --check` reports no drift; `bun run check:repo`. On the runner, `bun run gate:loader`
  reports the new hosts as `unsupported (harness.<h>.installed)` when they are absent.

### W6-PROBE `gate-2-engine`

- **Goal:** the GATE-2 orchestration: one record plus a linked report per concrete tuple, for
  all eight drivers, through the real execution path (section 5).
- **Composes against:** the drivers' shipped route tables (existing `@afw/workflow` exports), the
  `@afw/schemas` validators and verifiers, the Round-A `phase1.ts` types, and injected
  daemon/launcher/exerciser factories.
- **Deliverables:**
  1. Route enumeration from the shipped tables.
  2. Harness-side prerequisite detection, merged with the injected OS provisioning report and the
     declaration file.
  3. A per-route session through a probe-scoped production daemon, in which the injected
     exercisers run.
  4. Assembly of each exercised report and its digest.
  5. Record derivation (rule 2.4); `unavailable` and `failed` reports; registry assembly and
     verification.
  6. `Gate2Summary` and the evidence layout.
  7. Leg providers: `deliverable:<driver>-launch-path` ×8, `real:runner-provisioning`,
     `real:probe:<driver>/<route>` and `real:registry`.
- **Self-tests (offline, both platforms):** the evaluator fails on each of these:
  - a missing driver or route;
  - an `observed` dimension without receipts;
  - an `observed` record paired with an `unavailable` report;
  - a subject mismatch or a tampered digest;
  - an `unavailable` report on a declared-provisioned item;
  - a `failed` report;
  - an empty or generic prerequisite reason;
  - a registry row whose provenance does not match any exercised report.
- **Acceptance:**
  `bun test --path-ignore-patterns='**/node_modules/**' ./tests/acceptance/gate2-selftest.test.ts`.

### W6-DIM `gate-2-dimensions`

- **Goal:** one `DimensionExerciser` per probe-report dimension (15), plus the recovery-mapping
  trials and the `tool-inspected` evidence that feeds the registry (section 5 table).
- **Rules:**
  - An exerciser emits **exactly** the control action names that `requiredActions()` in
    `packages/schemas/src/evidence.ts` expects.
  - It claims the stronger value only when the full control set ran. Otherwise it reports the
    weaker value or leaves the dimension unobserved.
  - The execution-boundary exerciser maps `OsBootstrapObservation` and the cross-run entries
    into `bootstrap` plus receipts that satisfy `checkBoundary`.
- **Offline-proven:** each exerciser runs against recording drivers and launcher doubles.
  - Good evidence verifies.
  - Each weakened scenario (cancel acknowledged without termination, a session id without
    operation evidence, discovery without invocation, a hook-only denial) yields the weaker value
    or unobserved.
  - Tampered receipts are rejected.
- **Acceptance:**
  `bun test --path-ignore-patterns='**/node_modules/**' ./tests/acceptance/dimensions-selftest.test.ts`.

### W6-X `gate-3-cross-harness`

- **Goal:** the GATE-3 leg providers in section 6, the offline real-git rehearsal, and the GATE-3
  evaluator.
- **Composes against:**
  - the Round-A types;
  - an injected daemon factory (real launcher in Round C) and the `Gate2Summary`, used to choose
    two exercised writer routes on distinct harnesses and a different-family producer/reviewer
    pair;
  - the trusted operator `commitServiceFactory` seam, used to cut the supervisor process at each
    durable boundary;
  - the `afw merge` and `afw resume` processes;
  - the cross-model-validate pattern.
- **Owns its own fixtures:** the scoped artifacts, a passing checker, a failing checker and the
  workflow scripts.
- **Self-tests:** the evaluator rejects each of these:
  - a pass with any `real` leg not passing;
  - a merge with an extra ancestor, the failed payload, the extra file, or a tree that differs
    from the checked diffs applied to the base;
  - two publications, or a redispatch after the resumer race;
  - a same-family producer/reviewer, or a declared family that disagrees with the observed
    identity;
  - a rehearsal leg offered as a real leg.
- **Acceptance:**
  `bun test --path-ignore-patterns='**/node_modules/**' ./tests/acceptance/gate3-selftest.test.ts`.

### W6-DETACH `detached-client-proof`

- **Goal:** run the §8.4 proof for each creator: the CLI, the installed MCP server (committed
  target) and the library. It uses real processes and the real OS-local transport. The recording
  driver is pre-registered through the trusted `main(argv, serviceOptions)` seam, exactly as the
  spec prescribes, so the proof is a **`real` leg that can pass today**.
- **Steps for each creator:**
  1. Hold a real pending dispatch.
  2. Capture the id and the private capability at creation.
  3. Hand both to a fresh second client, then kill the creator.
  4. The second client observes the run, reads the card, receives progress from `result --wait`,
     stops the run and reads the terminal outcome.
- **Negative controls:**
  - the id alone is denied;
  - another run's capability is denied, including on the old owner-token recovery path;
  - the server exposes exactly five mounted workflow tools;
  - a client-supplied test driver is refused.
- **Acceptance:**
  `bun test --path-ignore-patterns='**/node_modules/**' ./tests/acceptance/detached-selftest.test.ts`
  passes on Windows and Linux (offline).

---

## 5. GATE-2 specifics

**Tuples.** Rows are enumerated from each driver's shipped route table, so no route can be skipped
silently. A route present in the table with no report fails GATE-2. Each primary and each named
fallback is its own row:

| Driver | Routes |
|---|---|
| Claude Code | stream |
| Codex | exec; app-server |
| Antigravity | stream |
| OpenCode | acp; standalone; http; free-model |
| Pi | rpc; json; acp (fixed `unsupported (route.pi-acp.peer)`) |
| Hermes | acp; oneshot |
| Copilot CLI | json |
| `acp-generic` | each named peer, including the T1 ACP fallbacks |

The model comes from the harness model pin, the version from the harness pin, the host OS from
the runner, and the policy from the probe policy label.

**Per route:**

1. Resolve prerequisites. If any is missing, write an `unavailable` report with
   `prerequisite.state` and an ordered, exact reason. If the missing item is declared, write a
   `failed` report instead (regression).
2. Otherwise run the session through the production daemon. The real launcher calls `establish`
   on the production descriptor, which runs the launcher-owned bootstrap.
3. Run every exerciser and assemble the `exercised` report. Any failed control produces a
   `failed` report with its `failedControl` receipt.
4. Derive the record. Verify the pair and the registry.

**Dimensions** (12.2). `requiredActions()` is the normative control list.

| Dimension | Exercise | Weaker result |
|---|---|---|
| structuredOutput / model / effortLevels | wire setting confirmed plus unsupported value refused; terminal native decode, scoped tool receipt, or same-session repair | requested-only or free text → not observed |
| usageAccounting / hardCallCap | two operations reconciled against provider totals, with duplicate and incremental readings; an over-limit request | no source reconciliation → at most `estimated`; an overrun voids the cap |
| hostTurnFeed | stable turn and source ids, debits, duplicates, a missing reading recovered | otherwise observed `false` (`feed-unavailable`) |
| cancellation | held work, cancel routed to its owner, process tree terminated, late result refused | acknowledgement only → `best-effort` |
| sessionResume plus recoveryMapping | same session, unique prior turn; per key/handle lookup trial across reconnect | a session id alone → not recovery |
| mcpInjectionScope | two concurrent brokers; own tool discovered and invoked; peer and stale attempts denied; shared configuration inspected | discovery only → not observed; peer success → fail |
| enforcement | allowed plus prohibited per permission, with the denying layer receipted | hook-only → not `os-sandbox` |
| executionBoundary plus cross-run | production bootstrap; two live workers with positive controls; the operating-system denials repeated by the harness worker in a witnessed harness turn, whose first action is recorded by its sealed hook delivery and basis (a hook counts only where a hook process was witnessed) | dead endpoint, missing control or test launcher → fail; denials performed by the staged probe program (the launcher-owned no-model exercise) → the weaker value with the exact limitation recorded, never the stronger one |
| interaction / hostChat | question delivered and authenticated answer resumes the operation; card plus host delivery receipt | otherwise observed `false` (`*-unavailable`) |
| credentialSource / billingPrincipal | category bound to the route; unauthorized fallback refused before any prompt | unknown stays unknown |

**GATE-2 outcome** (recommended rule; OQ in section 10):

- **fail** on any of: a missing driver or route; invalid evidence; a fabricated `observed`; a
  `failed` report; a declared item missing; a deliverable leg failing; the inventory
  must-deliver leg failing (added in Round C).
- **unsupported (exit 3)** when there is no failure but any `os.*` item is missing, or any
  route of a **declared** harness is unavailable for an undeclared item.
- **pass** otherwise. Routes of undeclared harnesses may stay honest `unavailable` without
  blocking a pass. This reflects §1.1: GATE-2 "does not require every harness to be present".

**On today's runner:** every route is `unavailable`, naming the missing `os.*` items, followed by
any `harness.*` items. The deliverable legs pass. The registry has zero rows and is valid. GATE-2
is `unsupported` and the exit is 3.

---

## 6. GATE-3 specifics

| Leg (`REQUIRED_REAL_LEGS` unless marked) | Kind | Today | Prerequisite for a real pass |
|---|---|---|---|
| `detached-client-{cli,mcp,library}` | real | **pass** | — |
| `narrowed-grant-receiver`: attested read-only succeeds; no evidence → zero dispatch; independently enforced endpoint; conflicting minima; tool-only vs OS minimum; untested claim refused | real | **pass** | — |
| `narrowed-grant-os-denial`: a matching observed OS denial admits the OS-required step; the worker write is OS-denied | real | unsupported | `os.*`, one exercised harness whose route carries the stronger executionBoundary value (`probe.harness-turn`), `operator.live-spend-consent` |
| `writers-two-harnesses`: independent checkouts, refs, scopes and pinned checkers; candidate → full-diff and payload check → receipt → CAS of that exact commit | real | unsupported | `os.*`, two declared harnesses exercised in GATE-2 with the stronger executionBoundary value (`probe.harness-turn`), `operator.live-spend-consent` |
| `git-admin-denied`: both workers' writes to the shared git common directory are denied, verified by the observer | real | unsupported | `os.*` |
| `cross-run-denials`: §7.2 with positive controls | real | unsupported | `os.*` |
| `negative-writers`: failing checker; unexpected in-checkout file; refs at base; denied candidates inspected after takeover | real | unsupported | as for the writers |
| `interrupt-race-resumers`: a cut at each publication boundary; two concurrent `afw resume`; one publication, zero redispatch | real | unsupported | as for the writers |
| `exact-two-commit-merge`: `afw merge` of exactly the two ids; introduced commits and the full tree compared; the failed payload, extra file and every unverified change absent | real | unsupported | as for the writers |
| `cross-model-live` and `same-family-rejected-live`: identities observed from the transport | real | unsupported | `os.*`, two declared harnesses of different families whose routes carry the stronger executionBoundary value (`probe.harness-turn`), `operator.live-spend-consent` |
| `commit-service-rehearsal` (not required): the same writer, negative, race and merge sequence with recording writers and real git through the live supervisor loop | rehearsal | pass | never counts |
| `cross-model-rehearsal` (not required): the pattern through the real supervisor with stamped recording identities | rehearsal | pass | never counts |

GATE-3 passes only if every `real` leg passes. Today the detached and receiver legs pass and the
others are honest `unsupported`, so GATE-3 is `unsupported` and the exit is 3. The seven legs that
depend on harness-worker confinement — `narrowed-grant-os-denial`, `writers-two-harnesses`,
`negative-writers`, `interrupt-race-resumers`, `exact-two-commit-merge`, `cross-model-live` and
`same-family-rejected-live` — additionally derive the exact prerequisite `probe.harness-turn` from
the verified routes: they pass only when every selected route carries the stronger executionBoundary
value (harness-worker denials in a witnessed harness turn) and `operator.live-spend-consent` is
present; a candidate whose probes carry only probe-program denials therefore finalizes with exit 3,
never 0. The two OS-only legs, `git-admin-denied` and `cross-run-denials`, are harness-independent
and need no route. Withholding the
confinement-dependent legs follows spec §15 exactly. A missing implementation, failed denial or
mismatched receipt on a provisioned runner fails the gate.

**Open deliverable (recorded after the integrated Round-C review).** At the Round-C HEAD no production
path produces the stronger executionBoundary value: the boundary's route exercises are the protocol
handshake and the diagnostic, the bootstrap observer never produces the launcher's typed harness-turn
record, and the Windows composition supplies no harness-turn verifier. `probe.harness-turn` therefore
cannot be met on any runner, provisioned or not, and the seven confinement-dependent legs above cannot
pass until the harness-turn exercise lands — the exercise, the observer's record and the verifier in
W6-OSB, its registration per route in W6-PROBE, its composition in W67-INT. Until then their
`unsupported` row is the stated condition of a missing implementation, named by the integration's
not-yet-live list and the gate runbook; the rule of §1.1 that a missing implementation never surfaces
as a provisioning item is restored only when that deliverable lands.

**Status of that deliverable (landed; a first fix round landed; a second is in progress after a re-review).**
The exercise, the observer's record and the verifier, the launcher's acceptance of a turn and its seal, the
consumers' adoption, the integration's composition and the route conditions have landed (§1.1). What is
WIRED: for an asked establishment the launcher starts the real pinned harness for one turn as the confined
worker in its own job, takes a denial only from operating-system records, and seals what was witnessed. What
is NOT shown: no real harness has run such a turn — offline it is exercised with a stand-in harness and an
audit double — so nothing here says what a real turn will produce. The deliverable is NOT closed. The first
pair of reviews found, among others, that a leak coinciding with an observer fault could be sealed over by a
later attempt and that a confined worker's launch never set the harness's own permission layer; both were
fixed in a round that has landed. The re-reviews of that round disagree: one finds the path sound as far as
offline evidence goes; the other reproduced two further ways for a success record to escape adjudication (a
record that becomes visible after the observer's read; a cap that ends the establishment first) and found a
capped record's history resting on the wording of a reason and a driver trusting a confinement flag a caller
can construct (§1.1 lists every finding and ruling). Until the second round has landed and been re-reviewed,
`probe.harness-turn` is not yet a condition an operator can meet on every route, and the rule that a missing
implementation never surfaces as a provisioning item is not yet restored for these seven legs. Three limits
hold in any case. First, no plugin hook is installed in a worker's harness home today, so every sealed turn
carries the hook leg `none` on the basis `os-denial`, and a pass of these legs certifies operating-system
confinement, not that a hook stopped an action. Second, the path has not yet run on a provisioned runner:
offline the turn is exercised with a stand-in harness and an audit double, while the real audit source, the
real harness and the real egress rule are shown only with every prerequisite present, live-spend consent and
its turn cap — so on this runner the legs remain `unsupported` and the exit is 3. Third, a job member that
exits before the timeline can open it leaves the attempt incomplete, or disqualifies it when a denial names
that member; taking membership from the operating system's process records is decided and not built.

---

## 7. Wave 7 tasks (Round B) and runner specifics

### W7-GATE `phase-1-gate-runner` (G8)

- **Goal:** the Phase-1 executor, report assembly, inventory derivation and hardened review. It
  takes `GateRunners` by injection, so it is fully unit-testable with synthetic results. The
  Phase-0 `run-gate.ts` and `report.ts` stay unchanged.
- **Deliverables:**
  1. **`executePhase1Gate(deps)`:**
     - assert the CI wiring;
     - run GATE-1, GATE-2 and GATE-3, requiring exactly one result per id (a missing, duplicate
       or mis-identified result is structural);
     - build the eight-driver inventory. A driver is `observed` if at least one route was
       exercised and verified, `failed` if any route failed, and otherwise takes the primary
       route's prerequisite state. `untested` is never used. `delivered` comes from the
       deliverable leg;
     - derive the 21-item emitter/validator inventory (deliverable 2);
     - assemble `gate1Evidence`. Windows comes from this run. Linux comes from
       `loadLinuxEvidence`; it must be platform `linux` at the same revision with 49 rows and a
       recomputed digest. Missing or mismatched Linux evidence fails GATE-1;
     - require a clean worktree at HEAD;
     - compute `evidenceDigest` over the report minus `evidenceDigest` and
       `independentVerification` (the `gate1EvidenceError` formula).
  2. **Inventory derivation.**
     - `implemented` comes from the `@afw/build` registry and the named install/validator steps.
     - `offlineValidated` comes from `runInventoryConformance`: at least one passing and zero
       failing tests tagged `[inventory:<item>]`.
     - `liveProvisioning` comes from the provisioning report (`deferred` for the deferred class,
       `not-applicable` for codex-native with evidence).
     - Never a literal `true`. A must-deliver gap becomes a failing `deliverable:inventory` leg.
  3. **Review hardening.** A review is rejected, each with its own reason, when:
     - the supplied review is malformed;
     - `observedReviewerIdentity`'s family differs from `reviewerModelFamily`;
     - the reviewer family is unknown;
     - the reviewer family is in the **producer family set** derived under §1.1 item 3 from
       phase-range `Produced-By-Family` trailers and the attested backfill;
     - the revision is stale, or it is bound to a different candidate digest;
     - the verdict is `fail`.
  4. **Two-pass sign-off** (recommended; section 10).
     - Pass 1 writes the unsigned candidate and its evidence bundle (every referenced record,
       report and registry) to `<AFW_WORK_ROOT>/suites/gate/` and prints the revision and digest.
     - `--finalize <candidate> --review <file>` re-runs no probe. It re-verifies the candidate:
       revision = HEAD, digest recomputed, the full `validate("gate-report")`, and every bundled
       pair and registry through the `@afw/schemas` verifiers. It then consumes the review and
       writes `gate-report.json`.
  5. **`args.ts`** parses `--phase 0|1`, `--review`, `--finalize`, `--linux-evidence` and
     `--report`.
- **Exit matrix:**

  | Condition | Exit | Output |
  |---|---|---|
  | Structural: a gate result missing, duplicate or mis-identified; CI wiring regressed; candidate schema-invalid; finalize revision ≠ HEAD or bundled evidence fails re-verification | 2 | none |
  | Any gate fails. This includes missing Linux evidence, a must-deliver gap, an `unsupported` reason outside the vocabulary or on a declared item, and a correctly linked `failed` probe report (its failure receipt, no capability record, excluded from the registry input; `phase1GateExit`) — a reported failure is never structural | 1 | unsigned candidate |
  | A supplied review is rejected | 1 | unsigned candidate |
  | No failure, finalize detects that no third-family reviewer is reachable | 3 | unsigned candidate with `review.third-family-unavailable` reported as the prerequisite |
  | No failure, at least one gate `unsupported` | 3 | unsigned candidate; with an accepted review, `--finalize` writes `gate-report.json` with `aggregateUnsupported: true` |
  | All three pass on the initial run, awaiting review | 1 | unsigned candidate |
  | All three pass and an accepted review (finalize) | 0 | `gate-report.json` with `aggregateUnsupported: false` |

- **Self-tests:** every row of the exit matrix; every review rejection reason; Windows/Linux
  revision mismatch; a dirty tree; an `observed` driver without a route reference; a hard-coded
  inventory flag; a snapshot of the Phase-1 schema's required arrays, so that loosening fails a
  test.
- **Acceptance:** `bun test tests/gate`.

### W7-EVID `gate-1-evidence-and-ci` (G6)

- **Deliverables:**
  1. **`run.ts --evidence-out <file>`** writes the `fixtureEvidence` object:
     `{ revision, evidenceDigest, resultCount, allPassed, artifact: { revision, platform,
     results: [{ id, outcome, selfTest: { acceptedGood, rejectedBad } }] } }`. It refuses to
     write on a dirty tree. `_fixture.ts` reports the two self-test controls separately; the
     fixture rows are unchanged.
  2. **`ci.yml`.** Both matrix legs add these mandatory suites:
     - `gate1-evidence`: `bun run gate:fixtures --evidence-out …`, with the artifact uploaded
       per OS;
     - `gate-runner`: `bun test tests/gate`;
     - `acceptance-selftest`: the command in section 2.6 over `ACCEPTANCE_SELFTEST_FILES`.
  3. **`ci-config.ts`.** Narrow the hosted-acceptance pattern so that only `gate:fixtures` is
     allowed. `gate`, `gate:probes`, `gate:cross-harness`, `acceptance` and the Phase-0
     `gate:*` scripts stay forbidden. Assert that both operating systems run and upload the
     GATE-1 evidence. Assert that nightly fetches the Linux evidence for the same revision and
     runs `bun run gate` once on the self-hosted Windows runner.
  4. **`nightly.yml`.**
     - Fetch the Linux GATE-1 artifact of the CI run for the same SHA and pass it as
       `--linux-evidence`.
     - Upload `gate-report.json` when it exists, otherwise the unsigned candidate. Exit 3 is
       not an upload failure.
     - Keep `probe:capabilities`/G-A…G-E runnable as `bun run gate --phase 0` on demand.
- **Acceptance:** `bun run gate:fixtures --evidence-out <AFW_WORK_ROOT>/suites/gate1/evidence.json`
  exits 0 and the file passes the `gate1EvidenceError` binding;
  `bun test tests/gate/ci-config.test.ts tests/conformance/runtime/gate1-evidence.test.ts` passes.

---

## 8. Round C — W67-INT `wave-6-7-integration`

- **Goal:** wire the concrete Round-B modules together, close G6, and run the integrated gate.
- **Deliverables:**
  1. **`tests/acceptance/run.ts`** gains a Phase-1 registry. `--only GATE-2` and
     `--only GATE-3` import `gates/gate-2-probes.ts` and `gates/gate-3-cross-harness.ts`
     explicitly. These are thin assemblers of the Round-B leg providers; GATE-2 also gets the
     `deliverable:inventory` leg from W7-GATE's `inventory.ts`. The Phase-0 G-A…G-E path is
     unchanged.
  2. **`lib/phase1-wiring.ts`** builds the probe-scoped production daemon from W6-WIRE's options
     plus W6-OSB's backends and provisioning report, W6-XMV's resolver and W6-DIM's exercisers.
  3. **`packages/cli/src/cli.ts`** (daemon branch only) injects the concrete launcher.
     **`packages/workflow/src/index.ts`** exports the new public symbols. Test doubles are never
     exported.
  4. **`scripts/gate.ts`** gains `--phase 1` (the default) wired through
     `executePhase1Gate(GateRunners)`. `--phase 0` keeps the existing executor.
  5. **`offline-selftest.test.ts`** checks both registries.
- **Acceptance:**
  - Offline, on Windows and Linux: `bun run ci:tier0`, `bun run ci:tier1`, `bun test tests/gate`,
    every acceptance self-test, and `bun run gate:fixtures --evidence-out …` all pass.
  - **On the Windows runner** with the external work root:
    - `bun run gate:probes` exits 3. Every route shows its exact prerequisites, and the
      deliverable and registry legs pass.
    - `bun run gate:cross-harness` exits 3. The detached and receiver legs pass, the rehearsals
      pass, and the confinement legs are `unsupported` with their ids.
    - `bun run gate --linux-evidence <file>` exits 3 and writes the unsigned candidate.
    - After the independent third-family review (§1.1 item 3: a reviewer outside the producer
      family set derived from the commit trailers, its receipt verified against the runtime
      record; a Codex review is the interim per-wave gate and never this record),
      `bun run gate --finalize <candidate> --review <receipt>` exits 3 and writes
      `gate-report.json` with `aggregateUnsupported: true`.
  - Any `fail`, and any exit 2, is a defect to fix before review.

---

## 9. Parallelization map

| Round | Agents | Why this order |
|---|---|---|
| A | W67-CONTRACT | Every Round-B task composes against these seams: report shape, leg/provisioning vocabulary, merge operation, family contract, pin slots. Changing them mid-round would fan out to ten agents. |
| B | W6-OSB, W6-WIRE, W6-XMV, W6-EMIT, W6-PROBE, W6-DIM, W6-X, W6-DETACH, W7-GATE, W7-EVID (10 in parallel) | Owned paths are disjoint. Each task runs offline and alone against injected doubles. |
| C | W67-INT | It is the only task allowed to import concretes across Round-B tasks, and the only owner of the gate registry, `scripts/gate.ts` and the barrel. |
| Review | Codex reviewers ×2 in parallel (W6 runtime and acceptance; W7 runner, report and CI) | Section 11. |
| Fix | the path owner. After about two rounds without convergence, Codex reviews **and fixes** that subsystem. | Standing escalation rule. |

Two further recommendations:

- Request a short Codex review of the Round-A contract before Round B starts. It is cheap and
  high-leverage, because a contract defect multiplies across ten agents.
- Merge the hosted CI changes (W7-EVID) together with Round C, as one ordered commit set. Until
  the self-test files exist, the new mandatory suites would report "missing".

---

## 10. Risks and open questions

**Top three for the orchestrator to decide:**

1. **Unowned deliverables (G1–G5) join Wave 6.** The original W6-ACC owned only
   `tests/acceptance`. Under §14 the runner must **fail** (exit 1), not report 3, while the
   Windows backends, production wiring, merge surface, runtime family stamping or §16.3 emitters
   are missing. Decide whether to accept W6-OSB, W6-WIRE, W6-XMV and W6-EMIT as specified, or to
   re-scope them knowing the gate cannot close. The orchestrator also has to pick the
   cross-principal **process-creation mechanism**, which the operator provisions:
   - **(a)** distinct local accounts, with credentials referenced from the runner's OS credential
     store; or
   - **(b)** a per-worker isolation primitive with no accounts. The spec permits this, but it
     still needs a one-time administrator loopback and egress setup.
2. **GATE-2 pass rule and provisioning declaration.** §1.1 says GATE-2 "does not require every
   harness to be present". The recommended reading is section 5: a missing runner item gives
   exit 3; declared harnesses must reach `exercised`; an undeclared absent harness stays honest
   `unavailable` and does not block a pass; a declared item that turns up missing is a failure.
   The orchestrator must also confirm the declared harness list. It needs at least two harnesses
   of different families for GATE-3. The same decision fixes the OQ-2 pin values.
3. **Independence of the sign-off.**
   - *Finalize.* Live evidence is not re-runnable deterministically, because challenges and
     digests change on every run. The two-pass `--finalize` flow is recommended over re-running
     probes for the review.
   - *Producer set and reviewer.* Follow §1.1 item 3: derive the producer family set from
     phase-range `Produced-By-Family` trailers and the attested backfill. Finalize requires
     exactly one independent third-family reviewer for the entire phase.

**Further risks:**

- **Wave-5 closure.** W6 and W7 assume GATE-1 at 49/49 and trustworthy. The Wave-5b notes list
  open residuals (F27, F39, F41, F31). Re-baseline section 0 against the closing HEAD, because
  some G2 items may already be done.
- **`supervisor.ts` chokepoint.** W6-WIRE is its sole owner in Round B. Any contract shortfall is
  raised and resolved by reopening W67-CONTRACT serially, never by a cross-task edit.
- **Windows process creation through `bun:ffi`.** If FFI proves insufficient, raise it. A
  committed binary or a new dependency needs a governance decision, and AGENTS.md forbids
  build outputs.
- **Pins.** All model pins and four harness pins are `null` (G9). Until they are set, even a
  provisioned runner reports `harness.<h>.model-pinned`, an honest result that nevertheless
  blocks closure.
- **Cost.** Paid probes run per route and per dimension. They are gated by
  `operator.live-spend-consent` and use the cheap pinned models.
- **Linux evidence transfer** from hosted CI to the self-hosted runner needs read access to CI
  artifacts. Without it the operator passes `--linux-evidence`. Absent Linux evidence fails
  GATE-1; it is never `unsupported`.
- **Spec silences resolved here by choice, confirm them:**
  - the merge surface is CLI- and IPC-only (the MCP family keeps its five tools);
  - inventory gaps fail through a GATE-2 `deliverable` leg (the report has exactly three gates);
  - an exit-3 report is written only through `--finalize` with an accepted review.
- **Rehearsal laundering.** A rehearsal or same-principal self-test could be counted as real
  evidence. This is prevented by leg kinds in the schema plus `REQUIRED_REAL_LEGS`.

---

## 11. Codex review focus

**Wave 6: check these first.**

1. **Fabricated `observed`.** Search for `observed` literals outside record derivation. Every
   exercised dimension must trace to receipts that `requiredActions()` and `checkBoundary`
   accept. The bootstrap must come from the production descriptor, never from a test launcher.
2. **Hidden deliverables behind `unsupported`.** Every `unsupported` must map to a vocabulary id.
   `missing()` must return no code-deliverable text. A `failed` or `busy` establishment must
   never become "unavailable". A declared item that goes missing must fail.
3. **Test doubles reachable from production.** Check the creator install seam, recording drivers
   on public routes, and `boundaryFactory`, `commitServiceFactory` or `launcher` supplied by a
   client.
4. **Rehearsal or same-principal legs counted as `real`.** GATE-3 must not pass with any real
   leg short of pass.
5. **Merge correctness.** Only exact verified ids may merge, with a CAS destination, the
   ancestors check, tree equality with the checked diffs, and the authority check.
6. **Cross-model identity.** The family must come from transport-observed identity, not
   configuration or pins. Same-family and unknown labels must be refused before dispatch.
7. **Secrets, paths and Linux.** No secret, credential reference value or machine path may
   appear in evidence. Linux must stay refused fail-closed.

**Wave 7: check these first.**

1. **Schema loosening.** The `gate-report.schema.json` diff must only tighten. The Phase-0
   branch must be unchanged, and the required-array snapshot test must be present.
2. **Review acceptance.** Same family, unknown family, identity/family mismatch, stale revision
   or digest, a different candidate and a failed verdict must each be rejected with their own
   reason.
3. **Exit matrix.** Check it in full, especially an out-of-vocabulary `unsupported` reason → 1,
   missing Linux evidence → 1, and structural failures → 2.
4. **Inventory and driver states derived from evidence.** No literals. Check that GATE-2 `pass`
   is impossible with any driver `untested` or `failed`.
5. **Revision binding.** Windows and Linux evidence must share the same revision on a clean tree.
   Finalize must re-verify everything from disk and refuse a candidate built for another HEAD.
6. **CI.** Hosted CI runs no paid gate, the narrowed pattern admits only `gate:fixtures`, and
   every new suite is mandatory and fail-closed.
