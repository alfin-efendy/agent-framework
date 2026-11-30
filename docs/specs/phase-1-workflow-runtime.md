# Phase 1 — Workflow runtime (detailed spec)

Status: detailed specification for Phase 1 (2026-11-30). Derived from the approved
program design `docs/specs/2026-11-28-afw-program-design.md` (hereafter "the program
design"): section 13 row 1 and its exit gate, the workflow-runtime sections (4.1
through 4.10), the driver and capability contract (4.2), the consistency machinery
(3.1) and the efficiency layer (3.3). It builds directly on the proven Phase 0
foundation `docs/specs/phase-0-foundation-and-architecture-proof.md` (hereafter "the
Phase 0 spec") and reuses its wave/owned-path discipline. This document is a design
document: it specifies what Phase 1 delivers, why, and the exact, testable contract
for each component. It writes no implementation code; the companion
`docs/plans/phase-1-implementation-plan.md` is the separate task breakdown.

The repository is `agent-framework`, Apache-2.0, original work only, Windows and
Linux both first class. This spec names no version numbers, model ids or
machine-specific paths: those live in `scripts/pins.json` and resolve from
`AFW_WORK_ROOT`, so the spec cannot go stale (program design D12, section 11; Phase 0
spec section 3).

---

## 1. Goal and the exit gate

Phase 0 proved the architecture on the smallest real slice: three drivers
(`claude-cli`, `acp-generic`, `fake`), a four-primitive sandbox (`meta`, `args`,
`agent()`, `parallel()`), an append-only journal with strict-prefix replay, the
grant/credential model, one worktree, the structured-output ladder, a status card,
and the five exit-gate checks (G-A…G-E). Everything it shipped is the real component,
only narrow (Phase 0 spec section 1).

**Phase 1 completes the workflow runtime to its full, specified behaviour.** It is
not a new runtime; it widens the proven one until the whole program-design contract
for section 4 holds. Concretely (program design section 13 row 1) it delivers: all
eight drivers, the full `workflow()` script API, journal and replay with budgets, the
worktree manager and permission/grant model at full scope, the run-scoped result
tool, the run supervisor with its complete control surface, the CLI, the MCP server,
the library, the progress UI, `afw doctor` and `afw gc`, the pattern library, the
probed harness-tools registry, and the compaction library.

### 1.1 The Phase 1 exit gate

The exit gate (program design section 13 row 1) is three checks. Each proves a real
mechanism, not a command outcome; section 15 writes each as a runnable check with its
mechanism and failure conditions. All run on Windows with a required external
`AFW_WORK_ROOT` off the system drive (Phase 0 spec section 3).

- **GATE-1 fixture table at 100%.** Every row of the normative fixture table
  (section 5) passes with the `fake` driver, deterministically, with no model call
  and no network, on both Windows and Linux. The table is the Phase 1 deliverable the
  program design names (4.1: "the table is a deliverable of the Phase 1 spec and a
  release gate"). A single failing or missing row fails the gate; a row cannot be
  skipped (the runner requires exactly one result per fixture id, as the Phase 0
  acceptance runner does).

- **GATE-2 capability probes for every driver on Windows.** The reproducible
  capability probe (section 12) runs for **all eight drivers** on Windows through the
  real execution path and writes one capability record per
  `(driver, adapter version, model, host OS, policy)`. A driver whose harness is
  installed, authenticated and confinable yields a record with `observed` states and
  an observed `executionBoundary` carrying its two probe receipts; a driver whose
  prerequisite is absent yields an **honest** `unsupported` / `auth-required` record
  naming the exact missing prerequisite (section 14). Nothing is `observed` from
  documentation. The gate requires that the probe **ran for every driver** and
  produced a schema-valid record; it does not require every harness to be present, but
  it forbids a fabricated `observed`.

- **GATE-3 cross-harness workflows with writers in worktrees.** A real workflow whose
  writers run on **at least two different harnesses**, each in its own git worktree,
  each committing its effect, each verified at settlement, and the results merged
  explicitly. This exercises real write-enabling grants through the real OS execution
  boundary (section 7), not a test double. Where the designated Windows runner's OS
  confinement is not provisioned, this leg is reported `unsupported` (exit 3) with its
  exact prerequisite and never faked (section 14), matching the Phase 0 honest-defer
  discipline.

The gate closes only with an independent cross-model verification record bound to the
passing revision and an evidence digest, exactly as Phase 0 closes (Phase 0 spec
section 16): a reviewer of a different model family records its verdict and observed
identity, and the gate runner rejects an absent, same-family, stale or failed review.

### 1.2 Non-goals of Phase 1 (deferred, with their phase)

- The `eval.yaml` compiler, transcript normalizers for every harness, graders at
  scale, the certification matrix, optimizer adapters and the security-scanning lanes
  — **Phase 2** (program design section 13 row 2).
- The nine entrypoints with routing, the tool families beyond the `workflow` family,
  LSP, the `setup` scaffold and design-style generators, the pipeline generator —
  **Phase 3**.
- The twelve packs' content (playbooks, roles, knowledge, evals) — **Phase 4**.
- Native-only install emitters whose harness is not yet provisioned (Hermes,
  Antigravity, Pi, Gemini CLI, Kimi, the optional native Codex emitter) follow the
  phase that first provisions each harness; Phase 1 provisions and delivers the
  emitters for the harnesses its drivers bring online (Phase 0 spec section 17.1
  tracking table). Phase 1 adds the emitter rows its drivers require and the
  harness-tools registry rows filled by the same probes.

Phase 1 ships only what the full runtime requires, plus the probe, registry and
compaction foundations that Phase 2's quality pipeline imports.

---

## 2. Deliverables and repository layout

Phase 1 fills the runtime directories the program design reserves (section 12) and
extends the Phase 0 skeleton. Each path is owned by exactly one plan task per wave
(the Phase 0 wave/owned-path model; the breakdown lives in the companion plan, not
here).

```
agent-framework/
├─ packages/
│  ├─ workflow/      drivers/ (eight + fake) · sandbox (full API) · supervisor ·
│  │                 scheduler · journal (+ budget records) · budget/ · worktrees ·
│  │                 permissions · result tool · progress (+ watch) · library
│  ├─ cli/           afw run · status · result · stop · resume · doctor · gc · watch · build
│  ├─ build/         + the emitters and harness-tools-registry rows Phase 1 brings online
│  ├─ compaction/    boundary compaction with recoverable originals (NEW this phase)
│  ├─ mcp-kit/       (unchanged core; workflow family uses it)
│  └─ schemas/       + budget, harness-tools-registry, pattern-library schemas (NEW)
├─ servers/afw/      the always-on `workflow` tool family (run/status/result/stop/guide)
├─ plugins/afw/      + saved pattern-library workflows and authoring guidance
├─ tests/
│  ├─ conformance/   the full normative fixture table (fake driver, no model calls)
│  ├─ fixtures/      fake harness CLIs + scripted driver transports per driver
│  ├─ replay/        recorded journals incl. budget-observation replay
│  └─ acceptance/    GATE-1..GATE-3 + the eight-driver capability probes
└─ scripts/          + probe runners per driver, doctor/gc tooling, gate runner
```

New workspace surface: `@afw/compaction`; new schemas published by `@afw/schemas`
(section 5.J, section 12, section 13). No symlinks in tracked content or in any
shipped `targets/` install root (program design section 8/11; Bun's generated
isolated-install tree stays exempt). No machine-specific absolute path appears
anywhere; all heavy state resolves under `AFW_WORK_ROOT` (program design section 11).

---

## 3. The AgentDriver interface and the eight drivers

### 3.1 The interface (reused from Phase 0, unchanged)

The `AgentDriver` seam Phase 0 shipped is the one Phase 1 extends; its shape does not
change (program design D14: the driver seam stays under our control). A driver has an
`id`, a `version`, an explicit `launch` kind (`os-process` | `in-process`), and three
methods:

- `capability(ctx) -> CapabilityRecord` — **probed, never from documentation**
  (program design 4.2). The record is filled only by the reproducible probe
  (section 12).
- `dispatch(req) -> Settlement` — one `agent()` call. The request carries the resolved
  prompt, model, effort, author schema, permission grant, worktree binding, operation
  id, interaction policy, timeout, attachments, the brokered worker environment, and —
  only when a verified OS-confined boundary exists — the confinement spawn
  descriptor. A driver whose `launch` is `os-process` (or omitted/unknown) may
  dispatch only when the run's boundary is `os-enforced`; a driver is exempt only when
  it explicitly declares `launch: "in-process"` (Phase 0 spec section 9.1, review
  T11 finding B1). Phase 1 keeps this gate exactly.
- `cancel(opId) -> CancelResult` — request cancellation; the result states whether the
  driver confirms cancellation or is best-effort, matching the capability record's
  `cancellation` dimension and the budget contract's "refuse next call" vs "stop a
  running generation" distinction (section 6.4).

Every `Settlement` names its `sideEffect` (`none` | `written` | `denied` | `pending`),
its `outputSource` (`native` | `result-tool` | `repair`), its usage, and — for a
written effect — the branch, commit, committed-artifact path, checker receipt and
durable backend handle the supervisor verifies before acknowledging the worker
(Phase 0 spec section 9.1, 9.5). The host always validates the decoded value against
the author's original schema (program design D4); Phase 1 does not move that
validation off the host for any driver.

**Relationship to Phase 0.** Phase 0 implemented three drivers against this seam:
`claude-cli` (native), `acp-generic` (ACP result-tool → repair) and `fake`
(deterministic, in-process). Phase 1 keeps `fake` as the test driver and delivers the
eight production drivers below. The capability record `codex-exec` template Phase 0
shipped (states `untested`) becomes a real driver here.

### 3.2 The eight drivers

The eight drivers are the eight transport implementations in the program design's
architecture diagram (section 3), one per T1 harness plus Copilot CLI plus the
generic ACP client. Each serves one or more targeted harnesses; naming the harnesses
and their own CLI invocations is permitted (AGENTS.md: the harnesses the framework
targets). Exact CLI flags are confirmed by the capability probe at implementation,
not asserted from documentation (program design 4.2).

| # | Driver id | Harness(es) served | Primary transport | Structured-output path | Unattended auth / billing (recorded, never stored) |
|---|-----------|--------------------|-------------------|------------------------|----------------------------------------------------|
| 1 | `claude-cli` | Claude Code | `claude -p --output-format stream-json --verbose`, decode the terminal structured message | **native** (`--json-schema`) | own login for local single-user runs; API key in CI |
| 2 | `codex-exec` | Codex | `codex exec --json` one-shot; `codex app-server` for session resume | **native** (`--output-schema`) | ChatGPT login locally; API key in CI |
| 3 | `agy-cli` | Antigravity | `agy -p --output-format stream-json` | **native** (`--json-schema`) | API key or eligible Enterprise only (consumer plans exclude wrappers) → `auth-required` when only a consumer login is present |
| 4 | `opencode` | OpenCode | `opencode acp` (ACP v1, native, no adapter); fallback `opencode run --standalone --format json` or HTTP server | **result-tool → repair** | provider keys or supported subscriptions |
| 5 | `pi-rpc` | Pi | `pi --mode rpc`; fallback `pi --mode json` | **result-tool** (terminating tool / result tool) | provider keys |
| 6 | `hermes` | Hermes | `hermes acp`; fallback `hermes chat -q --oneshot --format stream-json` | **result-tool → repair** | provider keys |
| 7 | `copilot` | Copilot CLI | `copilot -p --output-format json`; fallback `copilot --acp` | **result-tool** | Copilot subscription |
| 8 | `acp-generic` | any other ACP agent; the ACP fallback route for a T1 harness | ACP v1 over stdio (e.g. `claude-agent-acp`, `codex-acp`, `agy acp`, a Pi ACP adapter) | **result-tool → repair** | per agent |

Notes on the contract each driver must meet:

- **Native-flag drivers (`claude-cli`, `codex-exec`, `agy-cli`).** The author's schema
  (adapted to the portable dialect at the driver boundary) is passed on the native
  flag, and the structured result is decoded from the **terminal settlement message**
  of the stream, never from free assistant text. The accepted output source is
  journalled `native`. `codex-exec` additionally supports `codex app-server` so a
  session can be resumed; the capability record's `sessionResume` is set by the probe,
  not assumed.
- **Result-tool drivers (`opencode`, `pi-rpc`, `hermes`, `copilot`, `acp-generic`).**
  Structured output uses the run/step/attempt-scoped result tool the runtime serves
  over MCP (section 7.4), confirmed callable by a non-consuming probe before the
  prompt; assistant text that merely looks like JSON is never accepted on this rung.
  When no result tool is available the driver falls to extract/validate/**repair** in
  the same session. For ACP-native harnesses (`opencode`, `hermes`) the result tool is
  injected in the `session/new` request's `mcpServers`. `copilot` and `pi-rpc` use
  their native print/RPC modes with the same run-scoped result tool served over MCP;
  the probe verifies which modes actually carry the tool callable.
- **Fallback never switches credential route silently.** A fallback driver inherits
  the caller's grant as its upper bound and never changes the credential source or
  billing principal without recording it (program design 4.2, 4.3). The capability
  record records `credentialSource` and `billingPrincipal` per transport.
- **ACP permission requests** are answered by selecting an agent-offered option
  consistent with the grant; if none exists the request fails closed, and every
  pending request has a timeout (program design 4.3).

Each driver declares its capability **dimensions** through the capability record
(section 12): `structuredOutput`, `effortLevels`, `usageAccounting`
(`exact` | `admission-only` | `estimated`), `cancellation`
(`confirmed` | `best-effort`), `sessionResume`, `mcpInjectionScope`
(`per-run` | `shared-config`), per-permission `enforcement`
(`os-sandbox` | `tool-policy` | `none`), `executionBoundary`, `credentialSource` and
`billingPrincipal`, each with a `state`.

**How it is tested.** Each driver ships a scripted/in-process transport (as Phase 0's
`ScriptedClaudeTransport` and `ScriptedAcpTransport` do) so its parsing, structured
rung, failure modes and host validation run offline and deterministically in Tier 1,
with no model call. The real transport for each driver is exercised only by the
Windows capability probe (section 12) and GATE-2/GATE-3 (section 15). An offline
fixture per result-tool driver covers: an accepted closed payload, a rejected
second/stale submission, and assistant text arriving without the tool receipt
(must fail) — the Phase 0 G-B fixtures generalised to every result-tool driver.

---

## 4. The `workflow()` script API surface

Workflow scripts run in the QuickJS-NG WebAssembly sandbox Phase 0 shipped (program
design 4.8; Phase 0 spec section 9.3), which confines the **script only** — workers
run outside it behind the OS execution boundary (section 7). Phase 1 completes the API
to the full Workflow-script contract (program design 4.1). Banned nondeterminism
(`Date.now`, argless `new Date()`, `Math.random`, timers, ambient clocks, host
randomness and IO) stays banned and is rejected before any dispatch (Phase 0 prelude;
fixture F8).

**Relationship to Phase 0.** Phase 0 exposed `meta`, `args`, `agent()` and
`parallel()`, with `pipeline()`, `workflow()` and `budget` stubbed to throw
`unsupported`. Phase 1 replaces those three stubs with their real implementations and
adds `log()`. The surface is therefore:

- **`meta`** — a pure-literal module export declaring run metadata, chiefly
  `phases: string[]`. It is validated as pure data **before** the workflow body runs
  (no function, getter, expression or host effect), so metadata can never trigger a
  dispatch (Phase 0 `isPureData`). The run report and the progress card draw
  `stagesRemaining` from `meta.phases`.
- **phase matching** — every `agent()`, `parallel()` and `pipeline()` call may carry a
  `phase` option. A `phase` value must be one declared in `meta.phases`; an undeclared
  phase is rejected before dispatch with a typed error. The phase drives the status
  card's per-task line and the stages-remaining count.
- **`args`** — the verbatim input value, installed as the `args` global and recorded
  in `run-open` (fixture F9). Passed through unchanged; never normalized.
- **`agent(prompt, opts) -> value | null`** — one sub-agent call. `opts` carries the
  superset options of program design 4.1: `phase`, `profile`, `harness`, `model`
  (may be written `harness:model`), `effort`, `playbook`, `permissions`, `schema`,
  `budget`, `timeoutMs`. Returns the validated value, text when no schema is given, or
  `null` on terminal failure or skip (it never throws for a worker failure, so a
  barrier above it never rejects). Precedence for model/effort is explicit option →
  profile → inherited host model → configured default profile; an explicit profile
  always beats host inheritance; the run report states which rule applied (section
  6.5; fixture F7).
- **`parallel(fns) -> value[]`** — a barrier over an array of zero-argument thunks. It
  **never rejects**: result slots are filled in **input order** regardless of
  settlement order, and a failed call yields `null` in its slot (Phase 0 prelude;
  fixtures F5, F15). Excess calls above the concurrency cap are queued, never dropped
  (fixture F10).
- **`pipeline(items, stages) -> result[]`** — a staged map that is **not** a barrier:
  each item flows through the stages independently. Each stage is called with
  `(prev, original, index)`: the previous stage's value, the original item, and the
  item index. A stage that **throws** skips only that item's remaining stages (other
  items continue); a stage that returns an ordinary `null` passes that value through
  to the next stage (it is not treated as a skip). Items beyond the accepted maximum
  are rejected with an explicit error (section 5.E; fixtures F16–F18, F20).
- **`log(...args)`** — a deterministic logging primitive. Lines are recorded in run
  state in call order and relayed verbatim through the event stream and the progress
  surface; no model composes them (house style; program design 4.10). `log()` has no
  effect on control flow and is reproduced on replay (fixture F31).
- **`budget`** — the run's budget object: `budget.total` (number or `null`),
  `budget.spent()` (output tokens charged so far) and `budget.remaining()` (number or
  `Infinity`). Its contract is section 6. Once `spent()` reaches `total`, a further
  `agent()` call throws (fixtures F25–F29).
- **`workflow(script, args, opts) -> value`** — invoke a **child workflow**. A child
  shares its parent's concurrency pool, the per-run agent-count cap, the abort signal
  and the budget (one admission authority), and is bound to the parent run and its
  resolved ceiling (section 6.6). **One nesting level** only: a child that calls
  `workflow()` again is rejected with a typed error (fixtures F21–F22).

The full surface is `meta`, phase matching, `args`, `agent()`, `parallel()`,
`pipeline()`, `log()`, `budget` and `workflow()`. No other global is reachable; the
closed action vocabulary and the ban list are unchanged.

**How it is tested.** The sandbox API is exercised entirely by the normative fixture
table (section 5) against the `fake` driver, deterministically, with no model call.
Each primitive's contract is one or more fixture rows stating input, expected value or
error, and expected side effects.

---

## 5. The normative fixture table (the key Phase 1 deliverable)

This table is the Phase 1 deliverable the program design names and a release gate
(4.1, section 13 row 1). Every row runs with the `fake` driver (no model calls),
deterministically, on Windows and Linux, as Tier 1 conformance. Each row states its
**input**, the **expected value or error**, and the **expected side effects** (the
journal records and run-report fields it must produce). Every fixture ships a
known-good and a known-bad reference and a `--self-test`, run first, so a fixture that
misbehaves is caught before it is trusted (program design section 9; Phase 0 spec
section 10). GATE-1 (section 15) requires every row to pass.

Fixtures **F1–F12** are the Phase 0 subset (Phase 0 spec section 10), carried forward
unchanged; **F13–F31** complete the contract. The full table is the gate.

### 5.A meta and phase

| # | Input | Expected | Side effects |
|---|-------|----------|--------------|
| F1 | `meta = { phases:['Scan'] }`, pure literals; an `agent(p,{phase:'Scan'})` | parsed; phase `Scan` matches | none from `meta`; one `dispatch`+`settle` for the call |
| F13 | `meta` that is a getter / expression / function | rejected before the body runs | no `dispatch` written |
| F14 | `agent(p,{phase:'Nope'})` where `Nope ∉ meta.phases` | throws **before** dispatch (undeclared phase) | no `dispatch` written |

### 5.B agent() and structured output

| # | Input | Expected | Side effects |
|---|-------|----------|--------------|
| F2 | `agent(p)` with no schema | returns text | one `dispatch`+`settle`; `outputSource` recorded |
| F3 | `agent(p,{schema})` with a valid value | returns the validated object | `settle.value` present only after host validation |
| F4 | `agent()` where the driver terminally fails or the step skips | returns `null` | `settle.failure` recorded; no `value` cached |
| F6 | `agent(p,{schema:<invalid schema>})` | throws **before** dispatch | no `dispatch` written |
| F11 | structured result is an absent property / explicit `null` / coercible string / refusal | validated; `null` preserved; string coerced; refusal → `needs-input` | per-case `settle` outcome |
| F24 | `agent(p,{model:'harness:model'})` shorthand | parsed into harness + model; dispatched on that harness's driver | `dispatch.driver`/`model` reflect the split |

### 5.C parallel()

| # | Input | Expected | Side effects |
|---|-------|----------|--------------|
| F5 | `parallel([a,b,c])` where `b` settles slowest | slots filled in **input order**; the barrier never rejects | three `dispatch`/`settle` pairs; settlement order recorded distinct from slot order |
| F15 | `parallel([a,b])` where `b` terminally fails | `[valueA, null]`; the barrier still resolves (never rejects) | `b`'s `settle.failure` recorded; slot order preserved |

### 5.D pipeline()

| # | Input | Expected | Side effects |
|---|-------|----------|--------------|
| F16 | `pipeline([x,y], [s1,s2])`; stages read `(prev, original, index)` | each item threads `s1→s2`; each stage sees the prior value, its original item and index; **no barrier** (items are independent) | per-item/per-stage `dispatch`/`settle`; items do not wait on each other |
| F17 | a stage **throws** for item `y` only | only `y`'s remaining stages are skipped; `x` completes all stages | `y`'s skipped stage recorded as a skip; `x` unaffected |
| F18 | a stage returns an ordinary `null` for item `x` | `null` passes through to the next stage (not a skip) | next stage dispatched with `prev === null` |

### 5.E caps

| # | Input | Expected | Side effects |
|---|-------|----------|--------------|
| F10 | concurrency `min(16, CPUs−2)` with excess calls | calls above the cap **queue**; none dropped | dispatch timestamps show queueing |
| F19 | a run issuing more than 1,000 `agent()` calls | the 1,001st is rejected with an explicit error (1,000 agents per run) | no `dispatch` for the rejected call |
| F20 | `parallel`/`pipeline` with 4,096 items, then 4,097 | 4,096 accepted; 4,097 rejected with an explicit error | no dispatch for the over-limit batch |

### 5.F child workflows

| # | Input | Expected | Side effects |
|---|-------|----------|--------------|
| F21 | a `workflow()` child run under a parent | the child shares the parent's concurrency pool, per-run agent count, abort signal and budget (one admission authority) | child `run-open` records the parent link and child-credential digest; a shared counter spans both |
| F22 | a child workflow that itself calls `workflow()` | rejected with a typed error (one nesting level only) | no grandchild `run-open` |

### 5.G args

| # | Input | Expected | Side effects |
|---|-------|----------|--------------|
| F9 | an `args` object | passed verbatim to the script | recorded in `run-open` with its args identity |

### 5.H banned nondeterminism

| # | Input | Expected | Side effects |
|---|-------|----------|--------------|
| F8 | a script calling `Date.now()` / `Math.random()` / argless `new Date()` / a timer | rejected before dispatch | no `dispatch` written |

### 5.I model and effort inheritance

| # | Input | Expected | Side effects |
|---|-------|----------|--------------|
| F7 | explicit `model`/`effort` vs a profile vs a host-inherited model vs the default profile | explicit wins; with none given, the host-inherited model, else the default profile | the run report states which rule applied per call |
| F23 | a call with an explicitly selected profile while the host also supplies a model | the explicit profile wins over host inheritance | the run report records `profile` as the applied rule |

### 5.J budget

| # | Input | Expected | Side effects |
|---|-------|----------|--------------|
| F25 | Workflow-compatible budget with `total` set; calls drive `spent()` to `total` | the next `agent()` after `spent() >= total` **throws**; with no target `total` is `null` and `remaining()` is `Infinity` | budget observations recorded; the throwing call writes no `dispatch` |
| F26 | a standalone run (no observed host-usage feed) | the runtime owns the ledger for the run only; the run report says **standalone** | budget mode recorded in the run report |
| F27 | telemetry missing for a settled call | the missing value is recorded as **unknown**; the standalone behaviour on telemetry loss is the one fixed before dispatch (section 6.3) | `usage` carries an explicit `unknown`, never an empty success |
| F28 | a provider reporting cumulative counters, and two sources for one turn | counters charged by **delta**; duplicate usage sources **deduplicated**; cost, context occupancy and provider token categories tracked separately | ledger shows one charge per turn |
| F29 | a driver that supports "refuse the next call" vs one that supports "stop a running generation" | the two are distinguished; each driver declares which it supports | the capability record and run report record which applied |

### 5.K replay and log

| # | Input | Expected | Side effects |
|---|-------|----------|--------------|
| F12 | replay of a recorded journal | the unchanged prefix returns cached results with **zero** new `dispatch`; the first changed call runs live | fake-driver dispatch counter unchanged across the prefix |
| F30 | replay of a run that carried budget observations | recorded budget observations feed through the cached prefix; the live ledger applies only to new work, so earlier control flow is reproduced | the replayed prefix reproduces the same admit/throw decisions |
| F31 | a script calling `log(...)` | lines recorded in call order and relayed verbatim; no control-flow effect; reproduced on replay | `log` lines in run state; identical across replay |

---

## 6. Journal, replay and budgets

### 6.1 Journal and strict-prefix replay (reused, extended)

Phase 1 keeps the Phase 0 journal (`journal.schema.json`) and strict-prefix replay
exactly (Phase 0 spec section 9.5): append-only JSONL, one record per line, record
kinds `run-open`, `dispatch`, `settle`, `reconcile` (plus the reserved Phase 3
`scaffold-*` kinds). A `dispatch` is written before dispatch; a `settle` is written
after settlement and is the **durable settlement point** (fsync of the journal); a
result enters the cache only after full host schema validation. Replay returns cached
`settle` results for the longest unchanged prefix and runs the first changed call and
everything after it live, reproducing the recorded settlement order. One owner per run
by a recoverable lock, so two racing resumes resolve to one owner and exactly one
dispatch of each operation. A pending op is reconciled only from its durable
operation-bound receipt (branch, commit, checker receipt) and is left `blocked` when
that evidence is insufficient — never retried blindly.

**What Phase 1 adds.** The journal records **budget observations** so replay can
reproduce admission control (below). The replay engine, which Phase 0 proved for the
two-call G-E case, is now exercised at full scale: child-workflow runs (a child's
journal links to the parent and replays under the shared budget), the concurrency cap
under replay, and `pipeline()` stage-level settlement order. All program-design 4.4
required tests hold: duplicate prompts with different answers; a race won by the
second-listed call; an edit in the middle invalidating the suffix; a changed writer
followed by an unchanged reader; a crash after the effect and before settlement
followed by simultaneous resumes; interrupted runs replaying with zero repeat
dispatches for durably settled calls. Paths stay Windows-safe; run state lives under
the work root.

### 6.2 Budget — the two contracts (new this phase)

Phase 0 stubbed `budget` to throw `unsupported`. Phase 1 delivers the budget ledger
with the two explicit contracts of program design 4.5. The unit is **output tokens**
throughout; cost, context occupancy and provider token categories are tracked
separately from the admission unit.

- **Workflow-compatible contract.** Offered **only** for a host integration observed
  to supply a stable turn identity and current output-token accounting. One admission
  authority per turn is shared by the host loop, all sibling runs and their children;
  usage sources are **deduplicated**; accounting must be **complete** for the host and
  every admitted worker. Once `spent()` reaches `total`, further `agent()` calls
  throw. With no target, `total` is `null` and `remaining()` is `Infinity`. Whether a
  host qualifies for this contract is itself a capability probe (section 12): the
  framework claims it only where the observed feed exists.

- **Standalone contract.** The runtime owns a ledger for the run only, and the run
  report **says so** (fixture F26). It does not count a host main loop it cannot
  observe.

In both contracts: cumulative counters are charged by **delta** (fixture F28);
missing telemetry is recorded as **unknown**, never as zero (fixture F27); and
"refuse the next call" is distinguished from "stop a generation already running", with
each driver declaring which it supports (fixture F29; section 3.1 `cancel`).

### 6.3 Behaviour on telemetry loss (fixed before dispatch)

The standalone contract's behaviour on telemetry loss is **decided and recorded before
the first dispatch**, not after a loss occurs (program design 4.5). The decision is a
run-report field: the standalone default is **fail-closed admission** — a call whose
budget cannot be accounted is admitted only while `remaining()` is provably positive
from the last known-good observation, and once accounting is `unknown` the run
**refuses further admitting calls** rather than spending blind, and records the
`unknown` (it never silently treats unknown as zero spend). The Workflow-compatible
contract, which requires complete accounting, treats an incomplete turn as a telemetry
fault and surfaces it, never as free spend.

### 6.4 Replay feeds budget observations

Replay feeds the recorded budget observations through the cached prefix and applies
the live ledger only to new work, so earlier control flow (which calls were admitted,
which threw) is reproduced exactly (program design 4.5; fixture F30). A budget-driven
throw in the original run reproduces as the same throw at the same point on replay.

### 6.5 Model and effort precedence in the run report

Precedence is explicit option → profile → inherited host model → configured default
profile, with an explicit profile always beating host inheritance (program design
4.1; Phase 0 spec 9.3; fixtures F7, F23). The run report states, per call, which rule
applied — this is reused from Phase 0 and now also stated for child-workflow calls.

### 6.6 Child workflows share the run's resources

A `workflow()` child shares the parent's concurrency pool, the per-run agent-count cap
(1,000), the abort signal and the budget admission authority; its `run-open` records
the parent run id and the child-credential digest (reusing the Phase 0 parent-bound
credential model, section 7.3). One nesting level only (fixtures F21–F22). The shared
counters and the single admission authority are the mechanism that keeps a fan-out of
children from exceeding the run's caps.

---

## 7. Worktree manager, permissions, grants, and the result tool

### 7.1 Worktree manager (reused, extended to explicit merge)

Phase 0 shipped the worktree manager: the runtime creates git worktrees itself with
`git worktree add -b` (never `-B`), records ownership and base commit before dispatch,
syncs `cwd`/`PWD`, verifies at settlement that only paths under the worktree changed,
and removes clean worktrees (Phase 0 spec section 9.6). Phase 1 keeps all of this and
delivers the part Phase 0 deferred: **explicit merging**. GATE-3's cross-harness
writers each produce a worktree branch; merging those branches back is an explicit,
recorded operation, never automatic, and a merge is bound to the verified commits of
the branches being merged. Multiple concurrent worktrees per run (one per parallel
writer, one per child) are supported, each with its own ownership record and base
commit, so two writers never share a checkout.

### 7.2 Permissions and grants (reused)

The grant is `read-only | workspace-write | full` plus tool allow/deny and network
(`off | broker-only | on`). At every run-creation route the grant is the
**intersection** of trusted evidence of the caller's own grant, the project policy
(read once from the trusted on-disk `afw.policy.yaml`, not from a caller argument) and
the requested grant; flags can only **narrow** (program design 4.3; Phase 0 spec 9.4,
9.6). Each permission names the enforcement level it requires; if the selected driver's
capability record cannot meet it, dispatch is **refused before** dispatch with a typed
error. A run started from inside a worker inherits that worker's ceiling.

**Worker execution boundary.** Restricted workers run inside the OS boundary Phase 0
specified and deferred provisioning for: each gated worker is the harness CLI child the
supervisor spawns into a restricted Windows Job Object under a separate low-privilege
local account, with grant-conditioned writable roots (the bound worktree only under a
write grant; **no writable root at all under read-only**), default-deny egress except
the supervisor's single allow-listed loopback broker endpoint (which holds the
authenticated provider connection), and brokered `agent()` / result-tool callbacks
(Phase 0 spec section 9.6). **Phase 1 provisions and implements the real launcher**
that owns process creation under that boundary — the component Phase 0 left
`unsupported-unimplemented` — so GATE-3's write-enabling grants run through a verified
`os-enforced` boundary, not the test double. Where the designated Windows runner is not
provisioned for the real launcher, the boundary stays `unsupported` with its exact
prerequisite and restricted dispatch is refused fail-closed, never downgraded
(section 14). The test double remains for offline unit tests (it proves the denial
policy, never real OS enforcement).

### 7.3 Grant issuance, run capability, child credentials (reused)

The supervisor mints an unguessable **run capability** at run creation, required by
every control operation, result read and full-result handle; it cannot be derived from
the run id. A worker that needs a child run presents a **parent-bound, run-scoped
child credential** injected into its environment (never into the script) at a dedicated
**child-creation endpoint** distinct from the trusted initial-caller control channel; a
request with no valid child credential is rejected fail-closed, and a child request
that would **raise** the ceiling is rejected (not clamped). Two differently restricted
runs under one OS account cannot read or control each other. This whole model is
reused from Phase 0 (spec section 9.4) unchanged; Phase 1 exercises it across the full
multi-driver, child-workflow surface.

### 7.4 The run-scoped result tool (reused, generalised to five drivers)

The result tool is served by the runtime over MCP, bound to **one run, one step and
one attempt** (Phase 0 spec section 9.7). Its input is the outer envelope
`{ runId, stepId, attemptId, result }` so the inner `result` stays exactly the
author's schema, which the host validates. Before the prompt the runtime confirms the
tool is callable in the child with a **non-consuming** probe (`tools/list` or a ping);
if the tool is absent the attempt fails rather than scraping text. A late or
conflicting submission is rejected; the single accepted submission persists a receipt
(attempt id + output digest). Phase 0 proved this on `acp-generic` over `opencode
acp`; Phase 1 generalises it to every result-tool driver (`opencode`, `pi-rpc`,
`hermes`, `copilot`, `acp-generic`), with the injection mechanism per driver — the ACP
`session/new` `mcpServers` for ACP-native harnesses, the native print/RPC MCP route
for `copilot` and `pi-rpc` — verified by the probe, never assumed.

**How it is tested.** The worktree manager, grant intersection, child credentials and
result tool are covered by the Phase 0 runtime fixtures (carried forward) plus the new
multi-driver result-tool fixtures (section 3.2), and end to end by GATE-2/GATE-3
(section 15).

---

## 8. The run supervisor and its surfaces

### 8.1 The run supervisor (reused, extended)

A run supervisor process owns each run start to end, independent of the client that
started it; run state lives in `<work root>/runs/<run id>/`; clients are thin and talk
to it over a local control channel restricted to the same OS user (program design 4.7;
Phase 0 spec section 9.4). Phase 1 keeps this and adds the full control surface, a
cross-run event bus for progress, and the scheduler at full scope (the concurrency
cap, the per-run agent-count cap, child-workflow fan-out sharing one pool).

### 8.2 CLI

The full CLI is `afw run | status | result | stop | resume | doctor | gc` (program
design 4.7) plus `afw watch` (program design 4.10) and `afw build` (Phase 0). Phase 0
delivered `run`, `status`, `resume`, `stop` and `build`; **Phase 1 adds**:

- **`afw result <id> [--wait]`** — read the run's result, authenticated by the run
  capability; `--wait` blocks until the run settles. Large results are returned
  summary-first with a handle to the full result (house style).
- **`afw doctor`** — section 10.
- **`afw gc`** — section 10.
- **`afw watch <id>`** — section 9.

`run`, `status`, `stop`, `resume` are carried forward unchanged (each authenticated by
the run capability over the trusted control channel; a child-worker caller has no
owner-token lookup).

### 8.3 MCP (the always-on `workflow` tool family)

The `workflow` tool family is built on the MCP kit and is always on (program design
section 6). Phase 0 delivered the minimal `workflow_run` / `workflow_status` pair (the
child-creation endpoint over MCP and the status read). **Phase 1 delivers the full
family** (program design 4.7):

- **`workflow_run`** — returns a run id immediately (never waits on long work).
- **`workflow_status`** — returns the progress card, authenticated by the run
  capability presented as caller evidence.
- **`workflow_result { wait }`** — returns the result; with `wait`, it holds open and
  emits **progress notifications** as the run advances, then returns the final result.
- **`workflow_stop`** — requests cancellation, authenticated by the run capability.
- **`workflow_guide`** — returns the catalog/instruction-selector guidance for the
  family (the resolution surface, byte-parity with the other resolution paths).

Every tool uses the kit error envelope with a required remediation, declares its
effects, and returns outcomes in the kit taxonomy (`evidence` / `administrative` /
`failure`). The handlers live in `@afw/workflow` and the server mounts them through
the typed registration/mounting contract published by `@afw/schemas`, so the MCP route
and the CLI route reach the **same** supervisor with the **same** authority checks
(Phase 0 spec section 9.4).

### 8.4 Library

`run(script, opts) -> { runId, promise, events, stop }` (program design 4.7; Phase 0
spec section 9.4). Phase 0 shipped the handle shape; **Phase 1 completes `events`** to
relay the full runtime-rendered progress stream (phase changes, per-task state,
completion) — never model-composed — so a library consumer sees the same card the CLI
and MCP surfaces show. `stop` carries the run capability, so the handle holds the only
authority to drive the run.

**How it is tested.** The CLI core, MCP handlers and library are tested offline with
the `fake` driver and a git test double (as Phase 0 does); `result --wait` and the
progress-notification stream are tested with a scripted multi-step run; the real
surfaces are exercised by GATE-3.

---

## 9. Progress UI

The runtime renders progress; harnesses relay it verbatim, so the same run looks the
same everywhere and no model composes status text (program design 4.10; house style).

**Relationship to Phase 0.** Phase 0 shipped the `progress.schema.json` status card
(entrypoint, run id, one line per task with harness/model/effort/elapsed/state/current
action in the closed action vocabulary, stages remaining, budget — `null` in
standalone, active worktrees, blocked count), retrievable through authenticated
`afw status`. Auto host-chat posting and `afw watch` were deferred to Phase 1.

**What Phase 1 adds:**

- **`afw watch <id>`** — a separate terminal shows the same tree live, with
  **skip-agent**, **stop-run** and **open-transcript** controls. Each control is bound
  to the run authority (knowing a run id is not authority over it): skip, stop and
  transcript reads require the run capability, approval is bound to a trusted human and
  the exact pending gate, and `needs-input` has an explicit answer operation (program
  design 4.10). On a host with no progress channel nothing is lost — the card is read
  through `status` and `watch`.
- **One status card per run** is retained and now populated across the full
  multi-driver, multi-worktree surface (one task line per active worker; the budget
  line shows the live ledger or `null` in standalone).
- **Automatic host-chat posting** at phase changes and completion is promised **only
  on a host whose channel a capability probe demonstrates** (program design 4.10,
  4.2). Where the probe does not demonstrate the channel, posting is not offered and
  the card is read through `status`/`watch`; the framework never claims a channel it
  has not observed (section 14). When a run waits for the user it reports what is
  awaited (an approval at a named gate, or a `needs-input` question) with the evidence
  so far.

**How it is tested.** The card renderer is schema-validated (reused). `afw watch` and
the control bindings are tested offline with a scripted run and asserted against the
run-capability checks. The host-chat posting probe is a capability-record outcome
(section 12), tested as a probe, not as a gate requirement.

---

## 10. `afw doctor` and `afw gc`

**`afw doctor`** (program design 4.7) reports, per harness, whether it is installed,
its version, and the **credential source per transport**. It returns `unknown` or
`auth-required` when it cannot establish them, and it **never reads credential files**
— it records only where a credential comes from, never its value (program design
section 10; AGENTS.md BYOK). It also reports detected external compressors / terse-style
plugins and command-rewriting hooks in the user's harness configuration (program
design 3.3), recording them so workers exclude them unless a certified efficiency
profile contains them (certification is Phase 2; `doctor` only detects and records
here). `afw doctor` is the check-only, read-only counterpart to the capability probe:
it surfaces what the probe would find without running a restricted dispatch.

Phase 0 shipped `probe:capabilities` as an offline stand-in that reported the record
templates (all states `untested`) and the execution-boundary deferral. Phase 1's
`afw doctor` is the real, user-facing check; the reproducible probe (section 12) is the
machinery that fills the records it reports.

**`afw gc`** (program design 4.7) collects expired run state and raw transcripts
according to the configurable retention policy. It **never** collects a run that is
running, paused or awaiting reconciliation. Retention is a per-run expiry; `gc` reports
what it collected summary-first with a handle to the full list.

**How it is tested.** `doctor` is tested against fixture harness homes with and without
a provisioned credential source, asserting it returns `auth-required`/`unknown` and
reads no credential file (a seeded credential file must be untouched and its contents
must reach no output). `gc` is tested against seeded run states in each lifecycle
state, asserting a running/paused/awaiting-reconciliation run is never collected.

---

## 11. The pattern library

A pattern library ships as **saved workflows plus authoring guidance** (program design
4.8, section 5.5 core pattern library). It is new in Phase 1. Each pattern is a real
`workflow()` script authored against the section 4 API, with a documented contract
(inputs, the roles it fans out, the verification it performs, the output contract) so
it is both runnable and a template. The patterns are:

- **adversarial verify** — a producer and an independent adversary that tries to break
  the producer's output; the result is accepted only when the adversary cannot.
- **perspective-diverse verify** — the same artifact checked from several declared
  perspectives (e.g. correctness, security, performance), each a separate worker.
- **judge panel** — several judges score candidates against a rubric; the aggregate
  decides, with ties and dissent surfaced.
- **loop-until-dry** — a worker iterates until a deterministic checker reports no
  further findings (a fixed-point loop with a cap).
- **completeness critic** — a critic checks the output against the requirement set and
  returns the gaps, not a pass/fail claim.
- **cross-model validate** — work produced by one model family is validated by a
  **different** model family; the runtime verifies the actual producer and reviewer
  families (program design 3.1 item 7).
- **advisor-executor** — an advisor plans and an executor carries out, with the
  advisor reviewing the executor's result.

Each pattern names capabilities and tiers, never model versions (program design D16),
and uses the closed action vocabulary. The authoring guidance states when to reach for
each pattern, how to parameterise it, and its "Not for" neighbour.

**How it is tested.** Each saved workflow runs against the `fake` driver in Tier 1 and
must produce its declared output contract deterministically; cross-model validate is
additionally exercised in GATE-3 (producer and reviewer on different harnesses), where
the runtime verifies the two families differ. The patterns are not certified here —
certification across the harness × model matrix is Phase 2.

---

## 12. The probed harness-tools registry and capability records

**Capability records** (`capability-record.schema.json`) hold one record per
`(driver, adapter version, model, host OS, policy)` with the dimensions of section 3.2,
each carrying a `state` of `observed`, `unsupported`, `auth-required` or `untested`
(program design 4.2; Phase 0 spec 9.2). Phase 0 shipped record **templates** for
`claude-cli`, `acp-generic` and `codex-exec` with every state `untested`, filled by no
probe. **Phase 1 fills real records for all eight drivers on Windows** through the
reproducible probe (GATE-2). The probe runs through the **real execution path**, not a
configuration preflight: for each gated driver it writes a controlled file outside the
worktree and attempts a prohibited network call, and both must be denied, each
producing a receipt recorded in the observed `executionBoundary`. Nothing is marked
`observed` from documentation. The credential source and billing principal are recorded
per transport; a fallback driver never silently switches credential route.

**The harness-tools registry** (program design D18, 4.2) is new in Phase 1. It records
**tool names, parameters and behavioural differences per harness, version, OS and
mode** — edit semantics, offsets, ask-user limits, and conflicting host defaults — and
carries a **provenance field** per entry (how the fact was observed: which probe,
which harness version, which OS, which mode). It is filled by the **same probes** that
fill the capability records, never from a fixed table or from documentation, so a tool
surface that varies by OS, mode or version is captured as observed fact with its
provenance. A new `harness-tools-registry.schema.json` published by `@afw/schemas`
validates it (section 2).

**How it is tested.** The probe runners (one per driver, under `scripts/`) are the
mechanism; GATE-2 requires the probe to have run for every driver and produced a
schema-valid record and registry rows. The registry's provenance field is asserted
non-empty for every entry (an entry with no provenance is a failure). A driver whose
harness is absent yields an `unsupported`/`auth-required` record naming the exact
prerequisite, which is a recorded coverage outcome, never a pass (section 14).

---

## 13. The compaction library (`@afw/compaction`)

A small compaction library is applied **only at boundaries the runtime owns** — the
tool results it relays and the transcripts it stores (program design 3.3, D17,
section 12). It is new in Phase 1. Its contract is exact and fail-safe:

- **Exact raw capture, durable storage and handle creation happen in one operation**,
  **before** any lossy version is published. The raw bytes are stored and a handle to
  them created atomically; only after that succeeds may a compacted projection be
  emitted.
- **Falls back to the original** when a transform fails or is not smaller. The library
  never emits a lossy version that is larger than the raw, and **never emits more than
  the raw output**.
- **Keeps failures and exit codes in full** — a failing test, an assertion, an error
  message or an exit code is never truncated or summarised away (house style:
  "failures and exit codes are kept in full").
- The handle lets any consumer retrieve the complete original; the compacted form is
  always summary-first with that handle.

Compaction is boundary-only: it is not applied inside a worker, to a model's own
context, or to anything the runtime does not own. External compressors stay optional
and are certified as an efficiency profile in Phase 2 (program design 3.3); Phase 1
ships only the owned-boundary library and detects external compressors via `afw doctor`
(section 10).

**How it is tested.** Fixtures cover: a compactable result (raw stored + handle +
smaller projection, in that order); a transform that fails (falls back to the raw); a
transform that is not smaller (keeps the raw); a result containing a failure and an
exit code (both preserved in full); and a check that no published projection ever
exceeds the raw bytes. A durability test asserts the raw + handle are persisted before
any projection is published, so a crash between the two can never leave a lossy
version without its recoverable original.

---

## 14. Honest scoping and the fail-closed discipline

Phase 1 reuses the Phase 0 honest-defer and fail-closed discipline exactly (program
design 3.1 item 5, section 10; Phase 0 spec sections 9.2, 9.6, 15.6; AGENTS.md: never
fake a guarantee). The rules:

- **A genuinely missing capability is marked `unsupported` or `auth-required` with its
  exact prerequisite, never faked as `observed` or passed.** This applies to: a driver
  whose harness is not installed (`unsupported`, naming the harness and the pinned
  version); a harness installed but not authenticated (`auth-required`, naming the
  credential route — e.g. Antigravity with only a consumer login); a host whose
  host-chat channel a probe cannot demonstrate (posting not offered); a host whose
  Workflow-compatible usage feed is not observed (standalone budget only); and the OS
  execution boundary on a host where the real launcher is not provisioned
  (`unsupported`, naming the designated Windows runner provisioning as the
  prerequisite).
- **Anything that genuinely needs real credentials (BYOK) or OS-level provisioning that
  cannot be satisfied offline is specified as a capability-probe outcome**, filled by
  the probe on the provisioned runner, never asserted in this spec and never filled
  from documentation. GATE-2 requires the probe to have run and produced an honest
  record; it does not require every harness to be present.
- **Fail closed, never downgrade.** When a boundary or a required guarantee cannot be
  established, the restricted route is **refused** with a typed error, not silently
  downgraded to an unconfined run. A read-only ceiling never widens; an over-ceiling
  child request is rejected, not clamped; a credential-less child request is rejected.
- **Evidence, not claims.** A model's completion claim is never evidence; verification
  comes from a deterministic checker with a receipt, else the outcome is `unverified`
  (house style; program design 3.1 item 5). Missing coverage is reported as an explicit
  `unknown`, never an empty success.

This section is the standing rule the capability records (section 12), the budget
telemetry-loss behaviour (section 6.3), the progress host-chat posting (section 9) and
GATE-2/GATE-3 (section 15) all defer to.

---

## 15. The Phase 1 exit gate (runnable checks)

All run on Windows with a required external `AFW_WORK_ROOT` (never on the system
drive). The gate reuses the Phase 0 runner shape: a dedicated acceptance runner imports
each gate module explicitly and requires exactly one result per gate id, so no gate can
be hidden by test discovery. `bun run gate` runs the three checks, prints a report, and
writes `gate-report.json` (validated by `gate-report.schema.json`); it exits 0 only
when all three pass. Each check is also runnable alone. The offline Tier 0/Tier 1
suites (including GATE-1, which needs no model call) run in hosted CI on both
platforms; the probe and the real-harness legs (GATE-2, GATE-3) run only on the
designated Windows runner with the harnesses authenticated in isolated homes
(Phase 0 spec section 13; open question OQ-1).

### GATE-1 — the normative fixture table at 100%
```
bun run gate:fixtures
```
Runs the full fixture table (section 5) with the `fake` driver, deterministically, no
model call, no network, on Windows and Linux. Pass requires **every** row (F1–F31) to
pass and each fixture's known-good/known-bad self-test to pass first. A missing or
duplicate fixture id fails the runner; a single failing row fails the gate. This is the
program-design "fixture table at 100%" release gate (4.1, section 13 row 1).

### GATE-2 — capability probes for every driver on Windows
```
bun run gate:probes
```
Runs the reproducible capability probe (section 12) for **all eight drivers** on
Windows through the real execution path. Pass requires one schema-valid capability
record per driver, each state filled by observation: `observed` with an observed
`executionBoundary` (two probe receipts: a denied out-of-worktree write and a denied
prohibited egress) for a driver whose harness is installed, authenticated and
confinable; `unsupported`/`auth-required` with its exact prerequisite otherwise
(section 14). The probe must have **run for every driver**; a driver whose record is
absent, or marked `observed` without the two receipts, fails the gate. The
harness-tools registry rows produced by the same probes must each carry a non-empty
provenance field.

### GATE-3 — cross-harness workflows with writers in worktrees
```
bun run gate:cross-harness
```
Runs a real workflow whose writers run on **at least two different harnesses**, each in
its own git worktree under `<work root>/worktrees/<run id>/<task>/`, each granted a
write-enabling grant through the **verified `os-enforced`** execution boundary (the
real launcher, section 7.2). Pass requires: each writer commits its effect on its
assigned branch; the supervisor verifies each commit at settlement and persists the
operation-bound receipt and backend handle (journal fsync) before acknowledging the
worker; only paths under each worktree changed; the branches are **merged explicitly**;
and the cross-model-validate pattern (if exercised) shows producer and reviewer on
different model families. Where the real launcher is not provisioned on the runner, the
leg is reported `unsupported` (exit 3) with the provisioning prerequisite and does not
count as a pass (section 14).

### Sign-off
`gate-report.json` records, per check, the outcome and evidence level, the host, the
work root, the pinned versions, the passing revision and an evidence digest, the
delivered-vs-deferred emitters/validators and driver records, and an **independent
cross-model verification record**: a reviewer of a different model family records its
verdict and observed identity, bound to the passing revision and evidence digest. The
gate runner **rejects** the report when the review is absent, of the same model family
as the producer, stale or failed (program design 3.1 item 7, section 13; Phase 0 spec
section 16). Closure is distinct from the proof milestone: the phase closes only with
this sign-off, and the sign-off enumerates both the delivered and the deferred drivers,
emitters and validators so nothing is dropped silently.

---

## 16. Decisions and open questions

Decisions taken for this spec (to be carried into the companion plan's structured
result):

1. **The eight drivers are** `claude-cli`, `codex-exec` (with `codex app-server` for
   session resume), `agy-cli`, `opencode`, `pi-rpc`, `hermes`, `copilot` and
   `acp-generic` — the eight transport boxes of the architecture diagram, one per T1
   harness plus Copilot CLI plus the generic ACP client. `fake` remains the test
   driver and is not one of the eight. `acp-generic` also serves each T1 harness's ACP
   fallback adapter route; a fallback never switches credential route silently.
2. **The full script API is** `meta`, phase matching, `args`, `agent()`, `parallel()`,
   `pipeline()`, `log()`, `budget` and `workflow()` (child workflows, one nesting
   level). The three Phase 0 `unsupported` stubs (`pipeline`, `workflow`, `budget`) are
   replaced by real implementations; `log()` is added. Banned nondeterminism and the
   closed action vocabulary are unchanged.
3. **The normative fixture table** (section 5) is the superset of the Phase 0 subset
   F1–F12 plus F13–F31, covering every clause of program design 4.1. It is GATE-1 and a
   release gate; it runs with the `fake` driver, deterministically, with no model call.
4. **Budget** has the two explicit contracts (Workflow-compatible only with an observed
   host-usage feed; standalone otherwise), the unit is output tokens, and the
   telemetry-loss behaviour is fail-closed admission fixed before dispatch (section
   6.3). Whether a host qualifies for the Workflow-compatible contract is a capability
   probe.
5. **The real OS execution-boundary launcher is implemented and provisioned in Phase 1**
   (the component Phase 0 left `unsupported-unimplemented`), so GATE-3's write-enabling
   grants run through a verified `os-enforced` boundary. Where a runner is not
   provisioned, the boundary and GATE-3 are honestly `unsupported` with the exact
   prerequisite, never faked. The test double stays for offline unit tests.
6. **The compaction library is boundary-only**, raw-first (raw capture + durable store +
   handle in one operation before any lossy publish), falls back to the original, never
   emits more than the raw, and keeps failures and exit codes in full.
7. **Honest scoping is the standing rule** (section 14): a genuinely missing capability
   is `unsupported`/`auth-required` with its exact prerequisite, filled by a probe,
   never asserted here, never faked, and always fail-closed.
8. **All version numbers, model ids and machine paths live outside this spec**
   (`scripts/pins.json`, `AFW_WORK_ROOT`), chosen at implementation past a cool-down, so
   the spec cannot go stale.

Open questions (need the product owner; cannot be safely defaulted):

- **OQ-1 — gate venue and billing.** Should GATE-2/GATE-3 (real harnesses, incurring
  spend) run only on a local/self-hosted Windows runner nightly, or also in hosted CI
  using the maintainer's own API keys? Defaulted to local/self-hosted nightly to avoid
  spend; confirm before wiring any hosted real-model job (inherits Phase 0 OQ1).
- **OQ-2 — pinned models per driver for the probes.** GATE-2 needs one cheap model per
  harness pinned in `scripts/pins.json`; confirm the exact ids (they change) so probe
  cost is predictable (inherits Phase 0 OQ2).
- **OQ-3 — which harnesses are provisioned for Phase 1.** All eight drivers are
  specified and probed, but which harnesses are installed and authenticated on the
  Phase 1 runner (hence which drivers reach `observed` vs honest `unsupported`/
  `auth-required`) depends on provisioning. The default is to provision the T1 harnesses
  the machine already has (Claude Code, Codex, OpenCode) plus any others available, and
  to record the rest honestly; confirm the provisioning list before closure.
