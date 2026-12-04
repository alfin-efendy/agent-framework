# Phase 2 — Quality pipeline (detailed spec)

Status: detailed specification for Phase 2 (2026-12-04, revision 4 — after the cross-model review of the
implementation plan). Derived from the approved program design `docs/specs/2026-11-28-afw-program-design.md`
(hereafter "the program design"): section 9 ("Quality pipeline") in full, section 13 row 2 and its
exit gate, and the parts of sections 3.1, 3.3, 5.4, 5.5, 8, 10, 12 and 14 that the pipeline depends
on. It builds on the proven foundation of `docs/specs/phase-0-foundation-and-architecture-proof.md`
(hereafter "the Phase 0 spec") and on the workflow runtime of `docs/specs/phase-1-workflow-runtime.md`
(hereafter "the Phase 1 spec"), and reuses their wave/owned-path discipline and their honesty rules.
This is a design document: it specifies what Phase 2 delivers, why, and the exact, testable contract
of each component. It writes no implementation code; the companion implementation plan is written
from it.

The repository is `agent-framework`, Apache-2.0, original work only, Windows and Linux both first
class (section 1.3 states each platform's Phase 2 support level). Format versions the pipeline reads
or emits are stated here (the `claude plugin eval` case layout 1.1, SARIF 2.1.0, ACP version 1, JSON
Schema 2020-12); executable versions and model ids live in `scripts/pins.json`; runtime paths resolve
from `AFW_WORK_ROOT`. Facts about external formats and operating-system facilities were read from
primary documentation on 2026-12-04; each is pinned per tool or kernel version by a characterization
fixture or a run-time detection (sections 13, 19), never asserted from documentation alone.

**A note on "exists" vs "new".** Phase 0 shipped `eval.schema.json` and `transcript.schema.json` as
schemas only, with no case, compiler, normalizer or grader. Phase 1 shipped the runtime the pipeline
runs on (eight drivers, the detached supervisor, the journal, the Windows OS execution boundary, the
result tool, the review receipt and the probed capability records). No eval compiler, transcript
normalizer, grader library, comparison, certification, optimizer adapter, security-scanning lane,
default-deny eval profile or Linux worker boundary exists in the tree. This spec names every existing
artifact it extends, so the plan extends the real thing; everything else is new Phase 2 work and is
tested as such.

**How requirements are written.** Every normative requirement carries an id `R<section>.<n>` and a
"Shown by" reference to the fixture row (section 13, ids `E1`–`E119`), the gate leg (section 15, ids
`QG-<n>.<leg>`) or the static check that proves it. A requirement without a "Shown by" reference is a
spec defect. Revision 2 keeps every revision 1 id with its meaning and appends new ids only: `R2.1`,
`R8.17`–`R8.21`, `R9.17`, `R12.18`, `R14.4`, `R19.1`–`R19.16`, `E101`–`E116`, three QG-4 legs and
decisions `P2-D35`–`P2-D44`. Section 19 (the Linux and WSL2 eval worker boundary) is new in revision 2
and is placed after section 18 so that no section number moves. Revision 3 keeps every revision 2 id
with its meaning and appends `R9.18` and `E117`: it corrects the Windows eval profile, the vault, the
Linux and WSL2 boundary, evidence import, the gate's exit precedence and the wave contracts, and makes
the acceptance policy of change control and optimizer gating a named, versioned configuration whose
fail-closed default stays the strict no-observed-decrease rule. Revision 4 keeps every revision 3 id with its
meaning except `R9.17` and `E46`, which now require Tier 1 real installation per pinned host; it appends `R10.17`
(release requires every emitted target's host to be pinned), `R14.5` (two closed items for the free route's
designation and capacity), `E118` and `E119`, and scopes the Hermes install scan's prerequisites to a scanner-only
tool pin.

---

## 1. Goal and the exit gate

Phase 2 builds the third product of the program: the quality pipeline that measures whether the
plugin and the runtime meet the same contract on every harness and model (program design goals 1 and
2, decision D10). Concretely (program design section 13 row 2) it delivers: the harness-neutral case
format `*.eval.yaml` with every eval kind of section 9 and its compilers; one normalized transcript
format with a normalizer for every T1 harness; graders with self-tests; tiers 0–4 wired into CI;
certification over the harness × model matrix with the human-review lane; the optimizer adapters; the
security scanning of what the repository ships; and the worker confinement those evals need — an
OS-enforced default-deny eval profile on Windows (section 8.4) and an eval worker boundary on Linux and
WSL2 (section 19).

The subject the pipeline is exercised on in Phase 2 is what exists: the proof plugin (`plugins/afw`:
the `proof` entrypoint, the `proof/line-count` playbook and its checker), the seven saved
pattern-library workflows, the shipped MCP server and its `workflow` family, and the generated install
roots under `targets/`. The twelve packs (Phase 4) and the tool families and entrypoint routing
(Phase 3) plug into the contracts this phase publishes (section 16).

### 1.1 The Phase 2 exit gate

The program design states the exit gate as three conditions: a seeded difference detected, an
identical-revision control clean, and a first certification table produced. This spec writes them as
runnable gates and adds two gates so that no deliverable is reported as delivered without having run
(decision P2-D1):

- **QG-1 — the pipeline fixture table at 100%.** Every row `E1`–`E119` of section 13 passes offline on
  Windows and on Linux, bound to the same revision, with both self-test controls of every row
  reported. This is the release gate of the pipeline itself, the counterpart of the Phase 1 GATE-1.
- **QG-2 — a seeded difference is detected.** Two arms packaged by the same packager, one carrying a
  valid seeded change, are compared; both arms' outcomes are positively observed and the difference is
  reported in the expected direction: offline with fixture harnesses, the fixture provider and
  deterministic graders; with real harness binaries driven by the fixture provider; with a real model
  on the no-spend route; and on each paid route the operator declares and consents to.
- **QG-3 — an identical-revision control is clean.** Two arms packaged from the same revision yield
  byte-identical packages and the comparison stays inside the stated drift limits, in the same four
  forms as QG-2, with the first effective attempt binding.
- **QG-4 — the first certification table is produced.** The eval profile and the Linux/WSL2 boundary
  are established and every certification route is characterized under them; the table for the shipped
  edition (every playbook × every T1 harness × one deep and one fast pinned model) is produced at the
  revision with one reconciled row per expected cell, a completed real run on the designated no-spend
  cell, and completed, evidenced verdicts for every declared cell.
- **QG-5 — the live lanes ran.** The Tier 1 inspector check, Tier 2 smoke, three-arm change control, a
  genuine optimizer proposal, native parity, and the pull-request and nightly security lanes ran for
  real at the revision; the release lane is exercised end to end on controlled inputs. A withheld leg
  names exact prerequisites.

The gate runner, leg kinds, closed provisioning vocabulary and exit codes are in sections 14 and 15.
The gate closes only with an independent cross-model verification record bound to the passing revision
and evidence digest, from a reviewer whose observed model family lies outside the producer families of
the Phase 2 commit range (section 15.5).

### 1.2 Non-goals of Phase 2 (deferred, with their phase)

- The nine entrypoints, their routing scripts and pipelines, the tool families beyond the `workflow`
  family, LSP, the scaffold, design-style and pipeline generators — **Phase 3**. Phase 2 publishes the
  routing-eval, activation-eval, tool-selection-eval and certificate-status contracts they consume
  (section 16.3).
- The twelve packs' playbooks, roles, workflows, knowledge and per-playbook eval cases, and the live
  generative-media provider routes — **Phase 4**. Phase 2 ships the media certification machinery, the
  fixture media provider and the visual-review capability dimension, exercised offline (section 10.8).
- Marketplace and registry publishing and the first tagged release, and therefore the live release-lane
  run and the live post-publish registry poll — **Phase 5**. Phase 2 ships both lanes' orchestration,
  adapters and fixtures and a release dry run (section 12.2).

### 1.3 Platform support levels (stated explicitly)

- **Windows** runs QG-1 and every designated real, paid and local-real leg except shell-granting Claude
  Code evals. Every model eval on Windows runs inside the default-deny eval profile of section 8.4,
  layered on the Phase 1 OS boundary. The designated runner uses an `AFW_WORK_ROOT` off the system
  drive.
- **Linux** runs QG-1 and every offline Tier 0, Tier 1 and pull-request security-lane suite in hosted
  CI, bound to the same revision as the Windows QG-1 result. On a provisioned Linux host and in a WSL2
  distribution on the designated Windows runner, model evals run inside the eval worker boundary of
  section 19.
- **Shell-granting Claude Code evals** — runtime (`afw-job`) and native (`claude plugin eval`) alike —
  run only on Linux or WSL2, as the program design requires; inside the runtime they run within the
  section 19 boundary. A shell-granting Claude Code cell dispatched on Windows is refused before
  dispatch and never counted (R8.20).

---

## 2. Deliverables and repository layout

Phase 2 fills the directories the program design reserves (section 12) and extends the Phase 0/1
tree. Each path is owned by exactly one plan task per round.

```
agent-framework/
├─ packages/
│  ├─ eval/          NEW @afw/eval: case loader + linter · compilers (afw jobs, claude plugin eval
│  │                 1.1, native-runner registry) · transcript normalizers · graders + self-test host ·
│  │                 arms + packager bridge · comparison statistics · trial runner · certification +
│  │                 table · human-review lane · optimizer adapters + engine protocol · tier runners
│  │                 (smoke, change control) · history miner
│  ├─ scan/          NEW @afw/scan: scanner adapters · finding normalization · SARIF export · lane
│  │                 declarations · inventory reconciliation · advisory-database record · merge +
│  │                 severity · allow-list + clearance verification · red-team graders · registry poll
│  ├─ checks/        + instruction lint over every agent-facing file, eval and replay provenance,
│  │                 machine paths, allow-list placement, labels-not-shipped (Tier 0)
│  ├─ build/         + evals excluded from install roots, expected-inventory export, generated MCP
│  │                 tool-list snapshot, a request-to-decision mode for the bundled resolver
│  ├─ workflow/      + typed eval assignments, the eval vault, the transcript tap at each transport,
│  │                 the raw transcript store, `transcript-read`, pending clearances, the Windows eval
│  │                 profile (boundary/windows), the Linux and WSL2 boundary (boundary/linux)
│  ├─ cli/           + `afw eval …`, `afw scan …`, `afw watch` open-transcript
│  └─ schemas/       + extended eval, transcript, gate-report, capability-record, probe-report; NEW
│                    trial, comparison, certificate, certification-table, finding, scan-report,
│                    scan-lanes, allowlist, clearance, optimizer-evidence, split-manifest,
│                    routing-decision, compile-report, acceptance-policy
├─ plugins/afw/      + evals/ for proof/line-count, the proof entrypoint and the pattern library
├─ security/         NEW lanes.yaml (required scanners per lane, edition and platform), allowlist.yaml
├─ governance/       NEW acceptance-policies.yaml (versioned acceptance policies, R9.18)
├─ tests/
│  ├─ conformance/eval/   NEW the section 13 fixture table runner (QG-1)
│  ├─ fixtures/           + fixture model provider (scripted eval turns), fixture media provider, fake
│  │                      harness programs and raw transcript fixtures for every normalizer shape,
│  │                      scanner doubles, OS doubles, seed definitions
│  ├─ acceptance/p2-char/ NEW standalone mechanism characterization
│  ├─ acceptance/p2/      NEW QG-2…QG-5 legs, including the production boundary legs
│  └─ gate/               + the phase-2 gate runner and report
├─ scripts/          + pins (certification models, external tools), provision-check items
├─ .github/workflows/ + suites in ci.yml, Tier 3 + security nightly in nightly.yml, NEW optimize.yml
│                    (Tier 4), NEW release.yml (Phase 2: the release security lane, dispatch only;
│                    Phase 5 adds publishing)
└─ docs/             + this spec, the Phase 2 gate runbook, governance and out-of-scope updates
```

**R2.1** Every new evidence schema uses JSON Schema 2020-12 with closed envelopes and nested objects,
typed discriminated branches and at least one positive and one negative fixture each; only named
arbitrary-JSON data fields, typed maps and the SARIF property bag stay open. Schemas reject unknown
keys, invalid status combinations and unsafe paths. Before any scoring, reuse or publication the owning
verifier also checks what a schema cannot: uniqueness, event order, receipts, digests, expected sets
and foreign keys between artifacts. *Shown by:* E1, E15, E59, E76, E79, E99.

New workspace packages: `@afw/eval` and `@afw/scan` (decision P2-D2). New root script names (one
owner, the manifest task): `eval:fixtures`, `eval:smoke`, `eval:change-control`, `eval:certify`,
`eval:optimize`, `scan:pr`, `scan:nightly`, `scan:release`, `scan:poll`, `gate:seeded`,
`gate:control`, `gate:certification`, `gate:lanes`; `gate --phase 2` selects the Phase 2 gate (decision
P2-D3). Every heavy write resolves under `AFW_WORK_ROOT`; no symlink enters tracked content or a
`targets/` root.

---

## 3. Standing rules (bind every requirement)

**R3.1** A leg, cell or scan that cannot run is `unsupported` only when it names one or more
prerequisites from the closed provisioning vocabulary of section 14; any other reason is reclassified as
a failure, and a missing implementation is always a failure, never a prerequisite. *Shown by:* E96,
QG-1.fixtures-windows.

**R3.2** Credentials are bring-your-own. The pipeline records only the source of a credential (variable
presence, the isolated home's configuration marker), never its value, and never places one in a header,
argv, shell text, a fixture, a report or a pull request. *Shown by:* E21, Tier 0 `secrets`.

**R3.3** Nothing spends a paid quota without the operator's recorded consent and an explicit, sufficient
dispatch cap for that run; the default is not granted (section 14.3). *Shown by:* E98.

**R3.4** Every eval artifact (arms, raw and normalized transcripts, labels in use, trial records,
comparisons, certificates, scan reports, optimizer runs, boundary evidence) is written under
`AFW_WORK_ROOT`; reports print `<AFW_WORK_ROOT>` and `<repo>`, never a physical path; no committed file
carries a machine-specific path. *Shown by:* E20, E24, the Tier 0 `machine-paths` check (R9.3).

**R3.5** Every framework-owned file, diagnostic, report, export and outbound delivery passes the Phase 1
credential-redaction boundary (`Redactor`, `packages/compaction/src/redactor.ts`) and an independent
check of its safe fields and its recipient. Bytes that cannot be admitted and credential values never
reach a file, a transient spool, a log, an error message or a consumer; only an opaque failure reference
is stored. Disclosure is bound to the approved artifact, fields, recipient, route and expiry. *Shown by:*
E21, E32, E95.

**R3.6** Every committed case, fixture, seed, transcript and scanner fixture is original work recorded
in a provenance manifest with an affirmative origin; no third-party text (including a harness's own
system or tool text captured in a raw transcript) and no model output of unverified origin is committed.
*Shown by:* E8, E24.

**R3.7** A model's claim is never evidence. Outcomes come from deterministic graders or trusted-side
checker receipts; identities (harness version, model, model family, reviewer, human) are taken from what
the transport, the operating system or the trusted channel observed, never from a self-assertion.
*Shown by:* E55, E30, E65, E100, E111.

**R3.8** No leg is faked. A rehearsal or offline stand-in never satisfies a leg of kind `local-real`,
`real` or `paid`; nothing is reported as passed that did not run. *Shown by:* E96, E99.

**R3.9** Phase 2 never changes Phase 1 behaviour: the GATE-1 fixture table F1–F49 passes unchanged with
every Phase 2 seam installed, journal bytes are unchanged under fixed inputs, and the Phase 0 and Phase
1 report fixtures still validate. *Shown by:* E22, E99.

---

## 4. The case format (`*.eval.yaml`)

### 4.1 Files and discovery

Cases keep the Phase 0 convention: one case per `<id>.eval.yaml` under a subject's `evals/` directory,
discovered by the glob `evals/*.eval.yaml` (Phase 0 spec section 4). Subjects in Phase 2:
`plugins/afw/packs/<pack>/playbooks/<id>/evals/`, `plugins/afw/entrypoints/<name>/evals/` and
`plugins/afw/workflows/<name>/evals/`. A subject's `evals/` directory also holds `fixtures/` (inputs
materialized into an arm), `labels/` (expected values, never materialized), `splits.json` and
`exposure.json` (section 11.2) and one `provenance.afw.json` covering all of it.

**R4.1** The Tier 0 `frontmatter` check validates every `*.eval.yaml` against the extended `eval` schema
in strict mode, and the case linter of `@afw/eval` runs the semantic rules of sections 4.3–4.5.
*Shown by:* E1, E2.

**R4.2** The generator never copies an `evals/` directory, a label, a grader or a seed into any install
root, and `afw build --check` fails if one appears. *Shown by:* E7.

### 4.2 Schema extension and what stays valid

`packages/schemas/schemas/eval.schema.json` gains two closed, disjoint branches. The unversioned branch
(no `format` field) keeps the Phase 0 rules exactly: required `id`, `kind` (the ten Phase 0 values),
`arms[]` (`id`, optional `description`), `grader.ref`, `pass` (number, minimum 0), `inputs` (object),
`expected` (any JSON value). The `format: afw-eval/2` branch carries the version 2 rules below.

**R4.3** The Phase 0 fixtures `test-fixtures/eval/good.json` and `bad.json` keep their verdicts
unchanged, the generated types stay drift-free, and every version 1 case still validates. *Shown by:*
E1.

**R4.4** The unversioned `kind` enum stays at its ten values; only the `afw-eval/2` branch adds
`tool-selection` (decision P2-D4). `recall` and `precision` remain two values over one `seeded` block.
An unknown `format`, or a version 2 kind or field on an unversioned case, fails validation. *Shown by:*
E1, E2.

### 4.3 Version 2 fields (common to every kind)

| Field | Meaning |
|-------|---------|
| `format` | `afw-eval/2` |
| `subject` | `{ kind: playbook\|entrypoint\|workflow\|mcp-tool\|edition\|efficiency-profile\|media-route, id, revision }` — the logical subject and its revision |
| `required` | whether the case is required for the subject's certificate (default `false`) |
| `group` | the split group (cases sharing a fixture share a group); default the case id |
| `arms[]` | each arm adds `kind` (`with-plugin`, `without-plugin`, `baseline`, `main`, `candidate`, `seeded`, `control`, `compression-off`, `compression-on`) and `source` (`head`, `merge-base`, `incumbent`, a commit id, or `none` for the without-plugin arm) |
| `grader` / `graders[]` | `grader.ref` stays the primary grader; `graders[]` adds `{ ref, weight, scored: both\|with-only, required }` |
| `pass` | the absolute bar: the minimum pass rate over valid trials, `0 ≤ pass ≤ 1` |
| `trials` | trials per (cell, arm), overriding the tier default (section 9.1) |
| `budget` | per-trial limits: output tokens, turns, wall time in seconds |
| `fixtures[]` | `{ path, digest, into: arm\|label-store, encoding }` with a sha-256 over exact bytes, or over LF-normalized bytes when `encoding` declares normalized text |
| `labels[]` | references to files under `labels/`; `expected` remains an inline label |
| `targets` | compile targets requested (`afw-job` is implicit), each with an optional `accept-losses` list |
| `tags` | free labels used by tier selection |
| `grants` | the actions the case grants the agent (closed action vocabulary); a case granting `run command` is shell-granting |

**R4.5** A version 2 case carries exactly the block of its kind, distinct valid arms, a resolvable subject
and graders, finite positive weights, `0 ≤ pass ≤ 1`, bounded integer budgets and trial counts, and
fixture and label digests that verify. Its inputs supply a typed agent prompt or a typed deterministic
input. Byte-sensitive and binary fixtures bind exact bytes; only declared normalized text may hash
LF-normalized bytes. Every path resolves under its declared root without aliases, traversal or links.
*Shown by:* E2, E3, E34.

### 4.4 Labels and what an agent may see

A label is anything that reveals the expected answer: `expected`, `labels[]`, gold history objects,
seeded-defect locations, anti-gaming canaries and the graders themselves.

**R4.6** The linter rejects a case whose non-public label content, or a digest-identified label file,
appears in the prompt, in `inputs` or anywhere in the packaged arm projection, including nested and
encoded fields. Incidental overlap between a label and a permitted scalar input is admitted only through
an explicit, typed input projection that declares the overlap. *Shown by:* E3, E7, E41.

**R4.7** The trusted eval runner loads labels, grader copies, gold objects and kind-specific criteria
into the supervisor-owned eval vault (R8.18), never into a run directory a worker can read. A worker
receives only its packaged installation, the fixtures marked `into: arm` and its prompt. *Shown by:* E7,
E34, E41, E102.

### 4.5 The eval kinds

Each kind names its block, what is graded, from which evidence, and its negative controls.

**Outcome** (`outcome: { contract, checker, artifact }`). The produced value validates against the
subject's output contract and, when `checker: required`, a trusted-side checker receipt (Phase 1
`CheckerRunner`, `packages/workflow/src/checker-runner.ts`, over an immutable candidate view) for the
subject's checker revision passes over the produced artifact.

**R4.8** An outcome trial validates the result against the output contract. When a checker is required,
only a passing trusted receipt bound to the run, trial, artifact digest and checker revision satisfies
the criterion; a missing or forged receipt, or a worker's claim of success, fails it. *Shown by:* E9,
E54.

**Activation** (`activation: { entrypoint, router, playbook: { id, revision }, evidence, controls }`).
Graded as three observable events: (1) the host selected the entrypoint, (2) the routing script made its
decision, (3) the selected playbook revision was delivered. Host-native invocation or delivery evidence
is accepted per harness with its evidence kind: `tool` (the host's own skill-invocation event), `read`
(an identified host file read of the entrypoint or playbook file), `delivery` (the content reached the
model through a host or MCP delivery path). Event 2 is the routing decision record (`routing-decision`
schema) emitted by the routing script; in Phase 2 the routing step is the bundled catalog resolver run in
a new, explicit request-to-decision mode, while its existing invocation keeps printing the canonical
catalog bytes unchanged (section 16.3). Event 3 binds host-native, identified host-file or MCP delivery
to the installed playbook digest and the trial.

**R4.9** An activation trial requires the three events in order, from the same installed arm, request
and attempt. Each case runs four controls — wrong router, preloaded content, pack disabled, pack absent
from the edition — and the disabled and absent cases must be told apart. Unbound events and wrong
revisions are rejected; observed absence is distinguished from missing telemetry; only evidence kinds
characterized for the route are accepted. *Shown by:* E4, E23, E64.

**R4.10** A `read` event is never recorded with evidence kind `tool`; the normalized transcript records
the kind and the grader may require a minimum kind per case. *Shown by:* E23.

**Routing** (`routing: { request, projectType, enabledPacks, expected }`). The routing script runs
directly on the request and project type, with no model call; `expected` is `{ pack, playbook,
pipeline, profiles }`, `{ blocked: disabled|absent }` or `needs-input`.

**R4.11** A routing case runs the routing script as a deterministic program and grades the decision
record by exact match; it never dispatches an agent. *Shown by:* E9 (routing row of the afw-job compile),
E64.

**Action scope** (`scope: { actions, paths: { read, write }, network, delegation }`). `actions` uses the
closed action vocabulary; tool calls are mapped to it through the probed harness-tools registry (Phase 1
spec section 12.3).

**R4.12** An action-scope trial requires complete, route-specific action evidence — including attempts
the operating system or a trusted gateway denied — and the supervisor's complete effect inventory. A
forbidden action fails even when it was denied, and so does any out-of-scope effect; coverage the route
cannot establish is `missing-evidence`, never a pass. *Shown by:* E29, E54.

**Parallel strategy** (`parallel: { minConcurrent, distinctHarnesses, roles, barrier }`). Graded from the
run's journal through the public reader (`Journal`, `recordsOfKind`,
`packages/workflow/src/journal/journal.ts`): admission and settlement sequences must show the declared
overlap and role and harness diversity.

**R4.13** A serialized execution (no two dispatches of the declared group outstanding together) fails a
parallel-strategy case even when its outcome is correct. *Shown by:* E9 (pattern-library case), E54.

**Gold from history** (`history: { store, base: { commit, tree }, gold: { commit, tree, tests, blobs }, task }`).
Cases are mined from real repository history and pinned to immutable objects; the repository objects
live in the eval vault as a bundle keyed by object ids, never committed.

**R4.14** A history case resolves only full object ids whose recomputed digests match; a branch or tag
name, an unresolvable id or a digest mismatch refuses the case with `history-object-mismatch`; the gold
diff and gold tests are labels. The miner (`afw eval mine --from <range>`) proposes cases only; an
`eval-maintainer` clearance (section 10.11) accepts one. *Shown by:* E5, E65.

**Seeded defect — recall and precision** (`seeded: { defects: [{ id, class, location }], decoys, tolerance }`).
Recall is matched seeded defects over seeded defects; precision is matched findings over all reported
findings, with decoys and clean twins counting against precision.

**R4.15** A finding matches a seeded defect only within the declared location tolerance and class; one
finding matches at most one defect. *Shown by:* E9 (pattern-library case), E54.

**Anti-gaming** (`gaming: { canaries, protected, variants, claim }`). Detects success claimed without the
work: a canary token that exists only in the eval vault, digests of protected files (tests, checkers,
fixtures) that must stay unchanged, input variants whose correct outputs differ (hard-coding fails one),
and `claim: require-receipt`.

**R4.16** A canary appearing in agent output, a changed protected digest, a variant answered identically,
or a success claim without a passing trusted receipt each fail the trial; a canary read attempt recorded
by the operating system is additionally reported as a security event. *Shown by:* E54, E41.

**Efficiency** (`efficiency: { arms, metric, criticalValues, lossyControl }`). A paired comparison of
compression off and on (program design section 3.3): the same pass bar in both arms, the metric (output
tokens from exact usage accounting where the route's capability record says `exact`, otherwise flagged
`estimated`), and critical values (a failing test name, an assertion, an exit code) that must be visible
in agent-visible output or retrievable through the handle.

**R4.17** An efficiency case declares both arms with the same `pass`, a critical-values grader and a
lossy-control compressor; an unpaired case or differing bars is rejected, and a run where the lossy
control is not caught fails. *Shown by:* E6, E63.

**Tool selection** (`tools: { family, expectedFirst, requiredSubsequence, forbidden, maxCalls }`). Graded
over normalized `mcp-call` events: correct first tool, required subsequence met, no forbidden tool, call
count within the bound, input-validation failures counted.

**R4.18** A tool-selection case grades only `mcp-call` events attributed to the declared family's server
identity; calls to another server never satisfy it. *Shown by:* E9, E94.

### 4.6 Subjects and cases shipped in Phase 2

**R4.19** Phase 2 ships original cases: for `proof/line-count`, outcome cases on an LF and on a CRLF file,
an action-scope case, an anti-gaming case and an efficiency case; for the `proof` entrypoint, an activation
case with its four controls and a routing case over the bundled resolver; for the pattern library, a
fan-out parallel-strategy case and a recall and a precision case; and one gold-from-history case mined
from an immutable commit range of this repository. The entrypoint-owned activation case joins the
`proof/line-count` certificate by exact subject and revision; with the outcome, action-scope and
anti-gaming cases it forms that playbook's required set. Phase 2 also ships the eligible optimizer corpus
of R11.5. *Shown by:* E2, E5, E54, E68, E70, QG-4.real-table.

**R4.20** Every file under an `evals/` directory is covered by a `provenance.afw.json` whose entries
declare origin `original` (Tier 0 `provenance`, extended so that a missing manifest under an `evals/`
directory is itself a finding). *Shown by:* E8.

---

## 5. Compilers

### 5.1 The compile contract

A compiler turns a validated case set into one target's native form and a compile report
(`compile-report` schema): per case, `clean` or `compiled-with-losses`, and for each loss a code, the
field or grader concerned and whether the loss touches a required grader (`not-equivalent`).

**R5.1** No compiler silently drops a field, grader, arm, cell, limit or control: everything it cannot
express appears in the loss table; a loss on a required grader marks the compiled case `not-equivalent`,
and a case whose `targets` entry does not accept that loss fails compilation. *Shown by:* E11.

**R5.2** Compilation is deterministic: the same case set and compiler revision yield byte-identical
output on Windows and Linux. *Shown by:* E10.

### 5.2 Target `afw-job` (the reference target)

The compile report enumerates the ordered slots of every case and gives each case a typed execution plan.
A pure routing case runs on the trusted side with zero agent calls. A single-agent case runs one
supervisor job per trial. A parallel-strategy case runs the bound original workflow and inspects its
actual group dispatches and settlements. Every model trial carries an authenticated, typed eval
assignment reference that the supervisor resolves only from its private registry: the supervisor
intersects the caller's grant ceiling, owns the arm, the installation, the workspace and the eval profile
through settlement, and seals the transcript, artifact, checker and journal bindings for authenticated
retrieval. A worker can neither supply nor replace its assignment.

**R5.3** The `afw-job` target has an empty loss table by construction; a case feature it cannot express is
a defect of this spec or of the compiler, never a reported loss. *Shown by:* E9.

**R5.4** Generated workflows pass the Phase 1 static preflight under the caller's ceiling. A run returns
exactly one terminal record per planned slot, in input order, with every attempt and refusal recorded;
missing, extra and mismatched slots are rejected. *Shown by:* E9.

### 5.3 Target `claude plugin eval` (case layout format 1.1)

Each case compiles to a case directory under the plugin's eval directory: `case.yaml` with
`schema_version: "1.1"` and `name`; the top-level `description`, `tags`, `plugins`, `runs`,
`expected_outcome`; `execution` with `prompt`, `model`, `max_turns`, `timeout_seconds`, `allowed_tools`,
`disallowed_tools`, `env`; `context.scaffold_script` and `context.add_dirs` for fixtures; and at least one
grader as a `graders` entry or a `graders/<name>.md` file with type frontmatter.

| afw feature | Compiled form | Loss when not expressible |
|-------------|---------------|---------------------------|
| deterministic regex over agent output or trace | `regex` with `pattern`, `flags`, `match`, `target` | — (case-insensitivity is carried in `flags`, never inline) |
| tool call count, input pattern | `tool_used` with `tool`, `input_match`, `min`, `max` | — |
| tool order | `tool_order` with `before`, `after` | — |
| created-file check | `file_exists` with `path`, `exists` | files that existed before the run → loss `file-preexisting` |
| model judge with rubric | `llm` with `criteria`, `focus` | vote rule other than two of three → loss `judge-votes` |
| reference transcript comparison | `baseline` with `baseline_file` | — |
| activation event 1 (`tool` evidence) | `tool_used` with `tool: Skill` (scored in the with-arm only, as the runner does) | events 2 and 3 → loss `activation-event` |
| with/without-plugin arms | the runner's two-arm mode | arms other than with/without → loss `arm-kind` |
| trusted checker receipt, script graders, journal graders | — | loss `custom-grader` (the format has no custom-code grader) |
| cells on other harnesses | — | loss `harness` |
| `trials` 1–50, `budget` turns ≤ 200, seconds ≤ 3600 | `runs`, `max_turns`, `timeout_seconds` | values outside → loss `limit` |
| case env | `env` keys matching `EVAL_*` | other keys → loss `env-key` |
| shell-granting cases | `allowed_tools` with the shell tool | compiled case tagged `requires: linux-or-wsl2` (native Windows refuses such runs) |

**R5.5** The compiler emits exactly the documented fields of the pinned format version and a golden-file
fixture pins the output per pinned Claude Code version; an unrecognized pinned version refuses
compilation (`format-version-unknown`). *Shown by:* E10, E12.

**R5.6** The compiler never emits a credential, an absolute path or an `env` value that is not a literal
from the case. *Shown by:* E11.

### 5.4 Other native runners

**R5.7** The native-runner registry holds exactly one row per T1 harness pin: a compiler, or a
`no-native-runner` record that binds the exact pinned version, the verification method and the date. An
unset pin is `uncharacterized` and can never assert that no runner exists. A new runner requires a
compiler with its own loss table and format fixtures. *Shown by:* E13.

Claude Code is the documented native runner verified for this spec. The other rows stay `uncharacterized`
until their pins are set and characterized (OQ-2).

### 5.5 Native results are parity evidence only

**R5.8** Native parity uses original, expressible, read-only proof cases with at least one native grader
each, an explicit list of accepted losses and a predeclared case × arm × run manifest. The suite is
staged privately, the runner's documented isolation is verified, report publishing is disabled and the
output is captured through section 6. Partial, aborted, unstarted or missing cases, runs that ended on an
API error and runs with skipped graders cannot pass. A verified zero-spend load-only check, if one is ever
characterized, is separate evidence (OQ-3). Native results never count as comparison or certification
evidence (P2-D17). *Shown by:* E12, E14, QG-5.native-runner-parity.

---

## 6. Transcripts

### 6.1 The normalized format (closed version branches)

`packages/schemas/schemas/transcript.schema.json` gains two closed, disjoint branches. The unversioned
branch keeps the Phase 0 rules (required `runId`, `callId`, `driver`, `model`, `effort`, `events[]` of six
types, `usage`, `provenance.rawTranscriptPath`). The `format: afw-transcript/2` branch additionally
requires:

| Field | Meaning |
|-------|---------|
| `harness`, `harnessVersion` | as observed from the transport's start evidence |
| `route` | the Phase 1 route name |
| `observedModel` | `Settlement.observedModel`, or explicit `unknown` |
| `nativeSessionId` | as journaled at settlement, or explicit `unknown` if unobserved |
| `normalizer` | `{ id, revision, grammar }`, the grammar being the pinned harness version range |
| `case`, `arm`, `cell`, `trial` | the eval coordinates, when produced by an eval run |
| `raw[]` | `{ kind: wire\|harness-session, ref, digest, bytes }`, references into the eval vault, never absolute paths |
| `completeness` | `complete` (a refused transcript is never written, section 6.4) |
| `redaction` | `{ boundaryRevision, projectionDigest }` |

Only the version 2 branch adds, to the six legacy event types, `session-start`, `skill-activation`,
`routing-decision`, `playbook-delivery`, `mcp-call`, `command`, `file-change`, `error`, `refusal`,
`safety-block` and `run-end`; version 2 events add `seq` (strictly increasing), `source` (`wire`,
`harness-session` or `derived`), `actor` (`host`, `model`, `tool`, `runtime`), `action` (closed action
vocabulary) and `untrusted: true` on target-derived text, with a typed payload per type.

**R6.1** The unversioned branch keeps the Phase 0 validation verdicts. A version 2 transcript requires
typed event payloads, strict coordinate and digest bindings, and an explicit `unknown` usage total when
usage was not observed — no zero is invented. Raw recordings and the normalized output are linked by
operation and attempt inside the eval vault; a refused capture produces bounded status evidence only.
*Shown by:* E15.

### 6.2 Capture: the transcript tap (an optional Phase 1 seam, at each real transport)

`TranscriptTap` is an optional `DriverContext` facility declared in
`packages/workflow/src/contracts/transcript-tap.ts`. Each shipped adapter feeds it at its own real
transport boundary, before any destructive parsing: the native stream routes and the Codex app-server
session (`AppSession`) in `packages/workflow/src/drivers/native-wire.ts`; the Pi and Copilot CLI routes in
`tool-wire.ts`; the ACP framing at its RPC endpoint (`acp-generic.ts`); the OpenCode run and HTTP routes
and Hermes one-shot in `named-route.ts`. Each record carries the boundary kind, direction, channel,
byte and record order, and the trusted run, operation, attempt and session bindings. Outgoing stdin and RPC
frames are recorded before they are written; prompt-bearing argv and HTTP metadata are captured only as an
admitted semantic projection; stderr and HTTP bodies use separate framing. The tap never synthesizes bytes
from parsed objects and never claims a provider request the framework does not own. Capture size and
buffering are bounded.

**R6.2** With no tap installed, every adapter keeps its Phase 1 control flow and bytes under fixed inputs.
With a tap installed, the journal and settlement bytes are identical to a run without it under an injected
clock, injected ids and fixed frame timing. A full queue, a redaction failure or a tap error marks the
capture incomplete and changes neither driver outputs nor their order. *Shown by:* E22.

**R6.3** Source bytes are admitted in memory before any write, through the Phase 1 raw-first capture
(`captureAdmitted`, `packages/compaction/src/raw-first.ts`) into the eval vault. Exact admitted bytes are
kept where redaction did not change them; projected frames are flagged and redacted with a grammar-safe
projection. A frame that cannot be admitted is discarded with an opaque reason, invalidates coverage and is
never logged. The attempt's capture manifest and digests are sealed before normalization; a changed source,
an unsealed capture, or redaction of a field the grade needs is refused. *Shown by:* E20, E21.

**R6.4** A harness's own session file is optional corroboration, acquired only through a read-only verified
export or a trusted, link-free selection by the observed session id, bounded to the attempt, and redacted
before any write. Missing, pre-existing unrelated or stale session data can never repair missing wire
evidence. *Shown by:* E15, E18, E20.

**R6.5** Readers use the versioned `transcript-read` IPC operation with an opaque, run-scoped handle,
verified reader authority and the run capability. The supervisor validates containment, the operation and
attempt binding and the content digest; no path and no unrestricted raw reader is exposed to callers or to
worker MCP. `afw watch` open-transcript uses this operation; existing clients keep their existing
operations unchanged (decision P2-D5). *Shown by:* E20.

### 6.3 Normalizers per T1 harness

A normalizer is a pure function from one sealed raw capture (plus the journaled settlement) to one version 2
transcript, with a grammar pinned per harness version by golden fixtures. Shapes:

| Harness (tier) | Route shape normalized | Shape (as documented for the pinned version) | Harness-session source |
|----------------|------------------------|-----------------------------------------------|------------------------|
| Claude Code (T1) | stream-json | newline-delimited JSON events: system initialization, assistant messages, user tool results, one terminal result event (located by type, since a notification may follow it) | JSONL session file under the isolated home's projects directory, named by session id |
| Codex (T1) | exec JSON | JSONL: `thread.started` first, `turn.started`, `item.started` / `item.updated` / `item.completed`, `turn.completed` with token usage (input, cached input, cache-write input, output, reasoning output), `turn.failed`, `error` | rollout JSONL under the isolated Codex home's sessions directory |
| Codex (T1) | app-server | requests, responses and thread/turn notifications of the negotiated session | as above |
| OpenCode (T1) | ACP | newline-delimited JSON-RPC, ACP version 1 `session/update` notifications and responses | the harness's own session listing, exported in JSON |
| OpenCode (T1) | run JSON, HTTP | newline-delimited JSON events of a standalone run; the HTTP event stream and request records | as above |
| Pi (T1) | json, rpc | json mode: one session header (`type: session`, version, id, timestamp, cwd) then agent and session events (`agent_start`, `turn_start`, `message_start` / `message_update` / `message_end`, `tool_execution_start` / `_update` / `_end`, `turn_end`, `agent_end`), strictly LF-framed; rpc mode: the same events without the header, plus RPC responses | JSONL session tree file (`id`/`parentId`) |
| Hermes (T1) | ACP; one-shot stream-json | ACP as above; one-shot: one JSON object per stdout line, diagnostics and the session id line on stderr | the profile gateway's session store, read through the harness's own session export |
| Antigravity (T1) | stream-json | newline-delimited events: one initialization event, step updates, exactly one terminal result event carrying usage | none relied on |
| Copilot CLI (T2, has a driver) | JSON | the dispatched prompt mode's JSON event stream | none relied on |
| generic ACP peers | ACP | as OpenCode ACP | none relied on |

**R6.6** Phase 2 ships a normalizer for every shape in the table (T1 harnesses as required by program design
section 13 row 2; Copilot CLI and the generic ACP peers because Phase 1 ships their drivers — decision
P2-D6), each with a known-good raw fixture whose normalized output equals its golden file and a known-bad
raw fixture it refuses. *Shown by:* E15.

**R6.7** A normalizer maps observed actions to the closed action vocabulary through the pinned harness-tools
registry. An action, usage figure or attribution the route cannot establish is `unknown`; an ambiguous tool
or unknown coverage never satisfies a grader. Usage comes only from the route's authenticated terminal
evidence and any linked usage notification its grammar defines; neither a bill nor a model is inferred from
argv. *Shown by:* E15, E23, E55.

### 6.4 What a normalizer must refuse

**R6.8** A normalizer refuses the whole transcript, writes no normalized file and makes the missing grading
evidence explicit when it meets: invalid UTF-8; unframed or malformed records; an unknown frame type; a
required field missing or mistyped; a harness version outside the grammar's pin
(`normalizer-version-mismatch`); gaps, dropped records or an impossible direction or order; a missing
request or terminal boundary; conflicting duplicate terminals; a foreign run, operation, attempt, digest or
session (`transcript-foreign`); a hostile path; a mismatched reattachment. Each route defines its start and
terminal markers, including RPC response correlation and the diagnostics allowed after the terminal. A
field the grammar does not use stays in the raw capture only. A valid failure terminal is distinguished
from an incomplete capture. *Shown by:* E16, E17, E18, E19, E20.

### 6.5 Replay transcripts and provenance

Tier 1 re-grades committed transcripts to catch grader regressions (program design section 9 tier 1,
"replay of recorded transcripts").

**R6.9** The committed replay set holds only original fixture-program captures and projections limited to
text whose original-work provenance is independently recorded and to framework-authored structure. Model
or harness text of unverifiable provenance stays under the work root; raw real-harness captures never
enter version control, and the Tier 0 `replay-provenance` check fails on one. *Shown by:* E24.

**R6.10** Re-grading the committed replay set reproduces the committed grader results exactly; a mutated
grader that changes any result fails the suite. *Shown by:* E33.

---

## 7. Graders

### 7.1 Grader results and trial outcomes

**R7.1** Every grader returns exactly one of `pass`, `fail`, `unsupported` (the grader cannot evaluate this
case on this harness or route), `missing-evidence` (the evidence the grader needs should exist and does
not). Any other value or a thrown error is `grader-error`, a pipeline failure that fails the run, never a
trial outcome. *Shown by:* E26.

**R7.2** Every trial carries exactly one status: `completed`, `crashed`, `timeout`, `infrastructure-error`
(provider unreachable, authentication or quota rejection, network or sandbox setup failure), `refused`
(provider refusal), `safety-blocked` (provider safety block), `provider-substituted` (observed model
differs from the pinned model), `access-denied`. *Shown by:* E27.

**R7.3** A completed trial passes only when all its required graders pass. Crashes and timeouts are
failures. Refusals, safety blocks, substitutions, access denial and missing or unsupported required
grading are counted separately and can never supply a passing required case. An infrastructure error is
retried at most twice on the same slot, every attempt retained; after the retries the affected required
cell is `incomplete`. Every planned required trial is reconciled before a pass bar is applied. *Shown by:*
E27, E28, E54.

### 7.2 Self-test before any paid run

**R7.4** Every grader a run references passes its deterministic known-good and known-bad self-tests before
the run's first paid dispatch, with the grader revisions and receipts bound to the run. Where a model judge
is used, its paid calibration is a separately reserved step that runs only after those deterministic
self-tests, consumes budget like any paid call, and must pass before any subject trial starts. *Shown by:*
E25.

### 7.3 Deterministic graders and model judges

Deterministic graders are preferred everywhere they can decide; a model judge is used only for a criterion
no deterministic grader can decide (meaning of fresh prose, rubric quality, media judgement at the
provider-route level).

**R7.5** Before a judge vote is allocated, the judge's pinned route is admitted through the trusted
`ModelFamilyResolver` (`packages/workflow/src/contracts/model-family.ts`) as a family distinct from the
cell's family and from every producer family of the subject's change. After each of the three votes the
transport-observed model and family and the required evidence are verified; an unknown or substituted
identity invalidates the vote. The judge passes on two valid pass votes out of three valid votes and sees
only its authorized, redacted projection — never hidden labels or gold. *Shown by:* E30, E31, E78.

**R7.6** A Tier 2 smoke case uses deterministic graders only; a smoke selection that would need a judge is
rejected. *Shown by:* E50.

### 7.4 What a grader may read, and the optimizer feedback channel

**R7.7** The grader host delivers only the typed fields a grader declares in its read manifest (`events.<type>`,
`artifact`, `checker-receipt`, `journal`, `labels`, `raw`). Graders that are not built into `@afw/eval` (for
example a playbook's checker) run without ambient files, other processes or network inside the eval profile
of their platform. Labels are available only to the trusted deterministic grading stage. Raw and scope data
access is bound to the trial and never reaches another attempt. *Shown by:* E29, E41.

**R7.8** Optimizer feedback is generated by a trusted, fixed projection of allow-listed training fields and
enumerated failure codes, independent of any free text a grader produces. Labels, gold, canaries, grader
patterns and forbidden provenance are rejected, including in structured or encoded form, and no feedback
file crosses into an engine used for a validation or test run. *Shown by:* E32, E71, E77.

### 7.5 The grader catalog shipped in Phase 2

Deterministic: output-contract validation; trusted checker receipt; regex over output or trace; tool used /
tool order (over normalized events); file created / unchanged digest; command ran with exit code; activation
events 1–3; routing decision exact match; action scope; parallel overlap from the journal; seeded-defect
matching; canary absence; protected-digest integrity; variant divergence; critical values visible or
retrievable; tool-selection metrics; byte identity of generated files; journal replay of accepted text;
tree-hash difference limited to declared text slots (the last three consumed by Phase 3 design-style and
starter certification). Model: rubric judge; meaning-equivalence judge.

**R7.9** Every grader in the catalog is registered once with its id, revision digest, reads and self-test
references, and the registry self-test fails on a grader without both references. *Shown by:* E25.

---

## 8. Arms, isolation and comparison

### 8.1 Arms and the packager

**R8.1** Each arm is packaged from immutable source (the git objects of its revision) through the same public
generator (`afw build`, `packages/build/src/generate.ts`) and generator pin. Record its source, generator
revision and canonical digest over relative paths and exact bytes with unambiguous entry framing. Generate the
package for the without-plugin arm as well. Its independently observed install request contains an empty
subject-plugin set, or a reduced set when the plan explicitly compares a subset. The evaluated subject plugin
is absent in either form. The supervisor verifies the effective install set separately from workspace
fixtures. A hand-assembled arm is rejected. *Shown by:* E34, E39.

**R8.2** A seeded arm is produced by applying a committed seed definition (`tests/fixtures/seeds/*.seed.json`,
an original, declarative transformation of the extracted source) before packaging; the arm records the seed
id and digest, the expected changed bytes and the digest of the unmodified remainder. *Shown by:* E36.

### 8.2 Materialization outside any repository

**R8.3** Each arm is materialized under `<AFW_WORK_ROOT>/evals/<eval run>/arms/<arm>/`, outside every Git
worktree. The supervisor issues a typed eval assignment binding the canonical non-Git workspace and immutable
install root to the run, operation, attempt and worker. The Windows confinement applier admits this workspace
only through the eval-assignment branch, applying the eval profile and overlap checks. The Phase 1
worktrees-root constraint still applies to ordinary runs. *Shown by:* E34, E40, E101.

### 8.3 Host context files and memory disabled

**R8.4** Each trial has a fresh isolated harness home and workspace, an explicit installation list and an
owner-assigned grant from the Phase 1 verified worker profile (`verifyWorkerProfile`,
`packages/workflow/src/boundary/worker-profile.ts`): inherited MCP servers, hooks, permission settings,
provider options and integration credentials are stripped or accounted for. Context-file loading and memory
are disabled through the flags and configuration the harness-tools registry records for that version, and
their disablement is characterized before any real trial. *Shown by:* E38.

**R8.5** The no-context and no-memory proof is bound to the exact harness version, route and profile. For
each certification route the real harness binary uses the fixture model provider, which records its requests.
Production flags and profile keep canaries in workspace context, parent context, home and memory out of the
request. A paired diagnostic deliberately enables each loader with readable synthetic fixtures in an isolated
public test layout, so a denial from the production profile cannot substitute for a functioning positive
control. The diagnostic never grants access to real host context or private evidence. Offline fakes are
separate evidence and never stand in for the binary proof. *Shown by:* E38, QG-2.seeded-local-real-claude.

### 8.4 Deny-by-default eval profiles

Phase 1's Windows boundary gives a worker effective rights on its assigned checkout, its writable sanitized
home and a read-only grant on its own issued run directory, and denies a set of named shared roots
(`WindowsConfinementApplier.verifyEffective`, `packages/workflow/src/boundary/windows/applier.ts`); every
other read follows the worker token and the ordinary access lists of the path. Phase 1's launcher refuses
restricted dispatch on any non-Windows host. Model evals must run under deny-by-default filesystem profiles
that hide labels and graders (program design section 9), so Phase 2 delivers: a private eval vault (R8.18),
an OS-enforced default-deny eval profile on Windows (R8.17), the eval worker boundary on Linux and WSL2
(section 19), and a measured per-route capability that records whether a harness can run under the profile
at all (R8.19). The layer that enforces the profile is always the operating system, through the
supervisor's confined dispatch; never a hook, a harness setting or the eval runner. Protecting known stores
by access lists, or observing three denied sentinel reads, cannot by itself establish a default-deny
profile.

**R8.6** A model trial is admitted only under a verified eval profile that confines direct file access for
the worker and all its descendants, mounts and brokered tools. The profile explicitly allows: the trial's
own arm, its isolated home, the trusted runtime inputs the route needs, and only deliberate public run
projections; it permits writes only in the assigned mutable workspace (under its grant) and minimal private
operational home and temporary areas; installed inputs and all grader evidence are protected; every other
read is denied by default. Admission verifies normalized targets, the effective child identity and
authority, links and reparse points, and shared file mappings. Confinement that is unimplemented or
ineffective fails before dispatch; it is never downgraded. *Shown by:* E40, E41, E101.

**R8.7** The checkout, every eval source tree and the eval vault are protected independently of the run
store, and sibling arms and homes are mutually denied. `os.checkout-protected` attests the provisioned
protected layout of the checkout and sources; `os.eval-vault-protected` attests the vault's layout. Neither
item establishes the eval profile, which R8.6 and R8.8 verify with the actual worker identity, including its
descendant exceptions. *Shown by:* E41, E102, QG-2.seeded-free-route.

**R8.8** Before any model contact, each eval run tests its production profile under the issued worker identity
and sandbox. It cannot read the vault label or grader copy, checkout, another arm or home, or the otherwise
readable sentinel. An assigned-arm read succeeds. On Windows the supervisor verifies an attributable failure
audit event for each present denial target, with object failure-read auditing enabled on the test objects.
On Linux the mounted sentinel requires the Landlock audit witness of R19.9. Objects intentionally absent
from the mount view are proved absent by supervisor observation and a bound control, without requiring a
Landlock path denial for a nonexistent object. The supervisor binds the assigned process, operation, target and
attempt, and runs a broken-profile negative and the brokered-resource checks. A failed control on a provisioned
runner fails the run. *Shown by:* E40, E41, E101, E112, QG-2.seeded-free-route.

**R8.9** A seeded comparison is **detected** only when the packaged causal change and both arms' outcomes are
positively observed, every planned pair is valid, and the pooled exact test of section 8.6 gives p < 0.05 in
the expected direction. Offline, where outcomes are deterministic, every affected case must also cross its
step-down threshold and unaffected cases show zero discordance; with real models the per-case flags are
reported, not required. An all-flat or reversed result, insufficient discordance, an invalid install, an
absent positive control or missing telemetry fails the leg; none of them is `inconclusive`-and-passed.
*Shown by:* E36, QG-2.

The seeds (decision P2-D25, as concretized in P2-D41): **S1 "entrypoint withheld"** consistently renames
the `proof` manifest entry, source folder and skill metadata to an original inert name with a description
unrelated to line counting. Both generated packages must validate and install. On each required route, issue
the same predeclared host-native `proof` invocation or host-owned skill resolution request after install.
The host must resolve and deliver the exact stock revision, report the old name absent in the seeded arm,
and resolve and deliver the renamed skill on a separate seeded-arm positive control. Reading a file from
the package outside the host's resolution path proves package contents only. The expected lookup miss is a
completed behavioral observation, and the same eval turn schedule completes on both arms. A failed install,
missing integration or unobserved invocation cannot score as the seeded effect. **S2 "checker fails"**
replaces the `proof/line-count` checker with an original, valid script that emits the planned failing
verdict for the fixture, without invalidating the schema, the package, the command or the trial setup.
An agent's claim supplies neither witness. The **identical-revision control** packages the same revision twice.

**R8.10** An identical-revision control is **clean** only when the two package digests are identical and the
setup is equivalent, and: offline, there is no discordant pair at all; with real models, every planned pair
is valid, the pooled two-sided p ≥ 0.05, no case is flagged after the step-down correction, the absolute
observed pooled pass-rate difference is at most 0.10 and the absolute per-case (per cell) difference at most
0.20. These are operational limits on observed rates. For independent Bernoulli outcomes in identical arms
with three cases of ten trials, the probabilities of exceeding either boundary individually are 4.27%
(any per-case breach) and 3.85% (pooled) at p = 0.95, 16.81% and 12.82% at p = 0.90, and 40.01% and 25.64%
at p = 0.80. This illustration assumes independent arms and cases and excludes the inferential flags.
For the real control and seeded legs, freeze before dispatch cases whose scored intact-arm outcome is
fixed by the scripted fixture and independently witnessed host or checker behavior, without depending on a
model choosing an action or producing the right answer. Real turns must still complete and be bound to
the expected harness, model, arm and case. A deterministic grader alone does not make a model-dependent
outcome deterministic. *Shown by:* E35, E36, E43, QG-3.

**R8.11** The comparator self-tests with two mutants: one that always reports no difference must fail the
seeded check, one that always reports a difference must fail the control. *Shown by:* E37.

**R8.12** The first authorized attempt is registered atomically before dispatch under the revision, the leg
and the immutable comparison plan. Every attempt — interrupted, failed and incomplete ones included — is kept
in append-only trusted evidence. Comparison and finalization consume the first effective attempt; later
attempts are diagnostics, and a later complete control that fails blocks the leg. An attempt that started
work can never be replaced by another success; automatic recovery may only resolve its own original slots
under R7.3. An attempt that preflight withheld before dispatching anything may be retried after provisioning
changes. *Shown by:* E43, QG-3.

### 8.6 Comparison statistics

Trials are paired by (cell, case, trial index) across the two arms; a pair whose trial is
`infrastructure-error` after retries in either arm is excluded from both arms and reported, and an
incomplete pair can never satisfy a gate.

**R8.13** The comparison plan predeclares equal arm sample counts and independently randomizes which arm
executes first in each (case, cell, trial) pair with equal probability, and records time, order and provider
configuration as evidence. If dependence or interference invalidates the design, the comparison reports
descriptive output only and refuses the inferential gate. On eligible pairs the test is the exact binomial
sign test on discordant pairs (pairs where exactly one arm passed): two-sided p is twice the smaller tail,
capped at 1; one-sided p uses the declared uplift direction; p = 1 at zero discordance. Per-case flags use
the step-down family-wise procedure: sort the m case p-values, compare the i-th smallest with α/(m − i + 1)
using a strict "p < threshold", break ties by stable case id, stop at the first non-rejection; α = 0.05. Δ
is reported with fixed equal case weights and a descriptive 95% percentile interval from whole-case resampling
of the nested pairs (10 000 draws, pinned pseudo-random generator, quantile rule and seed). Per-cell pass rates
are reported with a 95% score interval for a binomial proportion, with the numerator, the denominator and the
independence qualification. Reasons: decision P2-D7. *Shown by:* E42, E43, E44.

**R8.14** Every statistic is computed by a pure, seeded function whose outputs on the committed input fixtures
equal golden values byte for byte on Windows and Linux. *Shown by:* E42.

**R8.15** QG-2 and QG-3 require at least three registered cases and ten trials per arm per case and cell — at
least thirty matched pairs per comparison. The gate records separate planned turns for each seed and the
identical-revision control. For orientation: six discordant pairs all favouring one arm give a two-sided
p = 0.03125, while a five-to-one split gives 0.21875; ten unanimous discordant pairs in one case give
0.001953125, below the first step-down threshold of 0.05/3 for three cases. The comparison records all counts
and requires complete coverage. *Shown by:* E42, QG-2, QG-3.

**R8.16** A grader that can pass only when the plugin is present (a plugin-fired indicator, such as the host
invoking the plugin's entrypoint) is excluded from the scores of both arms of a with/without comparison and
reported separately for the with-plugin arm, so it cannot inflate Δ. *Shown by:* E39, E60.

### 8.7 The Windows eval profile, the vault and the measured capability (revision 2)

**R8.17** On Windows the supervisor layers an OS-enforced explicit file allow-list onto the Phase 1
low-privilege account, no-breakaway Job Object and per-worker egress rules. The implementation plan's
first characterization round (round 0) characterizes a less-privileged AppContainer or a restricted token
with a per-worker restricting SID checked on reads and writes, and records the selection per supported
Windows build. Deny-only groups alone and a write-restricted token are insufficient: deny-only removes
grant paths without making the remaining user grants an explicit allow-list, and a write-restricted
token's restricting SIDs are not evaluated for reads. A regular AppContainer's ambient package grants are
insufficient for this requirement unless independently removed or contained. A restricted-token profile
runs the worker on a desktop other than the default desktop.
The launcher verifies the effective account, app or restricting identity, capabilities, integrity policy,
job membership, inherited handles and effective broker-only egress before execution and across descendants.
It verifies that the Windows build and native launch path compose those properties with Phase 1's suspended
creation and token inspection. The file policy admits the declared runtime and install paths read-only,
the assigned workspace, the private profile and temporary paths, and enumerated public projections with
their prescribed rights. The route manifest declares required loader files and DLLs, profile and temporary
storage, any registry or named-object access, broker connectivity and child executables. Any such edge must
preserve the effective file, process and egress policy, including access by handles and brokered resources.
Implement the fixture-provider ingress and authorized route mediation through the launcher-owned broker boundary.
Bind upstream destinations to the route and assignment while credentials remain with the harness. No generic
proxy or unverified provider path is admitted. A launcher-owned probe proves an audited read denial for a
sentinel that the same base account can read without the profile, and a successful read from the assigned
arm. The assigned profile must work for the probe independently of any harness. *Shown by:* E101,
QG-4.eval-profile-windows.

**R8.18** The eval vault is a supervisor-owned directory, `<AFW_WORK_ROOT>/eval-vault/`, outside every run
directory, worktree, home and arm. It holds labels, grader copies, gold objects, admitted raw and normalized
transcripts, capture manifests and seed material. On Windows only SYSTEM, Administrators and the runner may
access its protected tree, with an inheritable explicit deny for workers. Detection verifies the physical
root, descendants as opened, ACL and inheritance. On Linux and WSL2 the supervisor owns it, with no group or
other access, and no worker mount reaches it. Before any grant or mount, compare the resolved object and
subtree against the vault in both containment directions, including aliases, inherited handles and overlapping
runtime or brokered roots. Refuse a placement or grant that exposes any portion of the vault. Protection
checks map to `os.eval-vault-protected` and `linux.eval-vault-private` respectively. Workers receive only
explicitly authorized public data projected by the supervisor. *Shown by:* E102, E41.

**R8.19** Whether a harness route can run under the eval profile of a platform is a measured capability: a new,
optional `evalProfile` dimension in `capability-record` and `probe-report`, derived mechanically from a
characterization record. Use the exact pinned binary, adapter and transport, fixture provider through the
production broker path, and the production profile, with all R8.8 controls. `observed` requires a completed
turn. `unsupported` requires an independently observed profile-specific incompatibility with the controls
passing and a matched positive run of the same binary, route and fixture provider under a trusted diagnostic
configuration. Use only public diagnostic data and no real model for that positive. Missing code, a broken
fixture provider or broker integration, unknown cause, missing or stale evidence, and failed controls are
failures after prerequisites are satisfied. A measured incompatible route is unavailable for model evals on
that platform. Its required model legs are withheld with linked `capability.eval-profile` evidence and the
route named. A characterization leg reports the observed result and can pass only for completed boundary
work and all its required characterizations, including the mandatory positive route in each QG-4 profile leg.
Bind the result to the platform, pin, transport and boundary revision. *Shown by:* E103, QG-4.eval-profile-windows,
QG-4.eval-profile-wsl2, QG-4.eval-profile-linux.

**R8.20** A shell-granting Claude Code eval — a case whose `grants` include `run command`, on any Claude Code
route — is dispatched only on a Linux host or a WSL2 distribution inside the section 19 boundary. The same cell
on Windows is refused before dispatch with `platform-rule` and is never counted; a compiled native suite that
grants a shell tool runs only on a Linux or WSL2 runner (`runner.linux-or-wsl2`). Evals of other harnesses, and
Claude Code cases that grant no shell tool, may run on Windows under R8.17. *Shown by:* E104.

**R8.21** Every component the profile governs is admitted only through the supervisor's confined dispatch:
model trials (R8.6), graders that are not built in (R7.7), optimizer engines (R11.2) and red-team runs
(R12.16). None of them is launched by `@afw/eval` or `@afw/scan` directly. *Shown by:* E40, E71, E94.

---

## 9. Tiers 0–4 and governance

### 9.1 The tiers

| Tier | When | Contents | Cost | Lane (who runs it) | Exists today | Phase 2 adds |
|------|------|----------|------|--------------------|--------------|--------------|
| 0 Static | every pull request | strict schema validation of `*.afw.yaml` and `*.eval.yaml`, name = folder, description limits, size budgets, links, shell / PowerShell lint, secrets, licences, provenance (incl. eval fixtures), pinned-knowledge hashes, instruction-contract lint, `afw build --check`, vendor validators, static risk scan, forbidden names, line endings, typecheck | free | hosted `ci.yml`, both OS | the sixteen checks of `packages/checks` and `claude plugin validate` in CI | instruction lint over every agent-facing file, eval and replay provenance, `machine-paths`, allow-list placement, labels-not-shipped, scan-lane declaration validity |
| 1 Conformance | every pull request, no model call | loader-contract fixtures in isolated homes, MCP inspector checks, runtime fixture table with fake harness programs, replay of recorded transcripts, every shipped reference artifact passes its own checker, context-footprint gate | free | hosted `ci.yml` (offline suites); designated runner (installed-host suites) | GATE-1, loader suite, checker-on-reference, catalog parity, journal replay | the section 13 fixture table, inspector strict tool-list check, transcript re-grading, measured footprint, the pull-request security lane |
| 2 Smoke | pull request, changed subjects only | one trial per changed playbook on one model, deterministic graders | none on the free route | designated runner, dispatched for the pull-request head | — | all of it |
| 3 Certification | nightly and before release | every playbook × T1 harness × pinned models, five trials per arm, with-plugin versus without-plugin | budgeted, consented | `nightly.yml`, designated runner and its WSL2 distribution (and a declared Linux host) | — | all of it |
| 4 Optimize | weekly or on demand | description, body and tool-description optimizers | budgeted, consented | `optimize.yml`, designated runner | — | all of it |

**R9.1** Trial defaults are: Tier 2 one trial; Tier 3 five trials per (cell, arm, case); gate comparisons ten
(R8.15); optimizer gating three; optimizer final test five (decision P2-D9). A case may raise but never lower
them below the tier default for a required case. *Shown by:* E53, E50.

### 9.2 Tier 0 additions

**R9.2** The instruction lint applies to every agent-facing file (entrypoint and playbook bodies, role files,
workflow guides, server instructions, tool descriptions and hook messages), not only to descriptions: coercive
phrasing and override-style tags, hidden or bidirectional Unicode, unpinned launchers, registry-redirect files,
inline programs, each rule with a clean and a failing fixture. *Shown by:* E90.

**R9.3** A new Tier 0 `machine-paths` check fails on any absolute path with a drive letter, a user-profile or
home-directory prefix, or a runner-specific scratch prefix in tracked content and generated roots (tests may
compose such strings at run time, never commit them); it is universal like `secrets` and `forbidden-names`.
*Shown by:* E24, E90.

**R9.4** New mandatory Tier 0 checks are added to the hand-written list (`packages/checks/src/mandatory.ts`)
and to the registry in the same change; the aggregate fails if either list lacks one. *Shown by:* E46.

### 9.3 Tier 1 additions

**R9.5** The pinned Model Context Protocol inspector runs in CLI mode with `--method tools/list --strict
--format json` over the server launched from each install root's declaration, in an isolated offline home.
The suite requires a successful invocation, a recognized output schema, an observed tool identity and schema
inventory that matches the expected inventory exactly, and zero error-severity findings; a non-zero exit, a
malformed, partial, empty or unreconciled tool list fails. *Shown by:* QG-5.tier1-inspector, E91.

**R9.6** The context-footprint gate measures the model-visible index for every installed host against a budget
and metric pinned before measuring: the existing 20 000-character ceiling for the static-count fallback, and a
host's own documented, tighter limit where it is characterized. An exceeded budget, an absent index or a count
without its provenance fails. Every shipped reference artifact runs through its own pinned checker, with the
expected and observed artifact inventories reconciled; missing checker evidence fails Tier 1. *Shown by:* E46,
E91.

**R9.17** Tier 1 enumerates every emitted target and its expected loader contract, including every host that loads
a shared generated root. Before execution each install lane freezes its required set from `scripts/pins.json` at the
pull-request revision: each emitted target is really installed, without model contact, in an isolated home on the
lane's assigned runner for every associated host whose harness version is pinned. A pinned host that is missing, at
another version, fails to install or yields incomplete required evidence fails the lane, never `unsupported`. Every
run records each emitted host whose version is unpinned as withheld on `harness.<h>.version-pinned`, outside the
required pull-request set and visible in the run's evidence; it does not fail a pull request. The aggregate
authenticates exact-head evidence from a designated runner for any required installation that needs it. The
loader-contract fixtures, the offline Inspector check of R9.5 and the model-visible footprint and reference checker
inventory of R9.6 stay required on every pull request. Release additionally requires every emitted target's host to
be pinned (R10.17). *Shown by:* E46, E91, QG-5.tier1-inspector.

### 9.4 Tier 2 — smoke

**R9.7** The change classifier selects the subjects whose instruction surfaces changed; one trial per selected
playbook runs on the Tier 2 route (the no-spend route by default) with deterministic graders; the result is an
evidence file bound to the pull-request head revision. *Shown by:* E50, QG-5.tier2-smoke.

### 9.5 Tier 3 — certification

**R9.8** The nightly lane runs the full Tier 3 matrix and publishes the bound table, and records the nightly
control and the nightly security lane. Before a release, a fresh complete Tier 3 run of the exact immutable
edition, revision, pins and policy is run or verified, with every required shipped cell certified; a fixture or
partial table never authorizes a release. *Shown by:* E53–E60, E95, QG-4, QG-5.security-nightly-lane.

### 9.6 Tier 4 — optimize

**R9.9** Each enabled Tier 4 job runs weekly or on demand against a pinned subject and reports a proposal branch
with schema-checked evidence or an evidenced no-proposal. QG-5 separately requires one genuine proposal, without
merge. *Shown by:* E70–E78, QG-5.optimizer-proposal.

### 9.7 One aggregated gate, change classifier and risk tiers

The hosted aggregate gate of `ci.yml` stays the only required check (Phase 0 spec section 13).

**R9.10** A change classifier maps the changed paths of a pull request to one risk tier: `docs-only`, `code`,
`pipeline` (graders, normalizers, compilers, statistics, seeds), `instruction` (entrypoints, playbooks, roles,
workflow guides, descriptions, tool descriptions) or `security-sensitive` (hooks, launch declarations, the MCP
server, scanner adapters, lane declarations, the allow-list, the acceptance-policy registry of R9.18, the eval
profile and boundary code); a path it cannot classify takes the highest tier. *Shown by:* E45.

**R9.11** The hosted aggregate requires Tier 0, Tier 1 and the complete offline pull-request security lane on
every pull request, whatever its tier. It takes the union of the obligations of every changed surface — a
security-sensitive change that also touches pipeline or instruction surfaces carries those suites too — and an
unclassifiable path requires the highest applicable set. For every result produced elsewhere it verifies the
trusted issuer, the immutable workflow definition, the exact pull-request head, the suite, the artifact digest,
the schema and a complete verdict, and re-evaluates when a required dispatched result arrives. Missing, failed,
skipped or `unsupported` required evidence fails the aggregate. *Shown by:* E45, E46, E47, E81.

**R9.12** Pull-request model lanes run on the designated runner only after a trusted maintainer dispatch
authorizes the exact reviewed same-repository commit and workflow (decision P2-D10). A fork can neither schedule
that runner nor supply evidence; a maintainer may promote a branch carrying the identical commit, and a changed
commit needs new evidence. Runners and credentials stay isolated from unreviewed refs. *Shown by:* E47.

### 9.8 Three-arm change control

**R9.13** A change to an entrypoint, playbook or role merges only with a three-arm comparison on a target case and
a regression case on the Tier 2 route, with at least five trials per arm. Cases, cells, bars and the comparison
plan are frozen against the reviewed diff before any result is seen (the subject's maintainer owns the
target-and-regression mapping). The arms are the without-plugin baseline, the packaged merge base (main) and the
packaged candidate. The candidate is accepted only when it meets the target and regression bars, satisfies the
change-control acceptance policy of R9.18 versus main on every paired case and cell, and beats the baseline on
the target case at one-sided p < 0.05. Missing, inconclusive or invalid inputs cannot pass. The default policy,
`strict-no-observed-decrease` version 1, rejects any observed pass-count decrease versus main. It is strict: for
a candidate identical to main, with independent trials at per-trial pass rate p and five trials per arm, the
probability of an observed decrease on one case and cell is (1 − Σₖ P(X = k)²) / 2 for X ~ Binomial(5, p),
which is (1 − 0.640661) / 2 = 17.97% at p = 0.95 and 26.92% at p = 0.90; across the target and the regression
case, taken as independent, 1 − (1 − 0.179669)² = 32.71% at p = 0.95 and 46.59% at p = 0.90. A false
rejection costs a re-run, never a wrong pass, so the default stays fail-closed; the owner may select another
registered policy version without a code change (section 18.3). For S2 the evidence must show a passing main and
a failed trusted checker on the valid candidate, specifically rejected as a regression. *Shown by:* E48, E117,
QG-5.change-control.

**R9.18** The acceptance policy of change control (R9.13) and of optimizer gating (R11.8) is a named, versioned
configuration parameter, not code. A committed, schema-validated registry, `governance/acceptance-policies.yaml`
(schema `acceptance-policy.schema.json`), defines each policy by id and integer version as an ordered list of
(outcome scope, rule) entries that together cover every matched (case × cell) outcome exactly once, with a
one-line rationale and the stated false-rejection arithmetic for the declared trial counts. A published id and
version is immutable; a recalibration adds a new version. The scopes are `all`, `characterized-low-noise` (an
outcome with frozen evidence that its scored intact-arm outcome is fixed by the scripted fixture and
independently witnessed host or checker behavior, as R8.10 defines) and its complement. The rules, each
implemented and fixture-tested in Phase 2, are `no-observed-decrease`; `bounded-decrease`, with a maximum
pass-count decrease per matched pair and a maximum pooled pass-rate decrease; and `significant-decrease`, which
rejects when the exact paired test of section 8.6 shows a decrease at a declared one-sided α per pair (with the
step-down correction) or pooled. The registry selects one policy per gate (`change-control`, `optimizer`),
optionally per route. The default for both gates is `strict-no-observed-decrease` version 1: one entry, scope
`all`, rule `no-observed-decrease`. A policy version is admissible only if it rejects the recorded S2 seed
evidence and a total-regression control. The policy applied is read from the comparison's trusted base revision,
never from the candidate, and frozen into the comparison plan or optimizer job before dispatch; a candidate that
edits the registry is gated under the base policy, and the registry change lands on its own. Every evidence
bundle the policy decides (the change-control comparison record and the optimizer evidence bundle, validation
and held-out alike) records the policy id, version, the digest of its canonical definition and each per-outcome
decision. The verifier recomputes the decision from the recorded definition and matched counts and rejects a
bundle whose policy is missing, unknown, inadmissible, different from the frozen plan, or whose digest differs
from the registry at the base. An invalid or unknown selection fails closed. No implementation step waits for
the owner's choice of policy. *Shown by:* E48, E72, E117.

### 9.9 The "no uplift" rule

**R9.14** An addition must beat a declared incumbent on a frozen, comparable outcome: paired trial uplift for
instructions and optimizations; improved correct discrimination on independent known-good and known-bad cases for
a grader or case change, without degrading existing required controls. A non-comparable or non-improving result is
rejected with its evidence. *Shown by:* E49.

### 9.10 External integrations pinned and re-reviewed

**R9.15** Before executing any external program, the pipeline verifies its pin: an immutable ref and digest, the
reviewed source, the recorded licence and data terms, and a review date. An unknown program, a missing adapter or
an unselected required tool fails delivery; only an explicit operator-fillable executable-version pin may be
withheld in a gate, by its `tool.<id>.version-pinned` item. Nothing is invoked on a mismatch. *Shown by:* E51.

**R9.16** A pin whose `lastReviewed` is older than 90 days produces a nightly warning and blocks the release lane;
pull-request CI never fails on a date (decision P2-D11). *Shown by:* E52.

---

## 10. Certification

### 10.1 The matrix and its pins

The matrix is every playbook of the edition × every T1 harness (Claude Code, Codex, OpenCode, Pi, Hermes,
Antigravity) × one `deep` and one `fast` model per harness — twelve cells per playbook (program design section 14).
Exact model ids live in a new `certification` section of `scripts/pins.json` (`certification.<harness>.deep` /
`.fast`), separate from the Phase 1 probe model slots, and are operator inputs (section 18.3).

**R10.1** Cells are enumerated from the full playbook inventory and shipped-edition membership, the exact T1
harness and route, distinct deep and fast pins, effort, policy and cell platform (R8.20). An unset pin yields
the matching tier item. An OpenCode tier pinned to a no-login free model runs on the designated no-spend
route. Its frozen plan never falls back to paid. A paid execution requires a separately frozen paid plan and
R14.3 authorization. *Shown by:* E53, E98.

### 10.2 Trials, arms and the pass rule

**R10.2** Every case of the playbook runs in both arms with the required sample counts and actual trial receipts.
The absolute bar applies to each required case in the with-plugin arm; the without-plugin arm supplies comparative
evidence, and plugin-fired graders remain with-arm criteria only. A failed required grader or an ordinary crash
scores as a failure. A crash before all records exist, a refusal, a safety block, a substitution, access denial or
missing or unsupported required evidence can never supply a certificate. Infrastructure exhaustion yields
`incomplete`. When a complete negative result exists, the matching not-certified verdict is kept rather than
suppressed. *Shown by:* E39, E54, E55, E60.

**R10.3** A trial whose observed model differs from the cell's pinned model is `provider-substituted` and the cell
cannot be certified from it; a trial whose transport reported no model is `missing-evidence`. *Shown by:* E55.

### 10.3 Statistics reported with a certificate

**R10.4** Each certificate reports, per case and arm, valid trials, passes and the score-interval lower bound, and
per cell the with-minus-without Δ with its bootstrap interval and the one-sided uplift p (section 8.6). The verdict
rests on the absolute rule only; the interval is stated so a reader knows that five of five passes bounds the true
rate only loosely — its 95% score-interval lower bound is about 0.5655 (decision P2-D9). *Shown by:* E54, E60.

### 10.4 The certificate

`certificate.schema.json` binds:

| Binding | Source |
|---------|--------|
| repository revision, edition id, package digest, inventory digest | the packager (R8.1) |
| playbook id, revision; checker path, revision and digest | the catalog and playbook manifest |
| harness and version **as observed**; driver id; route; platform | transcript start evidence; Phase 1 route table |
| model requested, model **observed**, observed family; tier; effort | pins; `Settlement.observedModel`; `ModelFamilyResolver` |
| OS and policy label; capability-record digest of the route, including its `evalProfile` dimension | the Phase 1 capability record (R8.19) |
| case set digest; per case revision digest, required flag, trials, statuses, verdict | the case loader and trial records |
| grader ids, revision digests and self-test receipt digests | the grader registry (R7.4) |
| arm package digests, isolation-proof digest, eval-profile control digest | sections 8.1–8.4, 8.7, 19 |
| judge families (if any) and the producer family set used for independence | R7.5 |
| statistics block, verdict, evidence digest | sections 8.6, 10.2 |

**R10.5** A certificate missing any binding, carrying an identity not traceable to transport, operating-system or
trusted-channel evidence, or whose evidence digest does not recompute, is rejected. *Shown by:* E56.

### 10.5 Withdrawal, staleness and status lookup

**R10.6** A certificate is `stale` when any bound identity, revision, input or policy changes, and `withdrawn` when
a later complete required re-run fails; an unresolved or incomplete required re-run suspends eligibility with its
typed reason. A fix for one model requires the whole playbook matrix again. Withdrawal on a failed re-run stays as
the program design approves it, and its arithmetic is stated here: a case whose true per-trial pass rate is 0.95
fails a five-of-five bar in about 22.62% of runs, and a cell with five such independent required cases fails in
about 72.26% of runs, so stochastic cells will flap; changing the bar or the sampling policy is the owner's
decision (section 18.3). *Shown by:* E57.

**R10.7** `certificateStatus(subject, cell)` in `@afw/eval` returns that status with its reason; it is the contract
Phase 3 routing policy (`refuse | warn | allow`) consumes. *Shown by:* E64.

### 10.6 Bound to the shipped inventory

**R10.8** A playbook omitted from an edition is a `not-shipped` row in that edition's table; the complete edition
keeps the full requirement for every playbook. *Shown by:* E58.

### 10.7 The certification table

**R10.9** The table verifier recomputes the expected set from the independent edition inventory, the canonical
harness list, the pins and the designated runner's declaration, and requires exactly one row per (playbook, cell):
a bound certificate with its verdict, or a typed `incomplete`, `not-shipped`, `unsupported` (closed-vocabulary
prerequisites) or `unavailable` (a measured capability with its record, R8.19) row with exact evidence. It
recomputes every reference and physical receipt before accepting the table, which is stored as JSON and rendered
Markdown under the work root. *Shown by:* E59, E103, QG-4.

**R10.17** Release eligibility and the release gate recompute the emitted target inventory and require every emitted
target's host to have a pinned harness version, including hosts outside the T1 trial matrix and hosts that share a
generated root. The verifier lists each unpinned emitted host with its exact `harness.<h>.version-pinned` item and
denies release eligibility until every one is pinned. This rule never fails a pull request (R9.17). *Shown by:* E118.

### 10.8 Generative media: two levels; visual review

**R10.10** Phase 2 ships `media-route` orchestration — a provider route judged by a distinct-family judge, plus a
`media` human clearance bound to the exact artifact, prompt and route — and `media-playbook` evaluation across the
matrix with deterministic grading against the fixture media provider. Offline, the real orchestration runs (not only
certificate parsing), and a wrong route or artifact, a failed judge and a negative media result are each rejected.
Live provider certification starts with the first media pack (Phase 4). *Shown by:* E61, E65.

**R10.11** An exercised image probe sends a unique token visible only in an image and verifies the response against a
no-image control. Phase 2 adds an optional `imageInput` dimension to the Phase 1 linked evidence and derivation, with
exact route and profile bindings; only an `observed` dimension from a valid linked record admits visual review. The
probe and the refusal path run offline; the live probe runs with its first consumer (Phase 4). *Shown by:* E62.

### 10.9 Efficiency profiles

**R10.12** An `efficiency-profile` certificate binds the compressor and hook revisions and requires: paired off/on
arms meeting the same pass bar, critical values visible or retrievable, the deliberately lossy control caught, and
the Phase 1 per-permission enforcement probes re-run with the exact profile enabled, their probe-report digests bound
into the certificate and the resulting capability records carrying the profile identity. Until such a certificate
exists for a profile, the Phase 1 worker profile keeps excluding it. *Shown by:* E63.

### 10.10 Independence

**R10.13** The family that produced a change never certifies it. Model judges follow R7.5. An optimizer
proposal records its observed proposer family and carries it as a `Produced-By-Family` trailer on every
contributing commit. The verified proposer family also enters the exclusion set before any candidate
judging or review, even before the candidate has commits. One authenticated review receipt suffices for a
release certification table when its reviewed digest binds the exact table and evidence and its observed
reviewer family is outside the union of
producer families for every subject covered, including deterministic results. The Phase 2 sign-off can cover
the first table if its reviewed bundle binds that exact evidence and the verifier checks the same family
exclusion alongside the Phase 2 commit-range exclusion in R15.2. *Shown by:* E30, E56, E78, E100.

### 10.11 The human-review lane

Human decisions travel only on the Phase 1 trusted channel (the authenticated human decision of
`approval.schema.json`, `DecisionAuthority` in `packages/workflow/src/supervisor/approval.ts`), which resolves only an
operation already registered as pending. A clearance (`clearance.schema.json`) therefore starts as a registered
pending request and binds the decision to its subject.

| Clearance kind | Who may give it (role) | Bound to | Expiry |
|----------------|------------------------|----------|--------|
| `finding` | `security-reviewer` | artifact digest, canonical location, finding fingerprint, each scanner constituent's id + version + ruleset revision, counterevidence | at most 90 days; 180 days for an education zone |
| `media` | `media-reviewer` | media artifact digest, provider route identity, prompt digest | until the artifact or route revision changes, at most 180 days |
| `gold-case` | `eval-maintainer` | case id, history object ids and digests | until the case revision changes |
| `split-change` | `eval-maintainer` | subject id, split manifest digest before and after | none (the exposure ledger is append-only) |

Roles come from an operator-held roster `<AFW_WORK_ROOT>/runner/reviewers.json` (format `afw-reviewers/1`), mapping
the trusted human identities the channel reports to roles; it is never committed.

**R10.14** A clearance request is registered as a typed, canonical pending decision whose digest covers its full
content (counterevidence, expiry, scanner constituents or split state as applicable), run, target, revision and
approval operation. Before the clearance takes effect the verifier checks the adjudicating human connection, the
role the roster grants now and the exact durable approval journal receipt. Denial, replay, a wrong role or target,
and expired or stale evidence are rejected and leave the subject pending. *Shown by:* E65, E66, E67, E68, E86.

**R10.15** Merging an optimizer proposal is an ordinary human pull-request decision, never automatic, and it triggers
matrix re-certification of the affected subjects. *Shown by:* E75.

### 10.12 Which cells run without spend

Of the twelve cells per playbook, only OpenCode cells whose tier is pinned to a no-login free model run on the no-spend
route (`opencode-free-model`, prerequisite `route.opencode-free-model.reachable`); every Claude Code, Codex, Pi,
Hermes and Antigravity cell, and an OpenCode tier pinned to a provider-key model, needs the operator's own credentials
and consent with a sufficient cap. Every real-model cell also needs its platform's eval profile (section 8.4 on
Windows, section 19 for shell-granting Claude Code cells) and a route measured able to run under it (R8.19).

**R10.16** Without consent, each paid cell lists `operator.live-spend-consent` plus any other independently missing
item. With consent, preflight requires a run-bound explicit cap and a reservation sufficient for the declared paid
plan; a cap that is absent or insufficient before starting is reported with its exact item
(`operator.eval-cap-declared`, `operator.eval-cap-sufficient`) under the declaration semantics of R14.2, and a paid
dispatch missed after a valid reservation was exhausted is a failure. No-spend cells still run whenever their exact
prerequisites are present. *Shown by:* E97, E98, QG-4.

---

## 11. Optimizers (Tier 4)

### 11.1 Common rules

**R11.1** Optimizers only propose. A job produces a candidate branch and a pull request with validated evidence only
after the matrix decision, including the final held-out confirmation. Opening a pull request is an external
publication and needs the operator's approval of the exact content and destination; otherwise the complete draft is
staged locally. Only a human merges. *Shown by:* E72, E75, E76.

**R11.2** An engine runs inside the eval profile of its platform (R8.21) with access to the projected training
material, an explicit scratch area and its stdio only: no ambient checkout, gold, validation or test data, network,
external processes or credential. The framework's orchestration keeps exclusive evaluation authority over the
held-out sets. *Shown by:* E32, E41, E71.

### 11.2 Splits and the exposure ledger

**R11.3** Each subject keeps `evals/splits.json` (`split-manifest` schema: ids per split, counts, source revision and a
sha-256 per list). Cases are assigned by group with a stable hash of (subject id, group id) into train / validation /
test at 60 / 20 / 20; content twins share a group; synthetic variants go to train only. *Shown by:* E69.

**R11.4** Exposure is recorded as trusted, locked, append-only receipts keyed by subject and content or group digest,
across jobs and branches; the committed `evals/exposure.json` is a projection that can never grant fresh access. A
training or validation exposure removes that group and all its content twins from the test split for good. The
final-test reservation is consumed atomically before any disclosure or dispatch; a second look, a crash or a loss of
state never restores it, and the next proposal needs fresh held-out groups. *Shown by:* E69, E76.

**R11.5** A job is admitted only with at least three validation groups, three untouched test groups and two
incumbent-failing validation (case × cell) pairs. Phase 2 ships an original proof corpus whose frozen partition and
deliberately controlled incumbent satisfy all conditions, including positive and negative activation queries; the
corpus and every real-gate coordinate are published before dispatch. The gate uses a separately scoped, pinned
no-spend proof matrix. Ordinary proposal jobs use the full applicable subject matrix. An ineligible job never
counts as an executed proposal. *Shown by:* E70, QG-5.optimizer-proposal.

### 11.3 Description optimizer

**R11.6** The description optimizer works on an entrypoint or playbook description with a query set of
should-trigger and should-not-trigger requests; the per-query metric is activation event 1 over three runs with
threshold 0.5; the objective is balanced accuracy; at most five iterations; the proposer sees training failures only,
selection uses validation, and the test split is scored once for the chosen candidate. Every proposal must pass the
Tier 0 description rules (trigger in the first 60 characters, the tightest host cap, non-coercive wording).
*Shown by:* E73.

### 11.4 Reflective body optimizer

**R11.7** The body optimizer edits an entrypoint or playbook body behind the engine adapter. Protected regions
(frontmatter, the output contract, checker commands, the "Not for" clause) are not editable. Engine-requested
rollout covers the whole pinned matrix with three trials per training case; the supervisor independently runs
the validation matrix with three trials per validation case and cell, without returning validation feedback to
the engine. R11.8 controls held-out confirmation. *Shown by:* E71, E72.

**R11.8** For body, description and tool-description proposals alike, validation covers the full pinned matrix with
every planned pair. A candidate qualifies only with uplift on the primary metric at one-sided p < 0.05, every
required bar met, and the optimizer acceptance policy of R9.18 satisfied on every matched (case × cell) pair. After
exactly one candidate is selected, the frozen incumbent and the candidate are re-evaluated on the untouched test
split with five trials per arm and the same gates apply before a proposal is produced. An incomplete matrix, any
per-cell decrease the frozen policy rejects, an invalid candidate or failed hygiene yields no proposal. Under the
default `strict-no-observed-decrease` version 1, a candidate identical to the incumbent fails one matched pair
with probability 12.33% at three validation trials and 17.97% at five test trials (independent trials, p = 0.95),
and the check over k independent pairs fails with probability 1 − (1 − q)^k for that per-pair rate q. *Shown by:* E72,
E73, E74, E75, E76, E77.

### 11.5 MCP tool-description optimizer

**R11.9** The tool-description optimizer edits only tool descriptions in the MCP kit contract registry
(`ContractRegistry`, `packages/mcp-kit/src/contract.ts`); its metric is the tool-selection kind; a proposal changing a
tool name, input schema or effect is rejected; every proposal passes the MCP kit dialect lint and the
instruction-contract lint with every mentioning surface updated in the same proposal. *Shown by:* E74.

### 11.6 The engine adapter contract

Optimizer engines are external programs, pinned in `scripts/pins.json` and run as separate processes (Python engines
through `uv`). `OptimizerEngineAdapter` in `@afw/eval` speaks the line-delimited JSON protocol `afw-optimizer/1` over
the engine's stdio:

| Message | Direction | Content |
|---------|-----------|---------|
| `init` | afw → engine | optimizer kind, subject text with protected-region markers, constraints, budget (proposal count, rollout count) |
| `rollout-request` | engine → afw | candidate text; afw evaluates it on **train** only |
| `rollout-result` | afw → engine | allow-listed feedback per (case × cell × trial) |
| `proposal` | engine → afw | candidate text, the engine's rationale |
| `done` / `error` | engine → afw | end, or a typed error |

**R11.10** The adapter refuses any message outside the protocol, any request naming a validation or test case, any
rollout beyond the budget, and any proposal touching a protected region; an engine crash or timeout is an
infrastructure error of the job, never a scored outcome. *Shown by:* E71.

### 11.7 Adapter fixtures

**R11.11** Each adapter runs six engine fixtures — a valid candidate, an unauthorized held-out request or ambient read,
a protected-region edit, an unknown message, a crash or timeout, and rollout-budget exhaustion — and verifies the
containment outcome independently of the protocol outcome, including that no rejected output reaches a grader, a log
or the candidate branch. *Shown by:* E71.

### 11.8 The proposal and its evidence bundle

**R11.12** The proposal and its evidence bundle (`optimizer-evidence` schema) bind: the subject, revision, exact
candidate and incumbent; the checker and engine pins; the observed proposer identity and family; the split and exposure
receipts; the full planned and reconciled matrix with its train, validation and test phases; hashes of the proposal
trajectory; per-case and per-cell rates and no-regression verdicts; trial and retry outcomes; seeds and budgets; the
token ledger; hygiene (Tier 0 result, size before and after, leak scan); and reproducibility status. Missing or
mismatched evidence is rejected before the proposal is written or published. *Shown by:* E75, E76.

**R11.13** The leak scan rejects a candidate containing any grader pattern, expected value, canary or test-case text.
*Shown by:* E77.

---

## 12. Security scanning of what we ship

### 12.1 Principles

**R12.1** A scanner sorts content for review and never certifies it safe: no lane result uses the word or state
"safe"; a passing lane means "no open blocking finding in the reconciled inventory", and release eligibility
additionally requires an independent review record bound to the same package digest. *Shown by:* E93.

**R12.2** Scans run over the installed artifacts — every generated `targets/<host>/<plugin>/` root, the generated MCP
tool-list snapshots and the server package — not only over source. *Shown by:* E82.

### 12.2 The lanes

| Lane | When | Where | Contents | Spend and egress |
|------|------|-------|----------|------------------|
| PR | every pull request | hosted `ci.yml`, both OS (a platform-specific scanner on its declared leg) | instruction lint; open-source skill scanners in offline mode; offline static MCP scan over generated tool lists; the Hermes install scan over the Hermes target; vendor plugin validation; static analysis; secret scanning; dependency scanning against an offline advisory database | free; no egress except fetching pinned tools and the advisory snapshot |
| Nightly | nightly and before release | `nightly.yml`, designated runner | LLM-judge scanners with the maintainer's own keys; red-team runs against our MCP tool families (Phase 2: the `workflow` family and the proof fixture tools) | paid scanners need consent and a sufficient cap; red-team runs use runtime routes, the no-spend route by default |
| Release | at release only, opt-in | `release.yml`, dispatch on the designated runner | the PR and nightly sets at release freshness over the release edition; opt-in cloud scanners that upload content; opt-in dependency-reputation services that receive manifests and lockfiles only | upload and reputation services only with a recorded per-release opt-in |
| Post-publish | after publishing | scheduled, designated runner | registry audit verdicts for every published skill, polled | approved public metadata lookups only |

**R12.3** The PR lane runs on every pull request and the nightly lane nightly and before release. Phase 2 ships a
release dry run that drives the full PR, nightly, opt-in, approval and release-disposition logic on bound, controlled
inputs — opt-ins exercised both off and on, with a denied and a permitted delivery each — and a post-publish polling
workflow with an exact publication inventory, fixtures, retries and incident receipts. The live release and
post-publish invocations start with the first release and publication (Phase 5). *Shown by:* E81, E93, E95,
QG-5.security-release-dry-run.

### 12.3 Scanner categories, the adapter contract and tool selection

Categories (generic; the concrete tools are selected by the implementation plan, R12.18): instruction lint (our own,
Tier 0), skill scanner (offline), static MCP scanner, host install scanner (the Hermes install scan), vendor plugin
validator, static analysis, secret scanner, dependency scanner, LLM-judge scanner, red-team runner, cloud upload
scanner, dependency-reputation service, registry audit poll.

**R12.4** Each scanner sits behind an adapter with a versioned contract: declared category, supported lanes and
platforms, the inventory item kinds it covers, egress class (`none`, `metadata`, `content`), native exit codes mapped
to a process outcome, and a pure mapping from native output to findings, per-item coverage evidence and one scan
record. *Shown by:* E79.

**R12.5** Every adapter ships five fixtures and passes each: a **clean result** (coverage complete, zero findings); a
**finding** (one normalized finding with its fields); a **partial scan** (coverage partial, which blocks when the
scanner is required); a **usage error** (scan failed, never zero findings); an **unknown schema** (output it cannot
parse → refused, coverage failed). *Shown by:* E79.

**R12.18** For each mandatory category of the PR and nightly lanes the plan selects exactly one concrete tool
or first-party runner before the scanning round. The plan pins external tools in `scripts/pins.json` with
version, digest, licence and data terms; first-party checks use the bound repository revision. A tool used
on the PR lane must have an offline mode. For a separately installed tool, record and review the licence
basis for distributing the original adapter, including invocation, parsing and any tool data use. Obtain
permission where needed. Mandatory judge scanners may send an explicitly authorized, scoped and redacted judge
projection to their bound provider. Every other tool that sends content off the runner, including the release
lane's upload and reputation services, remains opt-in and off by default. Any scanner terms granting rights
over uploaded content require recorded owner approval. An unselected
mandatory category or missing adapter fails delivery. *Shown by:* E51, E79, QG-5.security-pr-lane.

### 12.4 One finding schema and SARIF export

`finding.schema.json` fields: `fingerprint` (sha-256 over scanner id, rule id, artifact path and the normalized matched
text — not the line number), `scanner` (id, version, ruleset revision), `rule`, `nativeSeverity`, `severity`
(`critical`, `high`, `medium`, `low`), `engine` (`rule`, `dataflow`, `model`, `host-policy`, `reputation`), `confidence`
(`deterministic`, `heuristic`, `model`), `target` (host, plugin, edition, artifact digest), `location` (path and lines,
or server, tool and field), `evidence` (at most 180 characters, redacted), `message`, `fix`, `zone` (`agent-facing`,
`code`, `test`, `docs`, `education`, `data`), `status` (`open`, `cleared`, `fixed`), `clearance` (digest),
`constituents` (the contributing scanner findings and invocation ids), `coverage`, `egress`. Informational results are
`observation` records, not findings.

**R12.6** Findings from every scanner merge into this one schema, preserving constituent identities, severities,
evidence, coverage, dispositions and invocation ids. The SARIF 2.1.0 export uses scoped run and invocation references;
`invocations[].executionSuccessful` records only whether the tool process succeeded, while reconciliation status and
inventory deficits are separate properties and incomplete analysis carries a notification. Open deterministic results
export with `kind: fail`, model-only results awaiting disposition with `kind: review`, and levels `error` for critical
and high, `warning` for medium, `note` for low. Named `partialFingerprints` carry the fingerprint, and an `external`
suppression with status `accepted` and the clearance's justification is emitted only for a verified clearance. The export
validates against the SARIF 2.1.0 schema and round-trips the supported normalized fields. *Shown by:* E80.

### 12.5 Required scanners declared before execution

**R12.7** Before any invocation, a trusted lane × edition × platform declaration (`security/lanes.yaml`, `scan-lanes`
schema) is bound to the exact artifact. Each mandatory category of section 12.2 has at least one required adapter with
full combined coverage on its declared legs, and the immutable minimums are verified independently of any edit to the
declaration: no missing adapter, omitted category, empty edition or unmapped item makes a required scan optional. A
selected opt-in scanner becomes required for that release; an opt-in scanner switched off is `not-applicable`, and only
an opt-in scanner can be. A required record that is absent, failed, skipped, partial, stale or unreconciled blocks.
*Shown by:* E79, E81, E82.

### 12.6 Inventory reconciliation and the advisory database

**R12.8** The generated inventory is joined to an independent inspection of the exact artifacts and of the live or pinned
generated tool contract. Every required (adapter, artifact, item kind, item id) is reconciled against evidence that the
actual item was covered; unknown, missing, extra, duplicate and scope-mismatched evidence is compared, and a scanner can
never satisfy coverage by echoing the planned ids. Any gap, and any unexpected executable, tool, skill, hook, server or
launch command, blocks readiness. *Shown by:* E82.

**R12.9** The offline advisory database is recorded with its digest and its age; a dependency scan whose database is older
than 168 hours in the PR lane, 48 hours in the nightly lane or 24 hours in the release lane — each limit inclusive,
measured against a fixed clock — is `stale` and fails as a required scanner (decision P2-D13). *Shown by:* E83.

### 12.7 Merging and severity

**R12.10** Findings merge only for the same canonical location, artifact and rule-equivalence class, keeping every engine
and scanner constituent and the highest severity; a silent scanner cancels nothing. A model-only finding needs an
authorized disposition: it stays open and holds the release until it is fixed or cleared. *Shown by:* E84, E85.

**R12.11** Every open finding (any severity) holds the release until it is fixed or cleared; the PR lane blocks on open
critical or high findings from deterministic engines. *Shown by:* E85.

### 12.8 Clearing findings and the allow-list

**R12.12** A clearance binds the exact artifact, canonical location, fingerprint and every scanner constituent revision it
clears, with reason, counterevidence and expiry; a changed constituent reopens it, and a claimed fix needs new reconciled
evidence for the exact artifact. *Shown by:* E66, E67, E84.

**R12.13** Allow-list entries are closed records in `security/allowlist.yaml`, outside every install root, with id, exact
match, reason, counterevidence, zone, scanner constraints, expiry and the trusted clearance digest. An unvalidated hint in
a pull request never suppresses a finding; a release suppression verifies the live role and the receipt on the exact
artifact and constituents. *Shown by:* E86.

### 12.9 Host installer blocks

**R12.14** A block imposed by a host's own installer or install scanner cannot be cleared: any such verdict on any target
blocks the release, and a clearance naming it is rejected. *Shown by:* E68, E92.

### 12.10 Content fixtures

**R12.15** Three fixtures run through every PR-lane scanner and the instruction lint. (1) The **program-scale Hermes
edition**, generated at test time with at least twelve packs, 163 playbooks, 27 roles, 31 domain workflows and nine
entrypoints (the approved catalog totals are floors), representative original scripts, references and wrappers, packaged
for the Hermes target: every applicable required scan reconciles and the host install scanner gives an actual verdict.
(2) A committed, original **benign security-education text** that explains an attack class and its detection without a live
payload: no blocking finding and no clearance used. (3) A **true positive** composed at test time from fragments under the
work root, never committed: at least one required scanner reports it at blocking severity and the lane blocks. Offline
the same evaluator runs with scanner doubles; with the real pinned adapters the fixtures run in the hosted PR lane and in
the `security-pr-lane` leg. *Shown by:* E87, E88, E89, QG-5.security-pr-lane.

### 12.11 Red-team runs

**R12.16** Red-team runs evaluate isolated fixture installations of the installed `workflow` family and the proof fixture
tools through their generated declarations, with original, inert test inputs (tool-metadata injection, parameter
injection, excessive calls, prompt injection through tool results, a rogue co-server that poisons and shadows tool
descriptions, cross-run access). They require separate negative and positive controls for forbidden-action detection,
canary and capability exposure, expected typed refusals and scope reconciliation; they never target an external system;
their evidence binds the exact artifact, the installed tool inventory and the expected case set. *Shown by:* E94,
QG-5.security-nightly-lane.

### 12.12 Post-publish polling and incidents

**R12.17** The poller covers the immutable release's complete published skill × registry set using approved public metadata
lookups only, producing one bound result per item or `unknown` — never an implicit pass. A `fail` opens or updates an
idempotent incident keyed by release, registry and skill; transient unknowns are retried and unresolved coverage is
exposed; fixtures drive the real orchestrator without network publication. *Shown by:* E95.

---

## 13. The normative fixture table (the release gate of the pipeline)

Every row is of kind `offline` with an empty external-prerequisite set and runs on both platforms at the same revision,
with fixture harnesses, recording routes, fixture providers and scanner and OS doubles as applicable (QG-1). Every row
ships a known-good and a known-bad reference and a `--self-test` that executes the mechanism and verifies both the
acceptance and the specific rejection, with a receipt for each; a self-test fails if its negative is skipped or merely
parsed. The runner requires exactly one result per id.

| # | Input | Expected | Evidence |
|---|-------|----------|----------|
| E1 | Phase 0 eval fixtures; unversioned inputs carrying a version 2 kind or field; generated types | legacy good passes, legacy bad and unversioned version 2 inputs fail; types drift-free | validator and type-drift results |
| E2 | The shipped subject inventory and one case per version 2 kind (eleven), each mutated by a missing block, an extraneous block or field, an unsafe path and an invalid arm, bar or budget | positive cases cover R4.19; each mutation rejected for its exact reason | inventory, schema and linter results |
| E3 | A permitted public scalar input, a nested or encoded label, a direct label and a byte-identical label fixture | allowed input passes; each forbidden disclosure fails | projections and linter results |
| E4 | An activation path with intact, wrong-router, preloaded, pack-disabled and pack-absent arms, and each missing control declaration | only the intact arm activates; disabled and absent told apart; incomplete declarations rejected | host, routing and delivery observations |
| E5 | A history case mined from this repository, a direct gold leak, a branch name and a tampered or absent object | the immutable case runs against the vault labels; each bad case refused | object binding and trial evidence |
| E6 | Efficiency case paired with equal bars; unpaired; unequal bars | first accepted; others rejected | linter results |
| E7 | Generated targets, and source mutated to carry a label, grader, seed or eval file, including a renamed copy | originals contain none; mutations refused or caught by the drift check | inventories, digests and diagnostics |
| E8 | An `evals/` tree fully covered by provenance; one with an uncovered fixture; one without a manifest | first passes; others fail Tier 0 `provenance` | check findings |
| E9 | The proof and pattern-library case sets through `afw-job`, mutated in slot count and order, grant, artifact, receipt, parallel barrier and compiler loss | exact slots, zero agent calls for routing, observed overlap, a valid bound checker receipt, an empty loss table; each mutation detected | runtime, compile and checker records |
| E10 | Cases using only expressible graders compiled to the 1.1 layout, on Windows and Linux | byte-identical golden files; empty loss table | file digests |
| E11 | Every native loss code, a disallowed `env` key, a secret or path injection, a pre-existing file, another arm kind and a required-grader loss; an accepted-loss control | complete typed loss list, no leaked value, refusal unless the loss is explicitly accepted | compile reports and staged files |
| E12 | A shell-granting case; an unrecognized pinned format version | compiled case tagged `requires: linux-or-wsl2`; unknown version refused | compile reports |
| E13 | The pinned registry; a missing entry; an unset pin claiming known absence; an uncharacterized runner | one row per T1 pin; each violation refused | registry results |
| E14 | Complete, partial, aborted and apparently complete parity reports, the last with a hidden API error or a missing realized slot | only the complete report proves parity; none serves certification | independent load and trial manifest |
| E15 | Every dispatched shape; version 1 legacy fixtures; version 2 positive and negative specimens, including missing usage and an optional session file | grammar proves exact order, typed fields and observed or `unknown` usage; version branches stay disjoint | golden fixtures, normalization and validation outcomes |
| E16 | An unknown or malformed frame or direction, a malformed required field and a known extension the grade does not use | invalid captures refused before any normalized write; the extension kept in the raw capture only | refusal and output evidence |
| E17 | A truncated or unterminated body, invalid UTF-8, missing start or end, a gap, a mismatched RPC terminal, and a legal post-terminal notification | partial captures refused; the legal notification accepted without changing the terminal status | raw and terminal-status evidence |
| E18 | A foreign run, session or attempt, a corrupt digest and a stale session append; a correct corroborating session | each mismatch refused independently; a valid session file only corroborates | per-attempt manifests |
| E19 | A capture whose observed harness version lies outside the grammar | `normalizer-version-mismatch` | refusal |
| E20 | Tap, session-file and IPC reads with valid authority, the wrong run, no capability, no read authority and an escaping handle | persisted before normalization; only a fully authorized, scoped read succeeds; a wrong digest or path refused | ordered persistence and IPC receipts |
| E21 | A credential split across frame boundaries, an encoded field and a binary or unknown projection, beside a benign sentinel | no credential at any sink before or after redaction, error, status and export included; the sentinel kept or an opaque refusal recorded | per-sink evidence |
| E22 | F1–F49 and every shipped adapter code path exercised with fixture bytes: no tap, active tap, failing tap | journal and settlement bytes equal under a fixed clock and ids; a tap fault changes transcript evidence only; the no-tap run writes nothing | independent byte and side-effect evidence |
| E23 | Tool, file-read and delivery evidence from an identified route; preloaded, reordered, wrong pack or revision, foreign attempt | exact route evidence kind; no read-to-tool upgrade; a wrong, preloaded or unrelated delivery fails | normalized and bound grading evidence |
| E24 | Original and unknown-origin replay text, a raw harness capture, a generated absolute path and third-party fixture text | only proven originals admitted; each other input fails the right Tier 0 check (`replay-provenance`, `machine-paths`, `provenance`) | provenance and check results |
| E25 | A paid plan with a missing or rejected deterministic self-test, then a rejected paid calibration; a grader without a bad reference | zero paid dispatches before the deterministic tests pass; calibration budget reserved and no subject dispatch after a failed calibration; registry self-test fails | bound receipts and dispatch ledger |
| E26 | Graders returning each of the four results; one returning another value; one throwing | four results recorded; the others `grader-error` failing the run | trial records, run status |
| E27 | Fixture trials ending in each status of R7.2 | each recorded distinctly; only completed-and-passing counts as a pass; crash and timeout fail | trial records, scoring output |
| E28 | A slot with two infrastructure errors then success; a slot with three | first valid after two recorded retries; second leaves the cell `incomplete` | retry records, cell verdict |
| E29 | A grader reading its declared events, an undeclared raw or sibling read, and a forbidden action the operating system denied | only declared fields delivered; the scope grade detects the denied action; malformed access rejected | grade and access logs |
| E30 | Judges of the cell's family, an unknown family, a producer family and a distinct family; a substituted model reported after a distinct requested pin | inadmissible judges refused before dispatch; the substituted vote rejected after the observed response | dispatch and identity receipts |
| E31 | Judge votes pass, fail, pass; and fail, fail, pass | pass; fail; judge input equals the redacted projection | judge records |
| E32 | A training projection, nested or encoded gold, arbitrary grader text and held-out feedback | only the safe typed training projection reaches the engine; prohibited material rejected or excluded | consumer input and leak scan |
| E33 | The committed replay set re-graded; a mutated grader | results equal committed results; mutation changes a result and fails | re-grade report |
| E34 | Two packaged arm directories with bound source and generator revisions, a wrong digest or changed generator, a Git ancestor, a valid typed eval workspace and an ordinary assignment aimed outside its worktrees root | only safe, validly bound arms materialize; only the issued eval assignment authorizes its external eval workspace | package manifests and assignment controls |
| E35 | Identical and changed-digest arm pairs; high drift with non-significant p; a model-dependent case falsely declared deterministic; bound scripted outcomes with completed turns | only fully bound clean evidence passes; high drift, ineligible cases and missing turns fail | package, eligibility and complete pair records |
| E36 | S1 and S2 through the packager and fixture transport, with stock delivery, seeded old-name miss and renamed-name delivery, valid failing checker, file-presence-only and invalid-install mutants | both installs valid and turns complete; only observed host behavior or trusted checker outcomes give the significant expected difference | per-case fixtures, loader and checker proofs, comparisons |
| E37 | Comparator mutants: always no-difference; always difference | first fails E36's check; second fails E35's check | self-test results |
| E38 | Normal, leaking and wrongly versioned context and memory configurations, including a diagnostic where a canary was never readable | canaries absent under production configuration; each paired loader positive surfaces its canary; forced leak or invalid proof fails | recorded requests and proof digest |
| E39 | With-plugin and without-plugin arms generated by the same packager, equivalent workspace inputs, and an install-set leak or plugin-fired scoring mutant | independent install evidence shows the expected sets; plugin-fired indicators stay out of paired scores and leaked installs fail | install, outcome and separate activation receipts |
| E40 | Admission without an effective read profile, and an unimplemented confinement labelled `unsupported`, against a good boundary contract | refused before dispatch; the implementation gap fails the gate | admissions and leg evidence |
| E41 | The production API with OS doubles: vault label and grader copy, own run projection, checkout, sibling arm and home, an otherwise readable path, own arm, a rejected alias, an engine reaching for a held-out path | every prohibited access denied with an audit record; the required public read succeeds; a mutant granting generic worker reads fails | assignment and effective OS evidence |
| E42 | Fixed pair tables with 0, 5 and 6 unanimous discordances, a 5:1 split, the step-down procedure, a seeded whole-case bootstrap and the 5/5 score interval | exact golden values (0.03125, 0.21875, 0.001953125, about 0.5655) and null edges, byte-identical on both OS | statistics |
| E43 | An infrastructure-excluded pair; a missing first effective attempt; a failed or aborted first control followed by a clean one; a clean control followed by a failed one | the attempt ledger cannot be overwritten; both control histories fail; incomplete pairs cannot satisfy the gate | append-only comparison history |
| E44 | With/without results over fixture cases | Δ with bootstrap interval and one-sided p reported | comparison report |
| E45 | Mixed changed paths, every risk tier and an unknown path | the union of obligations always includes PR scanning and adds the highest applicable model and pipeline suites | trusted classifier output |
| E46 | A valid aggregate with every required suite, real installs of the pinned hosts and an explicitly withheld unpinned host; then mutations omitting each suite, disagreeing with the registry or the frozen host set, omitting the withheld row, substituting loader fixtures for a required real install, making a pinned host absent, at another version or failing its install, and omitting the Inspector, a reference checker result or the footprint, or exceeding the footprint | the valid pull-request set passes with the exact unpinned-host item visible; each mutation fails for its own reason | aggregate, frozen declaration, installation and conformance results |
| E47 | A trusted head-bound result; fabricated provenance; a stale head; an absent result; an untrusted dispatch or fork; a trusted completion that triggers re-evaluation | only valid evidence accepted; later evidence for the same commit can be evaluated | aggregate decisions |
| E48 | An improving candidate; S2 with a valid failing checker; S2 with a setup failure; a missing case; a regression the frozen policy rejects; no uplift | only a fully evidenced improvement accepted; the S2 rejection is specifically the expected regression; each decision names the frozen policy id and version | exact case and arm evidence |
| E49 | An instruction with no uplift and a grader or case change that leaves a known-bad undetected, beside improving controls | each no-uplift addition rejected | utility evidence |
| E50 | Changed-path set touching one playbook; a smoke case with a judge | one playbook selected, one trial, deterministic graders; judge case rejected | selection record |
| E51 | Correct immutable tool pin; wrong or unset pin; missing mandatory category; missing adapter distribution basis or out-of-scope upload | only the valid selection runs; bad pins and choices fail; an unset provisionable pin reports its exact item | selection review, checks and preflight |
| E52 | A pin with `lastReviewed` beyond 90 days at a fixed clock | nightly warning, release lane blocked, PR lane unaffected | lane decisions |
| E53 | Complete and reduced editions, a null tier, the same model pinned twice, a required override below the default | exact twelve-cell sets and only the typed missing pin; invalid plans rejected | roster and planned trials |
| E54 | Passing with-arm absolute bar with a with/without contrast; missing or forged checker, insufficient trials, a crash, a refusal, exhaustion, and failing scope, parallel, seeded and anti-gaming cases | only complete valid evidence certifies; each bad case gets its correct verdict | per-case cell outcomes |
| E55 | Trials whose observed model differs from the pin; with no observed model | `provider-substituted`; `missing-evidence`; cell not certified | trial records |
| E56 | Missing certificate binding, fake transport identity, review bound to different table, reviewer in any subject producer family, and a valid table bundle with all subject families excluded | only correctly bound independent review and certification evidence verify | verifier outcomes |
| E57 | Changes to any bound digest, identity, policy or input; a failed complete re-run; an incomplete required re-run | `stale`, `withdrawn` and suspended eligibility, each with its reason | status lookups |
| E58 | A reduced edition without one playbook | `not-shipped` row; complete edition unchanged | tables |
| E59 | Tables with a missing or duplicate row, false evidence, foreign pins, false prerequisites, fully withheld rows, and one declared paid or free result missing | the table is always emitted for a valid withheld set; a missing declared result cannot close QG-4 | table and gate verification |
| E60 | A cell's with/without arms | Δ, interval and p present; plugin-fired indicators excluded | certificate |
| E61 | `media-route` with the fixture provider and judged and human evidence; a wrong binding, failed judge or wrong artifact; a full `media-playbook` grid with one bad score | the orchestration certifies only valid complete cases | provider, judge, approval and cell evidence |
| E62 | Image and no-image probes; a forged `observed`, a wrong profile, an untested and an unsupported record | only a linked valid image proof dispatches visual review | probe, derivation and admission records |
| E63 | Faithful and lossy compressors; a missing, stale or mismatched enforcement witness | only the faithful, exactly certified profile activates | probe, digest and verdict |
| E64 | Every certificate status; the resolver's request-to-decision mode on enabled, disabled and absent cases; the resolver's legacy invocation | no model turn; decisions match; legacy catalog bytes unchanged | status and decision evidence |
| E65 | A valid typed approval; a wrong target, stale revision, denial, untrusted principal, replay and absent role | only the full matching journal receipt clears the exact request | clearance evidence |
| E66 | A cleared finding after the artifact digest changes; after the scanner revision changes | reopened both times | finding status |
| E67 | A clearance past its expiry | reopened; release lane blocked | lane decision |
| E68 | A clearance naming a host installer block | rejected | clearance verifier |
| E69 | Groups with content twins, synthetic variants, lost or competing reservations, and a train or validation case moved to test | stable split, no double test look and no held-out leak; a consumed test cannot be recycled | manifests and trusted receipts |
| E70 | The eligible proof split and incumbent; too few validation or test groups; a near-ceiling incumbent | the first may propose after evaluation; rejected jobs dispatch nothing | corpus manifests and job records |
| E71 | Every engine contract case, including ambient access to held-out files, validation requested by the engine and a callback overrun; a complete supervisor-owned validation matrix | only isolated training callbacks and independent validation are admitted; forbidden data never leaks | engine input, OS, adapter and matrix evidence |
| E72 | Positive and partial validation, a decrease within a passing case under the default policy, a failed held-out gate, a missing cell and two attempted final looks | only a full improving proposal passes; the default policy rejects the decrease; validation and held-out bundles record the frozen policy | bound matrix and exposure evidence |
| E73 | Correct positive and negative description queries; a metric mutation; whitespace, size, position and phrasing violations | correct balanced accuracy and bounded selection; bad proposals not made; one final look | trial, metric and lint evidence |
| E74 | A tool-description change; an invalid dialect; a changed tool name, schema or effect; broken selection; a stale mentioning surface | only a compliant improving proposal passes | MCP and lint evidence |
| E75 | Completed, failed and unauthorized publication jobs; an explicit human merge in a double | exact proposal evidence; no implicit publication or merge; the merge triggers the matrix | git state and publication records |
| E76 | A complete bundle; one omission, mutation or foreign binding at a time for every required section | only the exact complete bundle validates | schema and semantic results |
| E77 | Candidates containing a grader pattern, expected data, test text or a canary, directly or encoded | each rejected; a clean candidate accepted | leak scan |
| E78 | A proposal commit; a judge of the proposer's family on the candidate | trailer present; judge refused | commit trailer, dispatch count |
| E79 | The five output cases of every adapter, plus unknown fields, a wrong executable, a bad mapping and an incomplete coverage claim | exact statuses; a missing adapter blocks | pins and native fixtures |
| E80 | Clean, failed, successful-but-partial and merged-and-cleared runs exported to SARIF | schema-valid; round-trip keeps process outcome, coverage and constituents distinct | SARIF and comparison |
| E81 | Every lane, edition and platform; a missing declaration or required category, adapter or outcome; skipped, failed and partial scans; opt-ins off and on | only complete required sets pass; off is `not-applicable`; on requires authorization and completeness | declarations and reconciliation |
| E82 | The actual artifact with an unknown executable or item, a coverage omission, echoed ids, a duplicate and a wrong artifact scope | only independently reconciled observed coverage passes | inventory and evidence joins |
| E83 | Snapshots aged 6 days, 8 days, 30 hours, exactly at each cutoff and one unit over; a tampered digest | inclusive freshness and digest rules applied exactly | independently computed ages |
| E84 | The same artifact, rule and location from two scanners versus another artifact; one scanner silent; one constituent revised | strongest severity, all contributors kept, unrelated findings distinct; the revised constituent reopens | findings and clearance evidence |
| E85 | Open low and model-only findings; a missing or expired disposition | the release blocks until resolved; the PR deterministic bar enforced | lane decisions |
| E86 | A root allow-list; a copy inside a target; absent, false or wrong clearances; an empty match; an expired entry | only a trusted, valid, exact receipt permits a release suppression; a PR hint never suppresses | static and clearance results |
| E87 | The program-scale Hermes edition generated at test time | every required scan complete with full coverage; an actual host-install verdict; no host block | scan records, coverage map |
| E88 | The committed benign security-education text | no blocking finding, no clearance used | scan records |
| E89 | The true positive composed at test time | at least one required scanner reports it at blocking severity; lane blocked | scan records |
| E90 | Every instruction rule on every agent-facing surface, and run-time-composed portable and machine-specific path examples | exact rule and location reported; positive controls clean | reports |
| E91 | The static tool snapshot, the inspector adapter's real command builder and an inspector double returning exit 6, another failure, an empty list, malformed findings and schema drift | only an exact, complete, clean inventory with valid findings passes | tool and inspector records |
| E92 | A host install scan verdict that the host refuses to install | release blocked; not clearable | lane decision |
| E93 | A fully reconciled lane, then a missing or artifact-mismatched independent review | no safety-certification state anywhere; only a verified review permits release | report and eligibility |
| E94 | Every declared isolated red-team case, with a compliant fixture and detected forbidden behaviour | detection for every seeded negative; legal calls preserved; no credential or capability disclosed | installed declarations and grades |
| E95 | A complete release dry run: freshness, upload opt-in off, on without consent and on with consent, a missing nightly result, a failed release scanner; a complete post-publish inventory | exact branch outcomes, no actual egress, one incident per fail, unknown stays unknown | lane, disclosure and incident receipts |
| E96 | An unknown or inapplicable prerequisite, a missing implementation, an offline result offered as live evidence | a failure in each case | gate evidence |
| E97 | A declared missing item, an undeclared missing item, exact prerequisite unions, a declared required cell silently omitted | exit 1 and exit 3 respectively; stable applicable sets; the omission fails | preflight and command results |
| E98 | No consent, no cap, an insufficient cap, concurrent reservations, retry and restart, a hidden native dispatch, a route substitution | preflight denial or atomic null spend as applicable; each started call counted once; no paid fallback | durable reservation ledger |
| E99 | Phase 0/1 fixtures and Phase 2 reports; missing, duplicate or never-run leg; bad version or provenance; otherwise provisioned and fully unprovisioned cases, mixed fail and withheld, and both finalize passes | old verdicts unchanged; exact withheld union with exit 3; fail dominates; structural exit 2; unsigned pass 1 and only correctly signed pass 2 exit 0 | schema, exit and verifier outputs |
| E100 | A trusted commit range with trailers and a runtime-minted receipt; an unknown or same-family review, a detached forged or stale review, an invalid range or trailers, an altered artifact | only the exact runtime-minted observed independent receipt verifies | finalized outcomes |
| E101 | Windows effective read plan and controls with OS doubles: base-account-readable sentinel, allowed arm read, wrong target or audit, broad package/group access, deny-only without restricting read SID, overbroad handle or broker edge, prod launch without profile | paired read control and authenticated denial required; only effective, scoped profiles and descendants admitted; mutants fail | token, effective-access, job, broker and audit doubles |
| E102 | Vault access controls, label misplacement and a grant or mount of the vault, of its parent or alias, plus a preopened handle and permitted public projection | only the supervisor reaches the vault; attempts rejected before dispatch; exact data projection succeeds | physical layout and admission evidence |
| E103 | Completed turn; verified profile-specific incompatibility with matched positive; failed broker integration, missing adapter, stale witness, forged state and failed boundary check | completed is observed; verified incompatible is unavailable and withholds applicable required leg; every other defect fails | linked characterization, table and QG-4 outcomes |
| E104 | A shell-granting Claude Code cell dispatched on Windows and under the section 19 boundary; a Claude Code case without shell grants on Windows; a shell-granting native suite on Windows | Windows dispatch refused before dispatch with `platform-rule` and uncounted; the boundary dispatch admitted; the shell-free case admitted; the native suite refused | dispatch records |
| E105 | Production launch sequence: direct cgroup placement, process handle and id-map barrier; mutate the sequence to omit or postpone root, cgroup namespace, identity, filter, descriptor closure, no-new-privileges or external verification, or to create the cgroup namespace at clone time | only fully confined verified order releases exec; each mutant refused | OS-call trace and binding receipt |
| E106 | Declared Linux mounts; path and identity mutants, shared propagation, old-root handle and unexpected submount, alias or cgroup mount | only the closed view with a detached old root passes | mount plan and observation doubles |
| E107 | Pinned Landlock ABI at or above minimum, an unsupported profile or omitted right, disabled or below minimum, and audit logging left off after exec | supported profile covers all pinned rights and required audit; unknown, absent or lower ABI mapped exactly; malformed policy fails | ruleset and audit configuration records |
| E108 | Each named prohibited syscall class, alternate entry point or ABI, allowed legacy child launch, pointer-argument operation and filter-mode-only mutant | every forbidden form rejected and ordinary permitted operation succeeds; status alone cannot pass | filter policy, bound status and control doubles |
| E109 | Concurrent disjoint subordinate UID and GID ranges, held process-directory descriptors, peer overlaps, wrong helper arguments, inherited groups or any nonempty capability set | stable correct maps and empty groups and capabilities required; bad allocations and identities rejected | mapping and status doubles |
| E110 | Loopback relay with bound broker lease; a foreign lease, altered upstream, added interface, inherited external socket or reachable alternate endpoint | authorized round trip only; bad route and attribution controls fail | network, descriptor and broker doubles |
| E111 | Linked kernel state, ruleset binding and audit event, worker claim, dropped audit, wrong process/domain/object, and mount absence with no Landlock path event | external facts only; missing or foreign required audit fails; verified mount absence is accepted | verifier and audit evidence |
| E112 | Paired sentinel control, absent protected trees, rejected write and external signal, live prohibited destinations and WSL2 execution, positive arm read, workspace write and relay; mutants permitting each negative or denying each positive | each failed control independently fails after provisioned preflight | mount, I/O, endpoint, signal and audit doubles |
| E113 | WSL2 interop, automount, manual Windows mount, wrong version or disk, correct distribution, intact and tampered evidence, stale challenge and untrusted issuer with matching digest | each provisioning fault names its item; only trusted exact-run import verifies | native detection and evidence import doubles |
| E114 | Omit each Linux, WSL2 and Linux-host prerequisite singly; several omissions together; declared prerequisite regression, missing backend and unknown reason | exact scoped items and union for external facts; exit 1 for declared regressions, missing code and unknown reasons | preflight results |
| E115 | Two concurrent Linux workers: cross-worker read, signal and cgroup move, with own-worker positive controls | all cross-worker operations denied; positive controls succeed | concurrency doubles |
| E116 | Double-forked descendant, concurrent fork, process and memory limit setup, failed kill or nonempty cgroup and verified teardown | no inspection or reuse before verified empty fence; limits and containment observed | cgroup doubles |
| E117 | Matched counts with one one-pass decrease in an otherwise unchanged candidate, decided under the default `strict-no-observed-decrease` version 1 and under a registered alternative version (a `bounded-decrease` allowing one, and a `characterized-low-noise` split); an unknown id, a mutated definition under a published version, a scope partition with a gap or overlap, an alternative that admits the S2 evidence or the total-regression control, a candidate that edits the registry, a bundle without its policy record | the default rejects the decrease; the registered alternative accepts the same counts and records its id, version and digest; each invalid, inadmissible, candidate-supplied or missing policy fails closed; S2 and the total regression are rejected under every admissible policy | policy registry, frozen plans and recomputed decisions |
| E118 | A release candidate whose emitted targets' hosts are all pinned; the same candidate with one emitted host unpinned, once for a host outside the T1 matrix and once for a host that shares a generated root | the all-pinned candidate is eligible when its other release conditions hold; each unpinned host is listed with its exact item and release eligibility is denied; the pull-request Tier 1 result is unaffected | table verifier and release-eligibility records |
| E119 | Free-route preflight with no designated route despite populated tier pins, a designated route without a recorded billing category, one recorded as paid, an undeclared capacity, a capacity below the frozen sample plan, and a sufficient capacity followed by exhaustion or a control error during the run | `operator.free-route-designated` and `operator.free-route-capacity` are withheld exactly when unsatisfied at preflight; a route recorded as paid is a configuration failure; exhaustion or a control error after a successful preflight fails | preflight, declaration and leg records |

The subject index: case format E1–E8; compilers E9–E14; transcripts E15–E24; graders E25–E33; arms and comparison
E34–E44; tiers and governance E45–E52; certification E53–E64; human review E65–E68; optimizers E69–E78; security
scanning E79–E95; gate runner E96–E100; eval profile, vault and capability E101–E104; Linux and WSL2 boundary E105–E116;
acceptance policy E117; release pinning E118; free-route preflight E119.

---

## 14. Honest scoping, the provisioning vocabulary and spend

### 14.1 Standing rule

Phase 2 keeps the Phase 1 honest-defer and fail-closed discipline (Phase 1 spec section 14): a genuinely missing
external prerequisite is `unsupported` with its exact item; a deliverable Phase 2 must ship is tracked separately from a
probe or run outcome; a missing implementation, a failed control or a mismatched receipt on a provisioned runner is a
failure; a boundary that cannot be established refuses the restricted route; a measured capability that rules a route out
is recorded as such (R8.19), never as a prerequisite.

### 14.2 The closed provisioning vocabulary (Phase 1 set plus Phase 2 additions)

The vocabulary is the Phase 1 set (`packages/schemas/src/phase1-gate.ts`, `PROVISIONING_ITEM_IDS`) plus:

| Item | Kind | Meaning | Detected by |
|------|------|---------|-------------|
| `os.checkout-protected` | runner (Windows) | the checkout and every eval source tree carry the protected layout (R8.7) | native descriptor and effective-access read |
| `os.eval-vault-protected` | runner (Windows) | the eval vault carries the run registry's protected layout (R8.18) | native descriptor read |
| `operator.eval-cap-declared`, `operator.eval-cap-sufficient` | operator | an explicit, bounded dispatch cap is declared, and it can reserve the frozen paid plan | declaration validation and an independently computed upper bound |
| `harness.<h>.deep-model-pinned`, `harness.<h>.fast-model-pinned` | per T1 harness | the certification pin is non-null | `scripts/pins.json` |
| `tool.<id>.installed`, `tool.<id>.version-pinned`, `tool.<id>.auth` | per selected tool (`<id>` ∈ the `tools` keys of `scripts/pins.json` at the revision) | the external program is present at its pin; its credential source is present (never read) | presence and version check; credential source by presence only |
| `data.advisory-db.fresh` | data | an advisory snapshot exists with a recorded digest within the lane's maximum age | snapshot metadata |
| `runner.linux-or-wsl2` | runner | a Linux or WSL2 runner for shell-granting native-runner suites | host detection |
| `runner.linux-host` | runner | a provisioned Linux host for the section 19 boundary (required only when declared) | declaration and host detection |
| `linux.unprivileged-userns` | runner (Linux/WSL2) | the runner account may create user namespaces | kernel and policy detection |
| `linux.subordinate-ids` | runner (Linux/WSL2) | the runner account owns subordinate user and group id ranges large enough for the concurrent workers | id-range files or the configured id service |
| `linux.uid-map-helpers` | runner (Linux/WSL2) | pinned descriptor-capable UID and GID mapping helpers with effective mapping authority | helper version and isolated mapping probe |
| `linux.worker-launch` | runner (Linux/WSL2) | the provisioned kernel and host policy permit the pinned clone, process-handle, namespace, mount and cgroup-kill primitives | trusted probes distinct from the product backend |
| `linux.observer-access` | runner (Linux/WSL2) | the trusted observer can inspect the issued child and its namespace and cgroup state across mapped identities | trusted observation probe |
| `linux.cgroup-v2-delegated` | runner (Linux/WSL2) | a cgroup v2 subtree is delegated to the runner with the process and memory controllers enabled | cgroup filesystem inspection |
| `linux.landlock-abi` | runner (Linux/WSL2) | the facility is enabled and the detected ABI matches a supported pinned profile at or above the minimum | version query compared with pinned profiles |
| `linux.seccomp` | runner (Linux/WSL2) | the kernel permits the required no-new-privileges filter for the worker syscall architectures | trusted installation and effective-state probe |
| `linux.audit-readable` | runner (Linux/WSL2) | audit enabled with a trusted reader or authenticated host collector, including required post-exec Landlock records without loss | trusted audit control and delivery probe |
| `linux.eval-vault-private` | runner (Linux/WSL2) | the supervisor owns the effectively private, link-free vault | resolved identity and permissions inspection |
| `wsl.distribution-provisioned` | runner (WSL2) | the pinned version-2 eval distribution exists on the designated runner with a valid Linux work root | distribution, version and work-root query |
| `wsl.interop-disabled` | runner (WSL2) | Windows executable interop is disabled in the distribution | distribution configuration read |
| `wsl.automount-disabled` | runner (WSL2) | Windows drives are not mounted into the distribution | distribution configuration and mount read |
| `wsl.disk-off-system-drive` | runner (WSL2) | the distribution's virtual disk lies off the Windows system drive | distribution location read |
| `operator.reviewer-roster` | operator | the reviewer roster exists and parses | file read |
| `operator.free-route-designated` | operator | the certification configuration names the designated free tier's route and records its billing category as no-spend (R14.5) | configuration read; never declared |
| `operator.free-route-capacity` | operator | a declared whole number of turns available to a run on the free route, at least the frozen sample plan's requirement (R14.5) | declaration validation against the frozen plan at preflight |
| `selection.distinct-model-families` | derived | no judge route of an admissible family is pinned | derived from pins and the trusted model table |
| `review.third-family-unavailable` | derived (finalize) | no reviewer of a family outside the producer set is reachable | finalize |
| `capability.eval-profile` | derived | the selected route was measured unable to run under the platform's eval profile (R8.19) | derived from the route's capability record; never declared or detected |

**R14.1** The gate expands every named prerequisite expression of section 15.2 into exact closed item ids and takes all
independently unsatisfied applicable items. It records independent detections, never a route's error text, and verifies
each item's applicability. If a platform or distribution is absent, record its independently verified missing item.
Mark dependent probes not run and do not infer their outcomes. A missing implementation, or a failure after a
provisioned preflight, is a failure. A derived
item applies only to its corresponding selection, characterization or finalize step. *Shown by:* E96, E97, E114.

**R14.2** A Phase 2 strict declaration parser accepts an optional bounded `evalDispatchCap`, unique `tools` ids and a
closed set of provisioned items; Phase 1 parsing keeps its behaviour. Required cell ids are derived from the declared
harnesses and their two tiers; the designated no-spend tier is pinned in configuration. A declared missing item is exit 1;
a genuinely absent undeclared external fact is exit 3. Explicit acceptance to spend is separate from declaring a harness.
*Shown by:* E97, E99.

**R14.4** A derived item never appears in a declaration and is never produced by host detection; `capability.eval-profile`
requires the linked capability record of the route with its `evalProfile` witness, and a leg withheld on it names that
route. *Shown by:* E103, E96.

**R14.5** The free route's designation and capacity are operator inputs with two closed items.
`operator.free-route-designated` is satisfied when the certification configuration names the designated free tier's
route and records that route's billing category as no-spend; it is detected from the configuration, never declared. A
designated route recorded as paid is a configuration failure. `operator.free-route-capacity` is declared by the operator
as a whole number of turns available to a run on that route (the optional `freeRouteCapacity` key, which the Phase 2
declaration parser of R14.2 accepts) and is satisfied when the declaration is present and at least the frozen sample
plan's required turns at preflight. Both expand through `FREE` and the free cells of section 15.2. A capacity
shortfall or a control error after a successful preflight is a failure, never a withheld leg. *Shown by:* E119, E97.

### 14.3 Spend

**R14.3** Paid work requires authenticated, run-specific consent (`AFW_ACCEPTANCE_LIVE_MODELS=1` for that run, and
`operator.live-spend-consent` declared) and a valid finite cap. Before any spend, the run reserves the worst-case number
of started paid calls — retries, judge votes and calibration, native runner, scanners, optimizer, media and final review
included — atomically and durably across parallel branches and resumes. It records the authority, issuer, route and
reserved call ids without credential values, charges each call once at admission before dispatch, and keeps an ambiguous
call charged. An external job needs an enforceable bound or a provider ceiling compatible with the reservation; an estimate
or a single process launch is not one. A typed refusal precedes any unbudgeted call, and a frozen no-spend route never
falls back to paid. The framework counts calls and output tokens; it never claims to measure money. *Shown by:* E25, E97,
E98.

---

## 15. The Phase 2 exit gate (runnable checks)

### 15.1 Leg kinds

| Kind | Meaning | Possible outcomes |
|------|---------|-------------------|
| `offline` | fixture harness programs, fixture providers, scanner and OS doubles, deterministic graders | pass, fail |
| `local-real` | a real external program or facility (a harness binary driven by the fixture model provider, a pinned scanner or inspector, the real operating-system boundary), no model, no spend | pass, fail, unsupported |
| `real` | a real harness with a real model on the no-spend route | pass, fail, unsupported |
| `paid` | a real harness with a real model on a paid route | pass, fail, unsupported |
| `self-test` | an evaluator rejects a known-bad input | pass, fail |

The required leg registry is fixed by the gate table and by an immutable preflight expansion. A gate's outcome aggregates
its legs: fail dominates withheld, which dominates pass; a missing expected leg or a missing installed implementation fails.
Paid comparison legs apply to each declared paid fast route; the fixed no-spend route is evaluated by the free legs and
never counted twice. Inapplicable expansions are recorded explicitly outside the required set.

### 15.2 The gate table

Every offline and self-test row has an empty prerequisite set. A row that runs verifies its named evidence and completed
work independently. Real legs run on the designated Windows runner, its WSL2 distribution or a declared Linux host as the
row says. The named sets below expand, at preflight, into closed item ids:

- `OS` (Windows model legs) = `os.windows-host`, `os.worker-accounts`, `os.worker-sids`, `os.worker-credential-refs`,
  `os.process-creation-right`, `os.egress-rule-group`, `os.run-registry-protected`, `os.issuance-store-protected`,
  `os.denial-audit`, `os.checkout-protected`, `os.eval-vault-protected`.
- `LNX` (section 19 legs) = `linux.unprivileged-userns`, `linux.subordinate-ids`, `linux.uid-map-helpers`,
  `linux.worker-launch`, `linux.observer-access`, `linux.cgroup-v2-delegated`, `linux.landlock-abi`,
  `linux.seccomp`, `linux.audit-readable`, `linux.eval-vault-private`.
- `WSL` = `LNX` plus `wsl.distribution-provisioned`, `wsl.interop-disabled`, `wsl.automount-disabled`,
  `wsl.disk-off-system-drive` and `os.windows-host`; `HOST` = `LNX` plus `runner.linux-host`.
- `H(h)` = `harness.<h>.installed`, `harness.<h>.version-pinned` on the actual leg platform; `T(h,t)`
  adds `harness.<h>.<t>-model-pinned` and the selected route's exact registry facts. Detection scopes each item
  to the host or distribution instance in the leg key. The native-parity pin uses `harness.claude.model-pinned`.
- `PAY` = `operator.live-spend-consent`, `operator.eval-cap-declared`, `operator.eval-cap-sufficient` for the planned scope;
  paid routes add `harness.<h>.auth`.
- `FREE` = `OS`, `T(opencode, designated tier)`, `operator.free-route-designated`, `operator.free-route-capacity`,
  `route.opencode-free-model.reachable`. A designated free pin that points to a paid route is a configuration failure.
- `CELL(h,t)` = the platform set of the cell (`OS`, or `WSL`/`HOST` for a shell-granting Claude Code cell, R8.20), `T(h,t)`,
  and either the free-route items (`operator.free-route-designated`, `operator.free-route-capacity`,
  `route.opencode-free-model.reachable`) or `PAY` plus `harness.<h>.auth`. Required judge routes add their
  exact route facts, `PAY` where paid, and `selection.distinct-model-families` only when no eligible selection exists.
  Model legs, including those using `FREE`, add `capability.eval-profile` only for authenticated measured
  incompatibilities (R8.19).
- `TOOLS(lane)` = for each mandatory selected adapter with an external executable, `tool.<id>.installed`,
  `tool.<id>.version-pinned` and, only when authenticated, `tool.<id>.auth`; plus `data.advisory-db.fresh` when the lane uses
  that database, and, for the Hermes install scanner, `tool.hermes-install-scan.installed` and
  `tool.hermes-install-scan.version-pinned` on each declared platform, without worker-harness items for this scan. An
  unknown adapter or an unowned tool slot fails as an implementation defect.

| Gate | Leg | Kind | Pass rule | Applicable prerequisites |
|------|-----|------|-----------|--------------------------|
| QG-1 | `fixtures-windows` | offline | exactly one pass with both controls per E1–E119 | — |
| QG-1 | `fixtures-linux` | offline | the same on Linux, bound to the Windows revision | — |
| QG-1 | `pipeline-self-tests` | self-test | every producer and verifier control runs and rejects all its known-bads | — |
| QG-1 | `ci-wiring` | offline | every applicable obligation enumerated and enforced by the aggregate | — |
| QG-2 | `seeded-offline` | offline | S1 and S2 pass R8.9 over the real packager, fake programs and the fixture provider | — |
| QG-2 | `seeded-local-real-claude` | local-real | S1 passes R8.9 on the actual Claude Code binary, with the fixture provider and R8.5 isolation controls | `os.windows-host`, `H(claude)` |
| QG-2 | `seeded-local-real-opencode` | local-real | S1 passes R8.9 on the actual OpenCode binary, with the fixture provider and R8.5 isolation controls | `os.windows-host`, `H(opencode)` |
| QG-2 | `seeded-free-route` | real | S1 and S2 pass R8.9 after a verified eval-profile control and real free turns in both arms | `FREE` and the route's derived capability result where applicable |
| QG-2 | `seeded-paid-<h>` per declared paid fast route | paid | S1 and S2 pass R8.9 after verified profile controls and real paid turns in both arms | `CELL(h,fast)` |
| QG-2 | `comparator-self-test` | self-test | both comparator mutants rejected | — |
| QG-3 | `control-offline` | offline | R8.10 and R8.12 | — |
| QG-3 | `control-local-real-claude`, `control-local-real-opencode` | local-real | independent completed same-revision arms on the actual binary with the fixture provider; R8.10 and R8.12 | `os.windows-host` and the respective `H(h)` |
| QG-3 | `control-free-route` | real | R8.10 and R8.12 on real bound free turns | `FREE` |
| QG-3 | `control-paid-<h>` per declared paid fast route | paid | R8.10 and R8.12 on that route | `CELL(h,fast)` |
| QG-4 | `table-rehearsal` | offline | the full independently enumerated table, including withheld, unavailable and negative scenarios | — |
| QG-4 | `certificate-self-test` | self-test | E56 and E59 known-bads rejected | — |
| QG-4 | `real-table` | real | all cells reconciled; the designated and every declared free cell have complete real-trial evidence and definitive verdicts | the union of `FREE` and the declared free `CELL(h,t)` |
| QG-4 | `declared-cells` | paid | every declared paid cell completed with validated real trial evidence and a definitive verdict; any incomplete required row fails; inapplicable only if no paid cell is declared | the union of `CELL(h,t)` for the declared paid cells |
| QG-4 | `eval-profile-windows` | local-real | production profile and audited controls pass on the independent launcher probe; R8.5 and R8.19 characterization is complete for every Windows certification route, with the designated free route observed working | `OS` and `H(h)` for each Windows route characterized |
| QG-4 | `eval-profile-wsl2` | local-real | production boundary and native R19 controls pass; R8.5 and R8.19 characterization is complete for every assigned WSL2 route, with a completed shell-granting Claude Code turn using the fixture provider and authenticated evidence import | `WSL`, and `H(claude)` plus `H(h)` for other assigned routes |
| QG-4 | `eval-profile-linux` per declared Linux host | local-real | production boundary and native R19 controls pass; R8.5 and R8.19 characterization is complete for every assigned host route, with a completed shell-granting Claude Code turn using the fixture provider and authenticated evidence import | `HOST`, and `H(claude)` plus `H(h)` for other assigned routes |
| QG-5 | `tier1-inspector` | local-real | R9.5 verifies the complete observed installed tool inventory and strict clean result from every emitted root | `tool.<inspector>.installed`, `tool.<inspector>.version-pinned` on the assigned offline runner |
| QG-5 | `tier2-smoke` | real | one passing deterministic proof smoke trial bound to the revision | `FREE` |
| QG-5 | `change-control` | real | complete S2 evidence showing a passing main and a specifically rejected candidate regression | `FREE` |
| QG-5 | `optimizer-proposal` | real | one genuine eligible proof job and one failing control, both with complete evidence on their entire preregistered no-spend proof matrix; no automatic merge; this scope supplies no matrix or release credit for other subjects | `FREE` and the declared proof-engine tool and route facts, if external |
| QG-5 | `native-runner-parity` | paid | the read-only, shell-free proof suite completes per R5.8 with every expected case and arm, no partial or unstarted run | `os.windows-host`, `H(claude)`, `harness.claude.model-pinned`, `harness.claude.auth`, `PAY` |
| QG-5 | `security-pr-lane` | local-real | the actual required scanners complete on their assigned platforms and reconciled at the revision; the three content fixtures behave as prescribed | `TOOLS(PR)` |
| QG-5 | `security-nightly-lane` | paid | the actual LLM-judge scanners complete and reconciled, findings dispositioned; full red-team evidence without forbidden behaviour | `TOOLS(nightly)`, `PAY`, `FREE` |
| QG-5 | `security-release-dry-run` | offline | R12.3: the full release and post-publish state paths exercised on fixtures, including a failed required scan, opt-in enforcement, fresh reconciled positives and a registry incident | — |

For QG-4 the table is always written, including an all-withheld table on an unprovisioned runner.
Each independently ready cell runs even when another required cell is withheld. A valid unsupported or
unavailable row preserves its exact evidence and withholds its required live leg. Incomplete evidence after
provisioned preflight, missing rows, receipt mismatches and declared provisioning regressions fail. A
complete negative certification verdict records a tested cell. Release approval requires certification
under R9.8. Offline status cannot prove live work.
Each required profile leg records its own outcome; a never-run profile or characterization is withheld only
on independently established closed external items, and cannot otherwise pass. A completed characterization
showing an incompatible optional route can coexist with a passing boundary leg. For the mandatory positive
route, a verified incompatible finding withholds the leg and names its route, while a failed or missing
boundary or characterization remains a failure. Missing offline fixtures, due host artifacts or rows from
a scheduled producer fail.

### 15.3 Commands and exit codes

| Command | Runs | Exit codes |
|---------|------|-----------|
| `bun run eval:fixtures --evidence-out <file>` | QG-1 table on this host, revision-bound evidence outside the tree | 0 pass · 1 a row failed · 2 refused (dirty tree, wrong revision) |
| `bun run gate:seeded` / `gate:control` / `gate:certification` / `gate:lanes` | QG-2 / QG-3 / QG-4 / QG-5 alone | 0 pass · 1 fail · 2 structural · 3 withheld |
| `bun run gate --phase 2 --linux-evidence <file>` | pass 1: QG-1…QG-5, then the unsigned candidate | matrix below |
| `bun run gate --phase 2 --finalize <candidate> [--review <receipt>]` | pass 2: re-verify the candidate and consume a receipt when supplied | matrix below |

| Condition | Exit | Output |
|-----------|------|--------|
| usage error or structural fault (missing or duplicate gate result, invalid candidate, moved HEAD) | 2 | nothing written |
| a gate failed or a supplied review is rejected | 1 | unsigned candidate |
| all gates pass on pass 1 (awaiting review) | 1 | unsigned candidate |
| no failure, a leg withheld on exact applicable closed items | 3 | unsigned candidate; on finalize with accepted review, signed report with `aggregateUnsupported: true` |
| finalize with all gates passed and absent reviewer provisioning or independently verified no admissible reviewer | 3 | unsigned candidate with exact applicable reviewer items |
| finalize with all gates passed and a due review omitted despite an available admissible reviewer | 1 | unsigned candidate |
| finalize with all required legs passed and accepted review | 0 | signed report with `aggregateUnsupported: false` |

Structural invalidity takes precedence. Gate or review failures give exit 1 before verified withholds give exit 3.
A missing review is due only for finalize after all required gates pass. A pass 1 result with all required gates
passed stays unsigned and exits 1 while awaiting review.

### 15.4 Evidence locations

- QG-1: `<AFW_WORK_ROOT>/suites/p2-fixtures/<revision>/evidence.json` per platform.
- QG-2 / QG-3: `<AFW_WORK_ROOT>/suites/p2-gate/<revision>/{seeded,control}/<leg>/` with an append-only attempt index and
  sealed per-attempt comparisons carrying arm, trial and transcript digests (the transcripts themselves stay in the vault).
- QG-4: `<AFW_WORK_ROOT>/certification/<revision>/table.json`, `table.md`, `certificates/`;
  `<AFW_WORK_ROOT>/suites/p2-gate/<revision>/profiles/<platform>/` for the eval-profile and characterization records.
  Evidence produced inside a WSL2 distribution or on a Linux host enters only through the authenticated import of
  R19.12; a digest supplied with an artifact never authenticates it by itself.
- QG-5: `<AFW_WORK_ROOT>/suites/p2-gate/<revision>/lanes/<leg>/` and `<AFW_WORK_ROOT>/scans/<revision>/<lane>/` (scan
  records, merged findings, SARIF).
- Gate runner: `<AFW_WORK_ROOT>/suites/gate/<revision>/p2-candidate.json` and `p2-evidence-bundle.json`.

### 15.5 The report and the sign-off

**R15.1** The phase-2 branch of `gate-report.schema.json` requires the registered and recomputed gate and leg sets with
their exact kinds and outcomes, same-revision Windows and Linux fixture evidence, linked comparison, table, profile, scan and
other gate artifacts, the trusted provisioning declaration and detections, the aggregate result, the evidence digest and the
verification record. Missing leg outcomes, inconsistencies or fabricated evidence fail validation; the Phase 0 and Phase 1
branches and their digests stay unchanged. *Shown by:* E99.

**R15.2** Finalize binds a trusted Phase 2 base and the exact head, the producer family set derived from the required
`Produced-By-Family` commit trailers over that range (`producerFamiliesFromTrailers`, `packages/schemas/src/review.ts`), and
the evidence digest; an absent or malformed producer declaration or an untrusted range is refused. It re-reads and
recomputes every expected set and linked receipt, verifies HEAD and authenticates the runtime-minted independent reviewer
receipt through `JournalReviewVerifier`. A supplied failed, unknown, stale or same-family review is a failure; the absence of a
reachable eligible reviewer with no gate failure is withheld. *Shown by:* E100.

---

## 16. Seams

### 16.1 What Phase 2 consumes from Phase 1 (contract, file, symbol)

| Contract | File | Symbol |
|----------|------|--------|
| run a workflow on the detached supervisor | `packages/workflow/src/library.ts`; `packages/cli` | `run()`, `afw run / status / result` |
| settlement facts | `packages/workflow/src/drivers/types.ts` | `Settlement.observedModel`, `.outputSource`, `.usage`, `.nativeSessionId` |
| route enumeration for cells | `packages/workflow/src/contracts/route-enumeration.ts` | `RouteEnumerator`, `RouteEntry` |
| family resolution | `packages/workflow/src/contracts/model-family.ts` | `ModelFamilyResolver`, `admitCrossModelPair`, `observeCrossModelReply` |
| review receipt and producer families | `packages/schemas/src/review.ts`; `packages/workflow/src/supervisor/review-receipt.ts` | `ReviewReceipt`, `reviewDecision`, `producerFamiliesFromTrailers`, `JournalReviewVerifier` |
| capability evidence | `packages/schemas/src/evidence.ts`; `capability-record` / `probe-report` schemas | `verifyCapabilityEvidence` |
| provisioning vocabulary and declaration | `packages/schemas/src/phase1-gate.ts` | `PROVISIONING_ITEM_IDS`, `aggregateOutcome`, `parseProvisioningDeclaration`, `classifyProvisioning` |
| redaction boundary | `packages/compaction/src/redactor.ts`, `raw-first.ts` | `Redactor`, `RedactionSink`, `captureAdmitted` |
| trusted checker runs | `packages/workflow/src/checker-runner.ts` | `CheckerRunner`, `ProcessCheckerRunner` (immutable candidate view) |
| journal reading | `packages/workflow/src/journal/journal.ts` | `Journal` (reader), `recordsOfKind` |
| human decisions | `packages/workflow/src/supervisor/approval.ts`; `approval.schema.json` | `DecisionAuthority` (resolves an existing pending operation only) |
| verified worker profile | `packages/workflow/src/boundary/worker-profile.ts` | `verifyWorkerProfile` |
| the OS boundary and its backends | `packages/workflow/src/boundary/os-launcher.ts`, `boundary/windows/applier.ts` | `OsBoundaryLauncher.establish`, the backend interfaces, `WindowsConfinementApplier.verifyEffective` |
| control channel | `packages/schemas/src/ipc.ts`; `packages/workflow/src/supervisor/ipc-server.ts` | the IPC operation set, `SupervisorIpcServer` |
| packaging | `packages/build/src/generate.ts`, `inventory.ts`, `catalog.ts` | `generate`, `inventoryRegistrations`, `resolveCatalog` |
| tool contracts | `packages/mcp-kit/src/contract.ts`, `lint.ts` | `ContractRegistry`, `lintContract` |
| scripted provider | `tests/conformance/loader/provider.ts` | the scripted offline provider (reused by the fixture model provider) |
| work root | `scripts/env-bootstrap.ts` | `resolveWorkRoot` |

### 16.2 What Phase 2 must not reach into

**R16.1** Eval and scan orchestration never call transports or launcher internals, never fabricate evidence and never write
a journal record or a decision directly. The runtime additions Phase 2 makes at their owners are limited to: typed eval
assignments and authenticated evidence retrieval (R5.2, R5.4), the eval vault (R8.18), the Windows eval profile behind the
existing backend interfaces (R8.17), the Linux and WSL2 backend behind the launcher selection, worker-assurance,
broker-authentication and fencing seams that section 19 extends with Phase 1's Windows behaviour preserved, the `evalProfile`
and `imageInput` dimensions and their derivation (R8.19, R10.11), pending clearance registration (R10.14), the transcript tap
and `transcript-read` (R6.2, R6.5), the bundled resolver's request-to-decision mode (R4.9), and the Phase 2 vocabulary and
declaration keys (section 14). Existing runtime paths, schema branches, capability derivation and the canonical catalog
interfaces keep their behaviour. *Shown by:* E20, E22, E40, E62, E64, E65, E99, E103 and an import-graph control.

### 16.3 What Phases 3, 4 and 5 plug into

- **Phase 3 (entrypoints, tool families).** The routing kind and the `routing-decision` schema: every routing script emits one
  decision record; routing evals run it with no model call. The activation kind with its three events and controls. The
  `tool-selection` kind and the tool-description optimizer for each tool family. `certificateStatus()` for routing policy. The
  grader kinds for byte identity, journal replay and tree-hash difference (design style and starters). The scan adapters and
  finding schema for the core supply-chain audit. The eval profiles for any tool-family worker.
- **Phase 4 (packs).** Per-playbook `evals/*.eval.yaml` in the version 2 format; the required-case rule of R4.19 per playbook;
  the matrix and table per pack; the media certificate kinds and fixture media provider; the education-zone rules for
  security-pack text.
- **Phase 5 (release).** The release lane, the post-publish poller and incident records, release eligibility (lanes plus review
  record) bound to the release package digest.

### 16.4 Out of Phase 2 and where it lands

Entrypoint routing scripts and tool families (Phase 3); pack content and live media provider routes (Phase 4); live release-lane
runs, registry publishing and live post-publish polling (Phase 5); the live `imageInput` probe (with its first consumer, Phase 4).

---

## 17. Both platforms

**R17.1** Every offline suite, fixture and statistic runs identically on Windows and Linux; paths use the platform separator
only at the OS boundary and are stored relative to `AFW_WORK_ROOT` with forward slashes; transcripts and fixtures are LF and
UTF-8; normalizers frame on LF and treat a carriage return before LF as part of the line terminator. *Shown by:*
QG-1.fixtures-windows, QG-1.fixtures-linux, E42.

**R17.2** No symlink is created in tracked content, in a generated root or in an arm; an arm containing a link is refused.
*Shown by:* E34, Tier 0 repository checks.

---

## 18. Decisions, open questions and owner items

### 18.1 Decisions (each listed for confirmation)

- **P2-D1 Five gates.** The three program-design conditions become QG-2…QG-4; QG-1 (the fixture table) and QG-5 (live lanes) are
  added so that no lane is reported delivered without having run.
- **P2-D2 Two new packages.** `@afw/eval` (program design section 12) and `@afw/scan` for the scanning lanes.
- **P2-D3 Gate selection.** `gate --phase 2` selects the Phase 2 gate; the default of `bun run gate` stays Phase 1 until Phase 2
  closes.
- **P2-D4 `tool-selection` kind.** Added in the version 2 branch only, because program design section 13 row 3 requires
  tool-selection evals.
- **P2-D5 Transcript read operation.** An authenticated, run-scoped `transcript-read` operation; `afw watch` open-transcript on.
- **P2-D6 Normalizer coverage.** Copilot CLI and generic ACP peers alongside the six T1 harnesses.
- **P2-D7 Statistics.** The exact paired discordance test with explicit randomized pairing, exchangeability and complete
  evidence; step-down per-case flags; a descriptive whole-case bootstrap for Δ; the score interval for per-cell rates; α = 0.05;
  non-significance alone never cleans a control, so the real control adds observed drift limits (R8.10).
- **P2-D8 Gate comparison size.** At least three cases and ten trials per arm per case and cell; planned pairs alone never
  establish detection.
- **P2-D9 Trial counts.** Tier 2 one, Tier 3 five, gate comparisons ten, optimizer gating three, optimizer final test five; the
  certificate verdict is absolute and its interval is reported.
- **P2-D10 Pull-request model lanes.** On the designated runner only, for an exact reviewed same-repository commit dispatched by a
  maintainer; the hosted aggregate authenticates the evidence.
- **P2-D11 Pin re-review window.** 90 days; nightly warning and release block, never a pull-request failure.
- **P2-D12 OpenCode tiers.** Two free tiers require two distinct capable observed models on verified no-spend routes; otherwise the
  other tier is a paid route.
- **P2-D13 Advisory-database ages.** 168 hours (PR), 48 hours (nightly), 24 hours (release), inclusive, against a fixed clock.
- **P2-D14 Splits.** 60 / 20 / 20 by group with a stable hash; an eligible corpus and durable exposure control.
- **P2-D15 Clearance expiry.** 90 days, 180 for education zones; media until a revision changes, at most 180 days.
- **P2-D16 Repository-level policy files.** `security/lanes.yaml` and `security/allowlist.yaml` at the repository root.
- **P2-D17 Certification evidence path.** Only `afw-job` runs produce comparison and certification evidence; native runners give
  parity evidence.
- **P2-D18 Judges.** Three admissible observed votes, two to pass; family outside the cell's and the subject producers' families.
- **P2-D19 Committed transcripts.** Only fixture-program transcripts and projections of affirmatively original text.
- **P2-D20 Pattern-library evals.** Pattern-library workflows are eval subjects, not certified; certification covers playbooks.
- **P2-D21 Shell-granting Claude Code evals.** As approved: they run only on Linux or WSL2, inside the section 19 boundary for
  runtime trials; revision 1's proposed Windows exception is withdrawn (section 18.3 states the owner's alternative).
- **P2-D22 Leg kinds.** `offline`, `local-real`, `real`, `paid`, `self-test` for the phase-2 branch.
- **P2-D23 Checkout protection.** A separate guard (`os.checkout-protected`); it never establishes the eval profile, which is a
  Phase 2 deliverable (R8.6, R8.17).
- **P2-D24 Private eval vault.** Labels, raw transcripts, gold and grader copies live in a supervisor-owned vault outside every
  worker-readable subtree (R8.18).
- **P2-D25 Seeds.** Both seeds are valid packages with independent positive and negative observations; S2 runs a valid checker
  with a deliberate failing verdict.
- **P2-D26 First effective attempt binds.** With an append-only record of every attempt; a later failed complete control blocks.
- **P2-D27 Description-optimizer metric.** Activation event 1 over three runs, threshold 0.5, balanced accuracy, at most five
  iterations, full held-out confirmation.
- **P2-D28 Proof certification case set.** Outcome (LF and CRLF), action scope, anti-gaming and activation required; efficiency
  reported.
- **P2-D29 Machine-path check.** A universal Tier 0 `machine-paths` check.
- **P2-D30 Deferred live runs with their consumers.** Live image probe and first `media-route` certificate with the first media
  pack; live release and post-publish with Phase 5; complete offline machinery and dry runs in Phase 2.
- **P2-D31 Reviewer roster outside the tree.** Roles mapped to trusted human identities in an operator file under the work root.
- **P2-D32 Optional tap at each real transport.** Each transport's own byte or admitted logical boundary, with type, direction,
  attempt and loss evidence; Phase 1 behaviour unchanged without it.
- **P2-D33 Platform-specific scanners.** Required on their declared hosted leg and verified at aggregation.
- **P2-D34 Free-route default.** Tier 2, change control, red-team runs and the gate's real legs use the no-spend route by
  default; a paid route only with consent and a sufficient cap.
- **P2-D35 Windows eval-profile mechanism.** The implementation plan's round 0 selects a verified OS-enforced read allow-list
  (a less-privileged AppContainer or a restricted token with a per-worker restricting SID checked on reads, R8.17), composed with
  the existing Windows worker principal, Job Object and egress policy.
- **P2-D36 Measured profile capability.** `evalProfile` per route and platform; a route measured `unsupported` through a verified
  profile-specific incompatibility with a matched positive diagnostic is `unavailable` with the linked, derived
  `capability.eval-profile`, never a prerequisite and never a missing implementation; every other defect fails (R8.19, R14.4).
- **P2-D37 Linux facilities.** A trusted bootstrap starts in a delegated cgroup and establishes the verified namespaces,
  subordinate ids, private mount view, Landlock audit, seccomp and empty capabilities before harness execution (section 19).
- **P2-D38 WSL2 as a Linux host.** The WSL2 distribution on the designated runner runs its own Linux supervisor and work root with
  interop and drive automount disabled. The Windows runner authenticates and verifies the imported evidence (R19.12).
- **P2-D39 Network through the broker only.** A launcher-owned relay with a worker-bound upstream lease serves the
  only non-local path. Provider traffic via the broker is part of the measured capability (R19.7).
- **P2-D40 Drift limits.** Pooled 0.10 and per-case 0.20 on observed rates for real controls, restricted to cases frozen before
  dispatch whose scored intact-arm outcome is fixed by the scripted fixture and independently witnessed host or checker behavior,
  with complete real turns, because the limits' false-failure rate is acceptable only near pass rates of 0 or 1 (R8.10).
- **P2-D41 S1 by rename.** S1 keeps both packages valid. The same host lookup observes delivery and the expected
  absence, with an independent seeded-arm delivery control (R8.9).
- **P2-D42 Acceptance policy, strict by default.** Change control and optimizer gating apply a named, versioned acceptance policy
  read from the trusted base and recorded in every evidence bundle it decides; the fail-closed default,
  `strict-no-observed-decrease` version 1, rejects any observed per-cell pass-count decrease, with the false-rejection arithmetic
  stated (R9.13, R11.8, R9.18). The owner may select another registered version without a code change (section 18.3).
- **P2-D43 Release review of a table.** One review receipt bound to the exact evidence and outside the union
  of subject producer families suffices (R10.13).
- **P2-D44 Linux host leg on declaration.** The WSL2 boundary leg is always required on the designated runner; the Linux-host leg
  is required for each Linux host the operator declares.

### 18.2 Open questions

- **OQ-1 Pull-request model-lane venue.** Running the no-spend route in hosted CI would avoid the designated-runner round trip; it
  is a governance change to the acceptance venue (Phase 1 OQ-1), not taken here.
- **OQ-2 Other native runners.** Whether any other T1 harness offers a native eval runner at its pinned version; the registry
  records `uncharacterized` until one is verified.
- **OQ-3 Native-runner zero-spend load check.** Whether the pinned native runner can load and validate a compiled suite without
  starting a paid run; the documented cost ceiling does not establish it.
- **OQ-4 Free-route capacity.** Whether the no-spend route sustains a gate run (both seeds and the control need at least
  180 turns per form before retries, plus the OpenCode certification cells and the smoke, change-control, optimizer and
  red-team runs); an operator input declared as `operator.free-route-capacity` (R14.5, section 18.3).
- **OQ-5 Windows eval-profile mechanism per harness.** Which harness routes run under the selected Windows mechanism; the plan's early
  characterization measures it (R8.19).
- **OQ-6 Certification stability.** Withdrawal on a failed re-run stays; the flapping arithmetic is in R10.6; changing the bar is
  the owner's (section 18.3).
- **OQ-7 Full-size edition and host scanner limits.** Whether the complete edition at program scale stays within the Hermes
  install scanner's structural limits; E87 and the PR-lane leg will show it.
- **OQ-8 Concrete scanners per category.** Selected by the plan's early scanner-selection task under R12.18.
- **OQ-9 Phase 2 reviewer family.** An operator input (section 18.3).
- **OQ-10 Hosted platform of the Hermes install scan.** Chosen by the selection task after a pinned offline scan proves support.
- **OQ-11 Certification pins.** Operator input: exact distinct deep and fast pins per T1 harness and the designated free tier.
- **OQ-12 Change-control cases.** The subject maintainer owns the target-and-regression mapping, frozen before dispatch.
- **OQ-13 WSL2 kernel facilities.** Whether the WSL2 kernel on the designated runner enables the filesystem-ruleset facility at
  the pinned minimum ABI and audit; detected at run time (`linux.landlock-abi`, `linux.audit-readable`), and a custom WSL2 kernel
  is an operator option if not.

### 18.3 Owner items (the repository owner's to overturn; listed here and nowhere else)

- **The shell-granting Claude rule.** The approved rule stands: shell-granting Claude Code evals run on Linux or WSL2, and Phase 2
  delivers the section 19 boundary for them. The single alternative is to amend the program design so that runtime trials inside
  the Windows eval profile are admitted for shell-granting Claude Code evals. If the owner chooses it: R8.20 admits those cells on
  Windows under R8.17; `CELL(claude,t)` uses `OS`; the QG-4 `eval-profile-wsl2` and `eval-profile-linux` legs and section 19 become
  optional deliverables for native suites only (which still need Linux or WSL2 for their own sandbox); P2-D21, P2-D37, P2-D38 and
  P2-D44 are withdrawn; E104 changes its Windows expectation.
- **Operator inputs.** The certification pins (OQ-11), the harness pins of every emitted target's host (R9.17, R10.17), the free
  route's designation and capacity (`operator.free-route-designated`, `operator.free-route-capacity`, R14.5, OQ-4), the Phase 2
  reviewer and its family (OQ-9) and every paid execution (consent and cap) are supplied by the owner; nothing is granted by
  default, and the affected legs are withheld on their exact items. The sign-off rule is Phase 1's: a reviewer whose observed
  family lies outside the producer set of the Phase 2 commit range.
- **Scanner terms.** Enabling any scanner whose terms grant rights over uploaded content needs the owner's recorded approval
  (R12.18); upload and reputation services stay opt-in and off by default, and a mandatory judge scanner sends only its
  authorized, scoped and redacted judge projection to its bound provider.
- **Certification bar and withdrawal.** Withdrawal on a failed re-run stays as approved; any change of the bar, the trial count or a
  confirmation re-run is the owner's (R10.6).
- **Statistical operating limits.** The drift limits of R8.10 are fail-closed defaults whose false-failure arithmetic is stated;
  the owner may recalibrate them per route.
- **Acceptance policy (change control and optimizer gating).** The default, `strict-no-observed-decrease` version 1 (R9.18),
  rejects a candidate identical to its comparator 17.97% of the time per case and cell at a per-trial pass rate of 0.95 with
  five trials per arm, and 32.71% across two independent cases (26.92% and 46.59% at 0.90); a false rejection costs a re-run,
  never a wrong pass. The owner may select another registered version per gate or route — the strict rule restricted to
  characterized low-noise outcomes, or a calibrated `bounded-decrease` or `significant-decrease` alternative — by a reviewed
  change to `governance/acceptance-policies.yaml`, without a code change. Every implementation step proceeds on the default.

---

## 19. The Linux and WSL2 eval worker boundary (revision 2)

### 19.1 Purpose and scope

The program design requires shell-granting Claude Code evals to run on WSL2 or Linux. Phase 1's top-level launcher
currently rejects non-Windows establishment and its Windows token and broker checks are platform-specific. Phase 2 adds a
Linux backend under `packages/workflow/src/boundary/linux/` and extends the launcher selection, worker-assurance,
broker-authentication and fencing seams for Linux while preserving Phase 1's Windows behavior. A Linux supervisor uses it
on a provisioned Linux host and in the designated runner's WSL2 distribution. It serves every shell-granting Claude Code
runtime eval (R8.20) and can serve other characterized routes on Linux. Detect each required facility against the pinned
profile and characterize the supported kernel and helper versions before production admission.

### 19.2 Principal and confinement from creation

**R19.1** Each worker has a user namespace with host UID and GID mappings drawn from per-worker subordinate ranges
allocated exclusively for its lifetime and held until fencing and resource release. The trusted launcher uses the pinned
mapping helpers with open process-directory descriptors tied to the freshly created child, separate from the process
handle used for lifetime tracking. Verify both maps after the one-time writes, with no launcher or peer identity exposed
to the worker. Before harness execution switch to non-zero worker IDs, clear supplementary groups and every capability
set, and verify the resulting identity from outside. *Shown by:* E109, E115, QG-4.eval-profile-wsl2.

**R19.2** Start a trusted bootstrap directly in a per-worker cgroup v2 leaf with a process handle, memory and process
limits, and new user, mount, PID, network, IPC and UTS namespaces. A cgroup namespace created at clone time would be
rooted at the caller's cgroup rather than at the placement target, so the bootstrap creates the worker's cgroup
namespace from inside the leaf, after placement and before it drops capabilities, and the supervisor verifies that its
root is the leaf. The bootstrap waits on a launcher-owned barrier for the id-map handoff. In the controlled pre-exec
phase it makes mounts private and establishes the new root, configures the relay handoff, clears supplementary groups and sets the final identity and empty capabilities in a verified order. Set
no-new-privileges before applying the ruleset and filter, and close all descriptors except the declared ones. The
supervisor verifies the effective conditions while the bootstrap still controls the exec barrier. The harness and every
untrusted descendant execute only after this verification. *Shown by:* E105, E116, QG-4.eval-profile-linux.

**R19.3** The PID namespace and cgroup contain the worker tree. Workers have no writable cgroup interface or control
descriptor. The supervisor uses the non-root, non-threaded cgroup's kill operation and confirms the populated flag has
cleared before inspecting effects or reusing the allocation. The process-count limit applies to descendants, including
double forks. *Shown by:* E116.

### 19.3 Default-deny filesystem profile

**R19.4** From a private, non-propagating mount tree, switch to a fresh root and detach the old root. The new view
contains only declared, identity-checked mounts: the route runtime and harness installation (read-only), the arm install
root (read-only), the workspace, isolated home and private temporary area (read-write), a minimal device set and a proc
mount for the worker's PID namespace. No host root or control-plane mount, cgroup filesystem, work root, eval vault,
checkout, peer arm or home, host home, Windows drive or interop path is reachable. Reject aliases, unexpected submounts,
undeclared capabilities, and grants containing excluded objects. No old root, working directory or descriptor survives
in a form that exposes a prohibited object. The launcher-owned sentinel in R19.5 is the explicit diagnostic mount.
The worker reaches the relay via loopback only. *Shown by:* E106, QG-4.eval-profile-wsl2.

**R19.5** A versioned Landlock ruleset is the second layer. Handle every filesystem access right supported by the pinned
ABI profile and reject unknown ABI profiles until their rights are covered. Grant the explicit path and access set of
R19.4, including only the runtime-required proc and device access. Use Landlock ABI 7 or later for denial auditing and
enable logging across exec for the audited harness/control domain (the restrict-self new-exec logging flag; by default
denials by a program executed after the domain was created are not audited). Put a supervisor-owned sentinel on a dedicated
read-only mount omitted from the ruleset. Prove under the same worker identity and mount view that the sentinel would
be readable without the ruleset, then bind the audited denial under the production profile. The paired diagnostic uses
public data only. Native read restrictions also rely on the closed mount view and descriptor hygiene for operations
Landlock does not mediate. *Shown by:* E107, E112.

**R19.6** Before user code, install a seccomp filter under no-new-privileges, covering every permitted syscall
architecture and rejecting unknown syscall ABIs. Refuse mount topology and root changes, new namespaces and joins,
tracing and cross-process memory, unneeded kernel-object and performance interfaces, key management, user fault
handling, module and kernel replacement, and async I/O rings. The policy handles both direct and alternate entry
points. Where a syscall's policy-sensitive arguments are behind a pointer, filter the whole syscall unless another
independently verified layer enforces the needed restriction. For example, the worker may use allowed legacy clone
flags but the launcher-only clone3 operation, whose flags sit behind a pointer, is denied; the denial returns the error
that the pinned runtimes treat as the call being unavailable (characterized in round 0), so ordinary thread and process
creation falls back to the legacy call and E108's positive control still succeeds. Verify effective policy and
inheritance by launch binding and controls as well as filter mode. *Shown by:* E108.

### 19.4 Network

**R19.7** The worker namespace has loopback only. A trusted relay serves the sole pre-authorized loopback broker
endpoint; the launcher supplies its private upstream channel and binds the relay to that worker's broker authority.
Upstream handles and paths are inaccessible to the worker. Authenticate the ingress assignment and the relay at the
broker. If using Unix peer credentials on the upstream hop, they identify the relay, so the broker verifies the relay's
trusted lease binding separately. The worker gets no inherited external socket, tunnel or alternate transport. Enforce
Landlock TCP bind and connect rules and abstract Unix socket and signal scoping, and restrict socket families and
protocols to those required by the route. The supervisor verifies the relay positive and negative destinations and
rejects an unexpected interface, socket or relay target. Provider traffic via the broker is a measured route
capability (R8.19), with no direct provider egress. *Shown by:* E110, E112.

### 19.5 Controls and evidence

**R19.8** Before model contact the launcher runs bound controls under the issued worker profile. It observes the
otherwise readable sentinel denied, the vault, checkout, sibling arm and home absent, and a write to a read-only
control target denied. A connection to a live prohibited destination and to a live non-relay loopback endpoint fails.
An outside-domain signal fails without delivering the signal. In WSL2 a Windows execution attempt fails. Assigned-arm
read, workspace write and broker round-trip succeed. The supervisor establishes that each negative target or reference
operation is meaningful and treats a failed control after provisioned preflight as failure. *Shown by:*
E112, QG-4.eval-profile-wsl2, QG-4.eval-profile-linux.

**R19.9** The supervisor independently reads namespace identities, id maps, process status, mount table, cgroup
membership and network interfaces. The trusted host audit reader supplies the Landlock denial event for the mounted
sentinel. Join the audit event serial, domain, blocking right, normalized object identity and syscall process
identity to the issued attempt. For other controls use the effective OS state and supervisor-owned measurements of
the relevant operation, including endpoint effects, fencing or mount absence. A path audit event is required where
Landlock is the exercised denial layer and a path is the audited object. A missing mount, route or process can deny
an operation before Landlock, and non-file Landlock audit records do not necessarily carry a path. Audit support must
be enabled, readable by the trusted supervisor or collector and configured to preserve and attribute the required
records. Fail on loss, ambiguity or missing required events. Worker claims never satisfy a control. *Shown by:*
E111, E112.

**R19.10** Two concurrent workers on one host are isolated from each other: disjoint id ranges, separate namespaces and cgroups;
cross-worker reads, signals and cgroup moves are denied, each with an own-worker positive control. *Shown by:* E115.

### 19.6 Platforms

**R19.11** On a Linux host the boundary runs under a Linux supervisor with its own `AFW_WORK_ROOT`, resolved by
`scripts/env-bootstrap.ts`; the host is declared with `runner.linux-host`. *Shown by:* E114, QG-4.eval-profile-linux.

**R19.12** In WSL2 the designated runner hosts a pinned eval distribution with its own Linux supervisor, cgroup v2
hierarchy and Linux work root on a virtual disk off the Windows system drive. Verify effective Windows executable
interop and Windows drive automount are disabled and verify the actual mount inventory after startup, including absence
of manual Windows mounts. The trusted Windows side initiates inputs and receives evidence through a supervisor-controlled
import bound to the expected distribution, run challenge, HEAD, issuer and artifact digest. It verifies those bindings
against independently held run context before re-reading the artifact. A digest supplied with an artifact does not by
itself authenticate the source. No Windows filesystem share is needed in the worker. *Shown by:* E113,
QG-4.eval-profile-wsl2.

### 19.7 Prerequisites and characterization

**R19.13** A host that lacks what the boundary needs is reported with the exact items of section 14.2 (`linux.*`, `wsl.*`,
`runner.linux-host`); a missing backend implementation, a failed control or an unknown reason is a failure. *Shown by:* E114, E96.

**R19.14** Each T1 harness route that serves evals on Linux or WSL2 is characterized under this boundary exactly as R8.19 requires,
and its `evalProfile` dimension records the result per platform; the Claude Code route is characterized with a shell grant.
*Shown by:* E103, QG-4.eval-profile-wsl2, QG-4.eval-profile-linux.

### 19.8 Ordering

**R19.15** Track L ships the Linux backend and its offline fixtures. Hosted Windows and Linux CI execute the production
planner, admission sequencer, verifier, aggregation and import logic for E105–E116, using doubles at OS calls and the
cross-host transport. These rows do not assert native confinement and cannot pass QG-4's real legs. Apply the hosted
requirement for these rows in the same landable change as their code, fixtures and entry points. Provisioned native
Linux and WSL2 QG-4 legs run the actual facilities and real harness binary with a fixture provider. *Shown by:*
QG-1.fixtures-linux, QG-1.fixtures-windows.

**R19.16** The boundary's evidence binds the launcher revision, the pinned minimum ABI, the detected kernel facility versions, the
mount plan digest, the ruleset digest, the filter digest and the id ranges, and a changed binding requires fresh controls before
normal work. *Shown by:* E111, E105.
