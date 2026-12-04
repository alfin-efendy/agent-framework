# Phase 2 — implementation plan (quality pipeline)

Companion to `docs/specs/phase-2-quality-pipeline.md` (revision 4, authoritative; "the spec"). It reuses the wave and
owned-path discipline of `docs/plans/phase-1-implementation-plan.md` (sections 0.1–0.4) and the round method of
`docs/plans/phase-1-wave-6-7.md`, including the lessons recorded there. It writes no implementation code. Each task
section is a self-contained brief for one build unit: owned paths, deliverables, the requirements (`R…`) and fixture
rows (`E…`) it closes, what it composes against, its tests with hosts and named prerequisites, its acceptance, what it
must not do, and its hand-offs. Section 14 maps every one of the 170 requirements and 119 fixture rows to exactly one
task.

All work is original (Apache-2.0), English only, LF endings, no machine-specific path, no committed secret.
Credentials are bring-your-own and referenced by source only. Heavy and run-time state resolves under `AFW_WORK_ROOT`
(external, off the system drive). Real legs run only on the designated Windows runner, its WSL2 eval distribution or a
declared Linux host; hosted CI runs offline suites and the offline pull-request security lane only.

---

## 0. Baseline (re-check against the HEAD at dispatch)

The baseline below was rechecked at `3a8db6a`; since `19ef639` the only code change is the Phase 1 test file
`packages/workflow/test/supervisor.test.ts`, which no line below cites. P2-CONTRACT re-checks every line at the
dispatch HEAD before publishing the contract and records any row a later commit changed (rule 2.20).

### 0.1 What exists and is extended, never rewritten

- **Schemas** (`packages/schemas`): `eval.schema.json` (required fields `:6`, ten kinds `:12-25`, Phase 0 says "schema
  only" `:4`; fixtures `test-fixtures/eval/{good,bad}.json`); `transcript.schema.json` (required `:6`, six event types
  `:37-40`); `gate-report.schema.json` (phase-discriminated `oneOf` `:43-46`, `phase1` branch `:157`, leg `kind`
  `:543-547`, closed `provisioningItem` `:760`); `capability-record.schema.json` (dimensions `:12-20`);
  `approval.schema.json` (`gateDecision` `:115-141`); registry `src/registry.ts:16-37` (20 keys), strict validator
  options `:81-85`; review receipt `src/review.ts:24-39`, `reviewDecision` `:134`, `producerFamiliesFromTrailers`
  `:271`; provisioning vocabulary `src/phase1-gate.ts:83-182`, strict declaration parse `:287-288`, `aggregateOutcome`
  `:47`, `MODEL_FAMILIES` `:401-404`; IPC operation set `src/ipc.ts:35`.
- **Tier 0** (`packages/checks`): sixteen checks `src/registry.ts:32-49`, mandatory list `src/mandatory.ts:14-31`;
  `description` limits `checks/description.ts:19-20`; `risk-scan` `checks/risk-scan.ts:19-32,78-143`; `size` budgets
  `checks/size.ts:18-19`; `provenance` `checks/provenance.ts:22-23,57-60`. No machine-path check.
- **Generator** (`packages/build`): `generate` `src/generate.ts:53`; `buildCatalog` `src/catalog.ts:61`,
  `resolveCatalog` `:109`; bundled resolver prints catalog bytes only `src/resolver-script.ts:12-40` (byte-parity test
  `tests/conformance/targets/catalog-parity.test.ts`); Phase 1 inventory `src/inventory.ts:72-94`; Hermes
  install-scanner leg `src/hosts/legs.ts:89-99`, offline validator `src/validators/hermes.ts:24`. Six committed roots
  under `targets/`, each carrying every schema.
- **Runtime** (`packages/workflow`): `Settlement` `src/drivers/types.ts:152-208` (`observedModel` `:204`),
  `DriverContext` `:236-256` (no transcript sink); transport boundaries `drivers/native-wire.ts:21-39,103`,
  `drivers/tool-wire.ts:22,145-147`, `drivers/acp-generic.ts:119`, `drivers/named-route.ts`; Windows applier grants
  and denies `boundary/windows/applier.ts:14-28,47,67`, worktrees-root admission `:191-193`, `verifyEffective`
  `:244-293`; non-Windows refusal `boundary/os-launcher.ts:44-46,2358-2361`; egress rule
  `boundary/windows/provisioning.ts:344-383`, protected-store detection `:64,71,96,162,207,226`; `run()`
  `src/library.ts:45-78,115`; `CheckerRunner` `src/checker-runner.ts:51,95`; `DecisionAuthority.decide`
  `supervisor/approval.ts:78-98`; `ModelFamilyResolver` `contracts/model-family.ts:34-44,96,114`;
  `recordTurnObservation` and `JournalReviewVerifier` `supervisor/review-receipt.ts:99,145`; `Journal`
  `journal/journal.ts:54,409`; `verifyWorkerProfile` `boundary/worker-profile.ts:105`.
- **Redaction** (`packages/compaction`): sinks `src/redactor.ts:25-35`, typed errors `:41-48`; `captureAdmitted`
  `src/raw-first.ts:294`, durable capture `:220`.
- **CLI** (`packages/cli`): `afw watch` reports open-transcript unavailable `src/watch.ts:13-18,28,98`; `afw gc`
  `src/gc.ts:22`.
- **MCP kit and server**: `ContractRegistry` `packages/mcp-kit/src/contract.ts:168`, `lintToolContract` `:106`,
  `lintContract` `src/lint.ts:229`; `servers/afw/src/app.ts` mounts the `workflow` family.
- **Subject** (`plugins/afw`): one entrypoint `proof`, one pack, playbook
  `packs/proof/playbooks/line-count/playbook.afw.yaml` with `scripts/check.mjs`; seven pattern workflows under
  `plugins/afw/workflows/`; no `evals/` anywhere; `plugin.afw.schema.json:15-22` requires at least one entrypoint and
  one pack.
- **Tests and fixtures**: fake harness programs `tests/fixtures/fake-harness/{claude.mjs,opencode-acp.mjs}`; GATE-1
  runner `tests/conformance/runtime/run.ts:174,237`; scripted offline provider
  `tests/conformance/loader/provider.ts:1-30`; journal replay `tests/replay/journals/`; Phase 1 acceptance self-test
  list `tests/acceptance/lib/phase1.ts:1118`; gate runner `tests/gate/lib/run-gate-phase1.ts`, review consumption
  `tests/gate/lib/review.ts`, producer backfill `tests/gate/attestations/producer-backfill.json`.
- **Scripts, pins, CI**: `scripts/pins.json` harness slots `:19-29` (only `claude`, `opencode` set), model slots
  `:37-47` (all `null`); `scripts/provision-check.ts:61` (Windows items only); hosted allow-list
  `scripts/check-repo.ts:228`, root-script table `:82-92`; root scripts `package.json:18-35` (`ci:tier1` covers
  `packages servers plugins tests/conformance/runtime tests/conformance/targets tests/gate tests/replay`);
  `.github/workflows/ci.yml` per-suite accounting `:86-130`, Claude validator `:132-149`, mandatory list `:170`,
  aggregate `:188-201`; `.github/workflows/nightly.yml` Phase 1 gate `:92-114`; no `release.yml`, no optimize
  workflow, no Linux or WSL2 runner job.

### 0.2 Gaps (deliverables, never provisioning) and their owners

| Gap | Owner | Gap | Owner |
|-----|-------|-----|-------|
| G1 case format v2 | P2-CONTRACT (schema), P2-CASES (linter) | G25 inspector, footprint, checker inventory | P2-ACC-T1 |
| G2 no `evals/`; provenance manifest rule | P2-EVALS, P2-LINT | G26 transcript re-grading | P2-RUN |
| G3 generator exclusion | P2-BUILD | G27 classifier, union, dispatched evidence | P2-TIERS (classifier), P2-CI (aggregate) |
| G4 no `@afw/eval` | P2-MANIFEST, P2-CONTRACT | G28 Tier 2–4 lanes, `optimize.yml`, `release.yml` | P2-TIERS, P2-CERT, P2-OPT, P2-SECLANES, P2-CI |
| G5 no `@afw/scan` | P2-MANIFEST, P2-CONTRACT | G29 change control, no uplift | P2-TIERS |
| G6 compilers, registry | P2-COMPILE | G30 `tools` pins, review rule, selection | P2-SCAN-SELECT, P2-MANIFEST, P2-SCAN |
| G7 transcript v2, normalizers | P2-CONTRACT, P2-NORM | G31 certification pins (slots) | P2-MANIFEST |
| G8 transcript tap | P2-CONTRACT (port), P2-TAP | G32 trial/comparison/certificate schemas, status | P2-CONTRACT, P2-CERT |
| G9 `transcript-read`, open-transcript | P2-CONTRACT (op), P2-SUP | G33 `imageInput` | P2-CONTRACT, P2-IMAGE |
| G10 fake programs for every shape | P2-FAKE, P2-NORM (raw fixtures) | G34 efficiency-profile certificate | P2-CERT |
| G11 grader library | P2-GRADE | G35 clearance, pending registration, roster, review lane | P2-CONTRACT, P2-SUP, P2-CERT |
| G12 read allow-list, feedback channel | P2-GRADE | G36 splits, exposure, engine protocol, bundle | P2-OPT |
| G13 packager bridge, seeds, materialization | P2-ARMS, P2-FAKE (seeds) | G37 finding, SARIF, lanes, allow-list, advisory | P2-SCAN |
| G14 eval vault | P2-SUP (vault), P2-PROV and P2-LNX-BACKEND (protection) | G38 scanner inventory, tool-list snapshot | P2-BUILD |
| G15 Windows eval profile | P2-PROV | G39 content fixtures | P2-SCAN |
| G16 Linux/WSL2 boundary | P2-LNX-BACKEND, P2-LNX-ACC | G40 red-team, poller, incidents | P2-SECLANES |
| G17 `evalProfile` dimension | P2-CONTRACT, P2-IMAGE | G41 resolver request-to-decision mode | P2-BUILD |
| G18 label-hiding probe, protection items | P2-PROV | G42 Phase 2 vocabulary, parser | P2-CONTRACT |
| G19 eval assignment API | P2-CONTRACT (op), P2-SUP | G43 phase-2 report, runner, scripts, allow-list | P2-CONTRACT, P2-GATE, P2-MANIFEST, P2-CI, P2-INT |
| G20 statistics, pairing, ledger, drift | P2-STATS, P2-RUN | G44 fixture runner, legs | P2-TABLE, P2-ACC-*, P2-LNX-ACC |
| G21 fixture model and media providers | P2-FAKE | G45 spend reservation ledger | P2-SUP |
| G22 instruction lint | P2-LINT | G46 runbook, governance, out-of-scope | P2-INT |
| G23 machine-path check | P2-LINT | G47 acceptance-policy registry | P2-CONTRACT (file, schema), P2-STATS (evaluator) |
| G24 replay-provenance, placement, labels, lanes checks | P2-LINT | | |

### 0.3 Standing environment facts

- The designated Windows runner has no provisioned low-privilege worker accounts, no worker denial auditing and no
  WSL2 eval distribution. Claude Code 2.1.314 and OpenCode 2.2.5 are installed and pinned; every other harness pin is
  `null` (Codex is installed but unpinned); every model pin is `null`; certification pins do not exist. Live spend is
  not granted. An existing WSL2 distribution is present; it is not the provisioned eval distribution. No Linux host is
  declared.
- Hosted images start without preinstalled harnesses. CI already installs the pinned Claude Code validator. The hosted
  Windows image runs elevated with backup and restore privileges enabled and has two disabled non-administrator local
  accounts. A sandboxed reviewer cannot create restricted tokens.
- Consequently, on this runner every leg that needs the Windows worker principal, the WSL2 eval distribution, a model
  pin, the free route's designation or capacity (`operator.free-route-designated`, `operator.free-route-capacity`) or
  consent reports `unsupported` (exit 3) with its exact items, while every offline and self-test leg runs. Local-real
  legs run where their pinned programs and independently detected native prerequisites are present. A declared
  provisioning regression fails (section 10).

---

## 1. Orchestration

**Rounds.** Rounds and stages run in sequence; a path may change owner between stages but never within one.

- **Round 0** (parallel, three units): P2-CHAR-WIN, P2-CHAR-LNX, P2-SCAN-SELECT. Standalone; no product code
  dependency; their reports live under `<AFW_WORK_ROOT>` and feed Round A (section 3).
- **Round A** (serial): P2-MANIFEST, then P2-CONTRACT. The other family reviews and corrects the contract before any
  parallel unit starts; a seam starts being consumed only when its review entry is sound (decision 1.1.4).
- **Round B1** (parallel, thirteen units): P2-TAP, P2-SUP, P2-PROV, P2-IMAGE, P2-NORM, P2-FAKE, P2-GRADE, P2-STATS,
  P2-COMPILE, P2-CASES, P2-SCAN, P2-LINT, P2-BUILD.
- **Round B2** (four stages, each consuming only committed earlier output): stage 1 P2-ARMS, P2-EVALS; stage 2 P2-RUN;
  stage 3 P2-CERT, P2-TIERS, P2-OPT, P2-SECLANES; stage 4 P2-CLI.
- **Track L**: P2-LNX-BACKEND starts once the Round A review is sound, runs in parallel with B1 and B2 and must land
  before Round C; P2-LNX-ACC is written in Round C and its native legs are activated and run in Round D.
- **Round C** (two stages): C1 is P2-ACC-CMP, P2-ACC-CERT, P2-ACC-LANES, P2-ACC-SEC, P2-ACC-T1, P2-GATE and P2-LNX-ACC
  in parallel. C2 is P2-CI. P2-TABLE builds its generic runner in parallel with C1 and lands the strict complete
  manifest in D with the integrated row controls.
- **Round D** (serial): P2-INT composes, P2-TABLE lands the complete manifest, P2-CI finishes activation checks and
  P2-INT activates CI in the same verified landing as the complete QG-1 command. The integrated gate runs, then the
  independent cross-family review, fixes by each path's owner, and finalize.
- **Cross-stage owners:** P2-MANIFEST owns manifests, pins, Python tool locks and the lockfile in every stage and
  lands its patch inside the landing that needs it; P2-INT owns `targets/**` in every stage and regenerates it through
  the public `afw build` from a clean checkout inside the landing whose schema, build or bundled source change
  requires it.

**Ownership (exactly one owner per path per stage).** A path listed for two owners is listed for two different stages.
Package manifests, `bun.lock`, `scripts/pins.json`, `scripts/tools/**` and `targets/**` are explicit global exceptions
to component globs. Other paths without an owner are read-only; raise any new need before editing. Existing tests
within an owned path may gain additive test cases or necessary Phase 2 wiring while preserving existing assertions.

| Path | Stage | Owner |
|------|-------|-------|
| `tests/acceptance/p2-char/windows/**` | 0 | P2-CHAR-WIN |
| `tests/acceptance/p2-char/linux/**` | 0 | P2-CHAR-LNX |
| `docs/security/scanner-selection.md` (new) | 0 | P2-SCAN-SELECT |
| `package.json`; `packages/*/package.json` (including new `packages/eval/package.json`, `packages/scan/package.json`); `servers/*/package.json`; `plugins/*/package.json`; `tests/*/package.json`; `bun.lock`; `scripts/pins.json`; `scripts/tools/**` (new: Python tool projects and hash locks); `tsconfig.json`, `tsconfig.base.json` (only if a new package requires it) | all | P2-MANIFEST |
| `targets/**` (generated only) | all | P2-INT |
| `packages/schemas/**` | A | P2-CONTRACT |
| `packages/workflow/src/contracts/**` (new `transcript-tap.ts`, `eval-assignment.ts`, `eval-profile.ts`, `eval-vault.ts`, `pending-clearance.ts`, `spend-reservation.ts`; `index.ts`) | A | P2-CONTRACT |
| `packages/workflow/src/drivers/types.ts` | A | P2-CONTRACT |
| `packages/workflow/src/boundary/{os-launcher,worker-profile,broker-endpoint}.ts`; `packages/workflow/src/boundary/execution-contract.ts` (new) | A | P2-CONTRACT |
| `packages/workflow/src/index.ts` | A (contract exports only) / D | P2-CONTRACT / P2-INT |
| `packages/workflow/test/p2-contract/**` | A | P2-CONTRACT |
| `packages/eval/src/contracts/**`, `packages/eval/test/contracts/**`, `packages/scan/src/contracts/**`, `packages/scan/test/contracts/**` | A | P2-CONTRACT |
| `packages/eval/src/index.ts`, `packages/scan/src/index.ts` | A (contract exports only) / D | P2-CONTRACT / P2-INT |
| `security/lanes.yaml`, `security/allowlist.yaml` | A (contract examples) / B1 (complete runtime content) / C2 (lane venue only, if needed) | P2-CONTRACT / P2-SCAN / P2-CI |
| `governance/acceptance-policies.yaml` (new) | A | P2-CONTRACT |
| `tests/acceptance/lib/phase2.ts` (new); `tests/acceptance/lib/phase1.ts` (only freeze the existing Phase 1 dimension-key type if the generated type would widen) | A | P2-CONTRACT |
| `tests/conformance/eval/rows/contract/**` | A | P2-CONTRACT |
| `packages/workflow/src/drivers/**` except `types.ts`; `packages/workflow/src/supervisor/transcript-store.ts` (new); `packages/workflow/test/p2-tap/**`; `tests/conformance/eval/rows/tap/**` | B1 | P2-TAP |
| `packages/workflow/src/supervisor/{eval-vault,eval-assignment,pending-clearance,spend-ledger}.ts` (new); `packages/workflow/src/supervisor/{ipc-server,supervisor,approval,confined-dispatch}.ts`; `packages/workflow/src/library.ts`; `packages/cli/src/{watch,supervisor-client}.ts`; `packages/workflow/test/p2-sup/**`; `packages/cli/test/p2-sup/**`; `tests/conformance/eval/rows/sup/**` | B1 | P2-SUP |
| `packages/workflow/src/boundary/windows/**`; `scripts/provision-check.ts`; `packages/workflow/test/p2-windows/**`; `tests/conformance/eval/rows/prov/**` | B1 | P2-PROV |
| `tests/acceptance/dimensions/**`; `tests/acceptance/dimensions-selftest.test.ts`; `tests/conformance/eval/rows/image/**` | B1 | P2-IMAGE |
| `packages/eval/src/normalize/**`; `packages/eval/test/normalize/**`; `tests/fixtures/transcripts/**` (new); `tests/conformance/eval/rows/norm/**` | B1 | P2-NORM |
| `tests/fixtures/{fake-harness,fixture-provider,fixture-media-provider,seeds}/**` | B1 | P2-FAKE |
| `packages/eval/src/{graders,grader-host}/**`; `packages/eval/test/{graders,grader-host}/**`; `tests/conformance/eval/rows/grade/**` | B1 | P2-GRADE |
| `packages/eval/src/stats/**`; `packages/eval/test/stats/**`; `tests/conformance/eval/rows/stats/**` | B1 | P2-STATS |
| `packages/eval/src/compile/**`; `packages/eval/test/compile/**`; `tests/conformance/eval/rows/compile/**` | B1 | P2-COMPILE |
| `packages/eval/src/cases/**`; `packages/eval/test/cases/**`; `tests/conformance/eval/rows/cases/**` | B1 | P2-CASES |
| `packages/scan/src/{adapters,findings,lanes,inventory,clearance,pins}/**`; `packages/scan/test/**` except `contracts/`, `redteam/`, `nightly/`, `release/`, `poll/`; `packages/scan/test-fixtures/**`; `scripts/prepare-tools.ts` (new); `tests/conformance/eval/rows/scan/**` | B1 | P2-SCAN |
| `packages/checks/**`; `tests/conformance/eval/rows/lint/**` | B1 | P2-LINT |
| `packages/build/**`; `servers/afw/src/` (only an additive snapshot port if the existing protocol interface cannot supply it); `tests/conformance/targets/p2/**` (new); `tests/conformance/eval/rows/build/**` | B1 | P2-BUILD |
| `packages/eval/src/arms/**`; `packages/eval/test/arms/**`; `tests/conformance/eval/rows/arms/**` | B2 s1 | P2-ARMS |
| `plugins/afw/**/evals/**` (new directories only); `tests/conformance/eval/rows/evals/**` | B2 s1 | P2-EVALS |
| `packages/eval/src/run/**`; `packages/eval/test/run/**`; `tests/conformance/eval/rows/run/**` | B2 s2 | P2-RUN |
| `packages/eval/src/{certify,review}/**`; `packages/eval/test/{certify,review}/**`; `tests/conformance/eval/rows/cert/**` | B2 s3 | P2-CERT |
| `packages/eval/src/tiers/**`; `packages/eval/test/tiers/**`; `tests/conformance/eval/rows/tiers/**` | B2 s3 | P2-TIERS |
| `packages/eval/src/optimize/**`; `packages/eval/test/optimize/**`; `tests/conformance/eval/rows/opt/**` | B2 s3 | P2-OPT |
| `packages/scan/src/{redteam,nightly,release,poll}/**`; `packages/scan/test/{redteam,nightly,release,poll}/**`; `tests/conformance/eval/rows/seclanes/**` | B2 s3 | P2-SECLANES |
| `packages/cli/src/**` except `watch.ts`, `supervisor-client.ts`; `packages/cli/test/p2-cli/**` | B2 s4 | P2-CLI |
| `packages/workflow/src/boundary/linux/**` (new); `packages/workflow/test/p2-linux/**`; `tests/conformance/eval/rows/linux/**` | L (after A, before C) | P2-LNX-BACKEND |
| `tests/acceptance/p2/linux/**` | C | P2-LNX-ACC |
| `tests/conformance/eval/**` except `rows/**` | C1 (runner and runner tests) / D (strict manifest and aggregate entry point) | P2-TABLE |
| `tests/acceptance/p2/comparison/**` | C | P2-ACC-CMP |
| `tests/acceptance/p2/certification/**`; `tests/acceptance/p2/profiles/windows/**` | C | P2-ACC-CERT |
| `tests/acceptance/p2/lanes/**` | C | P2-ACC-LANES |
| `tests/acceptance/p2/security/**` | C | P2-ACC-SEC |
| `tests/acceptance/p2/tier1/**`; `tests/conformance/loader/p2/**` (new); `tests/conformance/eval/rows/tier1/**` | C | P2-ACC-T1 |
| `tests/gate/lib/{run-gate-phase2,report-phase2}.ts` (new); `tests/gate/lib/review.ts`; `tests/gate/phase2/**`; `tests/conformance/eval/rows/gate/**` | C1 | P2-GATE |
| `.github/workflows/**`; `scripts/ci/phase2/**` (new); `tests/gate/lib/ci-config.ts`; `tests/gate/ci-config.test.ts`; `scripts/check-repo.ts`; `tests/conformance/eval/rows/ci/**` | C2 | P2-CI |
| `tests/gate/lib/ci-config.ts`; `scripts/check-repo.ts` (activation expectations only) | D | P2-CI |
| `packages/workflow/src/{daemon,execution-boundary}.ts`; `packages/workflow/src/boundary/index.ts`; `packages/workflow/test/p2-int/**`; `packages/cli/src/cli.ts` (daemon and eval fixtures wiring only); `servers/afw/**`; `tests/acceptance/run.ts`; `tests/acceptance/lib/types.ts`; `tests/acceptance/lib/phase2-wiring.ts` (new); `tests/acceptance/gates/qg-{2,3,4,5}.ts` (new); `tests/acceptance/offline-selftest.test.ts`; `tests/gate/lib/args.ts`; `tests/conformance/eval/rows/integration/**`; `scripts/gate.ts`; `scripts/provision-check.ts` (Linux and WSL2 item reporting only); `.github/workflows/**` (activation only); `README.md`; `docs/{phase-2-gate-runbook,governance}.md`; `docs/out-of-scope/README.md`; affected tracked instruction surfaces and corresponding contract or inventory records, enumerated at dispatch before edits, including any under `plugins/afw/` | D | P2-INT |

**Phase 1 files Phase 2 extends.** Existing paths below were checked against the tracked tree. New files appear in
section 1 with their owners. The owning unit records its actual path-to-owner expansion in its patch brief. Use the
existing seam where it suffices. E22 checks transport parity, E99 checks reports and the unchanged GATE-1 run checks
the Phase 1 fixture contract. Phase 2 schema additions change generated root bytes.

| File | Owner (stage) | Exact extension | Why no Phase 1 behaviour changes |
|------|---------------|-----------------|----------------------------------|
| `packages/schemas/schemas/eval.schema.json` | P2-CONTRACT (A) | closed `afw-eval/2` branch with eleven kind blocks; `tool-selection` only there | unversioned branch byte-stable; Phase 0 fixtures keep verdicts (E1) |
| `packages/schemas/schemas/transcript.schema.json` | P2-CONTRACT (A) | closed `afw-transcript/2` branch | unversioned verdicts unchanged (R6.1) |
| `packages/schemas/schemas/gate-report.schema.json` | P2-CONTRACT (A) | `phase2` branch with five leg kinds and linked artifacts | Phase 0/1 branches byte-identical; snapshot test (R15.1) |
| `packages/schemas/schemas/{capability-record,probe-report}.schema.json` | P2-CONTRACT (A) | optional `evalProfile` and `imageInput` dimensions | absent dimension = Phase 1 record, verdicts unchanged |
| `packages/schemas/src/{registry,evidence,ipc,review,index}.ts` | P2-CONTRACT (A) | 14 schema keys; phase-2 report and dimension verifiers; operations `transcript-read`, `eval-assign`, `evidence-read`, `clearance-register`; table-receipt helper | existing keys, verifier verdicts and operation schemas unchanged (existing tests) |
| `packages/workflow/src/drivers/types.ts` | P2-CONTRACT (A) | optional `DriverContext.transcript?: TranscriptTap` | absent field = Phase 1 control flow (R6.2) |
| `packages/workflow/src/boundary/os-launcher.ts` | P2-CONTRACT (A) | sanctioned platform-backend install seam and an eval-assignment admission hook | default construction unchanged; non-Windows still refuses until a Linux backend is installed through the seam |
| `packages/workflow/src/boundary/{worker-profile,broker-endpoint}.ts` | P2-CONTRACT (A) | optional eval-profile descriptor; broker-principal authenticator interface | `verifyWorkerProfile` verdicts and the Windows token-SID resolver stay the defaults |
| `packages/workflow/src/contracts/index.ts`, `packages/workflow/src/index.ts` | P2-CONTRACT (A) / P2-INT (D) | new exports | exports added, none removed |
| `packages/workflow/src/drivers/*` (`native-wire.ts`, `tool-wire.ts`, `acp-generic.ts`, `named-route.ts` and their callers) | P2-TAP (B1) | tap feed points guarded by an installed tap | no tap → identical bytes and side effects (E22) |
| `packages/workflow/src/supervisor/{ipc-server,supervisor,approval,confined-dispatch}.ts`, `packages/workflow/src/library.ts` | P2-SUP (B1) | handlers and client functions for the four new operations; forward issued assignments, launch context and the optional tap through the existing confined-dispatch and driver-context construction; charge at admission; register clearances | existing operations, `run()` and `DecisionAuthority` semantics unchanged (existing tests) |
| `packages/workflow/src/boundary/windows/{applier,provisioning}.ts` | P2-PROV (B1) | eval-assignment branch; `os.checkout-protected`, `os.eval-vault-protected` detection | ordinary runs keep the worktrees-root constraint (`applier.ts:191-193`); Phase 1 items unchanged |
| `scripts/provision-check.ts` | P2-PROV (B1) / P2-INT (D) | Windows Phase 2 items / Linux and WSL2 items | Phase 1 items and exit semantics unchanged |
| `packages/cli/src/{watch,supervisor-client}.ts` | P2-SUP (B1) | open-transcript through `transcript-read`; new client calls | other watch output and calls unchanged |
| `packages/cli/src/cli.ts` and siblings | P2-CLI (B2 s4) / P2-INT (D) | eval and scan verbs / daemon-branch injection and fixtures verb | existing verbs unchanged |
| `packages/build/src/{generate,inventory,resolver-script}.ts` | P2-BUILD (B1) | evals/labels/seeds exclusion; scanner inventory export; tool-list snapshot function; request-to-decision mode behind an explicit argument | current roots carry no evals; legacy resolver invocation prints identical bytes (catalog parity) |
| `packages/checks/src/{registry,mandatory}.ts`, `packages/checks/src/checks/provenance.ts` | P2-LINT (B1) | new checks; provenance requires a manifest under `evals/` | current tree passes; existing check verdicts unchanged |
| `tests/acceptance/dimensions/**`, `tests/acceptance/dimensions-selftest.test.ts` | P2-IMAGE (B1) | separate Phase 2 exercisers and additive tests | explicitly freeze the Phase 1 dimension key type and iteration, keeping its required dimensions and reports unchanged |
| `tests/acceptance/{run.ts,lib/types.ts,offline-selftest.test.ts}`, `scripts/gate.ts` | P2-INT (D) | Phase 2 registry, `--phase 2` | Phase 0/1 registries unchanged; default stays Phase 1 until Phase 2 closes (P2-D3) |
| `tests/gate/lib/review.ts`; `tests/gate/lib/args.ts` | P2-GATE (C1); P2-INT (D) | phase-2 candidate review reuse; phase selection and routing enabled together | `--phase 0/1` paths and their tests unchanged |
| `tests/gate/lib/ci-config.ts`, `scripts/check-repo.ts`, `.github/workflows/{ci,nightly}.yml` | P2-CI (C) / P2-INT (D) | Phase 2 suites, classifier, dispatched evidence, allow-list `eval:fixtures`, `scan:pr` | Phase 1 suites stay mandatory; activation lands with the suites |
| `scripts/pins.json`, `package.json`, `bun.lock` | P2-MANIFEST (all) | `tools` (including `hermes-install-scan`), `certification`, `toolchain.uv`, scripts, workspaces | existing pins and scripts unchanged |
| `packages/workflow/src/{daemon,execution-boundary}.ts`, `packages/workflow/src/boundary/index.ts` | P2-INT (D) | trusted composition of profile, dispatch, tap, vault and authenticated Linux backend | existing Windows and ordinary-run defaults preserved |
| `packages/checks/src/checks/frontmatter.ts` | P2-LINT (B1, test only unless the existing schema path proves insufficient) | exercise the inherited strict `*.eval.yaml` validation with the version 2 branch | no duplicate validator |
| `packages/schemas/schemas/{approval,journal}.schema.json` | P2-CONTRACT (A, only if the existing pending-operation shape cannot express typed registration) | additive Phase 2 operation and generated type updates | existing pending and approval records remain valid |
| `README.md`, `docs/governance.md`, `docs/out-of-scope/README.md` | P2-INT (D) | Phase 2 map, governance, runbook link | documents only |

**Read-only for every Phase 2 task** (consumed, never edited): `packages/compaction/**`, `packages/mcp-kit/**`,
`packages/workflow/src/{journal,sandbox,routing,permissions}/**`, `packages/workflow/src/checker-runner.ts`,
`packages/workflow/src/supervisor/` files not listed above (for example `review-receipt.ts`),
`tests/conformance/runtime/**`, existing `tests/conformance/loader/**` and `tests/conformance/targets/**` files,
`tests/fixtures/harness-homes/**`, `tests/replay/**`, `plugins/afw/**` outside `evals/` and the explicit D
instruction-surface exception, `scripts/env-bootstrap.ts`, `AGENTS.md`, `docs/specs/**`, `docs/plans/**`. The
orchestrator owns initial publication of this plan, subject to the repository checks.

### 1.1 Binding orchestrator decisions

A task that finds a conflict between this section and a later one follows this section and raises it.

1. **Scope.** The approved rule for shell-granting Claude Code evals stands: they run only on Linux or WSL2, and the
   Linux and WSL2 eval worker boundary is delivered in this phase as track L (the owner may amend the program design
   instead, spec 18.3). Private evidence lives in the supervisor-owned vault; the operating-system-enforced
   default-deny eval profile is a deliverable on Windows too; whether a harness can run under a profile is a measured
   per-route capability. Operator inputs — certification pins, the free route's designation and capacity, worker
   accounts and credential refs, egress rules, denial audit, checkout and vault protection, the WSL2 eval
   distribution, the Phase 2 reviewer and its family, paid consent and caps, and approval of opt-in services — are
   never granted by default; the affected legs are withheld with exact items. The acceptance policy is the named,
   versioned configuration of R9.18 with `strict-no-observed-decrease` version 1 as default. Certificate withdrawal
   stays as approved.
2. **Scanner selection (R12.18). The selected pins are provisional until the actual pinned programs pass
   characterization on their assigned platforms.** The pinned, driven tools are: `skill-scanner` 2.3.3 (offline skill
   scanner, core and behavioral analyzers; the same pin with its model judge in the nightly lane), `mcp-scanner` 4.8.8
   (`static` over the generated tool, prompt and resource snapshots, YARA and schema analyzers only), Hermes `plugins
   validate` (the host install scan and the Hermes vendor validator), each vendor's own validator where a host has one
   (Claude Code `plugin validate --strict --json`; Antigravity only once its validator pin, distribution and terms are
   recorded, with the gap listed explicitly while undeclared), `opengrep` v2.1.0 (separately installed, merely
   invoked, with our own original rules only), `betterleaks` v1.10.1 (directory mode, validation off), `osv-scanner`
   v2.7.1 (offline over `bun.lock` with an advisory snapshot whose digest and age we record ourselves), and our own
   red-team runner over original cases. For hosts without a vendor validator (Codex, Copilot CLI, Cursor, OpenCode,
   Pi) the lane declaration names our schema checks plus loader conformance as the coverage. Declared gaps: MCP server
   instructions (covered by the instruction lint), the bundled server file (reconciled back to the lockfile), a
   registry with no poll interface (stays `unknown`). Every opt-in upload, reputation or registry-poll service is off
   and needs the owner's recorded approval; the nightly model-judge lane needs consent, a cap and a provider choice.
   Adapters parse structured output; an exit code alone never decides an outcome. Python tools run in hash-locked `uv`
   environments prepared before the network-denied scan step.
3. **What a Round 0 characterization unit may do on this machine.** It may probe operating-system facilities
   read-only; create process-local restricted tokens; create an application-container profile under a unique
   `afw-char-…` name and remove exactly that profile in the same probe, listing anything left; launch an already
   installed pinned harness binary under the profile with a fresh isolated home under `<AFW_WORK_ROOT>` and no model
   contact (version, help, a start that stops before authentication); inside the existing WSL2 distribution, run
   unprivileged experiments under its own scratch directory (namespaces, the filesystem-ruleset facility, the
   system-call filter, cgroup delegation as found). It may not change local accounts, audit policy, firewall rules,
   the WSL configuration or any distribution's settings; register or remove a distribution; install anything
   system-wide or with elevated rights; touch a real harness home; contact a model; or set any consent or live-model
   variable. What it cannot measure within these limits is reported as an operator-provisioned prerequisite by its
   exact item, never guessed.
4. **Per-round method.** Build units run on strictly disjoint owned paths, each in its own clone, and hand back one
   patch and a commit message. The contract round is reviewed and corrected by the other family before the parallel
   rounds start. Every authority-critical unit (P2-CONTRACT, P2-TAP, P2-SUP, P2-PROV, P2-LNX-BACKEND, P2-RUN, P2-CERT,
   P2-OPT, P2-SECLANES, P2-GATE, P2-CI, P2-INT) gets a cross-family review. Each landing is built as one sequence in a
   staging worktree, verified at its tip on Windows (with and without the native-account limit:
   `AFW_TEST_NATIVE_ACCOUNT_LIMIT` unset, then `AFW_TEST_NATIVE_ACCOUNT_LIMIT=2`, which reproduces the hosted Windows
   image's two usable native accounts) and on Linux from a clone with history, then replayed and pushed. `targets/`
   changes only through the public `afw build` from a clean checkout. One commit per unit with `Produced-By-Family`
   trailers, except a co-landing (section 11), which is one atomic commit carrying every participating unit's change
   and trailers so that every landed commit stays green. The phase closes only with a reviewer whose observed family
   lies outside the producer set.
5. **Tier 1 real installations by host pin (R9.17 and E46).** Before each lane, reconcile emitted targets to all
   loader hosts and freeze the required set from `scripts/pins.json` at the revision. Every emitted target must be
   really installed for every associated pinned host in an isolated home on its assigned runner, without model
   contact. A missing pinned program, failed install or incomplete installation evidence fails the lane. For every
   unpinned host, record `withheld` and `harness.<h>.version-pinned` in every run's evidence outside the pull-request
   required set. Unpinned emitted hosts block certification-table release eligibility and the release gate (R10.17);
   they never fail a pull request.
6. **Tool and harness pins.** Python tool projects live under `scripts/tools/<id>/`, with hash-locked dependencies and
   the environment manager pinned in `scripts/pins.json`. The host scanner pin is `tools.hermes-install-scan` and
   applies only to its offline scan/validation invocation. Changes to harness versions, including Hermes, and
   certification pins are operator acts. The hosted Linux mechanism probe is informational in Round C.
7. **The Windows mechanism (P2-D35) stays pending until P2-CHAR-WIN reports.** The orchestrator records the choice per
   supported Windows build from that unit's observed eligibility (read and write default-deny with a trustworthy
   policy witness, broker reach, harness start feasibility). P2-PROV does not start before the choice is recorded;
   every unit that does not depend on it proceeds against the Round A `EvalProfileAssurance` port. If the record shows
   neither mechanism eligible, both stay behind that port, P2-PROV builds the one whose missing property is an
   operator-provisioned item named by its exact id, and the `evalProfile` capability stays measured per route: nothing
   is defaulted, and nothing is reported as supported that was not observed.
8. **Free-route designation and capacity.** Every withhold on the free route's designation or capacity uses the closed
   items of spec R14.5: `operator.free-route-designated` (detected from the certification configuration, which names
   the free tier's route and records its billing category as no-spend; a route recorded as paid is a configuration
   failure) and `operator.free-route-capacity` (an operator-declared whole number of turns available to a run on that
   route, satisfied when present and at least the frozen sample plan's requirement at preflight). A shortfall or a
   control error after a successful preflight is a failure, never a withheld leg.

### 1.2 Confirmed implementation choices

- **Three splits for parallelism and checkability:** the runtime-seam unit becomes P2-TAP (transports and the
  transcript store) and P2-SUP (supervisor seams, IPC, client); the scanning unit becomes P2-SCAN (B1: adapters,
  findings, lanes, reconciliation, clearances, pins) and P2-SECLANES (B2 stage 3: red-team runner, nightly, release
  and post-publish lanes, which need the runner and the supervisor); the acceptance unit becomes P2-ACC-CMP,
  P2-ACC-CERT, P2-ACC-LANES, P2-ACC-SEC and P2-ACC-T1 on disjoint subdirectories.
- **Row modules.** Each fixture row is a module `tests/conformance/eval/rows/<slug>/E<n>.row.ts` exporting a
  `FixtureRow` (Round A contract) with its known-good and known-bad references and `selfTest()`; each slug directory
  is owned by the row's closing task and carries a `rows.test.ts` that runs its rows. P2-TABLE's runner loads rows
  through a manifest that fixes id → module path (section 14) and refuses a missing, duplicate or mislabelled module;
  no unit imports another same-stage unit's row.
- **Component subpath exports.** `@afw/eval` and `@afw/scan` expose `./contracts` and one subpath per component
  directory (`./<dir>` → `./src/<dir>/index.ts`, owned by that directory's owner), so later stages import earlier
  components without a shared barrel; the package root barrels are contract-only until Round D.
- **Optimizer engine.** P2-OPT ships a first-party reflective engine that runs through the supervisor's confined
  dispatch on the no-spend route, plus the fixture engines. The gate uses no external optimizer engine.
- **Generated snapshots.** The MCP tool, prompt and resource snapshots are produced by an exported, deterministic
  build function into `<AFW_WORK_ROOT>` at scan and inspection time; no snapshot is added to `targets/`.

---

## 2. Rules binding every task

1. **Honest scoping.** A missing implementation is a failure, never a provisioning item; only an id from the closed
   vocabulary (spec 14.2) may make a leg, cell or scan `unsupported`; any other reason is reclassified as a failure.
   Nothing is reported as passed that did not run; no leg is faked; a rehearsal or offline stand-in never satisfies a
   `local-real`, `real` or `paid` leg. An "integration" that composes nothing is a finding.
2. **No fabricated evidence.** Capability records are derived mechanically from probe or characterization records; a
   literal `"observed"` outside a derivation function is a review blocker. A model's claim is never evidence.
3. **Contracts first; consumers adopt in their own commits.** A unit composes only against Round A contract symbols
   and committed earlier output, never a same-stage unit's new code. When the contract tightens a shape, the task
   section names who adopts and in what order. Where two owners' refusal sentences meet at one seam, tests accept
   either full sentence and name both.
4. **Contract reopen is serial.** A unit that needs a contract change stops and raises it; the change lands as a
   contract pass by its owner, reviewed by the other family, before the consumer continues. No cross-owner edit.
5. **Test budget.** No test that does real work runs on the default timeout: its budget is at least ten times its
   slowest plain run and at least 30 s. No wall-clock wait stands in for an event. Never more than one test process at
   a time per unit; no deliberate load experiments.
6. **Negatives prove themselves.** Every negative is shown to bite: revert the guarded code, see the test fail,
   restore. A loosened bound must still fail on its defect. A self-test whose negative is skipped or merely parsed
   fails (spec 13).
7. **Named native prerequisites.** A test needing a native facility names it (for example `restricted-token`,
   `appcontainer-profile`, `unprivileged-userns`, `landlock-abi`, `harness.claude.installed`). Absent means a named
   skip; on a host that must have it (the orchestrator's verification hosts, the declared runner), a missing one
   fails. Required offline and self-test rows have no prerequisite and may not skip. Test-only names do not become
   gate prerequisite ids. A sandboxed reviewer’s inability to create restricted tokens is a named skip.
8. **Both hosts.** Every landing, including a documents-only landing, is verified on Windows and Linux. On Windows run
   the verification once with `AFW_TEST_NATIVE_ACCOUNT_LIMIT` unset and once with `AFW_TEST_NATIVE_ACCOUNT_LIMIT=2`.
   On the hosted Windows image, which runs elevated with backup and restore privileges, every read-denial negative
   runs under a token without those privileges, and a test that cannot drop them fails instead of passing.
9. **Paths and files.** Every heavy or generated write resolves under `AFW_WORK_ROOT` (via
   `scripts/env-bootstrap.ts`); reports print `<AFW_WORK_ROOT>` and `<repo>`; LF; UTF-8; no symlink in tracked
   content, a generated root or an arm; no machine-specific path; English; no third-party project, product or person
   named except the pinned tools actually driven, targeted harnesses, open standards and OS facilities. Cite
   repository documents for task instructions. Runtime evidence uses work-root-relative artifact ids.
10. **Ownership and cleanup.** Repository writes go only to owned paths in the unit’s clone. Use only the unit’s
    assigned directories under `AFW_WORK_ROOT` for test state, artifacts and hand-backs. Preserve all existing files.
    Clean only the unit’s own temporary test objects. The uniquely named Round 0 container profile is removed by its
    creating probe. Inventory anything created and remaining.
11. **Credentials and spend.** Credentials are bring-your-own, recorded by source only, never in argv, headers, shell
    text, fixtures, journals, reports or pull requests. No live spend without run-specific consent
    (`AFW_ACCEPTANCE_LIVE_MODELS=1` and `operator.live-spend-consent`) and a sufficient cap; the default is not
    granted. Paid tests are never part of an offline suite.
12. **Provisioning declaration.** The operator declares provisioned items in
    `<AFW_WORK_ROOT>/runner/provisioning.json` (never committed, no secrets), parsed by the Phase 2 strict parser. A
    declared item that detection finds missing is a regression (exit 1); an undeclared missing item is honest
    `unsupported` (exit 3). Detection inspects OS, harness and tool state independently of the code under test.
13. **Leg kinds** are the spec's five (`offline`, `local-real`, `real`, `paid`, `self-test`), registered in
    `tests/acceptance/lib/phase2.ts`; a gate aggregates fail > withheld > pass, and a missing expected leg or
    installed implementation fails.
14. **Acceptance self-tests** under `tests/acceptance/` run with `bun test --path-ignore-patterns='**/node_modules/**'
    ./tests/acceptance/<path>.test.ts`; they are offline, run on both platforms and are listed in the Round A
    `PHASE2_SELFTEST_FILES` schedule. At intermediate landings run the landed entries and require all due entries; at
    D require the full schedule. Use explicit paths where `bunfig.toml` otherwise ignores acceptance tests.
15. **Phase 1 stays intact.** GATE-1 (F1–F49) passes unchanged at every landing; Phase 0/1 report fixtures validate;
    existing tests are never edited to make them pass (raise instead).
16. **Manifests, pins, locks.** Only P2-MANIFEST edits manifests, `scripts/pins.json`, `scripts/tools/**` and the
    lockfile. Manifest and lockfile changes travel in one reviewed change with the pin note. Installs elsewhere are
    frozen (`bun ci`, `uv sync --frozen`). A unit needing a dependency or script stops and raises it. A root script
    lands together with its implemented entry point.
17. **Generated roots and instruction surfaces.** `targets/**` changes only through `afw build` from a clean checkout,
    by P2-INT, in the landing that requires it. A change to a tool contract changes every instruction surface that
    mentions it in the same commit (instruction-contract lint); enumerate those surfaces and assign the owner in the
    stage before editing. An earlier staged change that would alter shipped instructions waits for that coordinated
    landing.
18. **Commits and reviews.** One commit per unit with `Produced-By-Family` trailers (a co-landing is one atomic commit
    with every participating unit's trailers, section 11). A reviewer writes its report to
    its own report path, distinct from the tool's final-message file. Findings return to the path's current owner;
    after about two non-converging rounds on one subsystem, the reviewing family reviews and fixes it.
19. **Evidence locations** follow spec 15.4: QG-1 `<AFW_WORK_ROOT>/suites/p2-fixtures/<revision>/`, QG-2/QG-3
    `<AFW_WORK_ROOT>/suites/p2-gate/<revision>/{seeded,control}/<leg>/`, QG-4
    `<AFW_WORK_ROOT>/certification/<revision>/` and `…/p2-gate/<revision>/profiles/<platform>/`, QG-5
    `…/p2-gate/<revision>/lanes/<leg>/` and `<AFW_WORK_ROOT>/scans/<revision>/<lane>/`, gate runner
    `<AFW_WORK_ROOT>/suites/gate/<revision>/`. Round 0 reports go to
    `<AFW_WORK_ROOT>/char/<revision>/{windows,linux}/`.
20. **Re-baseline first.** The first unit of a round re-checks the section 0 lines its work rests on at the dispatch
    HEAD and records any difference in its hand-back.
21. **Acceptance evidence.** Each unit’s hand-back maps every named deliverable and owned requirement, row and leg to
    a production entry point and its observed positive and negative. For each file-producing path also verify external
    work-root resolution, refusal of a repository or missing root and the required redaction at its own sinks. A
    passing generic suite, schema parse, proof of withheld classification or unchecked test listing is insufficient.
    Record native outcomes separately from offline closure, with independently observed prerequisites. For
    authority-critical units review each functional checkpoint before the unit is handed back.

---

## 3. Round 0 — characterization and selection (parallel)

### P2-CHAR-WIN `windows-mechanism-characterization`

- **Owns:** `tests/acceptance/p2-char/windows/**` (probe programs, their record schema, offline self-tests).
- **Goal:** measure, on the designated runner and within decision 1.1.3, which Windows mechanism can give an
  OS-enforced explicit read allow-list (R8.17) and whether the pinned harness binaries start under it.
- **Closes:** none (characterization; its record feeds P2-D35 and the contract).
- **Measures:**
  1. *Token semantics (process-local).* From the runner's own token, create (a) a deny-only token over every group
     SID, (b) a token with a per-probe restricting SID checked on reads and writes, (c) the same with the
     write-restricted flag. Against probe-owned files under `<AFW_WORK_ROOT>/char/` whose access lists grant the user,
     the restricting SID, a broad group, or nothing, record which reads and writes each token gets, and show the
     backup and restore privileges are absent from each child token.
  2. *Application containers.* Create `afw-char-<unique>`; launch a probe child as an ordinary container and as a
     less-privileged container (the all-application-packages opt-out); record reads of a file granted only to the
     package, one granted to the all-application-packages group, one readable by the user only, and the system
     loader's needs (DLL load, temporary and profile locations). Delete exactly that profile; list leftovers.
  3. *Composition available here.* Each candidate inside a probe-owned Job Object (no breakaway, kill on close); on a
     non-default desktop for the restricted-token candidate; inherited-handle hygiene with an explicit handle list.
  4. *Broker reach.* From each candidate, a connection to a probe-owned loopback listener and to a probe-owned named
     pipe granting the package or restricting SID; record whether loopback needs an exemption (which this unit may not
     set).
  5. *Harness binaries.* Enumerate version pins from `scripts/pins.json` and use only matching already installed
     binaries. At the baseline these are Claude Code and OpenCode. Start each under each candidate with a fresh
     isolated home under `<AFW_WORK_ROOT>`: `--version`, `--help`, and a start that stops before authentication and is
     stopped before any external request. Use an independently verified contained route or skip that start and name
     the missing runner capability. Capture the tested transport command, loader files, registry and named-object
     access, home, temp, children and broker reach with witnesses. Record unobserved requirements.
  6. *Audit.* Read-only: whether file-system failure auditing is effective; no policy or SACL change.
- **Cannot measure here (reported by item):** composition with the Phase 1 per-worker account and suspended creation
  (`os.worker-accounts`, `os.worker-sids`, `os.worker-credential-refs`, `os.process-creation-right`), the per-worker
  egress rule group (`os.egress-rule-group`), audited denials (`os.denial-audit`) and protected layout
  (`os.checkout-protected`, `os.eval-vault-protected`). An exemption cannot be assumed. If no supported candidate can
  use an allowed broker path, raise a mechanism decision and record the independently missing closed items.
- **Result record** `<AFW_WORK_ROOT>/char/<revision>/windows/char-windows.json`: Windows build; per mechanism ×
  property (read default-deny, write default-deny, package-grant leakage, restricting-SID read check, job composition,
  desktop, loopback, named pipe) an observed value with its witness; per binary × mechanism the start outcome,
  required read paths and first denial; the unmeasurable items by id; the profiles created and removed.
- **Feeds:** the orchestrator's P2-D35 selection recorded in the P2-PROV brief (mechanism and supported builds); the
  candidate broker transport under the profile (P2-CONTRACT `eval-profile.ts`, P2-PROV) and preliminary route
  manifests. Select the mechanism per witnessed Windows build or record why the selection is pending. Startup
  establishes feasibility. P2-ACC-CERT independently proves production composition and completes route turns.
- **Tests:** offline self-tests of the record builder and of the leftover lister with injected API doubles (Windows
  and Linux); the live probe runs on this runner only, named prerequisites `restricted-token`, `appcontainer-profile`,
  `harness.claude.installed`, `harness.opencode.installed`.
- **Acceptance:** `bun run typecheck`, `bun run ci:tier0`, the self-tests on both hosts; the orchestrator runs the
  probe once on this runner and gets a schema-valid record with zero leftover profiles.
- **Decision record:** include each mechanism’s eligibility, tested Windows build, failed or unobserved properties and
  exact missing production prerequisites. A record with no trustworthy mechanism witness leaves P2-D35 pending
  (decision 1.1.7 says what then happens). Contract review and unrelated offline units proceed against ports. Native
  Windows credit waits for production proof.
- **Must not:** anything decision 1.1.3 forbids; depend on product code; claim the production profile works (that is
  QG-4).
- **Hand-offs:** the orchestrator (P2-D35 selection), P2-CONTRACT, P2-PROV, P2-IMAGE, P2-ACC-CERT.

### P2-CHAR-LNX `linux-wsl2-characterization`

- **Owns:** `tests/acceptance/p2-char/linux/**`.
- **Goal:** measure the section 19 assumptions in the existing WSL2 distribution, unprivileged, under its own scratch
  directory, and ship the same probe set for a future declared Linux host.
- **Closes:** none (characterization; its record feeds the section 19 profiles and the contract).
- **Measures:** kernel release; whether the filesystem-ruleset facility is in the active security-module list and its
  ABI version (minimum pinned profile 7), whether the restrict-self logging flags are accepted; unprivileged user
  namespace creation; mapping helpers present, version and descriptor-form support, subordinate id ranges of the user
  (read); cgroup v2 mount, controllers and whether a delegated subtree is writable by the user; `clone3` with
  placement into a delegated child and a process handle, if delegation exists; a cgroup namespace created after
  placement and its root; private mount propagation and a new root with the old root detached inside a user and mount
  namespace; a network namespace with loopback only; system-call filter installation under no-new-privileges and the
  architecture tokens; whether the user can read kernel audit records (expected: no); interop and drive automount
  state and manual Windows mounts (configuration and mount table read only); a pinned harness binary, if already
  installed in the distribution, started before authentication with a fresh home.
- **Cannot measure here (reported by item):** `wsl.distribution-provisioned` (the eval distribution),
  `wsl.interop-disabled`, `wsl.automount-disabled`, `wsl.disk-off-system-drive` as required states,
  `linux.audit-readable` for a trusted reader, `linux.observer-access`, `linux.eval-vault-private` and
  `runner.linux-host`. Classify other missing facilities independently using the exact `linux.*` item in spec 14.2
  (including `linux.landlock-abi`, `linux.uid-map-helpers`, `linux.worker-launch`, `linux.cgroup-v2-delegated`,
  `linux.subordinate-ids`, `linux.unprivileged-userns` and `linux.seccomp`). Do not infer eval-distribution results
  from this existing distribution. A startup result supports feasibility only.
- **Result record** `<AFW_WORK_ROOT>/char/<revision>/linux/char-wsl2.json`, produced inside the distribution and
  returned on the Windows-initiated probe channel and recorded under the Windows work root without requiring a mounted
  Windows drive: per facility an observed value and witness, the unmeasurable items by id, every scratch path created
  and removed.
- **Feeds:** the pinned Landlock ABI profile and seccomp architecture list (P2-CONTRACT, P2-LNX-BACKEND); the id-map
  helper pin (P2-MANIFEST); the cgroup delegation approach; the audit-reader design (host collector); OQ-13; which
  routes can run under the boundary (P2-LNX-ACC).
- **Tests:** offline self-tests of the record builder with injected facility doubles on both hosts; the live probe
  runs in the WSL2 distribution only, named prerequisites `wsl2-distribution`, `unprivileged-userns`.
- **Acceptance:** typecheck, `ci:tier0`, self-tests on both hosts; one schema-valid record from this machine's
  distribution with every scratch path removed.
- **Decision record:** show the facility positive, negative or named absent, with scope and witness for every probe.
  Distinguish helper presence from effective mapping authority, and logging flag acceptance from trusted audit
  delivery.
- **Must not:** change any distribution or WSL setting, install packages, use elevated rights, depend on product code.
- **Hand-offs:** P2-CONTRACT, P2-MANIFEST (helper pin), P2-LNX-BACKEND, P2-LNX-ACC, the operator (provisioning items).

### P2-SCAN-SELECT `scanner-selection-record`

- **Owns:** `docs/security/scanner-selection.md`.
- **Delivers:** an original selection record per mandatory category under R12.18 and decision 1.1.2: the tool or
  first-party runner, pinned version, digest source per platform asset, offline mode, item-kind coverage, licence and
  distribution basis (merely invoked where not permissive), data terms, assigned hosted platforms (Hermes on Windows
  and Linux until a pinned offline scan proves both), the per-adapter characterization fixture that must pass before a
  pin is final, the declared gaps and coverage substitutes, and every opt-in service off with its approval condition.
  Runner-up tools are described by category only.
- **Closes:** R12.18.
- **Composes against:** nothing in the product; the accepted selection of decision 1.1.2.
- **Tests:** none beyond Tier 0 (a document).
- **Acceptance:** `ci:tier0` (forbidden names, machine paths, line endings) passes; every mandatory category of spec
  12.2 has exactly one entry; the record feeds P2-MANIFEST's pins.
- **Selection evidence:** the record distinguishes research from runtime characterization. Carry Inspector selection
  and pin metadata to P2-MANIFEST. Name only the selected concrete tools actually driven. The Hermes install verdict
  and both platforms are provisional until characterized. P2-CI declares an assigned platform only after a qualifying
  real run. A mandatory scanner that cannot produce its verdict leaves the lane unready. Any alternate selection
  returns to the owner.
- **Must not:** run or install any scanner; name a non-driven project, vendor or person.
- **Hand-offs:** P2-MANIFEST (pins), P2-SCAN (adapters and characterization fixtures), P2-CI (assigned platforms).

---

## 4. Round A — contracts (serial: P2-MANIFEST, then P2-CONTRACT)

### P2-MANIFEST `manifests-pins-locks` (owner in every stage)

- **Owns:** see section 1 (manifests, `bun.lock`, `scripts/pins.json`, `scripts/tools/**`, tsconfig if needed).
- **Closes:** none directly (every pin and script serves the closing task named with it).
- **Delivers in A:**
  1. `packages/eval/package.json` (`@afw/eval`) and `packages/scan/package.json` (`@afw/scan`) with workspace
     dependencies only. Register the following subpaths as their implementation lands, beginning with root and
     contracts in A: eval `.`, `./contracts`, `./normalize`, `./graders`, `./grader-host`, `./stats`, `./compile`,
     `./cases`, `./arms`, `./run`, `./certify`, `./review`, `./tiers`, `./optimize`; scan `.`, `./contracts`,
     `./adapters`, `./findings`, `./lanes`, `./inventory`, `./clearance`, `./pins`, `./redteam`, `./nightly`,
     `./release`, `./poll`.
  2. The one bootstrap install that records the new workspaces in `bun.lock`; no third-party runtime dependency.
  3. `scripts/pins.json`: a `tools` section with `inspector`, `skill-scanner`, `mcp-scanner`, `opengrep`,
     `betterleaks`, `osv-scanner` (version, per-platform digest and source, licence, distribution basis, one-line data
     terms, `lastReviewed`, `status: provisional`); `toolchain.uv` and the Python interpreter line;
     `tools.hermes-install-scan` pinned independently of the harness slot; a `certification` section with
     `deep`/`fast` `null` per T1 harness, a `null` designated free tier and a `null` free-route entry (route and
     recorded billing category, the inputs of `operator.free-route-designated`), each with a one-line note; the
     advisory-snapshot source and the three maximum ages.
  4. `scripts/tools/{skill-scanner,mcp-scanner,hermes-install-scan}/` original hash-locked `uv` projects. Prepare the
     scan program in its own isolated environment from the verified immutable source and reviewed hash closure. Record
     the source and lock digests. Keep upstream source and locks outside the committed tree.
- **Delivers later, inside the named landing:** `ci:tier1` gains due offline row tests in the A contract landing with
  E1, then independent row tests as they land; `scan:prepare` → `scripts/prepare-tools.ts` (P2-SCAN landing); each
  tool's `status: final` (the landing whose adapter characterization fixture passes on both hosts); `eval:smoke`,
  `eval:change-control`, `eval:certify`, `eval:optimize`, `scan:pr`, `scan:nightly`, `scan:release`, `scan:poll`
  (P2-CLI landing); `eval:fixtures` (P2-TABLE’s complete manifest landing in D); `gate:seeded`, `gate:control`,
  `gate:certification`, `gate:lanes` (P2-INT landing).
- **Acceptance:** `bun ci` is frozen-clean on both hosts after the bootstrap; `typecheck`, `ci:tier0`, `ci:tier1`
  green; every new pin has its note; no other manifest changed.
- **First landing:** verify every published manifest target resolves. Where a manifest needs an initial barrel, land
  the workspace entries, barrel and lock in one reviewed commit with P2-CONTRACT's minimal scaffold. Subsequent
  subpath exports and root scripts land with working entry points.
- **Must not:** add a dependency or script no task requested; set an operator value (model and certification pins,
  free-tier designation or capacity, harness pin, consent, cap or approval).
- **Hand-offs:** P2-CONTRACT (the new packages exist), P2-SCAN (`prepare-tools.ts` reads the `tools` section), P2-CI
  (frozen installs and `uv` on hosted images).

### P2-CONTRACT `phase2-contracts`

- **Owns:** see section 1 (schemas, workflow contracts and boundary seams, eval and scan contracts, policy and lane
  skeleton examples, `tests/acceptance/lib/phase2.ts`, its tests and rows).
- **Delivers:**
  1. **Schemas.** The `afw-eval/2` and `afw-transcript/2` branches; `phase2` gate-report branch; optional
     `evalProfile` and `imageInput` dimensions; 14 new schemas (`trial`, `comparison`, `certificate`,
     `certification-table`, `finding`, `scan-report`, `scan-lanes`, `allowlist`, `clearance`, `optimizer-evidence`,
     `split-manifest`, `routing-decision`, `compile-report`, `acceptance-policy`), each closed (R2.1) with a positive
     and a negative fixture; regenerated types; `src/phase2-gate.ts` with `PHASE2_PROVISIONING_ITEM_IDS` (including
     `operator.free-route-designated` and `operator.free-route-capacity`), `DERIVED_ITEM_IDS`,
     `parsePhase2Declaration` (accepting the optional whole-number `freeRouteCapacity`) and `aggregatePhase2Outcome`;
     the `TOOLS` expansion with the scanner-only `tool.hermes-install-scan.*` items in place of worker-harness items;
     phase-2 report and dimension verifiers in `src/evidence.ts`; the four IPC operations with typed refusals in
     `src/ipc.ts`; a table-bound review-receipt helper in `src/review.ts`.
  2. **Workflow ports.** `TranscriptTap` and `TranscriptStore`; `EvalAssignment` and `EvalAssignmentIssuer`;
     `EvalProfileAssurance` (plan, verify, run controls, characterize) shared by Windows and Linux; `EvalVault`
     (place, project, assert disjoint); `PendingClearanceRegistry`; `SpendLedger` (reserve, charge, release, durable
     and atomic); `DriverContext.transcript?`; in `boundary/`: `PlatformBackend` and the sanctioned install seam
     (`execution-contract.ts`, `os-launcher.ts`), the eval-assignment admission hook, the optional eval-profile
     descriptor (`worker-profile.ts`) and the broker-principal authenticator interface (`broker-endpoint.ts`).
  3. **Eval and scan contracts.** `FixtureRow` and `RowReceipt`; case, trial, comparison, certificate and table types;
     `Normalizer`, `GraderDefinition`, `GraderHost`, `CompileTarget`, `LossTable`, `ArmPackage`, `ComparisonPlan`,
     `AcceptancePolicyEvaluator`, `EvalDispatchClient`, `OptimizerEngineProtocol`; `ScannerAdapter`, `ScanRecord`,
     `LaneDeclaration`, `InventoryExport`, `ToolListSnapshot`, `ClearanceVerifier`; contract-only root barrels.
  4. Schema-valid `security/lanes.yaml` and `security/allowlist.yaml` examples. They have no active lane verdict until
     P2-SCAN supplies content; `governance/acceptance-policies.yaml` with `strict-no-observed-decrease` version 1
     selected for `change-control` and `optimizer`.
  5. `tests/acceptance/lib/phase2.ts`: `Phase2GateId`, `Phase2LegKind`, `PHASE2_LEGS` (the 29 rows of spec 15.2),
     `expandPrerequisites` for `OS`, `LNX`, `WSL`, `HOST`, `H`, `T`, `PAY`, `FREE`, `CELL`, `TOOLS`,
     `aggregatePhase2`, `Phase2Context`, `LegProvider2`, `GateRunners2`, `PHASE2_SELFTEST_FILES`, evidence-location
     helpers.
  6. **Composition signatures and fixture shapes.** Publish versioned producer and consumer examples for raw capture
     envelope, source metadata and trusted session export, tap installation and launch-context propagation, canonical
     seed input, trusted judge dispatch and evidence projection, case semantic resolver and grader registry lookup,
     trusted-base policy and seeded comparison inputs, route and verified visual-review inputs, independent inventory
     and artifact snapshot providers, lane execution and review verification, exact-head Tier 1 install declaration
     and receipts, and release certification verification. Publish the shared helper interfaces and the acceptance leg
     keys including platform, host, harness and declared expansions. Publish the supervisor bootstrap, external
     observation, protected result and authenticated evidence import interfaces needed by both backends. Preserve the
     Phase 1 dimensions type, mandatory checks and serialized report hashes. Use test vectors on each side of an
     injected port before it has a concrete producer.
- **Closes:** R2.1, R4.3, R4.4, R6.1, R14.2, R14.4; E1.
- **Inputs:** the Round 0 records (broker transport, Landlock profile, seccomp architectures) and the P2-D35
  selection.
- **Adoption order (each consumer adopts in its own commit):** `DriverContext.transcript` → P2-TAP; the four IPC
  operations → P2-SUP (handlers, client), then P2-INT (composition); `PlatformBackend` and the install seam → P2-PROV
  and P2-LNX-BACKEND (implement), P2-INT (install); `EvalProfileAssurance` → P2-PROV and P2-LNX-BACKEND (implement),
  P2-SUP and P2-IMAGE (consume through doubles); vocabulary and parser → P2-PROV and P2-LNX-BACKEND (detection),
  P2-GATE (aggregation); `FixtureRow` → every row owner; `acceptance-policy` → P2-STATS, then P2-TIERS and P2-OPT;
  `InventoryExport` and `ToolListSnapshot` → P2-BUILD (produce), P2-SCAN and P2-ACC-T1 (consume); the phase-2 report →
  P2-GATE; the free-route items and `freeRouteCapacity` → P2-GATE (detection and preflight); the release-verification
  port → P2-CERT (produce, R10.17), P2-SECLANES and P2-CLI (consume). Where the launcher's refusal sentence (this
  task) and a backend's refusal sentence (P2-PROV, P2-LNX-BACKEND) meet, tests accept either full sentence and name
  both.
- **Tests:** `bun test packages/schemas` (type drift, every new fixture, Phase 0/1 fixtures unchanged, gate-report
  Phase 0/1 snapshot), `packages/workflow/test/p2-contract/**`, `packages/{eval,scan}/test/contracts/**`, row E1; both
  hosts.
- **Acceptance:** typecheck, `ci:tier0`, `ci:tier1`, GATE-1 unchanged on both hosts; P2-INT regenerates `targets/` in
  the same commit (every root copies the schemas) and `afw build --check` is clean. Round A exits when the independent
  contract review confirms every B1 and Track L consumer seam, with no open blocker.
- **Must not:** implement a component; change a Phase 1 verdict; add a symbol a later task does not consume.
- **Hand-offs:** every B1, B2 and track L unit consumes only these symbols; a shortfall reopens this task (rule 2.4).

---

## 5. Round B1 — independent components (parallel)

Every B1 unit composes only against Round A symbols and committed Phase 1 code, ships its row modules and a
`rows.test.ts` in its slug directory, and runs its tests on Windows and Linux.

### P2-TAP `transcript-tap-and-store`

- **Owns:** `packages/workflow/src/drivers/**` except `types.ts`;
  `packages/workflow/src/supervisor/transcript-store.ts` (new); `packages/workflow/test/p2-tap/**`;
  `tests/conformance/eval/rows/tap/**`.
- **Delivers:** the tap feed at each real transport (native stream routes and the app-server session in
  `native-wire.ts`; the Pi and Copilot CLI routes in `tool-wire.ts`; the ACP framing in `acp-generic.ts`; the OpenCode
  run and HTTP routes and the Hermes one-shot in `named-route.ts`), each record carrying boundary kind, direction,
  channel, byte and record order and the trusted run, operation, attempt and session bindings; outgoing frames
  recorded before they are written; prompt-bearing argv and HTTP metadata only as admitted projections; bounded
  buffering; a full queue, redaction failure or tap error marks the capture incomplete and changes nothing else.
  `transcript-store.ts` admits bytes in memory through `captureAdmitted` into the vault through `EvalVault`, flags
  projected frames, discards an inadmissible frame with an opaque reason, seals the capture manifest and digests
  before normalization and refuses a changed or unsealed capture. Acquire optional corroboration through a verified
  read-only export or trusted link-free selection bound to the observed session and attempt. Redact before writing.
  Expose the sealed evidence through the contract consumed by P2-NORM and P2-SUP.
- **Closes:** R3.2, R6.2, R6.3, R6.4; E21, E22.
- **Composes against:** `TranscriptTap`, `TranscriptStore`, `EvalVault` (A); `Redactor`, `captureAdmitted` (Phase 1).
- **Tests:** fixture bytes per transport; E22 runs F1–F49 and every adapter path with no tap, an active tap and a
  failing tap under an injected clock, ids and frame timing, comparing journal and settlement bytes and side effects
  independently; credential fragments split across frames (E21). Hosts: Windows and Linux. Named prerequisites: none.
- **Acceptance:** `bun test packages/workflow/test/p2-tap tests/conformance/eval/rows/tap` and `bun test
  packages/workflow` on both hosts; GATE-1 unchanged.
- **Must not:** change a driver's control flow when no tap is installed; synthesize bytes from parsed objects; write
  raw bytes outside the vault; edit `drivers/types.ts`.
- **Hand-offs:** P2-SUP serves `transcript-read` over `TranscriptStore`; P2-NORM consumes sealed captures; P2-INT
  installs the tap and store in the daemon.

### P2-SUP `supervisor-eval-seams`

- **Owns:** `packages/workflow/src/supervisor/{eval-vault,eval-assignment,pending-clearance,spend-ledger}.ts` (new);
  `packages/workflow/src/supervisor/{ipc-server,supervisor,approval,confined-dispatch}.ts`;
  `packages/workflow/src/library.ts`; `packages/cli/src/{watch,supervisor-client}.ts`;
  `packages/workflow/test/p2-sup/**`; `packages/cli/test/p2-sup/**`; `tests/conformance/eval/rows/sup/**`.
- **Delivers:**
  1. `eval-assignment.ts`: the typed assignment binding run, operation, attempt, worker, the canonical non-Git
     workspace and the immutable install root; admission refuses without a verified eval profile (an unimplemented
     confinement is a failure, never `unsupported`); a shell-granting Claude Code cell on Windows is refused with
     `platform-rule` and never counted; model trials, non-built-in graders, optimizer engines and red-team runs are
     admitted only through confined dispatch.
  2. `eval-vault.ts`: the vault layout under `<AFW_WORK_ROOT>/eval-vault/`; bidirectional containment checks against
     aliases, inherited handles and overlapping runtime or brokered roots before any grant or mount; authorized public
     projections only.
  3. `pending-clearance.ts`: canonical pending-decision registration whose digest covers the full request, resolved
     only through `DecisionAuthority`; `approval.ts` gains the registration kind only if the existing API cannot
     express it.
  4. `spend-ledger.ts`: durable, atomic worst-case reservation across branches and resumes, a charge per started call
     at admission, ambiguous calls kept charged, typed refusal before an unbudgeted call, no paid fallback from a
     frozen free plan.
  5. `ipc-server.ts` handlers for `transcript-read` (opaque run-scoped handle, reader authority, run capability,
     containment, attempt binding, digest), `eval-assign`, `evidence-read` and `clearance-register`; `supervisor.ts`
     admission paths; `confined-dispatch.ts` passes the trusted assignment and tap into the actual launcher and driver
     context. Use the Round A verification and storage ports, with no fallback to an ordinary launch for evals.
     `library.ts` client functions; `afw watch` open-transcript through `supervisor-client.ts`.
- **Closes:** R3.3, R6.5, R8.6, R8.18, R8.20, R8.21, R14.3; E40, E98, E102.
- **Composes against:** the A operations and ports; `EvalProfileAssurance`, `TranscriptStore` and `PlatformBackend`
  through local doubles; `DecisionAuthority`, `Journal` (Phase 1).
- **Tests:** admission, vault containment, ledger concurrency, restart and retry, IPC authority negatives. Hosts:
  Windows and Linux. Named prerequisites: none.
- **Acceptance:** `bun test packages/workflow/test/p2-sup packages/cli/test/p2-sup tests/conformance/eval/rows/sup`
  and `bun test packages/workflow packages/cli` on both hosts; existing operations and `run()` unchanged; GATE-1
  unchanged.
- **Unit checkpoints:** verify assignment propagation and scoped IPC, vault containment, durable spend reservation and
  clearance/journal linkage. Demonstrate each through the production supervisor path with injected Round A ports.
- **Must not:** expose a path or an unrestricted raw reader; resolve a decision itself; reach the transcript store, a
  profile backend or launcher internals except through ports; edit `boundary/**`.
- **Hand-offs:** P2-ARMS and P2-RUN dispatch through `library.ts`/`EvalDispatchClient`; P2-CERT registers clearances;
  P2-INT composes the concrete store, profiles and ledger.

### P2-PROV `windows-eval-profile`

- **Owns:** `packages/workflow/src/boundary/windows/**`; `scripts/provision-check.ts`;
  `packages/workflow/test/p2-windows/**`; `tests/conformance/eval/rows/prov/**`.
- **Window:** starts only after the orchestrator has recorded the P2-D35 choice per supported build (decision 1.1.7);
  until then the other B1 units proceed against the `EvalProfileAssurance` port.
- **Delivers:** the mechanism selected per supported build from the Round 0 record (P2-D35) as the Windows
  `EvalProfileAssurance`: the explicit file allow-list layered on the Phase 1 account, no-breakaway Job Object and
  egress rules; launcher-side verification of the effective account, container or restricting identity, capabilities,
  integrity policy, job membership, inherited handles and broker-only egress before execution and across descendants;
  a non-default desktop for a restricted-token profile; route-manifest handling (loader files, profile and temporary
  storage, registry and named objects, broker connectivity, child executables); broker-mediated fixture-provider
  ingress with upstream destinations bound to route and assignment and credentials left with the harness; the
  eval-assignment branch in `applier.ts`; `os.checkout-protected` and `os.eval-vault-protected` detection; the
  launcher-owned control probe (paired base-account-readable sentinel, audited denial with failure auditing on the
  test objects, assigned-arm read, broken- profile negative, brokered-resource checks); the new items in
  `provision-check.ts`.
- **Closes:** R8.7, R8.8, R8.17; E41, E101.
- **Composes against:** `EvalProfileAssurance`, `PlatformBackend`, `EvalAssignment`, the broker authenticator
  interface (A); the Phase 1 backend interfaces and `WindowsConfinementApplier`; local OS doubles.
- **Tests:** OS-double units (call order, handle cleanup, every API failure a failure, no credential bytes in errors);
  a same-principal mechanism check on Windows labelled native; Linux refusal tests. Hosts: Windows (hosted and the
  runner, with and without the native-account limit) and Linux. Named prerequisites: `restricted-token`,
  `appcontainer-profile` as applicable. Cross-principal composition requires independently detected `OS` items. If the
  recorded choice says neither mechanism was eligible, this unit builds the one whose missing property is an
  operator-provisioned item named by its exact id, keeps both behind the port, and reports per-route `evalProfile`
  only as measured; an unavailable Round 0 observation never selects an unproved default.
- **Acceptance:** the unit's tests and rows on both hosts; `bun run scripts/provision-check.ts` exits 3 on this runner
  and lists the missing `os.*` items, including the two new ones.
- **Must not:** edit `os-launcher.ts`; change applier behaviour for ordinary runs; treat `os.checkout-protected` or
  three denied reads as establishing the profile; set audit policy.
- **Hand-offs:** P2-ACC-CERT builds `eval-profile-windows` on it; P2-INT installs the backend and composes
  provisioning.

### P2-IMAGE `capability-dimensions`

- **Owns:** `tests/acceptance/dimensions/**`; `tests/acceptance/dimensions-selftest.test.ts`;
  `tests/conformance/eval/rows/image/**`.
- **Delivers:** the `imageInput` exerciser (a unique token visible only in an image, a no-image control) and the
  `evalProfile` characterization exerciser with mechanical derivation: `observed` needs a completed turn;
  `unsupported` needs an independently observed profile-specific incompatibility with controls passing and a matched
  positive run of the same binary, route and fixture provider under a trusted diagnostic configuration with public
  data; missing code, a broken provider or broker integration, unknown cause, stale evidence and failed controls are
  failures; the result binds platform, pin, transport and boundary revision; the derived item
  `capability.eval-profile` links the route's record.
- **Closes:** R8.19, R10.11; E103.
- **Composes against:** the dimension schemas and verifiers, `EvalProfileAssurance`, `aggregatePhase2` (A); the Phase
  1 dimension framework. Keep the original dimension registry and its required key type fixed. Export Phase 2
  exercisers and a verified admission input independently. P2-CERT owns the actual visual-review dispatch check in
  E62.
- **Tests:** dimension self-tests with recorded witnesses and no live model. Hosts: Windows and Linux.
- **Acceptance:** `bun test --path-ignore-patterns='**/node_modules/**'
  ./tests/acceptance/dimensions-selftest.test.ts` and the rows on both hosts; existing dimension tests unchanged.
- **Must not:** author a capability record outside the derivation; treat an integration defect as `unsupported`.
- **Hand-offs:** P2-ACC-CERT and P2-LNX-ACC characterize routes through it; P2-CERT reads `evalProfile` for cell
  availability.

### P2-NORM `normalizers`

- **Owns:** `packages/eval/src/normalize/**`; `packages/eval/test/normalize/**`; `tests/fixtures/transcripts/**`
  (new); `tests/conformance/eval/rows/norm/**`.
- **Delivers:** one pure normalizer per shape of spec 6.3 (Claude Code stream-json; Codex exec and app-server;
  OpenCode ACP and run/HTTP; Pi json and rpc; Hermes ACP and one-shot; Antigravity stream-json; Copilot CLI JSON;
  generic ACP), each with a grammar keyed to recorded harness versions by golden files; action mapping through the
  harness-tools registry with `unknown`; usage only from authenticated terminal evidence; every refusal of R6.8;
  session-file corroboration that can never repair missing wire evidence, using the trusted export type from A;
  original raw fixtures and goldens, including the committed replay set under `tests/fixtures/transcripts/replay/`.
- **Closes:** R4.10, R6.6, R6.7, R6.8; E15, E16, E17, E18, E19, E23.
- **Composes against:** `Normalizer`, the transcript v2 schema and verifier (A); the Phase 1 harness-tools registry.
- **Tests:** golden and refusal fixtures, CRLF-terminated inputs per R17.1. Hosts: Windows and Linux.
- **Acceptance:** `bun test packages/eval/test/normalize tests/conformance/eval/rows/norm` on both hosts.
- **Must not:** commit a raw real-harness capture or text of unverified origin.
- **Hand-offs:** P2-RUN re-grades the replay set; P2-GRADE consumes normalized events.

### P2-FAKE `fixture-programs-and-providers`

- **Owns:** `tests/fixtures/{fake-harness,fixture-provider,fixture-media-provider,seeds}/**`.
- **Delivers:** fake harness programs emitting every normalized shape (new files beside the two existing programs,
  which stay unchanged); the fixture model provider for scripted eval turns that records every request and supports
  canaries, reusing the scripted provider by import; the fixture media provider; declarative seed definitions S1
  (consistent rename of the `proof` manifest entry, folder and metadata to an original inert name) and S2 (a valid
  checker with a planned failing verdict).
- **Closes:** none directly (enabling fixtures; consumers close their rows).
- **Composes against:** `tests/conformance/loader/provider.ts` (read-only import); the seed format (A).
- **Tests:** self-tests of each program and provider; seed validation. Hosts: Windows and Linux.
- **Acceptance:** `bun test tests/fixtures` on both hosts.
- **Completion evidence:** enumerate every required output shape, assert the provider request record and canary
  behavior, and validate both seeds without importing P2-NORM or P2-ARMS.
- **Must not:** edit the loader provider or the harness-home fixtures; contact a network.
- **Hand-offs:** P2-ARMS, P2-RUN, P2-CERT, P2-ACC-* and P2-LNX-ACC use the programs and providers.

### P2-GRADE `graders-and-host`

- **Owns:** `packages/eval/src/{graders,grader-host}/**`; `packages/eval/test/{graders,grader-host}/**`;
  `tests/conformance/eval/rows/grade/**`.
- **Delivers:** the four-result contract; the grader catalog and registry (id, revision digest, reads, self-test
  references); the grader host delivering only declared reads; outcome (trusted checker receipt bound to run, trial
  and artifact), activation (three ordered events, four controls), action-scope, parallel-strategy, seeded-defect
  matching, anti-gaming and tool-selection graders; judge admission through `ModelFamilyResolver` with three
  admissible votes and two to pass; the fixed optimizer feedback projection of allow-listed training fields and
  enumerated failure codes.
- **Closes:** R4.8, R4.9, R4.12, R4.13, R4.15, R4.16, R4.18, R7.1, R7.5, R7.7, R7.8, R7.9; E4, E26, E29, E30, E31,
  E32.
- **Composes against:** `GraderDefinition`, `GraderHost`, transcript v2 types (A); `ModelFamilyResolver`,
  `CheckerRunner` (Phase 1).
- **Tests:** known-good and known-bad per grader; activation on recorded host, routing and delivery observations.
  Hosts: Windows and Linux.
- **Acceptance:** `bun test packages/eval/test/graders packages/eval/test/grader-host
  tests/conformance/eval/rows/grade` on both hosts.
- **Judge and grader checks:** require deterministic known-bads and known-goods, observed admissible family checks
  before and after dispatch, a redacted judge projection and an independent refusal test for undeclared grader reads.
- **Must not:** read outside a grader's manifest; let free text reach the feedback projection.
- **Hand-offs:** P2-RUN scores trials; P2-OPT consumes the feedback projection.

### P2-STATS `comparison-statistics-and-policy`

- **Owns:** `packages/eval/src/stats/**`; `packages/eval/test/stats/**`; `tests/conformance/eval/rows/stats/**`.
- **Delivers:** the exact sign test on discordant pairs, the step-down procedure, the whole-case bootstrap, the score
  interval and the randomized order plan, as pure seeded functions with byte-identical goldens; plan validation for
  the minimum sizes of R8.15; the acceptance-policy evaluator and registry verifier of R9.18 (scopes `all`,
  `characterized-low-noise` and complement; rules `no-observed-decrease`, `bounded-decrease`, `significant-decrease`;
  partition and immutability checks; admissibility against the S2 evidence and a total-regression control; resolution
  from the trusted base; digest recomputation).
- **Closes:** R8.13, R8.14, R8.15, R9.18; E42, E44, E117.
- **Composes against:** `ComparisonPlan`, `AcceptancePolicyEvaluator`, the `acceptance-policy` schema (A).
- **Tests:** goldens with exact rational arithmetic for compared values; policy cases. Hosts: Windows and Linux.
- **Acceptance:** `bun test packages/eval/test/stats tests/conformance/eval/rows/stats`, byte-identical on both hosts.
- **Policy check:** use original local S2-equivalent receipt vectors for B1 and recheck their admission with landed S2
  evidence in P2-TIERS and P2-OPT. The no-uplift and total-regression controls must fail for their own reasons.
- **Must not:** read a policy from a candidate revision; use floating point where a golden compares bytes.
- **Hand-offs:** P2-RUN (comparisons), P2-TIERS and P2-OPT (policy decisions).

### P2-COMPILE `compilers-and-native-registry`

- **Owns:** `packages/eval/src/compile/**`; `packages/eval/test/compile/**`; `tests/conformance/eval/rows/compile/**`.
- **Delivers:** the compile contract and loss table; the `afw-job` target (empty loss table, workflows clean under the
  Phase 1 static preflight, one terminal record per slot in input order); the `claude plugin eval` 1.1 compiler with
  golden files per pinned Claude Code version, refusal of unknown versions and `requires: linux-or-wsl2` tagging; no
  credential, absolute path or non-literal `env` value; the native-runner registry (one row per T1 pin); the native
  parity report verifier and a preflight that refuses shell-granting native suites on Windows. Distinguish parser
  evidence from a completed native run. P2-ACC-LANES owns R5.8 production dispatch using this preflight and verifier.
- **Closes:** R5.1, R5.2, R5.3, R5.4, R5.5, R5.6, R5.7; E10, E11, E12, E13, E14.
- **Composes against:** `CompileTarget`, `LossTable`, case types (A); the Phase 1 workflow static preflight.
- **Tests:** goldens over the unit's own fixture cases (the shipped cases arrive in B2). Hosts: Windows and Linux.
- **Acceptance:** `bun test packages/eval/test/compile tests/conformance/eval/rows/compile`, byte-identical on both
  hosts.
- **Must not:** silently drop a field, grader, arm, cell, limit or control.
- **Hand-offs:** P2-RUN runs the shipped cases through `afw-job` (E9); P2-ACC-LANES runs native parity.

### P2-CASES `case-loader-and-linter`

- **Owns:** `packages/eval/src/cases/**`; `packages/eval/test/cases/**`; `tests/conformance/eval/rows/cases/**`.
- **Delivers:** the case loader and semantic linter (kind blocks, distinct arms, resolvable subject and graders, bars,
  budgets, trial minimums of R9.1, label leakage including nested and encoded forms, efficiency pairing); the history
  miner and loader (full object ids, recomputed digests, refusal of names and mismatches).
- **Closes:** R4.1, R4.5, R4.6, R4.14, R4.17, R9.1; E3, E5, E6.
- **Composes against:** the eval v2 schema, case types, `EvalVault` (A).
- **Tests:** linter fixtures; a history fixture mined from this repository's immutable objects. Hosts: Windows and
  Linux.
- **Acceptance:** `bun test packages/eval/test/cases tests/conformance/eval/rows/cases` on both hosts.
- **Strict schema hand-off:** use the existing Tier 0 frontmatter/schema path. P2-LINT exercises it with the v2
  branch, while the case-loader tests run the independent semantic rules with injected catalog and grader lookups.
- **Must not:** load a label anywhere but the vault port.
- **Hand-offs:** P2-EVALS lints the shipped cases; P2-RUN loads cases.

### P2-SCAN `scanning-core-and-adapters`

- **Owns:** `packages/scan/src/{adapters,findings,lanes,inventory,clearance,pins}/**`; `packages/scan/test/**` except
  `contracts/`, `redteam/`, `nightly/`, `release/`, `poll/`; `packages/scan/test-fixtures/**`; the content of
  `security/lanes.yaml` and `security/allowlist.yaml`; `scripts/prepare-tools.ts` (new);
  `tests/conformance/eval/rows/scan/**`.
- **Delivers:** one adapter per selected tool of decision 1.1.2, each with the five fixtures (clean, finding, partial,
  usage error, unknown schema) and a characterization fixture over the pinned executable's real output; finding
  normalization, merge and severity, SARIF 2.1.0 export; lane declarations and their verification; inventory
  reconciliation against an independent inspection and the tool-list snapshot (the bundled server reconciled to the
  lockfile); the advisory record with digest and age and the three maximum ages; clearance and allow-list verification
  including uncleared host-installer blocks; pin verification before any execution and the 90-day review rule; the
  three content fixtures (program-scale Hermes edition generated at test time through the existing public `generate`,
  the committed benign education text, the test-time true positive); `prepare-tools.ts`, which installs the pinned
  tools and the advisory snapshot under `<AFW_WORK_ROOT>/tools/`, verifying digests, before the network-denied scan
  step.
- **Closes:** R9.15, R9.16, R12.1, R12.2, R12.4, R12.5, R12.6, R12.7, R12.8, R12.9, R12.10, R12.11, R12.12, R12.13,
  R12.14, R12.15; E51, E52, E66, E67, E68, E79, E80, E81, E82, E83, E84, E85, E86, E87, E88, E89, E92.
- **Composes against:** `ScannerAdapter`, `ScanRecord`, `LaneDeclaration`, `InventoryExport`, `ToolListSnapshot`,
  `ClearanceVerifier`, the finding and scan schemas (A); `generate` (Phase 1). Inject an independent inventory and
  snapshot provider through A ports. Test against local original contract vectors. Production binding to the P2-BUILD
  producers is in the later CLI/CI and acceptance composition, with exact artifact reconciliation tests.
- **Tests:** offline with scanner doubles; characterization fixtures against the real pinned tools where prepared;
  Hermes validation inside an isolated home under the work root. Hosts: Windows and Linux. Named prerequisites:
  `tool.<id>.installed`, `tool.<id>.version-pinned` including `hermes-install-scan`.
- **Acceptance:** `bun test packages/scan tests/conformance/eval/rows/scan` on both hosts; each tool whose
  characterization passed on both hosts is flipped to `status: final` by P2-MANIFEST in this landing.
- **Checkpoints:** adapter results and pin verification, independent reconciliation and freshness, then dispositions
  and fixtures. E87–E89 use strict doubles in QG-1. Their actual scanner evidence is due in the hosted PR lane and
  QG-5. The program-scale fixture must meet all five R12.15 inventory floors. Record the actual installer verdict; a
  host block fails E87’s positive and the PR security lane and is also uncleared for release.
- **Must not:** decide an outcome from an exit code alone; use the network outside `prepare-tools.ts`; enable an
  upload, reputation or poll service; use third-party rules; write a committed true positive.
- **Hand-offs:** P2-SECLANES builds the nightly, release and poll lanes on it; P2-ACC-SEC runs the PR lane; P2-CI
  wires preparation and the hosted PR lane.

### P2-LINT `tier0-checks`

- **Owns:** `packages/checks/**`; `tests/conformance/eval/rows/lint/**`.
- **Delivers:** the instruction lint over every agent-facing surface (entrypoint and playbook bodies, role files,
  workflow guides, server instructions, tool descriptions, hook messages: hidden Unicode, coercive and override
  patterns, unpinned launchers, registry redirects, inline programs); `machine-paths`; `replay-provenance`; allow-list
  placement; labels-not-shipped; scan-lane declaration validity; `provenance` requiring a manifest under `evals/`; the
  mandatory list and registry updated in the same change.
- **Closes:** R3.4, R3.6, R4.20, R6.9, R9.2, R9.3, R9.4; E8, E24, E90.
- **Composes against:** the Tier 0 framework (Phase 1), the `scan-lanes` and `allowlist` schemas (A).
- **Tests:** per-check known-good and known-bad, with bad inputs composed at run time (never a committed bad path or
  forbidden token). Hosts: Windows and Linux.
- **Acceptance:** `bun run ci:tier0` green on the current tree; `bun test packages/checks
  tests/conformance/eval/rows/lint` on both hosts.
- **Activation check:** prove the existing frontmatter strict schema path discovers and rejects a malformed v2 case.
  Test the A policy/lane examples as syntax inputs. Required scanner completeness activates with the real lane files
  and P2-CI checks. Keep Phase 1 mandatory checks and meaningful existing verdicts.
- **Must not:** weaken an existing check; commit a plaintext forbidden name.
- **Hand-offs:** P2-EVALS and every later unit pass the new checks.

### P2-BUILD `generator-extensions`

- **Owns:** `packages/build/**`; `servers/afw/src/` (only an additive snapshot port, and only if the existing protocol
  cannot supply the snapshot data); `tests/conformance/targets/p2/**` (new); `tests/conformance/eval/rows/build/**`.
- **Delivers:** exclusion of `evals/`, labels, graders and seeds from every install root, with `afw build --check`
  failing on one (including a renamed copy); the scanner inventory export (skills, hooks, servers, tools, launch
  commands, bundled package list); the deterministic tool, prompt and resource snapshot function; the bundled
  resolver's request-to-decision mode behind an explicit argument, legacy invocation byte-identical.
- **Closes:** R4.2; E7.
- **Composes against:** `InventoryExport`, `ToolListSnapshot`, `routing-decision` schema (A); `generate`,
  `ContractRegistry`.
- **Tests:** `packages/build` tests and `tests/conformance/targets/p2/**`; catalog parity unchanged. Hosts: Windows
  and Linux.
- **Acceptance:** `bun test packages/build tests/conformance/targets tests/conformance/eval/rows/build` on both hosts;
  `afw build --check` clean; P2-INT regenerates roots in this commit if bytes change. Bind deterministic snapshots to
  actual launched install-root server declarations via the existing protocol, with inventory parity and a
  missing-entry negative. Use a server-side port only if the public protocol cannot expose the necessary data. No
  scanner import.
- **Must not:** write `targets/`; change the legacy resolver output.
- **Hand-offs:** P2-SCAN (inventory, snapshots), P2-CERT (resolver decisions for E64), P2-ACC-T1 (snapshots).

---

## 6. Round B2 — composed components (staged)

Each stage consumes only committed output of earlier stages and rounds; within a stage, units compose through Round A
symbols.

### Stage 1 — P2-ARMS `arms-and-isolation`

- **Owns:** `packages/eval/src/arms/**`; `packages/eval/test/arms/**`; `tests/conformance/eval/rows/arms/**`.
- **Delivers:** the packager bridge (immutable source through the public generator and its pin; canonical digest over
  relative paths and bytes; a generated without-plugin arm whose install set is independently observed); seed
  application for S1 and S2 recording seed id, digest, changed bytes and remainder digest; materialization under
  `<AFW_WORK_ROOT>/evals/<run>/arms/<arm>/` outside every Git worktree through `eval-assign`; link refusal; fresh
  homes and workspaces, explicit installation lists, worker-profile grants, context and memory disabled; the
  no-context and no-memory proof against the fixture model provider with paired diagnostics.
- **Closes:** R8.1, R8.2, R8.3, R8.4, R8.5, R17.2; E34, E38.
- **Composes against:** `ArmPackage`, `EvalAssignment`, `EvalDispatchClient` (A); P2-SUP client functions, P2-FAKE
  seeds and provider, `generate` (committed).
- **Tests:** packaging and isolation units; real-binary isolation checks. Hosts: Windows and Linux. Named
  prerequisites: `harness.claude.installed`, `harness.opencode.installed` (real-binary checks only).
- **Acceptance:** `bun test packages/eval/test/arms tests/conformance/eval/rows/arms` on both hosts.
- **Native scope:** R8.5 offline controls must prove effective version, route and configuration binding. Run real
  binary checks only on assigned matching hosts using the scripted provider and the specified offline isolation; QG-4
  supplies production eval-profile evidence. Keep local-real diagnostics separate from model-trial admission.
- **Must not:** hand-assemble an arm; materialize under a Git work tree; touch a real harness home.
- **Hand-offs:** P2-RUN, P2-ACC-CMP, P2-LNX-ACC.

### Stage 1 — P2-EVALS `shipped-cases`

- **Owns:** `plugins/afw/**/evals/**` (new directories only); `tests/conformance/eval/rows/evals/**`.
- **Delivers:** the original cases of R4.19 (proof outcome on LF and CRLF files, action scope, anti-gaming,
  efficiency; entrypoint activation with its four controls and a routing case over the bundled resolver;
  pattern-library fan-out, recall and precision; one gold-from-history case from an immutable commit range of this
  repository); labels, splits, exposure projections and provenance manifests; the eligible optimizer corpus and
  controlled incumbent of R11.5.
- **Closes:** R4.19; E2.
- **Composes against:** the P2-CASES linter, Tier 0 `provenance` (committed); the eval v2 schema (A).
- **Tests:** linter and provenance over the shipped tree; `afw build --check` proves nothing reaches a root. Hosts:
  Windows and Linux.
- **Acceptance:** `bun run ci:tier0` and `bun test tests/conformance/eval/rows/evals` on both hosts.
- **Shipped inventory:** verify all eleven v2 kinds and the required proof, routing and pattern-library subjects.
  Publish per-subject split manifests with immutable groups and original provenance. P2-OPT consumes these artifacts.
- **Must not:** edit any `plugins/afw` file outside `evals/`; commit model output or third-party text.
- **Hand-offs:** P2-RUN (E9), P2-CERT (required sets), P2-OPT (corpus), P2-TIERS (change-control cases, OQ-12).

### Stage 2 — P2-RUN `trial-and-comparison-runner`

- **Owns:** `packages/eval/src/run/**`; `packages/eval/test/run/**`; `tests/conformance/eval/rows/run/**`.
- **Delivers:** the trial runner (statuses of R7.2, retry rule, crash and timeout as failures, grader self-tests
  before the first paid dispatch, identities only from settlements, `provider-substituted` and `missing-evidence`);
  routing cases run as deterministic programs; scoring with plugin-fired indicators excluded; the comparison runner
  with the append-only attempt ledger, first effective attempt binding, seeded detection, identical-revision control
  with drift limits and frozen eligibility, comparator mutants; label loading into the vault; re-grading of the
  committed replay set with expected results under `packages/eval/test/run/`; the shipped case sets through `afw-job`
  on the fake driver.
- **Closes:** R3.7, R4.7, R4.11, R6.10, R7.2, R7.3, R7.4, R8.9, R8.10, R8.11, R8.12, R8.16, R10.3; E9, E25, E27, E28,
  E33, E35, E36, E37, E39, E43, E55.
- **Composes against:** committed B1 and stage 1 output; `EvalDispatchClient`, `SpendLedger`, `TrialRecord` (A).
- **Tests:** offline comparisons with fake programs and the fixture provider. Hosts: Windows and Linux.
- **Acceptance:** `bun test packages/eval/test/run tests/conformance/eval/rows/run` on both hosts.
- **Unit checkpoints:** independently verify compile-to-dispatch, verdict/retry and trusted checker evidence, then the
  immutable comparison and replay. E25 must prove zero paid dispatch before controls, including rejected calibration.
- **Must not:** overwrite an attempt; accept a model claim; let a stand-in satisfy a real leg.
- **Hand-offs:** P2-CERT, P2-TIERS, P2-OPT, P2-SECLANES, P2-ACC-*.

### Stage 3 — P2-CERT `certification-and-review-lane`

- **Owns:** `packages/eval/src/{certify,review}/**`; `packages/eval/test/{certify,review}/**`;
  `tests/conformance/eval/rows/cert/**`.
- **Delivers:** cell enumeration from inventory, edition, harness, route, distinct pins, effort, policy and platform;
  the pass rule and per-case statistics; certificates and their verifier; staleness, withdrawal and
  `certificateStatus`; edition-bound tables and the independent table verifier; `media-route` and `media-playbook`
  orchestration with the fixture media provider; efficiency-profile certificates; independence with table-bound review
  receipts; the human-review lane on pending clearances; paid-cell preflight; nightly certification orchestration and
  release freshness. Bind model pins, table review, the exact-head nightly control and security evidence. Recompute
  release eligibility over every emitted target host pin, including hosts outside the T1 trial matrix. Use the A
  release-verification port.
- **Closes:** R9.8, R10.1, R10.2, R10.4, R10.5, R10.6, R10.7, R10.8, R10.9, R10.10, R10.12, R10.13, R10.14, R10.16,
  R10.17; E53, E54, E56, E57, E58, E59, E60, E61, E62, E63, E64, E65, E118.
- **Composes against:** P2-RUN, P2-IMAGE, P2-BUILD resolver mode, P2-FAKE media provider, P2-SUP pending clearance and
  verified image evidence (committed); certificate and table schemas, `ReviewReceipt` (A, Phase 1).
- **Tests:** offline with recorded routes and fixture providers. Hosts: Windows and Linux.
- **Acceptance:** `bun test packages/eval/test/certify packages/eval/test/review tests/conformance/eval/rows/cert` on
  both hosts.
- **Unit checkpoints:** enforce review admission from a linked image proof in E62, all-withheld and partially ready
  tables with sound release eligibility, and the exact efficiency enforcement profile in E63 through trusted Phase 1
  per-permission probe receipts. A failed or absent profile certificate leaves efficiency activation excluded.
- **Must not:** certify from substituted or incomplete evidence; resolve a clearance outside `DecisionAuthority`.
- **Hand-offs:** P2-ACC-CERT (QG-4 legs), P2-CLI (`afw eval certify`), Phase 3 (`certificateStatus`).

### Stage 3 — P2-TIERS `classifier-smoke-change-control`

- **Owns:** `packages/eval/src/tiers/**`; `packages/eval/test/tiers/**`; `tests/conformance/eval/rows/tiers/**`.
- **Delivers:** the change classifier and risk tiers (the acceptance-policy registry is security-sensitive; an
  unclassifiable path takes the highest tier); Tier 2 smoke selection with deterministic graders only; three-arm
  change control frozen against the reviewed diff and decided under the frozen acceptance policy; the no-uplift
  decision. Provide a machine-readable changed-surface result preserving independent obligations in a mixed diff for
  P2-CI.
- **Closes:** R7.6, R9.7, R9.10, R9.13, R9.14; E48, E49, E50.
- **Composes against:** P2-RUN, P2-STATS policy evaluator, P2-CASES (committed).
- **Tests:** offline. Hosts: Windows and Linux.
- **Acceptance:** `bun test packages/eval/test/tiers tests/conformance/eval/rows/tiers` on both hosts.
- **Must not:** read the policy from the candidate; accept a judge in a smoke case.
- **Hand-offs:** P2-ACC-LANES (`tier2-smoke`, `change-control`), P2-CI (classifier step).

### Stage 3 — P2-OPT `optimizers`

- **Owns:** `packages/eval/src/optimize/**`; `packages/eval/test/optimize/**`; `tests/conformance/eval/rows/opt/**`.
- **Delivers:** split manifests and the exposure-ledger client; job admission; description, body and tool-description
  optimizers; the engine protocol and adapter with its six fixtures; the first-party reflective engine through
  confined dispatch on the no-spend route; supervisor-run validation and held-out confirmation under the frozen
  acceptance policy; the evidence bundle; the leak scan; proposal branches and pull requests, never merged
  automatically; proposer-family trailers and exclusion before any judging.
- **Closes:** R9.9, R11.1, R11.2, R11.3, R11.4, R11.5, R11.6, R11.7, R11.8, R11.9, R11.10, R11.11, R11.12, R11.13;
  E69, E70, E71, E72, E73, E74, E76, E77, E78.
- **Composes against:** P2-RUN, P2-STATS, P2-GRADE feedback projection, P2-SUP confined dispatch (committed);
  `OptimizerEngineProtocol`, `optimizer-evidence` and `split-manifest` schemas (A).
- **Tests:** offline with fixture engines. Hosts: Windows and Linux.
- **Acceptance:** `bun test packages/eval/test/optimize tests/conformance/eval/rows/opt` on both hosts.
- **Unit checkpoints:** verify split and exposure, each optimizer/engine protocol, then full held-out decisions, leak
  refusal, evidence binding and human-merge hand-off. E74 executes both MCP dialect and instruction-contract lint,
  requiring coordinated mentioning surfaces in the generated proposal.
- **Must not:** return validation feedback to the engine; merge a proposal; edit a protected region.
- **Hand-offs:** P2-ACC-LANES (`optimizer-proposal`), P2-CI (`optimize.yml`).

### Stage 3 — P2-SECLANES `red-team-and-scan-lanes`

- **Owns:** `packages/scan/src/{redteam,nightly,release,poll}/**`;
  `packages/scan/test/{redteam,nightly,release,poll}/**`; `tests/conformance/eval/rows/seclanes/**`.
- **Delivers:** the red-team runner over our original, inert case catalog (tool-metadata and parameter injection,
  excessive calls, injection through tool results, a rogue co-server, cross-run access) through confined dispatch with
  positive and negative controls bound to the installed declarations; the nightly lane (judge scanners under consent
  and reservation); the release lane and the release dry run with opt-in enforcement; the post-publish poller with
  idempotent incidents and explicit `unknown`.
- **Closes:** R12.3, R12.16, R12.17; E93, E94, E95.
- **Composes against:** P2-SCAN, P2-RUN, P2-ARMS, P2-SUP spend ledger (committed).
- **Tests:** offline, no network egress. Hosts: Windows and Linux.
- **Acceptance:** `bun test packages/scan/test/redteam packages/scan/test/nightly packages/scan/test/release
  packages/scan/test/poll tests/conformance/eval/rows/seclanes` on both hosts.
- **Must not:** target an external system; enable an opt-in service; publish anything.
- **Hand-offs:** P2-ACC-SEC, P2-CI (`release.yml`, nightly jobs).

### Stage 4 — P2-CLI `eval-and-scan-verbs`

- **Owns:** `packages/cli/src/**` except `watch.ts` and `supervisor-client.ts`; `packages/cli/test/p2-cli/**`.
- **Delivers:** `afw eval smoke|change-control|certify|optimize` and `afw scan pr|nightly|release|poll`, summary-first
  with handles. Bind P2-BUILD inventory/snapshots and P2-CERT release verification to the P2-SCAN and P2-SECLANES
  ports. Reserve `afw eval fixtures` for D, when P2-TABLE’s complete runner is available; P2-MANIFEST adds the
  matching root scripts in this landing.
- **Closes:** none directly (entry points).
- **Composes against:** the committed components' subpath exports.
- **Tests:** verb units. Hosts: Windows and Linux.
- **Acceptance:** `bun test packages/cli` on both hosts; existing verbs unchanged.
- **Must not:** implement pipeline logic in the CLI; change the daemon branch.
- **Hand-offs:** P2-INT (daemon branch), P2-CI (lane commands).

---

## 7. Track L — the Linux and WSL2 boundary

### P2-LNX-BACKEND `linux-boundary-backend`

- **Owns:** `packages/workflow/src/boundary/linux/**` (new); `packages/workflow/test/p2-linux/**`;
  `tests/conformance/eval/rows/linux/**`.
- **Window:** starts once the Round A review is sound; parallel with B1 and B2; lands before Round C.
- **Delivers:** a Linux `PlatformBackend` and `EvalProfileAssurance`: per-worker subordinate ranges held until fencing
  and descriptor-form mapping verified from outside; the trusted bootstrap placed directly in a per-worker cgroup v2
  leaf with a process handle and user, mount, PID, network, IPC and UTS namespaces, the cgroup namespace created from
  inside the leaf after placement; private propagation, a new root and a detached old root with a closed,
  identity-checked mount set; the versioned Landlock ruleset for the pinned ABI profile with logging across exec and
  the sentinel on a dedicated mount; the seccomp filter for every permitted architecture with pointer-argument calls
  filtered whole and clone3 denied with the runtime fallback error; no-new-privileges before ruleset and filter;
  descriptor closure; the loopback relay with a worker-bound broker lease; cgroup kill and populated-flag fencing;
  external observation and audit joining with loss detection; detection of the `linux.*` and `wsl.*` items; the WSL2
  authenticated evidence import; boundary evidence binding; OS doubles.
- **Closes:** R19.1, R19.2, R19.3, R19.4, R19.5, R19.6, R19.7, R19.8, R19.9, R19.10, R19.12, R19.13, R19.15, R19.16;
  E105, E106, E107, E108, E109, E110, E111, E112, E113, E115, E116.
- **Composes against:** `PlatformBackend`, `EvalProfileAssurance`, the broker authenticator interface, the Phase 2
  vocabulary (A); the Round 0 Linux record.
- **Tests:** the production planner, sequencer, verifier and import logic against OS doubles in hosted Windows and
  Linux CI (no real namespace needed); native facility tests run by the orchestrator in the WSL2 distribution. Named
  prerequisites: `unprivileged-userns`, `landlock-abi`, `cgroup-v2-delegated`, `seccomp-filter`.
- **Acceptance:** `bun test packages/workflow/test/p2-linux tests/conformance/eval/rows/linux` on both hosts; the
  native facility tests pass or skip by name in the distribution.
- **Unit checkpoints:** verify launch and external observation, then native controls and scoped failure evidence, then
  fencing and authenticated import. C1 P2-GATE owns E114’s gate-level missing-item, bad-backend and unknown-reason
  controls using the committed detector; it never requires a native Linux runner.
- **Must not:** edit `os-launcher.ts` or `scripts/provision-check.ts`; claim native confinement from a double.
- **Hand-offs:** P2-TABLE runs E105–E113 and E115–E116, and P2-GATE covers E114; P2-LNX-ACC builds the native legs;
  P2-INT installs the backend and composes Linux provisioning reporting.

### P2-LNX-ACC `linux-boundary-legs` (written in C, run in D)

- **Owns:** `tests/acceptance/p2/linux/**`.
- **Delivers:** the QG-4 `eval-profile-wsl2` and per-declared-host `eval-profile-linux` legs: a Linux-side leg runner
  under a Linux supervisor with its own `AFW_WORK_ROOT` resolved by `scripts/env-bootstrap.ts`; native R19 controls;
  R8.5 and R8.19 characterization of every assigned route with a completed shell-granting Claude Code turn on the
  fixture provider; the Windows-side authenticated import.
- **Closes:** R19.11, R19.14. **Legs:** QG-4.eval-profile-wsl2, QG-4.eval-profile-linux.
- **Composes against:** P2-LNX-BACKEND, P2-ARMS, P2-RUN, P2-IMAGE (committed); `LegProvider2` (A).
- **Tests:** offline leg self-tests with doubles. Hosts: Windows and Linux. The live legs need `WSL` or `HOST` and
  `H(claude)` plus `H(h)` per additional assigned route; otherwise withhold on independently missing exact items. If
  the platform itself is absent, record that item and mark dependent checks unrun.
- **Acceptance:** the self-tests on both hosts; at D the WSL2 leg reports withheld here with its `wsl.*` and `linux.*`
  items.
- **Must not:** provision or modify a distribution; accept an import on a digest alone.
- **Hand-offs:** P2-INT registers the legs.

---

## 8. Round C — gates and CI (C1 in parallel, then C2)

The ownership table’s C rows denote C1 unless explicitly labeled C2. All C1 production-facing tests use already landed
concrete components and inject the application registry or other C1 providers through Round A ports.

### P2-TABLE `fixture-table-runner`

- **Window:** generic runner in C1; complete manifest, command and fixture gate in the coordinated D landing.
- **Owns:** `tests/conformance/eval/**` except `rows/**`.
- **Delivers:** `tests/conformance/eval/run.ts` (`eval:fixtures --evidence-out`); the row manifest of section 14.2
  with dynamic loading; refusal of a missing, duplicate or mislabelled row, a dirty tree or a wrong revision (exit 2);
  both self-test controls per row with receipts; revision-bound evidence per platform.
- **Closes:** R17.1. **Legs:** QG-1.fixtures-windows, QG-1.fixtures-linux, QG-1.pipeline-self-tests.
- **Composes against:** `FixtureRow` (A); the committed row modules by manifest path.
- **Tests:** runner self-tests with injected rows. Hosts: Windows and Linux.
- **Acceptance:** `bun run eval:fixtures --evidence-out <AFW_WORK_ROOT>/suites/p2-fixtures/<rev>/evidence.json` passes
  all 119 rows on Windows and Linux at one revision after D composition. In C1 prove the runner with injected rows and
  known-bad loading, revision and control cases. At D provide the production QG-1 fixture result and enumerate and
  execute every required producer and verifier self-test, including an omitted-self-test negative.
- **Must not:** implement a row; import a row module statically.
- **Hand-offs:** P2-GATE (QG-1), P2-CI (hosted suite), P2-MANIFEST (`eval:fixtures` script).

### P2-ACC-CMP `comparison-legs`

- **Owns:** `tests/acceptance/p2/comparison/**`.
- **Delivers:** QG-2 `seeded-offline`, `seeded-local-real-claude`, `seeded-local-real-opencode`, `seeded-free-route`,
  `seeded-paid-<h>`, `comparator-self-test`; QG-3 `control-offline`, `control-local-real-claude`,
  `control-local-real-opencode`, `control-free-route`, `control-paid-<h>`; append-only attempt indexes and sealed
  comparisons under spec 15.4.
- **Closes:** none directly (legs). **Composes against:** P2-RUN, P2-ARMS, P2-STATS (committed); `LegProvider2` (A).
- **Tests:** leg self-tests offline. Hosts: Windows and Linux. Named prerequisites: `os.windows-host`, `H(claude)`,
  `H(opencode)` for the local-real legs.
- **Acceptance:** on this runner the offline, self-test and local-real legs pass and the free and paid legs are
  withheld with exact items when applicable. Confirm S1 and S2 independently where the leg requires both, both
  comparator mutants, first-effective attempt binding and complete control arms. Use shell-free fixture cases and
  admitted routes in the Windows Claude Code comparison legs. Dispatch these proofs through the corresponding landed
  components with an injected registry in C1 and the installed composition in D.
- **Must not:** count a local-real leg as real; spend without consent.
- **Hand-offs:** P2-INT (`gates/qg-2.ts`, `gates/qg-3.ts`).

### P2-ACC-CERT `certification-and-windows-profile-legs`

- **Owns:** `tests/acceptance/p2/certification/**`; `tests/acceptance/p2/profiles/windows/**`.
- **Delivers:** QG-4 `table-rehearsal`, `certificate-self-test`, `real-table`, `declared-cells`,
  `eval-profile-windows` (independent launcher probe with audited controls; R8.5 and R8.19 characterization of every
  Windows certification route with the designated free route observed working). Each independently ready required cell
  runs even when another cell is withheld. Reconcile all rows and bind the table, individual cell receipts and
  independent review.
- **Closes:** none directly (legs). **Composes against:** P2-CERT, P2-PROV, P2-IMAGE, P2-RUN (committed).
- **Tests:** offline leg self-tests. Hosts: Windows and Linux. Live: `OS`, `H(h)`, `FREE`.
- **Acceptance:** exercise the full rehearsal, E56/E59 self-tests and a mixed-ready table with independent
  reconciliation. At D write the real table even when all rows are withheld. The Windows profile must pass the
  independent probe and all required route controls on a ready runner, or carry exact withheld items and no profile
  credit here.
- **Must not:** pass a never-run characterization; let an optional route stand in for the mandatory positive.
- **Hand-offs:** P2-INT (`gates/qg-4.ts`).

### P2-ACC-LANES `tier-and-optimizer-legs`

- **Owns:** `tests/acceptance/p2/lanes/**`.
- **Delivers:** QG-5 `tier2-smoke`, `change-control`, `optimizer-proposal` (scoped no-spend proof matrix, no automatic
  merge), `native-runner-parity` (read-only, shell-free suite).
- **Closes:** R5.8. **Composes against:** P2-TIERS, P2-OPT, P2-COMPILE, P2-RUN (committed).
- **Tests:** offline leg self-tests. Hosts: Windows and Linux. Live: `FREE`; parity needs `os.windows-host`,
  `H(claude)`, `harness.claude.model-pinned`, `harness.claude.auth` and `PAY` with an enforceable dispatch bound.
- **Acceptance:** prove the four complete success paths offline with injected transports and a denial or incomplete
  receipt for each. In D independently verify real evidence only where ready. For optimizer require the genuine
  eligible proposal and failing control across the entire frozen no-spend matrix. A withheld parity leg is no native
  proof.
- **Must not:** credit the proof-matrix job to other subjects.
- **Hand-offs:** P2-INT (`gates/qg-5.ts`).

### P2-ACC-SEC `security-legs`

- **Owns:** `tests/acceptance/p2/security/**`.
- **Delivers:** QG-5 `security-pr-lane` (actual required scanners on their assigned platforms, reconciled, three
  content fixtures), `security-nightly-lane`, `security-release-dry-run`.
- **Closes:** none directly (legs). **Composes against:** P2-SCAN, P2-SECLANES (committed).
- **Tests:** offline leg self-tests. Hosts: Windows and Linux. Live: `TOOLS(PR)`, `TOOLS(nightly)`, `PAY`, `FREE`.
- **Acceptance:** exercise the full release/post-publish dry run with fresh and missing nightly, denied and allowed
  opt-in, failed required scan and a registry incident. PR credit requires all declared actual verdicts and
  reconciliation on their assigned hosted venues, including the R12.15 fixtures. Nightly credit requires scoped judge
  and red-team proof. Report an absent external tool by exact item only where the gate can withhold. A mandatory
  hosted omission fails.
- **Must not:** enable an opt-in service; treat a lane pass as "safe".
- **Hand-offs:** P2-INT (`gates/qg-5.ts`), P2-CI (hosted PR lane).

### P2-ACC-T1 `tier1-installation-and-inspector`

- **Owns:** `tests/acceptance/p2/tier1/**`; `tests/conformance/loader/p2/**` (new);
  `tests/conformance/eval/rows/tier1/**`.
- **Delivers:** the R9.17 enumeration of every emitted target and its loader contract; a real installation per target
  in an isolated home per pinned host/target pair (hosted where qualified, otherwise trusted designated-runner
  exact-head evidence, with scripted local provider and no model contact). Enumerate all emitted target relationships,
  including multiple hosts sharing one generated root. Freeze the set before execution. Unpinned hosts appear in every
  receipt as withheld on `harness.<h>.version-pinned`. The aggregate must fail missing, stale or failed required
  installs; its declaration, result and verifier are made available to P2-CI. Run separate offline loader fixtures;
  the offline inspector adapter and suite of R9.5 over each root's launched server declaration with strict structured
  output reconciliation; the footprint measurement and reference-checker inventory of R9.6. Reuse Phase 0 scripted
  Claude Code/OpenCode drivers and exported Phase 1 host installation primitives where the evidence is adequate.
  Existing `packages/build/src/hosts/legs.ts` reports an unproved turn fact for several hosts. Add Phase 2 host
  adapters under the owned paths for missing evidence. Never inherit a legacy status as proof of an unobserved install
  or control.
- **Closes:** R9.5, R9.6, R9.17; E91. **Leg:** QG-5.tier1-inspector.
- **Composes against:** P2-BUILD snapshots (committed); the existing loader suite (read-only).
- **Tests:** suites on both hosts. Named prerequisites: `tool.inspector.installed`, `harness.<h>.installed` per
  target.
- **Acceptance:** exercise present and successful pinned host, every absent or wrong-version pinned host, failed real
  install, substitution with a fixture, an unpinned-host evidence row and a shared-root host omission. Separately
  require Inspector, footprint and each reference checker. Required installs fail on missing proof. Withheld unpinned
  hosts remain visible and do not fail the PR aggregate. Test on both platforms with doubles, then require real
  evidence for the frozen assigned hosts when activated.
- **Must not:** edit existing loader files; contact a model.
- **Hand-offs:** P2-CI (mandatory Tier 1 suites), P2-INT (`gates/qg-5.ts`).

### P2-GATE `phase2-gate-runner`

- **Owns:** `tests/gate/lib/{run-gate-phase2,report-phase2}.ts` (new); `tests/gate/lib/review.ts`;
  `tests/gate/phase2/**`; `tests/conformance/eval/rows/gate/**`.
- **Delivers:** prerequisite expansion and independent detection, including the free-route items of R14.5 (designation
  read from the certification configuration, declared capacity checked against the frozen sample plan at preflight, a
  later shortfall or control error a failure); aggregation (fail > withheld > pass, missing leg fails,
  out-of-vocabulary reasons reclassified); the exit matrix and precedence of spec 15.3; the report builder; finalize
  with trailers-derived producer families, runtime-minted review receipts and HEAD re-verification. Independently
  re-read and verify all linked receipts and expected sets on finalize. P2-INT enables `--phase 2` parsing and routing
  together.
- **Closes:** R3.1, R3.8, R14.1, R14.5, R15.1, R15.2; E96, E97, E99, E100, E114, E119.
- **Composes against:** `aggregatePhase2`, `expandPrerequisites`, `GateRunners2`, the phase-2 report schema (A);
  `producerFamiliesFromTrailers`, `JournalReviewVerifier` (Phase 1). Use P2-CERT’s table verifier when the Phase 2
  review is also used to cover a certification table. Consume the committed Track L detector and C1 leg interfaces
  through A ports. Exercise phase-2 report semantics against every registered gate/leg, artifact, scope and dependency
  set, including the production-independent Linux evidence importer and E114.
- **Tests:** `tests/gate/phase2/**` exit-matrix cases. Hosts: Windows and Linux.
- **Acceptance:** `bun test tests/gate` on both hosts; Phase 0/1 runner tests unchanged.
- **Must not:** accept a review identity from a string; write a signed report on exit 1 or 2.
- **Hand-offs:** P2-INT (`scripts/gate.ts`).

### P2-CI `ci-wiring` (C2)

- **Owns:** `.github/workflows/**`; `scripts/ci/phase2/**`; `tests/gate/lib/ci-config.ts`;
  `tests/gate/ci-config.test.ts`; `scripts/check-repo.ts`; `tests/conformance/eval/rows/ci/**`, the
  `security/lanes.yaml` venue binding if required and, in D, the activation expectations in both CI check files.
- **Delivers (prepared, inert until D):** Phase 2 suites with per-suite accounting in `ci.yml`; the change-classifier
  step and the union of obligations; authenticated exact-head dispatched evidence; the PR security lane with tool
  preparation before the network-denied step. Include `nightly.yml` Tier 3, nightly control, security and WSL2 jobs,
  weekly and dispatch triggers in `optimize.yml`, and a dispatch-only `release.yml` for Phase 2. Update the mandatory
  list in `ci-config.ts`; `check-repo.ts` allow-list (`eval:fixtures`, `scan:pr`). Add the informational hosted Linux
  characterization job in C2, isolated from the required aggregate. Use the C1 Tier 1 install contract, qualify actual
  hosted scanner venues and enforce authentic R9.11 artifacts (issuer, immutable workflow, exact HEAD, suite, digest,
  schema and complete verdict). The trusted maintainer path for R9.12 is isolated from unreviewed refs. Re-evaluate
  exact-head obligations on trusted completion. A human merge bound to an optimizer proposal triggers the affected
  certification matrix through the trusted nightly/certification path. Preserve opt-in and spend controls.
- **Closes:** R9.11, R9.12, R10.15; E45, E46, E47, E75. **Leg:** QG-1.ci-wiring.
- **Composes against:** `PHASE2_SELFTEST_FILES` and the suite registry (A); committed entry points.
- **Tests:** `tests/gate/ci-config.test.ts`. Hosts: Windows and Linux.
- **Acceptance:** execute the prospective workflow verifier on paired active and defective configurations, with mixed
  surface obligations, the frozen installation set, exact-head replay/refusal and human-merge trigger negatives.
  During C2 the current workflow stays green and the informational probe is permitted to report unavailable. During D
  enforce named suite outcomes, real required installs, real PR scan evidence and the activated check configuration
  together.
- **Must not:** run model legs in hosted CI; let a skipped suite pass.
- **Hand-offs:** P2-INT activates.

---

## 9. Round D — integration

### P2-INT `phase2-integration`

- **Owns:** see section 1 (stage D) and `targets/**` in every stage.
- **Delivers:** daemon composition of the tap, transcript store, vault, assignments, pending clearances, spend ledger,
  Windows profile and Linux backend (`daemon.ts`, `execution-boundary.ts`, `boundary/index.ts`, the daemon branch of
  `cli.ts`); package barrels; `servers/afw` installed end-to-end inspector tests; the Phase 2 registry in
  `tests/acceptance/run.ts`, `lib/phase2-wiring.ts` and the `gates/qg-*.ts` assemblers; `tests/gate/lib/args.ts` with
  `scripts/gate.ts --phase 2`; `afw eval fixtures` bound to the complete table runner; Linux and WSL2 items in
  `provision-check.ts`; activation of the prepared CI; documents (Phase 2 gate runbook including WSL2
  eval-distribution provisioning, README map, governance, out-of-scope, instruction surfaces naming the new operations
  and verbs); `targets/**` regenerated in every commit that requires it. Honor the operator-provided WSL2
  distribution; document its exact prerequisite checks and authenticated import without provisioning it. In D
  enumerate instruction surfaces requiring a change, and land them synchronously with the shipped instruction-contract
  inventory.
- **Closes:** R3.5, R3.9, R16.1 (with an import-graph control: `@afw/eval` and `@afw/scan` import neither transports
  nor launcher internals); E20 and E104.
- **Composes against:** every committed unit; nothing new is implemented here beyond composition.
- **Tests:** `packages/workflow/test/p2-int/**` (composition, import graph), `servers/afw` tests. Hosts: Windows and
  Linux.
- **Acceptance:** checkpoint trusted daemon/IPC and complete artifact redaction across all producers and sinks, then
  command registration and E20/E104 production-bound offline controls, then instruction/build parity and activated CI.
  E20 covers acquisition, persistence, normalization ordering and authorized read. E104 uses the real dispatch and
  native preflight with injected operating-system backends for all four branches. The integrated offline gate records
  a failure if any expected registration or installed implementation is missing, regardless of runner provisioning.
- **Must not:** implement a component; export a test double; make Phase 2 the default gate before the phase closes.
- **Hand-offs:** the independent review and finalize.

---

## 10. The gates

Use the exact closed expansions in spec 15.2 and the scan tool override below. Records carry the expanded item ids and
scopes for every independently unsatisfied prerequisite. If a platform is absent, record the platform item and mark
dependent probes unrun. Offline and self-test legs always run with no prerequisites. For due legs, missing code, a
failed control or a missing required evidence artifact fails. A missing pinned install fails under R9.17, even without
an operator declaration; an unpinned emitted host is withheld on its pin item in every run and blocks release only
(R10.17). Evidence paths below are relative to `AFW_WORK_ROOT`.

| Leg | Built by | Evidence | Execution and prerequisite |
|-----|----------|----------|----------------------------|
| QG-1 fixtures-windows / fixtures-linux / pipeline-self-tests | P2-TABLE | `suites/p2-fixtures/<rev>/evidence.json` per platform | All 119 rows and both controls, all due producer and verifier self-tests, on the same revision after D composition |
| QG-1 ci-wiring | P2-CI | aggregate receipt linked from `suites/gate/<rev>/p2-evidence-bundle.json` | Validate active obligations and aggregate at D |
| QG-2 seeded-offline, comparator-self-test and QG-3 control-offline | P2-ACC-CMP | `suites/p2-gate/<rev>/{seeded,control}/<leg>/` | Always, offline |
| QG-2/QG-3 local-real Claude Code and OpenCode | P2-ACC-CMP | same | Actual binaries and fixture provider on Windows using `os.windows-host` and respective `H(h)`. Complete R8.5 controls required |
| QG-2/QG-3 free-route | P2-ACC-CMP | same | `FREE` (including `operator.free-route-designated` and `operator.free-route-capacity`) and the authenticated derived route capability item if applicable |
| QG-2/QG-3 paid-<h> | P2-ACC-CMP | same | `CELL(h,fast)` including `PAY` and auth, only for declared paid fast routes |
| QG-4 table-rehearsal, certificate-self-test | P2-ACC-CERT | `certification/<rev>/{table.json,table.md,certificates/}` in separate leg scopes | Always, offline |
| QG-4 real-table | P2-ACC-CERT | same | Always write table. Run each ready cell. Require `FREE` and the union of declared free `CELL(h,t)` for leg credit |
| QG-4 declared-cells | P2-ACC-CERT | same | Union of declared paid `CELL(h,t)`. Inapplicable only if none declared |
| QG-4 eval-profile-windows | P2-ACC-CERT | `suites/p2-gate/<rev>/profiles/windows/` | `OS` and `H(h)` for every characterized Windows route. Require the completed designated free-route characterization |
| QG-4 eval-profile-wsl2 / -linux | P2-LNX-ACC | `suites/p2-gate/<rev>/profiles/{wsl2,linux}/` by authenticated import, keyed to actual distribution/host | `WSL` or `HOST`, plus `H(claude)` and all other assigned `H(h)`. Linux leg applies per declared host |
| QG-5 tier1-inspector | P2-ACC-T1 | `suites/p2-gate/<rev>/lanes/tier1-inspector/` | Actual inspector over every emitted root. Exact `tool.inspector.installed` and `tool.inspector.version-pinned` on assigned runner |
| QG-5 tier2-smoke, change-control, optimizer-proposal | P2-ACC-LANES | `suites/p2-gate/<rev>/lanes/<leg>/` | `FREE`. The first-party optimizer has no external engine items |
| QG-5 native-runner-parity | P2-ACC-LANES | same | `os.windows-host`, `H(claude)`, `harness.claude.model-pinned`, `harness.claude.auth`, `PAY` |
| QG-5 security-pr-lane | P2-ACC-SEC | `suites/p2-gate/<rev>/lanes/security-pr-lane/` and `scans/<rev>/pr/` | Actual declared `TOOLS(PR)` plus independently required vendor validation of assigned hosts. Use the tool override below |
| QG-5 security-nightly-lane | P2-ACC-SEC | lane record and `scans/<rev>/nightly/` | `TOOLS(nightly)`, `PAY`, `FREE` and authorized judge route, auth and provider facts |
| QG-5 security-release-dry-run | P2-ACC-SEC | lane record and `scans/<rev>/release-dry-run/` | Always, offline. Include post-publish fixtures |

For the Hermes install scan and its equivalent vendor validator, expand to `tool.hermes-install-scan.installed` and
`tool.hermes-install-scan.version-pinned` on each declared hosted venue. These replace `H(hermes)` for the scanner
invocation only. Reuse the actual invocation receipt for both declared categories. An unavailable mandatory result may
withhold the standalone local-real gate leg. It fails the hosted PR aggregate under R9.11. An active validator must
have recorded pin, distribution and terms. Record every validator gap. Tool presence and validity alone do not
establish a scan verdict.

On a runner with the baseline provisioning, QG-1, the QG-2/QG-3 offline comparisons and mutants, the QG-4 rehearsal
and certificate self-tests, and the QG-5 release dry run are due. Run the local-real comparison legs where the pinned
harness and fixture transport meet their preflight, and the inspector and scanner legs wherever their exact prepared
pins are present. The registry must still enumerate the live legs and write the certification table. For any absent
external input record the applicable item: an absent free-route designation or insufficient declared capacity is
`operator.free-route-designated` or `operator.free-route-capacity` (decision 1.1.8, spec R14.5); never substitute an
unrelated id. Failure after a successful preflight fails. Measured incompatibility must carry the linked record. Only
a no-failure run with genuinely withheld legs exits 3. An applicable review absence is handled at finalize.

## 11. Parallelization map, dependency graph and per-round commands

| Stage | Units and landings | Dependencies |
|-------|--------------------|--------------|
| 0 | P2-CHAR-WIN, P2-CHAR-LNX, P2-SCAN-SELECT | Separate probe or selection records. Report which facts remain unobserved |
| A | P2-MANIFEST with minimal P2-CONTRACT barrel scaffold if needed, then P2-CONTRACT and generated roots, then independent review and coordinated fixes | Probe and selection records for relevant seams. A missing platform probe can leave that selection pending while its interfaces and offline checks proceed |
| B1 | 13 parallel units | A and Phase 1 only. Inject other B1 behavior at published ports. Land each independently with any manifest, surface or root delta in the same commit |
| L | P2-LNX-BACKEND from reviewed A, committed before C1 | A contracts and the characterization record. No dependency on a provisioned native host for offline output |
| B2 s1 | P2-ARMS, P2-EVALS | B1 packages, fake fixtures, semantic linter, Tier 0 rules, generator and supervisor |
| B2 s2 | P2-RUN | Both s1 units and the B1 grader, normalizer, stats, compiler, tap and supervisor |
| B2 s3 | P2-CERT, P2-TIERS, P2-OPT, P2-SECLANES | P2-RUN and earlier outputs. Release freshness consumes an A verifier port, testing P2-CERT's behavior with injected receipts |
| B2 s4 | P2-CLI | Committed production component ports, including concrete scan inventory, snapshots and release certificate verifier. Fixture runner command stays unregistered |
| C1 | P2-ACC-CMP, P2-ACC-CERT, P2-ACC-LANES, P2-ACC-SEC, P2-ACC-T1, P2-GATE, P2-LNX-ACC and generic part of P2-TABLE | B2 and Track L. Leg and gate units use injected A registries, separate from D composition |
| C2 | P2-CI | C1 and B2 commands, receipt interfaces and rows. Validate proposed active workflow without making the current aggregate require its pending fixtures command. Run hosted Linux characterization informationally |
| D | P2-INT → integrated gates → independent review → fixes → finalize | Complete production composition, E20/E104, P2-TABLE manifest and QG-1 entry points, P2-MANIFEST script and P2-CI activation checks in one coordinated green commit. P2-INT activates the workflows in that commit |

A co-landing involving a lockfile, generated root or instruction contract uses one atomic reviewed commit with all
participating owners' changes and producer trailers. Keep intermediate staging changes private. Each other unit lands
one commit. Do not publish a script, CLI branch, import, mandatory assertion or active job whose implementation is
still due. All D row modules and the strict manifest ship in the same landing. Track L native credit is acquired
separately from its ability to land. Pending runner and selection decisions do not excuse a missing implementation.

**Every landing:** verify a clean committed candidate tip with repository history on Windows (limit unset and set to
2) and Linux. Run `bun ci`, `bun run typecheck`, `bun run ci:tier0`, `bun run ci:tier1`, `bun run gate:fixtures
--evidence-out <AFW_WORK_ROOT>/suites/gate1/<sha>/evidence.json` with `AFW_GATE_REVISION=<sha>` in the test process's
environment, every Phase 1 acceptance self-test, every due Phase 2 self-test, `bun run check:repo` and `afw build
--check`. Run one test process at a time. Verify regenerated roots and shipped instruction surfaces any time generator
inputs, schemas or bundled source change. After cross-family fixes, verify the actual candidate tip again.

- **0:** characterize within section 3 and retain witnessed records with named gaps.
- **A:** verify schema and port tests, barrel resolution, frozen lockfile and copies of all Phase 1 report fixtures.
- **B1, B2 and Track L:** verify each owner’s focused tests and row controls. Native checks run only on their assigned
  runners, separately from offline suites. For `provision-check.ts`, preserve the Phase 1 result. Report additional
  Phase 2 items through an explicit mode or scope as their detectors land, with status proved by controls.
- **C1/C2:** verify acceptance self-tests, gate verifier, loader fixture tests and CI workflow positives and negatives
  on both hosts. Do not invoke the Phase 1 mandatory live loader suite as a hosted offline suite. Qualify pinned tools
  on their assigned venues and require true pinned-host installs in activation validation.
- **D:** run the full fixture command on Windows and Linux at the same revision, the four `gate:*` Phase 2 commands,
  and `bun run gate --phase 2 --linux-evidence <file>`. Run the pinned-install and PR scan obligations in their
  declared venues. Require each installed registration and all offline results, then classify actual live outcomes
  under spec 15.2–15.3. After independent review, finalize with the actual receipt, or classify independently verified
  missing reviewer provisioning. Apply the exit and output matrix, including no report on structural failure.

---

## 12. Risks and open questions

| Risk | Earliest task that exposes it | Handling |
|------|-------------------------------|----------|
| No harness starts under the Windows profile (less-privileged container or restricted token) | P2-CHAR-WIN | the route is `unsupported` with matched-positive evidence (R8.19); the free route is the mandatory positive, so QG-4 withholds and names it |
| A container cannot reach the loopback broker within probe limits | P2-CHAR-WIN | Evaluate the named pipe within the allowed setup. If no qualifying path works, leave the mechanism decision pending. The closed vocabulary has no separate exemption item |
| Composition with the Phase 1 worker account cannot be proved without provisioned accounts | P2-CHAR-WIN | reported by `os.*` items; proved only by QG-4 `eval-profile-windows` |
| Bun FFI coverage of the container and token APIs | P2-CHAR-WIN | raise; a committed binary needs a governance decision |
| Hosted Windows backup and restore privileges mask read denials | P2-PROV | rule 2.8 |
| WSL2 kernel without Landlock ABI 7, logging flags or audit (OQ-13) | P2-CHAR-LNX | operator custom-kernel option; WSL2 leg withheld by items |
| No cgroup v2 delegation in the distribution | P2-CHAR-LNX | operator provisioning item `linux.cgroup-v2-delegated` |
| Unprivileged namespaces restricted on hosted Linux | P2-LNX-BACKEND | hosted rows use doubles only (R19.15) |
| The launcher seam in A is insufficient for the Linux backend | P2-LNX-BACKEND | serial contract reopen |
| A scanner's output shape differs from its documentation | P2-SCAN (characterization fixture) | adapter refuses unknown schema; pin stays provisional |
| Python tool environments not reproducible offline | P2-MANIFEST, P2-SCAN | our own hash locks; preparation before the network-denied step |
| Program-scale edition exceeds the Hermes plugin limits (OQ-7) | P2-SCAN and P2-ACC-SEC (E87) | Require the actual complete install verdict on the approved venue. A host block fails the positive and cannot be cleared |
| Some emitted hosts remain unpinned (R9.17, E46, R10.17) | P2-ACC-T1, P2-CI, P2-CERT | Freeze the required set from pins and require every pinned install. Record unpinned hosts in each run and block release (E118) |
| Free-route designation or capacity absent (OQ-4) | P2-GATE (E119) and the first real QG-2/QG-3 free legs | Withhold on `operator.free-route-designated` or `operator.free-route-capacity` at preflight; a shortfall or control error after a successful preflight fails |
| A new mandatory Tier 0 check finds an existing violation in a path its owner does not own | P2-LINT | raise before landing; the path's owner fixes it in the same landing, never by weakening the check |
| The Windows mechanism stays pending after Round 0 | P2-CHAR-WIN | decision 1.1.7: P2-PROV waits, every other unit proceeds against the port |
| Supervisor chokepoint (`supervisor.ts`) | P2-SUP | single owner in B1; reopen serially |
| Statistic goldens differing across platforms | P2-STATS | exact rational arithmetic for compared values |
| Antigravity validator distribution and terms unknown | P2-SCAN-SELECT | leg undeclared until pinned and approved |

Open questions in spec 18.2 remain subject to their assigned evidence or owner. A pending P2-D35 choice (OQ-5) delays
only P2-PROV, and OQ-10 can block mandatory PR scanner activation. Unrelated offline units continue against reviewed
contracts.

---

## 13. Cross-family review focus

- **The plan:** one owner per path per stage (including Phase 1 files); every requirement and row closed exactly once
  (section 14); no missing implementation that could surface as a provisioning item; Round 0 stays inside decision
  1.1.3; gate legs each have one builder.
- **Round A:** schema changes only tighten; Phase 0/1 branches and verdicts unchanged; the launcher seam cannot enable
  native creation from a caller-supplied double; the vocabulary is closed and derived items cannot be declared.
- **B1:** tap byte identity (E22); raw bytes only in the vault; `transcript-read` exposes no path; admission refuses
  without a verified profile; the spend ledger is atomic across resumes; the Windows profile is an allow-list, not a
  subtraction, and denials are audited; adapters never decide from exit codes; no network outside preparation.
- **B2 and L:** comparisons bind first effective attempts; no model claim becomes evidence; certification refuses
  substituted providers; the acceptance policy is read from the base; optimizers never see validation feedback; the
  Linux sequence releases exec only after external verification; doubles never claim native confinement.
- **C and D:** the exit matrix and precedence; no rehearsal counted as a real leg; CI activation lands with its
  suites; hosted CI runs no model legs. Verify the integrated gate outcome against the actual union of withheld items
  and the actual failures; finalize requires a reviewer outside the producer families.

---

## 14. Coverage map

Each of the 170 requirements is closed by exactly one task. Each of the 119 fixture rows is closed by exactly one task
through its row module (the path P2-TABLE's manifest fixes).

### 14.1 Requirements → closing task (170)

| Requirement | Task | Requirement | Task | Requirement | Task |
|-------------|------|-------------|------|-------------|------|
| R2.1 | P2-CONTRACT | R3.1 | P2-GATE | R3.2 | P2-TAP |
| R3.3 | P2-SUP | R3.4 | P2-LINT | R3.5 | P2-INT |
| R3.6 | P2-LINT | R3.7 | P2-RUN | R3.8 | P2-GATE |
| R3.9 | P2-INT | R4.1 | P2-CASES | R4.2 | P2-BUILD |
| R4.3 | P2-CONTRACT | R4.4 | P2-CONTRACT | R4.5 | P2-CASES |
| R4.6 | P2-CASES | R4.7 | P2-RUN | R4.8 | P2-GRADE |
| R4.9 | P2-GRADE | R4.10 | P2-NORM | R4.11 | P2-RUN |
| R4.12 | P2-GRADE | R4.13 | P2-GRADE | R4.14 | P2-CASES |
| R4.15 | P2-GRADE | R4.16 | P2-GRADE | R4.17 | P2-CASES |
| R4.18 | P2-GRADE | R4.19 | P2-EVALS | R4.20 | P2-LINT |
| R5.1 | P2-COMPILE | R5.2 | P2-COMPILE | R5.3 | P2-COMPILE |
| R5.4 | P2-COMPILE | R5.5 | P2-COMPILE | R5.6 | P2-COMPILE |
| R5.7 | P2-COMPILE | R5.8 | P2-ACC-LANES | R6.1 | P2-CONTRACT |
| R6.2 | P2-TAP | R6.3 | P2-TAP | R6.4 | P2-TAP |
| R6.5 | P2-SUP | R6.6 | P2-NORM | R6.7 | P2-NORM |
| R6.8 | P2-NORM | R6.9 | P2-LINT | R6.10 | P2-RUN |
| R7.1 | P2-GRADE | R7.2 | P2-RUN | R7.3 | P2-RUN |
| R7.4 | P2-RUN | R7.5 | P2-GRADE | R7.6 | P2-TIERS |
| R7.7 | P2-GRADE | R7.8 | P2-GRADE | R7.9 | P2-GRADE |
| R8.1 | P2-ARMS | R8.2 | P2-ARMS | R8.3 | P2-ARMS |
| R8.4 | P2-ARMS | R8.5 | P2-ARMS | R8.6 | P2-SUP |
| R8.7 | P2-PROV | R8.8 | P2-PROV | R8.9 | P2-RUN |
| R8.10 | P2-RUN | R8.11 | P2-RUN | R8.12 | P2-RUN |
| R8.13 | P2-STATS | R8.14 | P2-STATS | R8.15 | P2-STATS |
| R8.16 | P2-RUN | R8.17 | P2-PROV | R8.18 | P2-SUP |
| R8.19 | P2-IMAGE | R8.20 | P2-SUP | R8.21 | P2-SUP |
| R9.1 | P2-CASES | R9.2 | P2-LINT | R9.3 | P2-LINT |
| R9.4 | P2-LINT | R9.5 | P2-ACC-T1 | R9.6 | P2-ACC-T1 |
| R9.17 | P2-ACC-T1 | R9.7 | P2-TIERS | R9.8 | P2-CERT |
| R9.9 | P2-OPT | R9.10 | P2-TIERS | R9.11 | P2-CI |
| R9.12 | P2-CI | R9.13 | P2-TIERS | R9.18 | P2-STATS |
| R9.14 | P2-TIERS | R9.15 | P2-SCAN | R9.16 | P2-SCAN |
| R10.1 | P2-CERT | R10.2 | P2-CERT | R10.3 | P2-RUN |
| R10.4 | P2-CERT | R10.5 | P2-CERT | R10.6 | P2-CERT |
| R10.7 | P2-CERT | R10.8 | P2-CERT | R10.9 | P2-CERT |
| R10.17 | P2-CERT | R10.10 | P2-CERT | R10.11 | P2-IMAGE |
| R10.12 | P2-CERT | R10.13 | P2-CERT | R10.14 | P2-CERT |
| R10.15 | P2-CI | R10.16 | P2-CERT | R11.1 | P2-OPT |
| R11.2 | P2-OPT | R11.3 | P2-OPT | R11.4 | P2-OPT |
| R11.5 | P2-OPT | R11.6 | P2-OPT | R11.7 | P2-OPT |
| R11.8 | P2-OPT | R11.9 | P2-OPT | R11.10 | P2-OPT |
| R11.11 | P2-OPT | R11.12 | P2-OPT | R11.13 | P2-OPT |
| R12.1 | P2-SCAN | R12.2 | P2-SCAN | R12.3 | P2-SECLANES |
| R12.4 | P2-SCAN | R12.5 | P2-SCAN | R12.18 | P2-SCAN-SELECT |
| R12.6 | P2-SCAN | R12.7 | P2-SCAN | R12.8 | P2-SCAN |
| R12.9 | P2-SCAN | R12.10 | P2-SCAN | R12.11 | P2-SCAN |
| R12.12 | P2-SCAN | R12.13 | P2-SCAN | R12.14 | P2-SCAN |
| R12.15 | P2-SCAN | R12.16 | P2-SECLANES | R12.17 | P2-SECLANES |
| R14.1 | P2-GATE | R14.2 | P2-CONTRACT | R14.4 | P2-CONTRACT |
| R14.5 | P2-GATE | R14.3 | P2-SUP | R15.1 | P2-GATE |
| R15.2 | P2-GATE | R16.1 | P2-INT | R17.1 | P2-TABLE |
| R17.2 | P2-ARMS | R19.1 | P2-LNX-BACKEND | R19.2 | P2-LNX-BACKEND |
| R19.3 | P2-LNX-BACKEND | R19.4 | P2-LNX-BACKEND | R19.5 | P2-LNX-BACKEND |
| R19.6 | P2-LNX-BACKEND | R19.7 | P2-LNX-BACKEND | R19.8 | P2-LNX-BACKEND |
| R19.9 | P2-LNX-BACKEND | R19.10 | P2-LNX-BACKEND | R19.11 | P2-LNX-ACC |
| R19.12 | P2-LNX-BACKEND | R19.13 | P2-LNX-BACKEND | R19.14 | P2-LNX-ACC |
| R19.15 | P2-LNX-BACKEND | R19.16 | P2-LNX-BACKEND |  |  |

Count per task: P2-SCAN-SELECT 1; P2-CONTRACT 6; P2-TAP 4; P2-SUP 7; P2-PROV 3; P2-IMAGE 2; P2-NORM 4; P2-GRADE 12;
P2-STATS 4; P2-COMPILE 7; P2-CASES 6; P2-SCAN 16; P2-LINT 7; P2-BUILD 1; P2-ARMS 6; P2-EVALS 1; P2-RUN 13; P2-CERT 15;
P2-TIERS 5; P2-OPT 14; P2-SECLANES 3; P2-LNX-BACKEND 14; P2-LNX-ACC 2; P2-TABLE 1; P2-ACC-LANES 1; P2-ACC-T1 3;
P2-GATE 6; P2-CI 3; P2-INT 3.

### 14.2 Fixture rows → closing task and row module (119)

| Row | Task | Row module |
|-----|------|------------|
| E1 | P2-CONTRACT | `tests/conformance/eval/rows/contract/E1.row.ts` |
| E2 | P2-EVALS | `tests/conformance/eval/rows/evals/E2.row.ts` |
| E3 | P2-CASES | `tests/conformance/eval/rows/cases/E3.row.ts` |
| E4 | P2-GRADE | `tests/conformance/eval/rows/grade/E4.row.ts` |
| E5 | P2-CASES | `tests/conformance/eval/rows/cases/E5.row.ts` |
| E6 | P2-CASES | `tests/conformance/eval/rows/cases/E6.row.ts` |
| E7 | P2-BUILD | `tests/conformance/eval/rows/build/E7.row.ts` |
| E8 | P2-LINT | `tests/conformance/eval/rows/lint/E8.row.ts` |
| E9 | P2-RUN | `tests/conformance/eval/rows/run/E9.row.ts` |
| E10 | P2-COMPILE | `tests/conformance/eval/rows/compile/E10.row.ts` |
| E11 | P2-COMPILE | `tests/conformance/eval/rows/compile/E11.row.ts` |
| E12 | P2-COMPILE | `tests/conformance/eval/rows/compile/E12.row.ts` |
| E13 | P2-COMPILE | `tests/conformance/eval/rows/compile/E13.row.ts` |
| E14 | P2-COMPILE | `tests/conformance/eval/rows/compile/E14.row.ts` |
| E15 | P2-NORM | `tests/conformance/eval/rows/norm/E15.row.ts` |
| E16 | P2-NORM | `tests/conformance/eval/rows/norm/E16.row.ts` |
| E17 | P2-NORM | `tests/conformance/eval/rows/norm/E17.row.ts` |
| E18 | P2-NORM | `tests/conformance/eval/rows/norm/E18.row.ts` |
| E19 | P2-NORM | `tests/conformance/eval/rows/norm/E19.row.ts` |
| E20 | P2-INT | `tests/conformance/eval/rows/integration/E20.row.ts` |
| E21 | P2-TAP | `tests/conformance/eval/rows/tap/E21.row.ts` |
| E22 | P2-TAP | `tests/conformance/eval/rows/tap/E22.row.ts` |
| E23 | P2-NORM | `tests/conformance/eval/rows/norm/E23.row.ts` |
| E24 | P2-LINT | `tests/conformance/eval/rows/lint/E24.row.ts` |
| E25 | P2-RUN | `tests/conformance/eval/rows/run/E25.row.ts` |
| E26 | P2-GRADE | `tests/conformance/eval/rows/grade/E26.row.ts` |
| E27 | P2-RUN | `tests/conformance/eval/rows/run/E27.row.ts` |
| E28 | P2-RUN | `tests/conformance/eval/rows/run/E28.row.ts` |
| E29 | P2-GRADE | `tests/conformance/eval/rows/grade/E29.row.ts` |
| E30 | P2-GRADE | `tests/conformance/eval/rows/grade/E30.row.ts` |
| E31 | P2-GRADE | `tests/conformance/eval/rows/grade/E31.row.ts` |
| E32 | P2-GRADE | `tests/conformance/eval/rows/grade/E32.row.ts` |
| E33 | P2-RUN | `tests/conformance/eval/rows/run/E33.row.ts` |
| E34 | P2-ARMS | `tests/conformance/eval/rows/arms/E34.row.ts` |
| E35 | P2-RUN | `tests/conformance/eval/rows/run/E35.row.ts` |
| E36 | P2-RUN | `tests/conformance/eval/rows/run/E36.row.ts` |
| E37 | P2-RUN | `tests/conformance/eval/rows/run/E37.row.ts` |
| E38 | P2-ARMS | `tests/conformance/eval/rows/arms/E38.row.ts` |
| E39 | P2-RUN | `tests/conformance/eval/rows/run/E39.row.ts` |
| E40 | P2-SUP | `tests/conformance/eval/rows/sup/E40.row.ts` |
| E41 | P2-PROV | `tests/conformance/eval/rows/prov/E41.row.ts` |
| E42 | P2-STATS | `tests/conformance/eval/rows/stats/E42.row.ts` |
| E43 | P2-RUN | `tests/conformance/eval/rows/run/E43.row.ts` |
| E44 | P2-STATS | `tests/conformance/eval/rows/stats/E44.row.ts` |
| E45 | P2-CI | `tests/conformance/eval/rows/ci/E45.row.ts` |
| E46 | P2-CI | `tests/conformance/eval/rows/ci/E46.row.ts` |
| E47 | P2-CI | `tests/conformance/eval/rows/ci/E47.row.ts` |
| E48 | P2-TIERS | `tests/conformance/eval/rows/tiers/E48.row.ts` |
| E49 | P2-TIERS | `tests/conformance/eval/rows/tiers/E49.row.ts` |
| E50 | P2-TIERS | `tests/conformance/eval/rows/tiers/E50.row.ts` |
| E51 | P2-SCAN | `tests/conformance/eval/rows/scan/E51.row.ts` |
| E52 | P2-SCAN | `tests/conformance/eval/rows/scan/E52.row.ts` |
| E53 | P2-CERT | `tests/conformance/eval/rows/cert/E53.row.ts` |
| E54 | P2-CERT | `tests/conformance/eval/rows/cert/E54.row.ts` |
| E55 | P2-RUN | `tests/conformance/eval/rows/run/E55.row.ts` |
| E56 | P2-CERT | `tests/conformance/eval/rows/cert/E56.row.ts` |
| E57 | P2-CERT | `tests/conformance/eval/rows/cert/E57.row.ts` |
| E58 | P2-CERT | `tests/conformance/eval/rows/cert/E58.row.ts` |
| E59 | P2-CERT | `tests/conformance/eval/rows/cert/E59.row.ts` |
| E60 | P2-CERT | `tests/conformance/eval/rows/cert/E60.row.ts` |
| E61 | P2-CERT | `tests/conformance/eval/rows/cert/E61.row.ts` |
| E62 | P2-CERT | `tests/conformance/eval/rows/cert/E62.row.ts` |
| E63 | P2-CERT | `tests/conformance/eval/rows/cert/E63.row.ts` |
| E64 | P2-CERT | `tests/conformance/eval/rows/cert/E64.row.ts` |
| E65 | P2-CERT | `tests/conformance/eval/rows/cert/E65.row.ts` |
| E66 | P2-SCAN | `tests/conformance/eval/rows/scan/E66.row.ts` |
| E67 | P2-SCAN | `tests/conformance/eval/rows/scan/E67.row.ts` |
| E68 | P2-SCAN | `tests/conformance/eval/rows/scan/E68.row.ts` |
| E69 | P2-OPT | `tests/conformance/eval/rows/opt/E69.row.ts` |
| E70 | P2-OPT | `tests/conformance/eval/rows/opt/E70.row.ts` |
| E71 | P2-OPT | `tests/conformance/eval/rows/opt/E71.row.ts` |
| E72 | P2-OPT | `tests/conformance/eval/rows/opt/E72.row.ts` |
| E73 | P2-OPT | `tests/conformance/eval/rows/opt/E73.row.ts` |
| E74 | P2-OPT | `tests/conformance/eval/rows/opt/E74.row.ts` |
| E75 | P2-CI | `tests/conformance/eval/rows/ci/E75.row.ts` |
| E76 | P2-OPT | `tests/conformance/eval/rows/opt/E76.row.ts` |
| E77 | P2-OPT | `tests/conformance/eval/rows/opt/E77.row.ts` |
| E78 | P2-OPT | `tests/conformance/eval/rows/opt/E78.row.ts` |
| E79 | P2-SCAN | `tests/conformance/eval/rows/scan/E79.row.ts` |
| E80 | P2-SCAN | `tests/conformance/eval/rows/scan/E80.row.ts` |
| E81 | P2-SCAN | `tests/conformance/eval/rows/scan/E81.row.ts` |
| E82 | P2-SCAN | `tests/conformance/eval/rows/scan/E82.row.ts` |
| E83 | P2-SCAN | `tests/conformance/eval/rows/scan/E83.row.ts` |
| E84 | P2-SCAN | `tests/conformance/eval/rows/scan/E84.row.ts` |
| E85 | P2-SCAN | `tests/conformance/eval/rows/scan/E85.row.ts` |
| E86 | P2-SCAN | `tests/conformance/eval/rows/scan/E86.row.ts` |
| E87 | P2-SCAN | `tests/conformance/eval/rows/scan/E87.row.ts` |
| E88 | P2-SCAN | `tests/conformance/eval/rows/scan/E88.row.ts` |
| E89 | P2-SCAN | `tests/conformance/eval/rows/scan/E89.row.ts` |
| E90 | P2-LINT | `tests/conformance/eval/rows/lint/E90.row.ts` |
| E91 | P2-ACC-T1 | `tests/conformance/eval/rows/tier1/E91.row.ts` |
| E92 | P2-SCAN | `tests/conformance/eval/rows/scan/E92.row.ts` |
| E93 | P2-SECLANES | `tests/conformance/eval/rows/seclanes/E93.row.ts` |
| E94 | P2-SECLANES | `tests/conformance/eval/rows/seclanes/E94.row.ts` |
| E95 | P2-SECLANES | `tests/conformance/eval/rows/seclanes/E95.row.ts` |
| E96 | P2-GATE | `tests/conformance/eval/rows/gate/E96.row.ts` |
| E97 | P2-GATE | `tests/conformance/eval/rows/gate/E97.row.ts` |
| E98 | P2-SUP | `tests/conformance/eval/rows/sup/E98.row.ts` |
| E99 | P2-GATE | `tests/conformance/eval/rows/gate/E99.row.ts` |
| E100 | P2-GATE | `tests/conformance/eval/rows/gate/E100.row.ts` |
| E101 | P2-PROV | `tests/conformance/eval/rows/prov/E101.row.ts` |
| E102 | P2-SUP | `tests/conformance/eval/rows/sup/E102.row.ts` |
| E103 | P2-IMAGE | `tests/conformance/eval/rows/image/E103.row.ts` |
| E104 | P2-INT | `tests/conformance/eval/rows/integration/E104.row.ts` |
| E105 | P2-LNX-BACKEND | `tests/conformance/eval/rows/linux/E105.row.ts` |
| E106 | P2-LNX-BACKEND | `tests/conformance/eval/rows/linux/E106.row.ts` |
| E107 | P2-LNX-BACKEND | `tests/conformance/eval/rows/linux/E107.row.ts` |
| E108 | P2-LNX-BACKEND | `tests/conformance/eval/rows/linux/E108.row.ts` |
| E109 | P2-LNX-BACKEND | `tests/conformance/eval/rows/linux/E109.row.ts` |
| E110 | P2-LNX-BACKEND | `tests/conformance/eval/rows/linux/E110.row.ts` |
| E111 | P2-LNX-BACKEND | `tests/conformance/eval/rows/linux/E111.row.ts` |
| E112 | P2-LNX-BACKEND | `tests/conformance/eval/rows/linux/E112.row.ts` |
| E113 | P2-LNX-BACKEND | `tests/conformance/eval/rows/linux/E113.row.ts` |
| E114 | P2-GATE | `tests/conformance/eval/rows/gate/E114.row.ts` |
| E115 | P2-LNX-BACKEND | `tests/conformance/eval/rows/linux/E115.row.ts` |
| E116 | P2-LNX-BACKEND | `tests/conformance/eval/rows/linux/E116.row.ts` |
| E117 | P2-STATS | `tests/conformance/eval/rows/stats/E117.row.ts` |
| E118 | P2-CERT | `tests/conformance/eval/rows/cert/E118.row.ts` |
| E119 | P2-GATE | `tests/conformance/eval/rows/gate/E119.row.ts` |

### 14.3 Gate legs → building task (29 rows of spec 15.2)

| Gate | Legs | Task |
|------|------|------|
| QG-1 | `fixtures-windows`, `fixtures-linux`, `pipeline-self-tests` | P2-TABLE |
| QG-1 | `ci-wiring` | P2-CI |
| QG-2 | `seeded-offline`, `seeded-local-real-claude`, `seeded-local-real-opencode`, `seeded-free-route`, `seeded-paid-<h>`, `comparator-self-test` | P2-ACC-CMP |
| QG-3 | `control-offline`, `control-local-real-claude`, `control-local-real-opencode`, `control-free-route`, `control-paid-<h>` | P2-ACC-CMP |
| QG-4 | `table-rehearsal`, `certificate-self-test`, `real-table`, `declared-cells`, `eval-profile-windows` | P2-ACC-CERT |
| QG-4 | `eval-profile-wsl2`, `eval-profile-linux` | P2-LNX-ACC |
| QG-5 | `tier1-inspector` | P2-ACC-T1 |
| QG-5 | `tier2-smoke`, `change-control`, `optimizer-proposal`, `native-runner-parity` | P2-ACC-LANES |
| QG-5 | `security-pr-lane`, `security-nightly-lane`, `security-release-dry-run` | P2-ACC-SEC |

P2-INT assembles the legs into `tests/acceptance/gates/qg-{2,3,4,5}.ts` and the registry; P2-GATE aggregates them.
