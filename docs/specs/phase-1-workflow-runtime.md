# Phase 1 — Workflow runtime (detailed spec)

Status: detailed specification for Phase 1 (2026-11-30, revision 3 — incorporates both rounds of
independent cross-model review). Derived from the approved program design
`docs/specs/2026-11-28-afw-program-design.md` (hereafter "the program design"): section
13 row 1 and its exit gate, the workflow-runtime sections (4.1 through 4.10), the driver
and capability contract (4.2), the consistency machinery (3.1) and the efficiency layer
(3.3). It builds on the proven Phase 0 foundation
`docs/specs/phase-0-foundation-and-architecture-proof.md` (hereafter "the Phase 0 spec")
and reuses its wave/owned-path discipline. This is a design document: it specifies what
Phase 1 delivers, why, and the exact, testable contract for each component. It writes no
implementation code; the companion `docs/plans/phase-1-implementation-plan.md` is the
separate task breakdown.

The repository is `agent-framework`, Apache-2.0, original work only, Windows and Linux
both first class (section 1.3 states each platform's Phase-1 support level precisely).
This spec names no version numbers, model ids or machine-specific paths: those live in
`scripts/pins.json` and resolve from `AFW_WORK_ROOT` (program design D12, section 11;
Phase 0 spec section 3).

**A note on "reused" vs "new".** Revision 1 of this spec described several components as
"reused from Phase 0" that Phase 0 shipped only as an in-process slice or a test double.
This revision states, per component, exactly what Phase 0 proved and what Phase 1 must
add. Where Phase 0 code exists it is named so the plan extends the real thing; where a
guarantee does not yet exist it is specified as new Phase-1 work and tested, never
claimed as reuse.

---

## 1. Goal and the exit gate

Phase 0 shipped three narrow drivers (`claude-cli`, `acp-generic`, `fake`), a
four-primitive sandbox, strict-prefix replay, grants, one worktree, structured output,
a status card and five executable gate checks. The closure report records **all five
aggregate outcomes as unsupported** on the documented host. The OpenCode ping and ACP
result-tool protocol legs passed using its free route. Confined execution remained
unproven. The CLI constructs a supervisor in-process and awaits completion, the library
populates the run id at settlement, the fixture server does not mount the workflow
handlers, and the real launcher reports `unsupported-unimplemented`.

**Phase 1 completes the workflow runtime to its full, specified behaviour** and converts
those in-process demonstrations into the client-independent, OS-confined, multi-driver
runtime the program design specifies (section 4). Concretely (program design section 13
row 1) it delivers: all eight drivers, the full `workflow()` script API, journal and
replay with budgets, the worktree manager and permission/grant model at full scope with a
supervisor-owned commit service, the run-scoped result tool, the client-independent run
supervisor with its complete control surface and a production MCP mounting, the CLI, the
library, the progress UI, `afw doctor` and `afw gc`, the pattern library, the probed
harness-tools registry, and the compaction library with a credential-redaction boundary.

### 1.1 The Phase 1 exit gate

The exit gate (program design section 13 row 1) is three checks, **GATE-1…GATE-3**. Each
proves a real mechanism, not a command outcome; section 15 writes each as a runnable check
with its mechanism and failure conditions. All run on Windows with a required external
`AFW_WORK_ROOT` off the system drive (Phase 0 spec section 3). GATE-1 also runs on Linux
(section 1.3). The gate report is phase-discriminated and preserves the Phase-0 G-A…G-E
report (section 15.4).

- **GATE-1 fixture table at 100%.** Every row of the normative fixture table (section 5)
  passes with the `fake` driver and recording in-process transports, deterministically,
  with no model call and no network, on **both Windows and Linux**, and the gate report
  binds the Windows and Linux fixture evidence to the **same revision**. The table is the
  Phase-1 deliverable the program design names (4.1). A single failing or missing row
  fails the gate; a row cannot be skipped (the runner requires exactly one result per
  fixture id).

- **GATE-2 capability probes for every driver on Windows.** The reproducible capability
  probe (section 12) runs for **all eight drivers** on Windows through the real execution
  path and writes one capability record plus a linked probe report per
  `(driver, concrete harness, mode/transport, version, model, host OS, policy)`. Each
  observed dimension carries a witness and a failure outcome (section 12.2); a dimension
  the probe did not exercise is never labelled `observed`. A driver whose prerequisite is
  absent yields an **honest** `unsupported` / `auth-required` record naming the exact
  missing prerequisite (section 14). On a provisioned runner, a missing launcher
  implementation, a failed denial or a mismatched receipt is a **failure**, not
  `unsupported` (section 12.2 and Decision 5 in section 16.1). The gate requires a probe
  result for **every driver** and schema-valid evidence; it does not require every harness to be
  present, but it forbids a fabricated `observed`.

- **GATE-3 cross-harness workflows with writers in worktrees.** Run writers on at
  least two different harnesses, each in its own checkout. The supervisor captures each
  candidate (section 7.3), checks its full diff and payload (section 7.4) and explicitly
  merges only the exact verified commits. Run two concurrently confined workers and prove
  neither can read or write the other's checkout, the run store, or the other's shared git
  administration, nor read or control the other run (section 7.2). Where the designated
  Windows runner's OS confinement is not provisioned, this leg is reported `unsupported`
  (exit 3) with its exact prerequisite and never faked (section 14).

The gate closes only with an independent cross-model verification record bound to the
passing revision and an evidence digest (Phase 0 spec section 16): a reviewer of a
different model family records its verdict and observed identity, and the gate runner
rejects an absent, same-family, stale or failed review.

### 1.2 Non-goals of Phase 1 (deferred, with their phase)

- The `eval.yaml` compiler, transcript normalizers for every harness, graders at scale,
  the certification matrix, optimizer adapters and the security-scanning lanes — **Phase
  2** (program design section 13 row 2).
- The nine entrypoints with routing, the tool families beyond the `workflow` family, LSP,
  the `setup` scaffold and design-style generators, the pipeline generator — **Phase 3**.
- The twelve packs' content (playbooks, roles, knowledge, evals) — **Phase 4**.
- **Browser control is explicitly disabled in Phase 1** (section 9.4): no worker browser
  session is enabled until per-worker browser isolation and an in-boundary-only control
  endpoint are implemented and probed. Until then any browser capability reports
  `unsupported` with that prerequisite.
- The emitters and loader/validator rows for harnesses Phase 1 does **not** provision
  follow the phase that first provisions each harness. Phase 1 carries forward the Phase-0
  §17.1 emitter/validator inventory with a per-item status and schedules only the rows its
  own drivers bring online (section 16.3).

Phase 1 ships only what the full runtime requires, plus the probe, registry and compaction
foundations that Phase 2's quality pipeline imports.

### 1.3 Platform support levels (stated explicitly)

- **Windows** is the full-scope platform for Phase 1: GATE-1, GATE-2 and GATE-3 all run
  on Windows; the real OS execution boundary is the restricted Windows Job Object +
  distinct low-privilege worker identities (section 7.2 and Decision 5 in section 16.1).
- **Linux** runs GATE-1 (the fixture table, fake driver, offline) and the offline Tier
  0/Tier 1 suites in hosted CI, bound to the same revision as the Windows GATE-1 result.
  **Real-worker execution on Linux is not in Phase 1's exit gate.** A real Linux worker
  needs a Linux execution-boundary backend (a separate low-privilege user plus a network
  namespace or an equivalent confinement); that backend is specified as a capability-probe
  prerequisite (Decision 5 in section 16.1). Until it is provisioned, a restricted Linux
  dispatch is **refused fail-closed** with the exact missing backend named, exactly as an
  unprovisioned Windows runner is (section 14). This spec does not promise a Linux
  real-worker route it has not proven.

---

## 2. Deliverables and repository layout

Phase 1 fills the runtime directories the program design reserves (section 12) and
extends the Phase 0 skeleton. Each path is owned by exactly one plan task per wave (the
Phase 0 wave/owned-path model; the breakdown lives in the companion plan, not here).

```
agent-framework/
├─ packages/
│  ├─ workflow/      drivers/ (eight + fake; + backend-handle callback) · sandbox
│  │                 (full API + static preflight) · supervisor (detachable, IPC, registry)
│  │                 · scheduler + cross-run admission authority · journal (+ budget +
│  │                 approval records) · budget/ · worktrees + commit service + checker
│  │                 runner · permissions (+ per-permission enforcement) · result tool
│  │                 (broker-routed) · progress (+ watch, plan, pending gate) · library
│  ├─ cli/           afw run · status · result · stop · resume · doctor · gc · watch · build;
│  │                 talks to the detached supervisor over authenticated IPC (not in-process)
│  ├─ build/         + the emitters, loader fixtures and registry rows Phase 1 brings online
│  ├─ compaction/    boundary compaction + the credential-redaction boundary (NEW)
│  ├─ mcp-kit/       (unchanged core; the workflow family uses it)
│  └─ schemas/       + grant (enforcement field), journal, budget, approval, harness-tools-registry,
│                    probe-report, progress (plan/pending), gate-report (phase-discriminated) (NEW/EXTENDED)
├─ servers/afw/      the always-on `workflow` tool family mounted in the shipped server:
│                    workflow_run (top-level + child) · status · result{wait} · stop · guide
├─ plugins/afw/      + saved pattern-library workflows and authoring guidance
├─ tests/
│  ├─ conformance/   the full normative fixture table (fake driver + recording transports)
│  ├─ fixtures/      fake harness CLIs + recording/scripted transports per driver
│  ├─ replay/        recorded journals incl. budget-observation + grant-narrowed replay
│  └─ acceptance/    GATE-1..GATE-3 + the eight-driver probes + the detached-client proof
└─ scripts/          + per-driver probe runners, doctor/gc tooling, gate runner
```

New workspace surface: `@afw/compaction`. Schema additions/extensions published by
`@afw/schemas` are listed in section 13.3. No symlinks in
tracked content or in any shipped `targets/` install root (program design section 8/11).
No machine-specific absolute path appears anywhere; all heavy state resolves under
`AFW_WORK_ROOT`.

---

## 3. The AgentDriver interface and the eight drivers

### 3.1 The interface (Phase 0 seam, extended for durable handles)

The `AgentDriver` seam Phase 0 shipped — `id`, `version`, an explicit `launch` kind
(`os-process` | `in-process`), and `capability()` / `dispatch()` / `cancel()` — is the one
Phase 1 extends (program design D14). Phase 1 keeps the dispatch-guard contract exactly
(a driver whose `launch` is `os-process` or omitted dispatches only when the run's
boundary is `os-enforced`; only an explicit `launch: "in-process"` is exempt) and adds
operation checkpoints, output provenance and trusted effect settlement to meet the
program design's recovery and validation requirements.

- **An operation-scoped backend-handle callback.** `dispatch()` receives a callback the
  driver invokes **as soon as a durable backend handle exists** (a provider job id,
  resumable session id, or equivalent) — after dispatch and **before** settlement. The
  supervisor persists the handle immediately (journal fsync) and, where the harness
  supports it, dispatches with a **pre-assigned idempotency key** recorded before
  dispatch, so a crash during a real generation does not lose the only reference needed to
  find the pending operation (program design 4.4). A driver with no durable handle
  declares so in its capability record. This is new; Phase 0 exposed a handle only in the
  final `Settlement`.
- **Honest side-effect reporting.** Phase 0's real drivers return `sideEffect: "none"`
  unconditionally. Phase 1 drivers report the worktree changes they produced, but the
  authoritative `sideEffect` status is **derived by the supervisor** from the committed
  diff and the pinned checker (section 7.4), never trusted from the driver's claim.

A successful settlement records its actual `outputSource` (`text`, `native`,
`result-tool` or `repair`), usage and supervisor-derived effect. A schema-bearing value
must pass host validation against the author's original schema. A tool submission carries
its accepted receipt. A failed attempt records its selected mode and typed failure even
when it produced no output. Written effects require the local receipt of section 7.3.
Provider keys and handles are independent, optional capabilities of the exact route.

**Recovery mapping.** Every primary and fallback mode in section 3.2 has two probe fields:
the outbound provider idempotency-key field (or `unavailable`) and the earliest inbound
operation locator plus its lookup operation (or `unavailable`). The supervisor always
allocates a local operation id. Only a demonstrated provider field that accepts the same
key across reconnect and resolves to one accepted operation counts as a provider key.
A message correlation id does not qualify. Record each observed wire method and field
name, event, lookup binding and evidence digest in the route report. The F41 recording
backend accepts a `requestKey` before executing, emits `operationHandle` at acceptance
and supports lookup of that exact operation by either value across disconnect. Count
acceptances at the backend independently of the supervisor journal. Phase 1 uses these
mappings:

| Transport mode | Locator available for the probe to exercise | Provider-key mapping |
|---|---|---|
| Claude Code stream | Session id from the initial stream event, with session resume and an operation-specific lookup if observed | Unavailable unless the route probe verifies a provider field |
| Codex exec / app-server | Thread id from the start event, paired with the accepted turn id and app-server thread/turn lookup where available | Unavailable on exec. On app-server record the actual accepted idempotency field only after duplicate submission and lookup prove a single acceptance |
| Antigravity stream | Check start events for a durable session/operation locator and verify reconnect lookup | Unavailable until independently observed |
| Every ACP primary or fallback, including OpenCode, Hermes and generic peers | `session/new` session id, with advertised session load and operation-specific evidence of the accepted prompt | Base ACP supplies no provider key. A peer extension must pass the duplicate-key probe |
| OpenCode standalone / HTTP | Session and message ids from events or the HTTP acceptance response, verified by message lookup on that mode | Unavailable on standalone. HTTP needs an observed server-deduplicated request field |
| Pi RPC / JSON, Hermes one-shot and Copilot CLI JSON | Check the mode's initial events for a durable session or turn id and verify lookup on reconnect, otherwise unavailable | Unavailable until the concrete mode demonstrates deduplication |

Persist each emitted durable locator immediately, even when it establishes only session
identity. With a key alone, recover by key lookup. With a handle alone, recover by an
operation-bound lookup. With both, verify that both identify the same acceptance.
With neither, an isolated checkout-only writer may still run under section 7.3 if its
only publishable effect is the supervisor's commit. An operation that requires recoverable
provider-side effects is refused before dispatch unless its route proves that lookup.
An ambiguous lookup after dispatch blocks provider reconciliation with zero redispatches.
A verified local receipt settles a checkout-only effect independently of provider support.

**Relationship to Phase 0.** Phase 0 implemented three drivers against this seam:
`claude-cli` (native), `acp-generic` (ACP result-tool → repair) and `fake`. `fake` stays
the test driver. The `codex-exec` capability-record template Phase 0 shipped declares
`structuredOutput: "tool"`; Phase 1 corrects it to `native` when the real `codex-exec`
driver lands (its native `--output-schema` flag), filled by the probe, not the template.

### 3.2 The eight drivers (the per-harness table is authoritative)

The eight drivers are the eight transport implementations in the program design's
architecture diagram (section 3), one per T1 harness plus Copilot CLI plus the generic
ACP client. **This table is authoritative for primary and fallback selection**; harness
tier (program design D13) is independent of driver count (a harness may be T2 for
packaging yet have a dedicated driver here). A fallback is a **named concrete route**, not
"retry under another driver id"; a fallback never switches credential route or widens the
grant, and the runtime verifies the fallback stays within the authorized route and grant
**before it starts** (program design 4.2, 4.3). Exact CLI flags and ACP option categories
are confirmed by the capability probe, not asserted from documentation.

| # | Driver id | Harness(es) served | Primary transport | Named fallback | Structured-output rung (selected from observed capability before prompting) | Auth / billing (recorded per transport, never stored) |
|---|-----------|--------------------|-------------------|----------------|-----------------------------------------------------------------------------|-------------------------------------------------------|
| 1 | `claude-cli` | Claude Code | `claude -p --output-format stream-json --verbose`; decode the terminal structured message | `claude-agent-acp` over `acp-generic` | **native** (`--json-schema`) | own login locally; API key in CI |
| 2 | `codex-exec` | Codex | `codex exec --json` one-shot; `codex app-server` for session resume | `codex-acp` over `acp-generic` | **native** (`--output-schema`) | ChatGPT login locally; API key in CI |
| 3 | `agy-cli` | Antigravity | `agy -p --output-format stream-json` | `agy acp` over `acp-generic` | **native** (`--json-schema`) | API key or eligible Enterprise only → `auth-required` on a consumer login |
| 4 | `opencode` | OpenCode | `opencode acp` (native ACP, HTTP MCP injection) | `opencode run --standalone --format json`, or HTTP server | **result-tool → repair** | provider keys or supported subscriptions; the documented free-model route is a **distinct route** requiring no login, subject to provider reachability and quota |
| 5 | `pi-rpc` | Pi | `pi --mode rpc` | `pi --mode json`; Pi ACP unavailable until a concrete peer/mode is configured and probed | **result-tool** (terminating tool) | provider keys |
| 6 | `hermes` | Hermes | `hermes acp` | `hermes chat -q --oneshot --format stream-json` | **result-tool → repair** | provider keys |
| 7 | `copilot` | Copilot CLI | `copilot -p --output-format json` | `copilot --acp` over `acp-generic` | **result-tool** | Copilot subscription |
| 8 | `acp-generic` | any other ACP agent; the concrete ACP fallback peer for a T1 harness | ACP over stdio to a **named** peer/mode | — | **result-tool → repair** | per agent/peer |

**Rung selection is decided before prompting, from observed capability (resolves the
revision-1 contradiction).** For each schema-bearing dispatch the runtime selects exactly one rung from
the driver's capability record:
- **native** — the author schema (adapted to the portable dialect at the driver boundary)
  is passed on the native flag; the result is decoded from the **terminal settlement
  message**, never from free assistant text; `outputSource` is `native`.
- **result-tool** (tool-required) — the run/step/attempt-scoped result tool (section 7.5)
  must be callable (non-consuming probe before the prompt) and must submit a receipt; if
  the tool is **absent** or the **receipt is missing**, the attempt **fails** — it never
  falls through to text, and it never substitutes `schema: true` for a schema-less call.
- **repair** (extract/validate/repair) — used **only** for a route whose capability record
  declares `repair` as its rung. On invalid output allow one bounded repair prompt with a
  fresh attempt id in the **same native session**. Verify the session id on both prompts
  and the terminal reply. A session change or second invalid result fails the step.

**Plain-text settlement.** On every route a schema-less call reads the successful turn's
terminal assistant text, including a stream assembled from that turn's assistant text
events and closed by its terminal event. It returns a string with `outputSource: "text"`.
It sends neither a schema flag nor a result tool, requires no submission receipt and
never substitutes `schema: true`. An explicitly supplied boolean schema still selects
the structured path. F2 distinguishes these cases even on a tool-mode driver.

**Model and effort on the wire.** The following controls form part of the authoritative
route table. For every selection record the actual outbound setting and accepted effective
value from the route's config, startup or terminal evidence. If the mode cannot apply and
confirm a requested setting, refuse with `setting-unsupported` before sending a prompt.
One-shot modes need a prior probe of that exact configuration before invocation. A
contradictory runtime receipt fails the attempt.

| Route | Model and effort controls |
|---|---|
| Claude Code stream, Antigravity stream, Copilot CLI JSON | `--model` and `--effort` on the actual invocation |
| Codex exec | `-m` and `-c model_reasoning_effort=` with the resolved value |
| Codex app-server | Set the thread model and turn reasoning effort through the negotiated session/turn configuration. Require confirmed settings before sending work on a resumed thread |
| OpenCode standalone | Encode the pair as `provider/model#variant` and verify the selected variant |
| OpenCode HTTP | Set provider/model and variant on the authorized session request. Refuse when the server lacks a confirmed mapping |
| Pi RPC and JSON | `--model` and `--thinking` on startup |
| Hermes one-shot | `-m`, `--provider` and `--reasoning` |
| Every ACP mode above | Discover the peer's advertised model and effort/thinking categories, select their offered values with `session/set_config_option`, and verify both effective values from the responses before `session/prompt`. Apply the permission-request contract of section 7.6 on each such session |

Each driver declares its capability **dimensions** through the capability record and the
linked probe report (section 12): `structuredOutput`, `effortLevels`, `usageAccounting`
(`exact` | `admission-only` | `estimated`), `cancellation`
(`confirmed` | `best-effort`, reaching the owning driver), `sessionResume`,
`mcpInjectionScope` (`per-run` | `shared-config`), `interaction` (whether a child can reach
the user), host-chat posting, host-turn usage feed (for the Workflow-compatible budget),
per-permission `enforcement`, `executionBoundary`, `credentialSource` and
`billingPrincipal`, each with a `state` and a witness.

**How it is tested.** Each driver ships a **recording** in-process transport so its
parsing, rung selection, model/effort application (the recording transport asserts the
actual flags/options sent and confirmed), failure modes, plain-text settlement and host
validation run offline and deterministically in Tier 1, with no model call. An offline
fixture per result-tool driver covers: tool discovery, an accepted closed payload, a
rejected second/stale submission, plain text under a schema-less call, repair on an
eligible route, and tool-absence/missing-receipt (must fail). The real transport is
exercised only by the Windows capability probe (section 12) and GATE-2/GATE-3.

---

## 4. The `workflow()` script API surface

Workflow scripts run in the QuickJS-NG WebAssembly sandbox Phase 0 shipped (program design
4.8), which confines the **script only** — workers run outside it behind the OS execution
boundary (section 7.2 and Decision 5 in section 16.1). Phase 1 completes the API to the full Workflow-script contract and
adds a **static preflight** (section 4.2).

**Relationship to Phase 0.** Phase 0 exposed `meta`, `args`, `agent()` and `parallel()`,
with `pipeline()`, `workflow()` and `budget` stubbed to throw `unsupported`, and it
validated `meta` and banned nondeterminism **at evaluation time** (it evaluates the module,
dumps `meta`, and checks it is pure data; the prelude throws when a banned primitive is
reached). Phase 1 replaces the three stubs with their real implementations, adds `log()`,
and moves metadata and nondeterminism rejection to **before evaluation** (section 4.2), so
a computed literal, a getter yielding valid data, or a banned primitive reached only after
an earlier `agent()` call is rejected with **zero dispatch**.

### 4.1 The surface

- **`meta`** — a pure-literal module export declaring run metadata, chiefly
  `phases: string[]`. See section 4.2 for the static validation.
- **phase matching** — `agent()` and the group calls `parallel()` / `pipeline()` each take
  an options object with an optional `phase`. A `phase` value must be one declared in
  `meta.phases`; an undeclared phase is rejected before dispatch. A group's `phase` applies
  to its member calls that do not set their own (section 4.3).
- **`args`** — the verbatim admitted input value. Reject credential-bearing args before
  run creation, hashing, evaluation or delivery (section 13.1 and fixture F9).
- **`agent(prompt, opts) -> value | null`** — one sub-agent call. `opts` carries the
  superset options of program design 4.1: `phase`, `profile`, `harness`, `model` (may be
  `harness:model`), `effort`, `playbook`, `permissions`, `schema`, `budget`, `timeoutMs`.
  Returns the validated value, text when no schema is given, or `null` on terminal failure
  or skip (it never throws for a worker failure). Each option's per-call outcome is defined
  in section 4.3. Model/effort precedence is section 6.5.
- **`parallel(fns, opts?) -> value[]`** — a barrier over zero-argument thunks. It **never
  rejects**, including when a thunk **throws synchronously** or **returns a rejecting
  promise**: that slot resolves to `null`. Result slots are filled in **input order**
  regardless of settlement order. Excess `agent()` calls above the concurrency cap are
  queued, never dropped. `opts.phase` applies to member calls.
- **`pipeline(items, stages, opts?) -> result[]`** — a staged map that is **not** a
  barrier: each item flows through the stages **independently**, so an item that finishes
  early does not wait for a slow sibling. Each stage is called with `(prev, original,
  index)`. A stage that **throws** skips only that item's remaining stages; that item's
  result slot holds a typed per-item error marker (not `null`, so it is distinguishable
  from a passed-through null). A stage that returns an ordinary `null` passes that value
  through. A stage may be pure script (no `agent()` call); only real `agent()` calls count
  against the agent cap. Items beyond the accepted maximum are rejected with an explicit
  error. `opts.phase` applies to agent stages.
- **`log(...args)`** — a deterministic logging primitive; lines recorded in call order,
  relayed verbatim (no model composes them), reproduced on replay, no control-flow effect.
- **`budget`** — `budget.total` (number or `null`), `budget.spent()` and
  `budget.remaining()` (number or `Infinity`). Contract in section 6. Once `spent()`
  reaches `total`, a further admitting `agent()` call throws **before dispatch**. A script
  may branch directly on `spent()` / `remaining()`; those reads are ordered observations
  recorded in the journal so replay reproduces the branch (section 6.4).
- **`workflow(script, args, opts) -> value`** — invoke a **child workflow**. A child shares
  the parent's concurrency pool, the per-run agent-count cap, the abort signal and the
  budget admission authority, bound to the parent run and its resolved ceiling (section
  6.6). **One nesting level only**: a child that calls `workflow()` is rejected, and the
  authenticated child-creation routes (CLI and MCP) **cannot reset the nesting depth**
  (sections 6.6, 7.6 and 8.3).

### 4.2 Static preflight (before evaluation)

Before the module body is evaluated, a syntax-level preflight over the script source (its
parsed form) enforces two rules, so neither can be satisfied by a value computed at
runtime and neither can occur after an effect:

- **`meta` must be a literal.** `meta` must be an object/array literal of literals (no
  call, member expression, getter, template concatenation, or identifier reference). A
  computed literal (e.g. `'Sc' + 'an'`) or a getter is rejected here, before evaluation
  (fixtures F33, F34). This replaces the Phase-0 evaluation-time `isPureData` check, which
  a deterministic expression could pass.
- **Banned nondeterminism is rejected statically.** A reference in the source to a banned
  primitive (`Date.now`, argless `new Date()`, `Math.random`, timers, `performance.now`,
  host randomness/IO) is rejected before evaluation, so a banned use that would only be
  reached **after** an earlier `agent()` call still rejects the whole script with **zero
  dispatch** (fixture F35).

The preflight resolves lexical bindings throughout the module, including deferred
functions. Permit local bindings, the documented script API and an explicit allowlist of
deterministic intrinsics. Ambient namespaces may appear only as the base of a statically
named, allowlisted member. Reject aliasing, destructuring or computed access to an
ambient namespace, unbound identifiers, global-object access, dynamic code evaluation,
imports and reflective/prototype traversal. Member access on script data and supported
collection operations remains available. Computed reads require a proven data receiver
and a data-only key (for example an array index). Reject expressions the checker cannot
classify before evaluating the module. The runtime guards remain defence in depth. F35
places an indirect access after a valid call and checks that the first call never runs.

### 4.3 Per-call option outcomes

Each `agent()` option has a defined input, precedence, project resolution, runtime
behaviour and journal entry; a runtime may not accept and ignore an option:

- **`phase`** is the nearest enclosing group's declared phase unless the member supplies
  its own declared phase. Validate a group's phase at entry, before starting its members.
  Journal the effective phase of each dispatched call (F38).
- **`timeoutMs`** is a positive integer in milliseconds from dispatch to the step deadline.
  On expiry atomically revoke attempt callbacks, result acceptance and commit eligibility,
  return `null` for the timed-out call and request cancellation from its owning driver.
  Journal the deadline and the separate termination/effect outcome (sections 6.6 and 7.3).
- **`budget`** is a nonnegative integer limit in output tokens for this call. Zero or a
  request exceeding the available run/turn balance throws `call-budget-refused` before
  dispatch. Reserve an admitted limit atomically against the available balance. Require
  a route that enforces the output cap, otherwise refuse before dispatch. Charge actual
  usage once, return unused reservation at accounted settlement and retain reservations
  while usage is unknown. A reported overrun charges actual usage, fails the call, and
  disables that route's cap claim. F39 checks the admitted cap, refusals and deadline.
- **`permissions`** narrows the receiver-derived ceiling before admission. Record the
  effective grant and enforce it at every receiver (section 7.6).
- **`playbook`** selects a trusted installed descriptor by logical id. Resolve its revision,
  output contract and pinned checker before dispatch. Bind them and the allowed change
  scope to the operation. An unknown id throws `unknown-playbook` before dispatch. A required checker
  unavailable at resolution returns `null` and records `unverified` with zero dispatches. Checker failure
  after dispatch follows section 7.4. F40 observes both descriptor and grant.
- **`profile`, `harness`, `model`, `effort`** resolve per field under section 6.5.
  `model` may be qualified as `harness:model`. Section 3.2 defines the wire controls.

**How it is tested.** The full API is exercised by the normative fixture table (section 5)
against the `fake` and recording drivers, deterministically, with no model call.

---

## 5. The normative fixture table (the key Phase 1 deliverable)

This table is the Phase-1 deliverable named in program design sections 4.1 and 13 (row 1) — GATE-1. Every row runs with the `fake` driver and recording in-process
transports, deterministically, on Windows and Linux (same revision), as Tier 1
conformance. Each row states its **input**, the **expected value or error**, and the
**expected side effects** (journal records and run-report fields). Every fixture ships a
known-good and a known-bad reference and a `--self-test`, run first. A self-test must
accept the good evidence and reject the bad evidence. The table defines the complete
GATE-1 inventory. The subject index below identifies the contract exercised by each row.

| # | Input | Expected | Side effects |
|---|-------|----------|--------------|
| F1 | `meta = { phases:['Scan'] }`, pure literals; body makes **no** call | parsed; phase `Scan` recognised | **none** (zero dispatch) — the Phase-0 case, restored |
| F2 | On every recording route, send `agent(p)` with terminal text `ready` and no tool submission. Pair with an explicit boolean schema on a tool-mode route | schema-less call returns `ready`. Explicit-schema call without a submission fails | one dispatch and one `text` settlement for the first call, zero schema flags, tool mounts and receipts. Reject a journal that labels this a `result-tool` success without its receipt |
| F3 | Supply a valid schema result on each observed rung. On a repair-capable recording route first return invalid text, then a valid object | host validates and returns the object. Repair permits one retry on the original session only | record native, accepted tool receipt or repair provenance respectively. Capture both repair prompt session ids and distinct attempt ids. A switched session fails with no cached value |
| F4 | `agent()` where the driver terminally fails or the step skips | returns `null` | `settle.failure` recorded; no `value` cached |
| F5 | `parallel([a,b,c])` where `b` settles slowest | slots in **input order**; barrier never rejects | three `dispatch`/`settle` pairs; settlement order recorded distinct from slot order |
| F6 | `agent(p,{schema:<invalid schema>})` | throws **before** dispatch | no `dispatch` written |
| F7 | Use distinct trusted selected-profile, host and default values, then override each field at the call on a recording transport | resolve each field from explicit option, selected profile, host, then default. A missing field falls through | record the winning source per field and compare the effective values against the actual transport configuration in section 3.2 |
| F8 | a script calling `Date.now()` / `Math.random()` / argless `new Date()` / a timer | rejected by the static preflight before any dispatch | no `dispatch` written |
| F9 | Start and resume with a safe nested args value. Submit the same shape with a synthetic credential, both top-level and as child args | safe args reach the script verbatim on start and replay. Sensitive args produce `credential-bearing-input` before run creation | compare evaluated value, run-open value and args identity on both passes. Refusal creates no run-open, hash, model payload or resumable request. Capture diagnostics and require zero occurrences of the seeded value. With admitted safe args and a secret in prior worker evidence, verify the recording downstream model, reviewer and host chat receive only the safe projection on delivery and replay (section 13.1) |
| F10 | concurrency `max(1, min(16, CPUs−2))` at synthetic CPU counts 1, 2, 3 and a saturating count | the small-host floor is 1 (clarification to program §4.1); excess `agent()` calls queue, none dropped | dispatch timestamps show queueing at each pinned CPU count |
| F11 | Give `{}` to an object schema with required `answer`, then to one with optional `answer`. Give explicit `null` to a nullable schema and the scalar string `"7"` to an integer schema | required case returns `null` with `result-invalid`. Optional case returns `{}`, nullable case returns a successful `null` and integer case returns the number `7` | record failure without a value only for the required case. Cache the three validated values with their original types. No pending question |
| F12 | Through authenticated CLI revised-script resume, edit a child writer between an unchanged prefix and an unchanged reader. Original writer already has a verified commit. Include two identical prefix prompts at different positions with distinct answers, the second-listed one settling first | both prefix hits release in original settlement order. Changed writer blocks and reader waits. After exact-revision authorization of a distinct replacement operation, the writer and reader each run live once | original counts 2 prefix, 1 writer, 1 reader. First resume adds 0/0/0. Authorized continuation adds 0/1/1 in writer-then-reader order. Reader sees the new verified bytes. Record both operation ids and preserve the original receipt |
| F13 | `meta` that is a getter / function / expression | rejected by the **static preflight** before evaluation | no `dispatch` written |
| F14 | `agent(p,{phase:'Nope'})` with `Nope ∉ meta.phases` | throws **before** dispatch | no `dispatch` written |
| F15 | `parallel([a,b])` where `b` is a **thunk that throws synchronously** | `[valueA, null]`; barrier resolves (never rejects) | `b`'s failure recorded; slot order preserved |
| F16 | `pipeline([x,y],[s1,s2])` reading `(prev, original, index)`; **no barrier** | each item threads `s1→s2`; each stage sees prior value, its original item and index | per-item/per-stage records; items do not wait on each other |
| F17 | a stage **throws** for item `y` only | only `y`'s remaining stages skipped; `x` completes; `y`'s slot holds a **typed per-item error** (distinct from null) | `y`'s skip recorded; `x` unaffected |
| F18 | a stage returns an ordinary `null` for item `x` | `null` **passes through** to the next stage (not a skip) | next stage dispatched with `prev === null` |
| F19 | 1,000 then 1,001 **actual `agent()` requests** | the 1,001st rejected with an explicit error | no `dispatch` for the rejected call |
| F20 | `parallel`/`pipeline` with 4,096 then 4,097 **pure (no-agent) items/thunks** | 4,096 accepted; 4,097 rejected with an explicit error; **no agent dispatched**, so the item limit is proven independent of the agent cap | no agent `dispatch` for the batch |
| F21 | Use separate runs for each limit. Fill a shared pool of two with parent and child workers, queue a sibling child, then stop the parent. Separately admit 400 parent, 300 child and 300 sibling-child calls with ample budget. In a third run share a turn budget of 20 across host, parent, children and a sibling top-level run using F28's readings | peak concurrency two, queued work never starts after abort. Call 1,001 is refused. In the budget run a new sibling call throws `budget-exhausted` after only two worker admissions, while a pool slot is free and before any abort | child `run-open` binds parent and child credential digest. Record the distinct admission reasons and cancellation at each active owning driver. Budget refusal has no dispatch |
| F22 | a child workflow that calls `workflow()`, and an attempt to re-enter via the authenticated child-creation routes (CLI, MCP) to reset nesting | both rejected (one nesting level; the authenticated routes cannot reset depth) | no grandchild `run-open` |
| F23 | Select a project profile while the host supplies different values. Override its harness with a matching qualified model and then with a conflicting explicit harness and model qualifier | selected profile wins over host. Matching explicit selectors win over profile. The conflicting pair throws `routing-conflict` | report the winning field sources and actual wire settings on success. On conflict record refusal with zero driver prompts or dispatches |
| F24 | Request matching explicit harness and qualified model on each applicable recording route, then exercise an unavailable or unconfirmed effort | the qualified model dispatches on the named harness with the controls in section 3.2. The unsupported case throws `setting-unsupported` before prompting | assert actual argv or protocol fields, accepted config and selected peer. Count one prompt on success, zero on refusal |
| F25 | a budget with `total` set; calls drive `spent()` to `total` across a run tree | the next admitting `agent()` after `spent() >= total` **throws before dispatch**; with no target `total` is `null` and `remaining()` is `Infinity` | ordered budget observations recorded; the throwing call writes no `dispatch` but writes a refusal observation |
| F26 | a standalone run (no observed host-usage feed) | runtime-owned ledger; run report says **standalone**; the card shows the configured ledger, **not** `null` | budget mode recorded in the report and card |
| F27 | A settled call omits usage in each mode. In Workflow-compatible mode set total 20 and hold a worker's final cumulative reading at 7 with 5 already charged from the host | standalone records unknown and refuses the next admission. While the turn is incomplete both script reads and admission throw `telemetry-incomplete` in Workflow-compatible mode. Once the missing 7 is verified, `spent()` is 12, `remaining()` is 8 and one eligible call can start | order fault, read errors and pre-dispatch refusal. Incomplete or duplicate partial telemetry cannot reopen admission. Record one recovery and one debit of 7 |
| F28 | For one turn from zero, deliver host cumulative readings 3, 5, 5 and worker A readings 4, 7, 7 and worker B readings 2, 8, 8 with stable source ids | charge host 5, A 7, B 8. Final spent is 20 and remaining is 0 at target 20 | ledger deltas are 3+2, 4+3 and 2+6 respectively. All three duplicates charge zero. Each source is counted even where its turn id matches |
| F29 | First exhaust a budget while a held call runs on an admission-only route. Then hold a writer past its deadline. One recording driver acknowledges only the cancel request, writes inside its checkout and submits a late result. Another confirms termination with a process-exit witness | budget exhaustion refuses the next call while the held generation continues. Both timed-out calls return `null`. The best-effort writer's effect stays pending and fenced until termination and inspection. Only the second may immediately proceed to inspection | record the declared budget/cancellation capabilities and which behavior was observed. Reject late result and commit requests. No ref move, merge or cache entry. A waiting writer gets a fresh checkout. Record late diff as quarantined and remove the checkout only after reconciliation and safe cleanup |
| F30 | replay of a run carrying ordered budget observations | recorded observations feed the cached prefix; the live ledger applies only to new work; the same admit/throw decisions reproduce | the replayed prefix reproduces the branch and admissions |
| F31 | a script calling `log(...)` | lines recorded in order, relayed verbatim, reproduced on replay; no control-flow effect | identical `log` lines across replay |
| F32 | `agent(p,{phase:'Scan'})` with `Scan ∈ meta.phases` | matches; dispatched | one `dispatch`+`settle`; the task line records phase `Scan` |
| F33 | `meta = { phases:['Sc'+'an'] }` (computed literal) | rejected by the static preflight before evaluation | no `dispatch` written |
| F34 | `meta` with a getter property yielding valid data | rejected by the static preflight before evaluation | no `dispatch` written |
| F35 | After a valid `agent()` call place first a direct `Date.now()` and separately an alias of ambient `Math` followed by a computed member read. Include a safe local array-index read as a control | each banned script fails static preflight over the whole module. The control runs normally | zero dispatch and no module-body log for either rejection. One dispatch for the control |
| F36 | `parallel([a,b,c])` where `b` returns a **rejecting promise** and `c` is held until `a` settles | `[valueA, null, valueC]`; barrier never rejects; held sibling proves the barrier is not a race | per-slot outcomes; settlement order recorded |
| F37 | `pipeline([x,y],[s1,s2])` holding `x` in `s1` until `y` finishes `s2` | both complete; `x` never blocks `y` — proves **stage overlap** / independence | per-item settlement order shows overlap |
| F38 | Declare `Scan` and `Check`. Give both a two-thunk parallel group and a two-item single-stage pipeline phase `Scan`. Each calls a recording worker returning its member index. Member 0 inherits, member 1 sets `Check`. Repeat with an undeclared group phase | each valid group returns `[0,1]`. The undeclared group throws a phase error before any member starts | match wire and journal by member index. Each group has exactly two dispatches with phases `Scan`, `Check` in slot order. The invalid group has zero |
| F39 | With 10 output tokens available, request caps of 0, 11 and 4, then run a held call with `timeoutMs: 25` using a controlled clock | first two throw `call-budget-refused`. Third passes 4 on the wire, uses 3 and releases 1. Held call remains pending at 24 ms and returns `null` at 25 ms | record two pre-dispatch refusals, one debit of 3, remaining 7 and one timeout/cancel at the owning driver. F29 checks the late writer |
| F40 | Select installed playbook `outline` under a writable run allowing two tools. Request `workspace-write`, one of those tools, network `off` and an OS-enforced write scope limited to artifact `outline`. Pin its checker revision before dispatch. Repeat with unknown id, missing checker, a level raise to `full`, and tool-only evidence for the OS minimum | valid call returns the checked artifact. Others give `unknown-playbook`, `unverified`, `grant-denied` and `enforcement-insufficient` respectively | valid case has one dispatch with the exact narrowed grant, descriptor revision and checker digest. Each negative has zero dispatches and no eligible commit. On its ACP recording variant also run section 7.6's offered-id and per-request deadline controls |
| F41 | Interrupt a recording backend after acceptance, before settlement. Test key plus early handle, key-only lookup, operation-handle-only lookup, and ambiguous session-only evidence. Independently crash a checkout-only writer without provider support at each local publication boundary in section 7.3 and race two resumers | the recoverable backend cases must reconnect to the single original operation. Ambiguity blocks. Local recovery follows the recorded candidate, passing receipt and expected ref exactly as section 7.3 specifies | assert one provider acceptance, zero redispatches and no Git success inferred from a session. Count ref promotions, verify exact commit and merged tree, and require one reconciliation outcome under the ownership lock |
| F42 | two differently authorized workers run **concurrently** (test-double boundary) | each reaches only its own checkout; peer files, the run store, and the peer's status/result/control are **denied**; each denial bound to the worker and grant | per-worker denial receipts recorded |
| F43 | Record three sequential reader calls A, B, C. Only B inherits an optional tool permission. A and C explicitly restrict their tools. Replay byte-identical script, args, prompts, options, attachments, route/version and base. Change only the trusted host ceiling by removing that permission | A has the same effective grant and hash and is a cache hit. B's grant and hash change. B runs once with narrower authority and C runs once despite its unchanged hash. A direct request for B's old value and full-result handle with the valid run capability and narrower grant returns `grant-denied` | compare canonical inputs field by field and hashes at all three positions. New dispatch counts 0/1/1. With the broad grant the old read succeeds. Independently exercise an agent callback invoking the removed tool, a direct injected-tool call, a child requesting the removed tool and a fallback requiring it. Each succeeds in its authorized control and is denied independently at the narrowed receiver before use. A sibling attempt also cannot use B's result-tool callback |
| F44 | At total 20 record spent 5, then an intervening sibling debit of 4. Branch on `remaining() == 11` and crash before dispatch inside that branch. Resume and admit one call charging 3 | replay reads 5 and 11 in order, takes the same branch and admits once at the cached-to-live boundary. Final spent is 12, remaining 8 | the original 5 and 4 occur once each in the ledger. The only new debit is 3. Replaying a recorded exhaustion throw also reproduces it with zero dispatch |
| F45 | Pause one call for a question and one for approval. Exercise `afw watch` answer/approve with a valid human, a stale revision, wrong run and a valid run-capability holder lacking human authority. Include a refusal with no question | answer the question and return the validated continuation value. Invalid approvals leave the gate pending. Correct authenticated human approval of the exact pending revision releases it once. Refusal returns `null` | check plan, pending item and evidence on the card before approval, durable actor/decision binding, one continuation and one settlement. Repeated approval adds zero dispatches |
| F46 | Give separate workers an invalid structured result, a provider refusal without a question, and a question followed by a valid answer | first two return `null` with `result-invalid` and `provider-refused` respectively. The third call stays pending until answered, then returns its validated value | only the question creates a pending decision. Exactly one final settlement per call, no redispatch on answer |
| F47 | Capture an in-scope immutable candidate from the expected base, then have the trusted checker fail on its payload. Also supply a forged worker pass receipt | return failure, quarantine the candidate and record the actual failing checker receipt | assigned ref remains at base before and after recovery. No verified receipt, cached success or merge entry. Merging a passing sibling leaves the rejected payload absent |
| F48 | Allow one named artifact and add a second unexpected file **inside the assigned checkout** alongside the correct artifact. The artifact checker alone would pass | reject the entire candidate on its full diff as `scope-denied` | record the unexpected path and candidate id. Assigned ref stays at base, no passing receipt or cache entry. The merged tree contains neither change from this candidate |
| F49 | An authorized writer reports no effect after making exactly its assigned change. Pair with a clean checkout | trusted inspection detects the changed tree, checks the candidate and promotes the exact passing commit. Clean control records no write | assert base, scope, checker digest, receipt commit, assigned ref and explicitly merged id agree. Compare the complete merged tree to the expected contents |

### 5.A Metadata and phase

F1 covers metadata without a call. F13, F33 and F34 reject nonliteral metadata. F14
and F32 cover undeclared and declared member phases. F38 checks group inheritance and override.

### 5.B Agent calls and structured output

F2 covers terminal text. F3 verifies structured provenance and same-session repair.
F4 and F6 distinguish worker failure from pre-dispatch schema errors. F11 and F46
exercise validation, refusal and pending input. F40 binds a playbook and step grant.

### 5.C Parallel groups

F5 checks input-order results. F15 and F36 exercise synchronous and asynchronous failure
while preserving the barrier.

### 5.D Pipelines

F16 and F37 verify stage arguments and independent progress. F17 and F18 distinguish
a thrown stage from an ordinary null value.

### 5.E Independent limits

F10 pins concurrency at the CPU floor and ceiling. F19 counts agent requests and F20
counts pure items without making an agent request.

### 5.F Child workflows

F21 shares admission, cancellation and accounting. F22 exercises authenticated depth.

### 5.G Args

F9 checks verbatim admitted args, safe replay and refusal of credential-bearing input.

### 5.H Nondeterminism

F8 and F35 check whole-module rejection for direct and indirect ambient access.

### 5.I Model and effort inheritance

F7 checks each precedence level. F23 exercises conflicting selectors and F24 observes
the applied transport controls.

### 5.J Budget and deadlines

F25 checks exhaustion and unlimited mode. F26 and F27 cover standalone reporting and
telemetry loss. F28 measures source deltas. F29 fences a late writer. F39 checks
per-call limits and deadlines.

### 5.K Replay and logging

F12 checks public revised-script replay. F30 and F44 cover ordered budget observations.
F31 preserves log order. F43 isolates receiver-derived authority in replay and direct reads.

### 5.L Recovery, writer verification, isolation and approval

F41 exercises provider lookup and local commit recovery. F42 covers concurrent isolation.
F45 exercises human decisions. F47, F48 and F49 check failing, out-of-scope and passing
candidates using a git test double. The real-worker checks run in GATE-2 and GATE-3.

---

## 6. Journal, replay and budgets

### 6.1 Journal and strict-prefix replay (Phase 0 engine; new public route and identities)

The journal remains append-only. Fsync the operation inputs before dispatch and the
validated settlement before releasing a result. One recoverable run lock controls
takeover. Phase 1 extends the validated journal format (section 13.3).

**Public revision selection.** An authorized client selects a revision with
`afw resume <id> --script <revised>` over the authenticated control channel. Revised
script selection is CLI-only in Phase 1. The five MCP tools retain their section 8.3
contracts. Record both script digests and the admitted args identity before replay.
A module revision identifies the replay invocation. It does not by itself invalidate
unchanged call sites. Recompute current trusted authority at resume and again at each
receiving boundary, capped by the run's original authority.

**Logical position and order.** Persist the parent workflow's logical path (root or
parent path and child-invocation site/occurrence), the lexical call-site path within
the entrypoint, enclosing parallel thunk index or pipeline item and stage indices, and
the occurrence at that position. Determine the site from its syntactic position among
call sites, independent of prompt text, whitespace and completion timing. Assign group
positions in input order. Journal a separate admission sequence and the settlement
sequence visible to the script. Compare positions and resolved inputs in the recorded
logical dispatch sequence, including nested child operations. Release matching concurrent
results in their recorded settlement order. Different positions can return different
recorded answers to identical prompts. A scheduling ambiguity ends prefix reuse.

**Input identity.** Hash the canonical prompt, admitted args identity, attachments,
options, selected descriptor/checker/scope, schema, effective model/effort, driver,
route/version, worktree base and the full receiver-derived effective grant, including
normalized tools, network and enforcement minima. The writer's local operation id binds
run, logical position and a unique dispatch generation. Resume retains that id for
reconciliation. A new authorization issues a distinct id. Never reuse an absent legacy
grant as evidence for a cache read.

**Strict prefix.** The first changed position, input hash, or ineligible cache entry
ends reuse for the entire suffix, including otherwise unchanged readers and child calls.
A matching cached writer requires revalidation of its local receipt, effect and current
read authority. A previously committed writer in an invalidated suffix blocks dependent
work for explicit resolution. To perform replacement work, the authorized human approves
a new operation bound to the revised inputs, grant, scope, checker and expected base
(section 9.3). Allocate a separate assignment, exclude the superseded commit from the
replacement merge and verify the new commit before any dependent reader proceeds.
Pending effects first reconcile under section 7.3. F12 gives exact dispatch counts and
visible order across the public route. F43 uses calls with no prior written effect to
isolate the grant in the hash and separately tests access to the old handle.

Budget observations participate in replay order (section 6.4). Checkpoint a provider
handle as soon as it exists and persist a supported provider key before dispatch
(section 3.1). Recover provider acceptance and local commit publication separately (F41).

### 6.2 Budget — the two contracts

Phase 0 stubbed `budget`. Phase 1 delivers the two explicit contracts (program design 4.5).
The admission unit is **output tokens**; cost, context occupancy and provider token
categories are tracked separately.

- **Workflow-compatible contract.** Offered **only** for a host integration whose stable
  turn identity and current output-token accounting a probe has observed (section 12). **One
  atomic admission authority spans the host loop, all sibling runs and their children** — a
  per-run supervisor and lock do not provide this, so Phase 1 specifies a **cross-run
  admission owner** keyed by the shared turn identity (section 6.6). Usage sources are
  deduplicated **per source**; accounting must be complete for the host and every admitted
  worker; once `spent()` reaches `total`, further admitting `agent()` calls throw. With no
  target, `total` is `null`, `remaining()` is `Infinity`.
- **Standalone contract.** The runtime owns the ledger for the run (and its child tree)
  only; the run report and the card say **standalone** and show the configured ledger.

### 6.3 Behaviour on telemetry loss (fixed before dispatch, per mode)

Decided and recorded before the first dispatch (program design 4.5). **Standalone:**
fail-closed admission — a call whose budget cannot be accounted is admitted only while
`remaining()` is provably positive from the last known-good observation; once accounting is
`unknown`, the run **refuses the next admitting call** and records the `unknown`, never
treating unknown as zero spend. **Workflow-compatible:** an incomplete turn is a telemetry
fault. Atomically mark the shared turn incomplete. Every live `spent()` or `remaining()`
read and every new admission across that turn throws `telemetry-incomplete` until all
missing source readings for that stable turn are authenticated and reconciled with their
last counters. No prompt starts during the fault. Record each thrown observation, repair
the ledger by delta once and only then resume reads and admission subject to the balance.
An incomplete source keeps the turn closed across restart. F27 covers fault and recovery.

### 6.4 Ordered budget observations and replay

The journal records **ordered budget observations**: each script-visible `spent()` /
`remaining()` read (with its exact value or typed fault), each **pre-dispatch admission
throw** (a refused call has no `dispatch`/`settle` but **does** have a refusal
observation), and the transition from cached to live accounting — all ordered against
settlements and sibling usage. Replay feeds the recorded observations through the cached
prefix and applies the live ledger only to new work, so a script that branches directly on
`spent()`/`remaining()` reproduces the branch, the next admission, the exact live deltas
and **zero double charges** (fixtures F30, F44).

`spent()` counts accounted output tokens. A finite `remaining()` equals total less
spent, floored at zero. For admission, subtract any still-unspent reserved tokens from
that balance. As cumulative usage arrives, convert the matching reservation to a debit
without counting it twice. Record reservations and releases in the same turn order.
An incomplete turn takes precedence over either numeric read or admission decision.

### 6.5 Model and effort precedence and the project-profile source

Resolve harness, model and effort independently from explicit option, named project
profile, host-inherited setting, then configured default profile. Bind project configuration
at the trusted receiver when the run opens. An unknown named profile is an error. Split
a qualified model first. A separate explicit harness must match its qualifier, otherwise
throw `routing-conflict` before dispatch. Validate the resulting combination against the
selected route. Record the source of each field and confirm the actual wire controls for
parent and child calls (section 3.2 and fixtures F7, F23 and F24).

### 6.6 Child workflows, the shared admission authority, and cancellation

A `workflow()` child shares the parent's concurrency pool, the per-run agent-count cap
(1,000 across the whole tree), the abort signal and the budget admission authority; its
`run-open` records the parent run id and child-credential digest (sections 7.6 and 8.3). **One
nesting level only** (fixtures F21–F22). The admission authority is **atomic across the run
tree** (and, in Workflow-compatible mode, across sibling runs and the host via the shared
turn identity), so a fan-out cannot admit a 1,001st agent or start queued work after the
parent stops or the host turn exhausts its budget. **Cancellation reaches the owning
driver**: Phase 0's `Supervisor.stop` sends every cancellation to the default driver and
treats best-effort as stopped; Phase 1 routes each cancellation to the driver that owns the
op and **distinguishes a request from a confirmation** (per the driver's `cancellation`
capability), recording the request immediately and confirmation only upon observed
termination. A deadline resolves the script call independently of the writer's effect.
Under the operation lock close its attempt, revoke its broker authority and disable
promotion and fsync the timeout/revocation before returning `null`. Recheck the durable
deadline on takeover before authorizing any pending promotion. A still-live writer keeps its isolated checkout and
capacity reservation until fenced or terminated. Keep its effect `pending`, retain usage
accounting, and hold dependent operations. Ignore late success and submissions. After
independently confirming that no process can write there, inspect and quarantine any
changes, record the denied or empty effect and retire the checkout. An unrelated operation
uses a fresh checkout. No timed-out change enters a cache, ref or merge (F29 and F39).

---

## 7. Worktrees, the commit service, writer verification, grants, and the result tool

### 7.1 Worktree manager (Phase 0 manager; commit service and settlement wiring are new)

Phase 1 keeps the Phase-0 worktree manager (the runtime creates worktrees with `git
worktree add -b`, never `-B`; records ownership and base commit before dispatch; reopens,
restores and removes only-clean worktrees; `assertWritesConfined` reports out-of-worktree
paths). Phase 1 adds settlement-time confinement and whole-diff inspection in section 7.4
and supervisor-owned publication in section 7.3. The current `Supervisor` settlement
path does not invoke `assertWritesConfined`, and `verifyEffectReceipt` accepts evidence
supplied by the worker.

### 7.2 Concurrent-worker isolation (new; resolves blocker 2)

Two simultaneously confined workers must be isolable, and a shared low-privilege account
plus a Job Object does **not** establish that (an ACL for a shared identity can admit a
peer's checkout; a denied write to an unrelated sentinel proves nothing about peer access).
Phase 1 therefore gives each concurrent worker a **distinct effective identity** (a
per-worker low-privilege account, or an equivalent per-worker isolation primitive),
**including a per-worker broker instance/endpoint**, so that:

- a worker can reach **only its own** worktree checkout;
- a worker is **denied** peer worktrees, the run store, and other runs' state;
- a worker is **denied** reading or controlling a peer run (status, result, stop);
- the authenticated provider connection and the `agent()`/result-tool callbacks are
  brokered **per worker**, not shared.

The capability record gains a **cross-run control-denial** dimension, filled by a real
probe that runs **two differently authorized workers concurrently** and records, bound to
each worker and grant: own-worktree access succeeds; peer files, run-store reads, and peer
status/result/control all denied. For each denial exercise the same live target with its
own authorized identity as a positive control, using a separately held operation for a
successful stop (fixture F42 offline with the test double; GATE-2/GATE-3
on the real path).

### 7.3 The supervisor-owned commit service

Only the supervisor can write shared git objects, refs or configuration. The worker
can write files in its own checkout. For a checkout-only writer, admission requires
confinement, an enforceable operation-specific scope and a runnable pinned checker. The
trusted supervisor resolves allowed repository-relative paths and change kinds from the
approved task assignment, within project policy. A worker cannot set its own scope.
Only the supervisor can publish its effect. Apply section 3.1 separately to any provider
effect. For every local operation the supervisor holds the run lock and follows this
durable sequence:

1. Before dispatch, persist the local operation and attempt ids, assignment, expected
   branch tip/base, permitted change set, pinned checker identity/revision/digest and
   resolved inputs. Protect them from the worker. Each writer has a separate assignment.
2. At successful worker completion, close result acceptance, validate the payload and
   establish that the worker process tree has exited or lost write access. With a private
   index, capture the entire final checkout delta against the expected base, including
   newly created files. Create one immutable, single-parent candidate with that base as
   parent. Retain it under a private quarantine reference and durably bind its id and
   validated payload to this operation. The assigned branch still points to its base.
3. Apply section 7.4 to that exact object. On failure retain a denial with its evidence
   and quarantine the candidate. On pass fsync the supervisor's receipt binding run,
   operation, assignment, expected base, candidate id/tree, scope and full-diff digest,
   checker identity/revision/digest, verified payload digest and outcome.
4. While the attempt remains eligible, compare-and-swap the assigned ref from the expected
   base to **the receipt's exact commit id**. A different tip blocks publication. Fsync
   the publication record and settlement before cache publication or acknowledgement. A
   timeout or stop races publication under the same lock. Once revocation wins, steps
   2–4 cannot publish any effect of the closed attempt.
5. An explicit merge takes an authorized set of published, passing **commit ids**. Recheck
   their receipts, bases and publication records. Verify that all newly introduced
   ancestors, excluding only the new integration commit itself, are exactly the selected
   verified commits. Require the proposed tree to equal the application of their checked
   diffs to the expected integration base.
   A moved destination, conflict or additional change blocks the merge. Publish the checked
   merge by a conditional destination update. Neither a branch name nor a later branch
   tip can enlarge the selected set.

**Crash recovery (F41).** Race two resumers at each cut below. One lock owner records the
outcome, the other observes it. Neither dispatches the writer again. Use a checkout-only
writer with **no provider handle or key** and compare the resulting ref and merged tree:

| Durable state at interruption | Required local recovery |
|---|---|
| Before any trustworthy candidate/payload checkpoint | Block, retain checkout, zero promotions or merge entries |
| Candidate checkpoint present, before passing receipt | Verify assignment and payload, rerun the same checker on that immutable id. Pass permits one promotion. Failure, missing evidence or revocation keeps the ref at base |
| Passing receipt durable, ref still at base | Revalidate receipt and object, then perform the one conditional promotion |
| Ref already equals the receipted id, before publication record or settlement | Verify receipt and exact ref, record publication and settle once. Zero additional ref moves |
| Unexpected tip, mismatched evidence or unreceipted ref advance | Block with zero merge entries. Only a verified publication is eligible |

Recovery after settlement reuses the durable result subject to section 6.1. A backend
session id alone cannot authorize a commit. The local receipt and publication are
sufficient evidence of a checkout-only write even on routes without provider recovery.

### 7.4 Writer verification by the trusted side

Phase 0 checks a worker-supplied receipt against a committed blob.
`WorktreeManager.assertWritesConfined` checks containment. Phase 1 additionally binds
allowed changes **before dispatch** and makes the supervisor inspect the candidate. Check
the entire base-to-candidate diff against the operation's permitted paths and kinds of
change, including both sides of renames, deletions, new files, modes and link types.
An unexpected file inside the checkout denies the whole candidate. The supervisor runs
the pinned checker from trusted material against the immutable candidate in a read-only
view, including its verified payload and the complete diff. Capture actual exit status
and checked evidence. Only a passing scope check and passing checker can issue the
receipt used in section 7.3. A missing checker is `unverified`. A failing checker leaves
a failed candidate, the assigned ref at base and no merge eligibility.

F47 checks a failing checker despite a worker pass claim. F48 includes an unexpected
in-checkout file beside a valid artifact. F49 merges a verified change despite a false
no-effect claim. The pattern library's adversarial verification uses this same rule
(section 11).

### 7.5 The run-scoped result tool (Phase 0 contract; broker-routed; rung fixed)

The result tool is served by the runtime over MCP, bound to **one run, one step and one
attempt**, with the outer envelope `{ runId, stepId, attemptId, result }` and host
validation of the inner `result`; a non-consuming callability probe precedes the prompt; a
late or conflicting submission is rejected; the accepted submission persists a receipt
(Phase 0 spec section 9.7). Phase 1 corrections and additions:

- **Attempt-scoped MCP is routed through the per-worker allow-listed broker endpoint** of
  section 7.2. Phase 0's `OpenCodeAcpTransport` opens a fresh loopback HTTP mount per
  session, outside the single permitted broker; Phase 1 routes the tool through the broker
  so it stays within the production network boundary.
- **Rung selection happens before prompting** (section 3.2): a tool-required driver fails on
  tool absence or a missing receipt; repair is used only for an explicitly eligible route.
- Phase 0 proved the tool on `acp-generic`/`opencode`; Phase 1 generalises it to every
  result-tool driver, with the per-driver injection mechanism (ACP `session/new`
  `mcpServers`; the native MCP route for `copilot`/`pi-rpc`) verified by the probe.

### 7.6 Permissions, trusted ceilings and required enforcement

At CLI, MCP and library creation, a same-user channel credential authenticates transport
only. The trusted receiver obtains the host ceiling from a supervisor-registered host
integration over private IPC, attesting the current principal, channel/session and effective
grant with a live, expiring binding. A standalone client without host evidence may use a
receiver-configured restricted endpoint only when its independent ceiling is enforced by
the launcher and broker for that connection. Otherwise refuse with `grant-evidence-missing`.
A worker enters through its own broker with a credential bound to its parent run, step,
attempt, depth and narrowed grant. A request field cannot designate a trusted route or
supply host evidence. The supervisor reads project policy from trusted `afw.policy.yaml`.

Intersect caller ceiling, project policy, requested restrictions and any parent/step
restrictions before admission. Take the least privileged level and network mode,
intersect tool allows, union denies and remove denied tools. Reject an explicit raise.
For each permission retain the **strongest required minimum** across the inputs in order
`none < tool-policy < os-sandbox`. Require observed enforcement of that permission and
scope on the selected route/profile at least at that minimum. A tool denial cannot
attest to OS-level enforcement. An absent observation for a required guarantee refuses
dispatch. Production process launches also require the verified OS boundary.

Bind the resulting grant to executor, child credential, callbacks, injected tools and
fallback. At **each** receiver check operation, active attempt, requested action and
current authority. Cache entries and handles carry the producing grant. Every direct
result or handle read requires both the run capability and read authority covering its
producing grant. A cache hit additionally requires section 6.1's matching hash.

**ACP permission requests.** Replace the shipping transport's unconditional cancellation
of `session/request_permission`. The trusted broker verifies the pending request's
session/attempt, requested action and target against the effective step grant. Select the
least-privileged agent-offered option authorizing just that action, returning its exact
offered id. If none matches, deny with `permission-denied`. Give each pending request its
own finite deadline bounded by the step deadline, remove it on settlement, and reject
late replies. On expiry return protocol cancellation with `permission-timeout` recorded.
The recording ACP transport offers a once-only permitted write beside a broader choice,
then offers only an incompatible choice, then holds one request past its deadline while
another completes. Assert selected id or typed refusal, one intended write only in the
permitted case, zero denied/timed-out executions and zero pending requests after cleanup.

**Acceptance.** Through CLI, MCP and library supply attested read-only authority against
a writable project, then a same-user connection without evidence, then an independently
enforced read-only endpoint. Require read-only success and write denial in the first and
third cases and zero dispatch in the second. Exercise conflicting enforcement minima,
an observed tool-only denial against an OS minimum, a matching observed OS denial and
an untested claim. Only the matching observation admits the OS-required step. F40 and
F43 check the step binding and replay boundaries. The production service rejects
client-selected or client-registered in-process test drivers on all public routes.

### 7.7 The verified worker profile (new; resolves the worker-profile major)

Program design 4.3 requires workers to start from a **verified profile**. Phase 1 specifies
the sanitized worker configuration and fresh session identity established **at the launch
boundary** (not merely detected by `afw doctor`):

- inherited MCP servers, hook registrations, permission settings and provider overrides from
  the user's harness configuration are **stripped or recorded** before the worker runs; a
  command-rewriting hook found in a worker's configuration is a policy violation unless a
  certified efficiency profile contains it (certification is Phase 2);
- record installed external compressors, terse-style plugins and rewriting hooks in the
  run report with their revisions and exclusion decisions. Exclude each from every Phase 1
  worker, including ordinary plugins that register no hook. Re-enabling requires Phase 2
  certification of the exact combined profile under program design section 3.3;
- a **fresh session/thread per agent**;
- **browser control is disabled** in Phase 1 (section 1.2): no isolated browser session is
  granted until per-worker browser isolation and an in-boundary-only control endpoint are
  implemented and probed; until then a browser capability reports `unsupported`.

Tests seed conflicting inherited settings, an ordinary compressor, a terse-style plugin
and a rewriting hook. On simultaneous workers inspect the actual loaded components and
fresh session ids, and exercise a known transform whose bytes expose accidental loading.
Require all exclusions on both workers and the corresponding inventory in the run report; a successful `doctor` inventory
is never accepted as proof of what the launcher loaded.

---

## 8. The run supervisor and its surfaces

**Relationship to Phase 0 (corrected).** Phase 0's CLI constructs its own `Supervisor`
in-process and awaits run completion; the library returns an empty run id until the run
settles and its `stop()` waits for completion; the shipped fixture server connects the proof
server **without mounting** the workflow handlers. An in-process demonstration can pass while
killing the initiating client kills the run, a second client cannot control it, and the
installed MCP server exposes none of the workflow tools. Phase 1 makes the following
**explicit Phase-1 additions** (resolves blocker 3):

### 8.1 A client-independent, detachable supervisor

The run supervisor is a process that **owns the run start to end, independent of the client
that started it**, and **outlives its creating client**. Run state lives in
`<work root>/runs/<run id>/`. Clients discover runs through the **on-disk run registry** and
talk to the supervisor over an **authenticated local control channel restricted to the same
OS user** (IPC) — they do **not** construct an in-process supervisor. The scheduler runs at
full scope (the concurrency cap, the per-run and per-tree agent-count cap, the cross-run
admission authority of section 6.6) and a cross-run event bus feeds progress.

**Creation acknowledgement and handoff.** After durable creation and before waiting for
worker completion, each creating surface returns a nonempty run id and private authority
for that run. The supervisor mints a run capability bound to the authenticated creator's
scope. The trusted client receives it on a private, authenticated reply channel. Verify this channel at creation. If the host cannot deliver private authority, refuse
creation before dispatch. A client can transfer the pair via an inherited private pipe to an explicitly chosen second control
client. The recipient presents that capability over authenticated IPC on each operation.
The registry supplies discovery metadata only. Public clients cannot recover an owner
capability from a run id, including on same-user trusted-control. Keep bearer material
out of argv, shell text, MCP headers, model-visible tool content, journals and logs.

### 8.2 CLI (talks to the detached supervisor over authenticated IPC)

The full CLI is `afw run | status | result | stop | resume | doctor | gc` (program design
4.7) plus `afw watch` and `afw build`. Phase 0 shipped `run`, `status`, `resume`, `stop`,
`build` **against an in-process supervisor**; Phase 1 reroutes them over authenticated IPC
to the detached supervisor and adds:

- **immediate run-id + capability handoff** — `afw run` returns the run id and the run
  capability **as soon as the run is created**. Return the id in the CLI reply and the
  capability on the creating client's private control descriptor (section 8.1);
- **`afw result <id> [--wait]`** — read the result, authenticated by the run capability;
  `--wait` streams progress notifications then returns the final result; large results are
  summary-first with a handle (house style);
- **`afw resume <id> --script <revised>`** selects a revised script under the run
  capability and current receiver-derived authority (section 6.1);
- **`afw doctor`**, **`afw gc`** (section 10), **`afw watch`** (section 9).

The ceiling is derived at the receiver (section 7.6); `--grant` may only narrow.
The executable starts the service with `afw daemon` and accepts control
credentials from the trusted launcher's inherited private pipe.

### 8.3 MCP (the always-on `workflow` family, mounted in the shipped server)

The shipped server (`servers/afw`) **mounts the full `workflow` family** — Phase 0's server
does not mount any workflow handler. The family is (program design 4.7):

- **`workflow_run`** — returns a run id immediately and delivers the paired capability to
  the authenticated host adapter on the private control reply bound to that MCP request.
  Only the id reaches model-visible tool content. A child creation returns authority for
  its own child run on its scoped broker channel. Phase 1 **distinguishes top-level
  run-creation from the child-only handler**: Phase 0's single handler is the child-creation
  endpoint (a worker presents its parent-bound child credential); Phase 1 adds a **top-level
  run-creation path** authenticated on the trusted control channel, with the ceiling derived
  at the receiver, and keeps the child path distinct (a credential-less request is never a
  fresh top-level caller). The generated MCP launch advertises the child path as
  `workflow_create_child` and binds it to the launcher-provided child credential.
- **`workflow_status`** — the progress card, authenticated by the run capability.
- **`workflow_result { wait }`** — the result; with `wait`, it holds open and emits
  **progress notifications** then returns the final result.
- **`workflow_stop`** — cancellation, authenticated by the run capability.
- **`workflow_guide`** — the catalog/instruction-selector guidance (byte-parity with the
  other resolution paths).

The handlers live in `@afw/workflow` and the server mounts them through the typed
registration/mounting contract published by `@afw/schemas`. Phase 1 **extends that
two-name registration contract** so a handler can emit **progress notifications** (for
`workflow_result { wait }`), which the Phase-0 contract does not express. The MCP route and
the CLI route reach the **same** detached supervisor with the **same** authority checks.
Revision selection is CLI-only. The five MCP tools do not implicitly select a revised script.

### 8.4 Library

The library's `run(script, opts)` returns the program design's handle with a nonempty
`runId`, completion `promise`, `events` and `stop` as soon as creation is acknowledged.
It also exposes a private `handoff` operation that writes the id and received capability
to the caller's designated private control pipe. The handle receives that authority at
creation. `stop` requests cancellation while the promise is pending. The library connects
over authenticated IPC and uses the receiver-derived ceiling (section 7.6).

**Detached-client proof.** For each creator (CLI, installed MCP server and library),
start a run on an isolated supervisor with a recording driver pre-registered by the test
operator and selected by service configuration. Hold a real pending dispatch in that
driver. Before releasing it, capture the id and private capability at creation, hand
them to a fresh second client and disconnect the creator process. The second client
observes the still-running operation, reads its card, receives progress on a waiting
result, stops it and reads its terminal outcome using only the transferred authority.
Independently try the id alone and another run's capability over an authenticated
same-user connection. Both must be denied, including on the CLI path that previously
called `tokenFor` to recover an owner token by id. Assert five mounted workflow tools
and rejection of client-supplied test drivers on the production service.

**How it is tested.** The CLI core, MCP handlers and library are tested offline with the
`fake` driver and a git test double; `result --wait` and the progress-notification stream
are tested with a scripted multi-step run; the detached-client proof and the real surfaces
are part of GATE-3.

---

## 9. Progress UI

The runtime renders progress; harnesses relay it verbatim; no model composes status text
(program design 4.10; house style).

**Relationship to Phase 0.** Phase 0 shipped the `progress.schema.json` status card
(entrypoint, run id, per-task line with harness/model/effort/elapsed/state/current action
in the closed action vocabulary, stages remaining, budget — `null` in standalone, active
worktrees, blocked count) retrievable through authenticated `afw status`. Phase 1 adds
`afw watch`, extends the card schema, and makes host-chat posting a probe.

### 9.1 `afw watch`

A separate terminal shows the same tree live, with **skip-agent**, **stop-run** and
**open-transcript** controls, each bound to the run authority (knowing a run id is not
authority over it): skip, stop and transcript reads require the run capability. On a host
with no progress channel nothing is lost — the card is read through `status`/`watch`.

### 9.2 Card schema extensions (new)

The card schema is extended to carry (program design 4.10): the **run plan** (the phases and
remaining stages as a structured plan, not only a count), a **pending item** (the awaited
approval gate or the `needs-input` question) with the **evidence so far**, and the
**configured standalone ledger** (so a configured standalone budget is shown, not hidden as
`null`). One task line per active worker across the multi-driver, multi-worktree surface.

### 9.3 Approvals and needs-input (new; resolves the F11/approval major)

On schema failure or provider refusal, `agent()` returns `null` and records respectively
`result-invalid` or `provider-refused`. A worker requiring user input submits a question
through its step-bound callback. Persist the pending item with operation id, evidence and
revision, show it on the card and suspend that call. A policy approval gate likewise
pauses only its gated work. F11 and F46 exercise these distinct outcomes.

The **Answer** and **Approve** controls in `afw watch <id>` invoke the supervisor's
authenticated decision operations. Require the run capability and a separate trusted
interactive human identity bound to this connection. Bind the decision to that human,
run, pending question/gate, operation and exact revision. Journal the decision under
the run lock before answering the same suspended call or releasing the approved work.
The answered call returns its resulting validated value once. A denied gate returns
`null` with `approval-denied`. Stale, wrong-run or nonhuman attempts leave the gate
pending. Repeat delivery of a recorded decision cannot start the operation twice. F45
requires both successful transitions. For a replacement writer, approval names the new
operation intent in section 6.1.

### 9.4 Host-chat posting (capability probe; browser disabled)

Automatic host-chat posting at phase changes and completion is promised **only on a host
whose channel a capability probe demonstrates** (actual delivery observed, section 12);
otherwise posting is not offered and the card is read through `status`/`watch`. Browser
control is disabled in Phase 1 (section 7.7), so no browser-posted channel is claimed.

**How it is tested.** The card renderer is schema-validated against the extended schema;
`afw watch` and the control bindings are tested offline against the run-capability checks;
ask/answer and approval are fixture F45; host-chat posting is a probe outcome, not a GATE
requirement.

---

## 10. `afw doctor` and `afw gc`

**`afw doctor`** reports, per harness: installed/not, version, and the **credential source
per transport**, returning `unknown` or `auth-required` when it cannot establish them, and
it **never reads credential files** — it records only where a credential comes from (program
design section 10; AGENTS.md BYOK). It also reports detected external compressors /
terse-style plugins and command-rewriting hooks (program design 3.3), recording them for the
worker-profile exclusions until Phase 2 certification (section 7.7). Doctor output and
any report relayed to a model use the checked projection of section 13.1. `doctor` is the read-only, check-only counterpart
to the probe; a successful inventory is **never** accepted as proof of what a launcher loads.

**`afw gc`** collects expired run state and raw transcripts per the configurable retention
policy. It runs **under the run-ownership protocol** (it takes the run lock), **re-checks
eligibility at the moment of deletion**, and **never** collects a run that is running, paused
or awaiting reconciliation. A `gc` racing a `resume`/takeover on an expired fixture must not
remove a run that has become active.

**How it is tested.** `doctor` is tested with an **instrumented read-denial / file-access
spy** asserting it never opens a credential file (not merely that a seeded file is unmodified
and absent from output). `gc` is tested against each lifecycle state and in a **race with
`resume`** on an expired fixture, asserting the re-check at deletion prevents removing a
newly active run.

---

## 11. The pattern library

A pattern library ships as **saved workflows plus authoring guidance** (program design 4.8,
section 5.5), new in Phase 1. Each pattern is a real `workflow()` script against the section
4 API with a documented contract (inputs, the roles it fans out, the verification it
performs, the output contract). The patterns: **adversarial verify**, **perspective-diverse
verify**, **judge panel**, **loop-until-dry**, **completeness critic**, **cross-model
validate**, **advisor-executor**. Each names capabilities and tiers, never model versions
(program design D16), and uses the closed action vocabulary.

Two rules bind the patterns to the runtime's evidence discipline:
- **adversarial verify** (and any pattern that accepts a produced effect) rests acceptance
  on a **trusted supervisor-run checker** over the committed result (section 7.4), never on a
  worker's claim;
- **cross-model validate** requires the producer and reviewer to be **different model
  families**, and the runtime **verifies the actual producer and reviewer families** from
  observed identities (program design 3.1 item 7). The reviewer receives only the
  independently checked evidence projection of section 13.1, including on direct delivery.

**How it is tested.** Each saved workflow runs against the `fake` driver in Tier 1 and must
produce its declared output contract deterministically. **Cross-model validate is exercised
in GATE-3** with **actual producer/reviewer model identities** recorded, plus a
**same-family negative control** that must be rejected (this resolves the revision-1
contradiction where section 11 said "exercised" and section 15 said "optional" — it is
required). Certification across the harness × model matrix remains Phase 2.

---

## 12. The probed harness-tools registry and capability records

### 12.1 Capability records and the linked probe report

Capability records hold one record per `(driver, adapter version, model, host OS, policy)`;
Phase 0 shipped templates with every state `untested`. Phase 1 fills real records for all
eight drivers on Windows through the reproducible probe (GATE-2), through the **real
execution path** (not a configuration preflight). Because a single tuple per driver would
conflate different ACP peers, fallback modes, tools and billing routes, Phase 1 keys the
evidence by **concrete harness, mode/transport, version, model, OS and policy** via a
**validated linked probe report** (a new `probe-report.schema.json`), and the capability
record references it. An observed route (e.g. the OpenCode ACP route) never certifies an
arbitrary ACP adapter; a fallback mode is a distinct row.

### 12.2 Per-dimension evidence (witness + failure outcome)

The record and probe report specify, **per dimension**, a **witness** (what the probe
observed) and a **failure outcome**, so a nonempty provenance string can never attach
`observed` to a feature the probe did not exercise:

| Dimension | Evidence required for the claimed value | Weaker observation or failed control |
|---|---|---|
| Usage accounting and per-call cap | Compare two known completed operations to independent provider terminal output-token totals. Replay duplicate and incremental readings by source and reconcile the exact total. For a hard call cap, exercise a request that would exceed the set limit | Counts without source reconciliation support at most estimated accounting. Admission-only requires an observed pre-dispatch refusal. A cap overrun invalidates the hard-cap claim |
| Host-turn feed | Stable turn and source ids with host and multiple worker debits, per-source deltas, duplicates, a missing reading and the section 6.3 recovery | Missing identity or incomplete accounting prevents Workflow-compatible admission |
| Cancellation | Start held work, route cancel to its owner, observe termination of that operation/process tree and rejection of further results. Include a driver that acknowledges but continues working | Receipt of a request alone establishes at most best-effort. A late write invalidates confirmed termination |
| Session resume and provider recovery | Disconnect and attach to the same session, recover a unique prior turn/result. Separately exercise each key/handle mapping in section 3.1 after acceptance | A new session or a session id without operation evidence cannot attest to recovery of a pending operation |
| Model/effort and structured output | Confirm selected wire settings and rejection of unsupported values. Exercise actual terminal native decode, scoped accepted tool submission or same-session repair, according to the selected mode | Requested settings, tool advertisements, free text on a tool-required attempt or a changed repair session cannot attest to the claim |
| MCP injection scope | Inject a distinct attempt-only tool via each of two concurrent worker brokers. Discover and invoke each own tool once, try the peer tool and a stale attempt, and inspect shared configuration for leakage | Discovery alone is insufficient. A visible shared registration is recorded as shared-config. A peer or stale invocation succeeding fails isolation and disqualifies the restricted route |
| Per-permission enforcement | For each claimed filesystem, tool/delegation and network restriction, exercise an allowed operation and a prohibited operation. Identify the layer that actually denied it with a bound receipt. Exercise the OS executor independently of an early hook | A configured rule or hook-only denial cannot establish OS enforcement. A successful forbidden operation fails the profile |
| Interaction and host-chat posting | Deliver a specific pending question and correlate the authenticated answer with its resumed operation. For posting, correlate an emitted card with the receiving host's delivery receipt | Sending alone cannot establish either round trip. Record an unavailable channel explicitly |
| Execution boundary and cross-run control | Use the production-matched bootstrap below and the two live worker/peer controls in section 7.2 | Dead destinations, missing positive controls or receipts from another profile fail the evidence check |
| Credential source and billing principal | Bind non-secret source and billing categories to the actual authorized transport configuration and provider route. Exercise an unauthorized fallback before any prompt | Unknown category stays unknown. A changed or unverifiable required credential/billing route refuses fallback |

**Launcher-owned bootstrap (Decision 5 in section 16.1).** Confine the probe from process
creation using the production launcher, identity, Job restrictions, writable roots,
broker, egress rules, selected route and verified worker profile. Bind the receipts to
their effective configuration digest, worker identity, grant, executable/launcher
revision and fresh challenge. A changed descriptor/profile requires fresh matching
evidence before normal work. A separate privileged observer seeds and reads an outside
sentinel, confirms its bytes are unchanged and a new target is absent after each attempt.
Exercise one denied write via the staged hook program and a distinct denied write at the OS
executor, with an allowed own-checkout write as control on a write grant. Record the
observed denial at each layer. The staged hook check is a control run by the probe
program; no harness registers that program, so it is not evidence that a hook is
installed in a worker's harness. The supervisor successfully contacts a controlled
prohibited destination during the probe. The confined probe must reach its permitted
broker, receive a policy denial for that same live prohibited destination, and leave no
accepted connection there. Bind the bootstrap to the production launch descriptor and
repeat the operating-system denials through the actual harness worker in a witnessed
turn: each denial of that turn is taken from operating-system records, and the turn's
first action, a file-tool write outside the worktree, is recorded with the delivery and
basis under which it was stopped — a witnessed hook process, the hook's consultation
record, or, where no plugin hook is installed for the worker, the operating system
itself. Only a witnessed hook process is evidence that a hook stopped an action in the
worker's turn. A dead endpoint, unchanged sentinel without a witnessed attempt,
mismatched profile or a test-double launcher fails the probe.

Rules: zero observed tool rows are permitted for an **absent** host; **tested rows are
required for available modes**; a **regression** (a provisioned route that fails a denial or
a control) is distinct from an **unavailable prerequisite** (exit 3); exact driver ids and
evidence digests are checked; an `unsupported`/`auth-required` state names the **exact
missing prerequisite**; a fallback is checked to stay within the authorized route and grant
before it starts (section 3.2). Installation and login alone never establish an optional
feature.

### 12.3 The harness-tools registry

New in Phase 1 (program design D18): it records tool names, parameters and behavioural
differences per harness, version, OS and mode — edit semantics, offsets, ask-user limits,
conflicting host defaults — each row carrying a **provenance field** (which probe, which
harness version, which OS, which mode). Filled by the **same probes**, never from a fixed
table or documentation. A new `harness-tools-registry.schema.json` validates it; an entry
with empty provenance is a failure.

**How it is tested.** GATE-2 requires the probe to have run for every driver and produced a
schema-valid record, linked probe report and registry rows for available modes with non-empty provenance and
per-dimension witnesses; on a provisioned runner a failed denial/control or a mismatched
receipt is a **failure**, an absent harness an honest `unsupported`/`auth-required`.

---

## 13. The compaction library and the credential-redaction boundary (`@afw/compaction`)

A small compaction library is applied **only at boundaries the runtime owns** — the tool
results it relays and the transcripts it stores (program design 3.3, D17, section 12). New in
Phase 1. Its raw-first contract (resolves the raw-capture gap) and its **credential-redaction
boundary** (resolves blocker 5) are specified together, because program design section 10
places the redaction boundary **before every framework-owned write**, including compaction,
the journal and transcripts, and before evidence is delivered to models or host chat.

### 13.1 Credential-free inputs, writes and direct delivery

Before **any** framework-owned write — the compaction **raw capture** itself, its
**fallback/error paths**, the journal, transcripts, logs, status cards, progress
notifications and full-result reads — evidence passes a credential-redaction boundary. The
**"recoverable original" is defined as the credential-free bytes admitted to the runtime**:
the raw capture stores the admitted (redaction-checked) bytes, not the unredacted stream. If
a safe projection cannot be produced, the step returns an **opaque authorized reference or a
typed error**, never the raw secret. **Every handle lookup is bound to the run capability.**
A seeded synthetic secret must be **absent** from storage, logs, cards, notifications and
full-result reads — protecting access to a stored secret is not sufficient (BYOK; program
design section 10).

For script args, preserve the verbatim input contract by admitting only a value that
passes independent credential inspection unchanged. Otherwise refuse the entire input
with `credential-bearing-input` before evaluation, hashing, request capture, run-open
or transmission, including child creation. Emit only a safe diagnostic. On resume
validate and use the same admitted value and identity. An unsafe saved input blocks
resume before evaluation. F9 tests both branches.

For prior worker output, tool results, prompts assembled from evidence, attachments and
reports, construct and independently check the credential-free projection **before
delivery** to any downstream model, cross-model reviewer or host-chat recipient, including
direct in-memory forwarding, streaming, retry, repair and cache replay. Buffer fragments
until each delivery is safe across fragment boundaries. Use the same admitted evidence
for persistence and redelivery. If projection fails, return a typed error and, where
authorized, an opaque reference. Its lookup still returns only inspected bytes under
the current read grant. Run capabilities and human evidence travel on their private
control channels.

### 13.2 The raw-first compaction contract

- **Exact admitted-raw capture, durable storage and handle creation happen in one
  operation**, before any lossy projection is published; the raw is the credential-free
  admitted bytes (13.1).
- **Falls back to the original** when a transform fails or is not smaller; never emits a
  projection larger than the raw and **never more than the raw**.
- **Keeps failures and exit codes in full** (house style).
- The handle (capability-bound) retrieves the complete recoverable original; the compacted
  form is summary-first with that handle.

Doctor inventories external compressors and terse-style plugins (section 10). Record
and exclude them from every worker until their exact efficiency profile passes Phase 2
certification (section 7.7). The built-in compaction contract applies to admitted bytes.

### 13.3 Schema deliverables summary

`@afw/schemas` publishes/extends, this phase: **grant** (the per-permission required-
enforcement field, section 7.6), **budget** (ordered observations, modes), **approval**
(human/run/gate/exact-revision binding, section 9.3), **probe-report** and extended
**capability-record** (per-dimension witnesses, cross-run control-denial, section 12),
**harness-tools-registry** (section 12.3), extended **progress** (plan, pending item,
standalone ledger, section 9.2), and a **phase-discriminated gate-report** preserving the
Phase-0 report (section 15.4). Each ships a known-good and known-bad instance and a
`--self-test`, as Phase 0 requires.

Extend **`journal.schema.json` itself** and its generated types. Preserve the closed
Phase 0 record variants, including reserved scaffold kinds. Discriminate each new
record with a Phase 1 format tag, bind records to the run-open format and validate on
append and load. Include grant-bearing dispatches with structural and effect identities,
early key and handle checkpoints, candidate/receipt/ref publication, revocation and
reconciliation, ordered usage/read/refusal and recovery observations, and pending and
resolved human decisions. New local `reconcile: done` requires the verified commit and
publication receipt, with a provider handle optional. A schema-less successful `text`
settlement requires a string and no result-tool receipt. A `result-tool` success requires
an accepted attempt receipt. A failure before submission records mode and typed error
without inventing a tool receipt. Round-trip Phase 0 journals and Phase 1 sequences for
all new variants through the same validator, reader and writer. Reject missing required
bindings, forged receipts and a source/receipt mismatch. Legacy rows lacking evidence
for a new authority or effect check remain readable and block reuse when that check is
required.

**How it is tested.** Fixtures cover: a compactable result (admitted-raw stored + handle +
smaller projection, in that order); a transform that fails (falls back to raw); a transform
not smaller (keeps raw); a result containing a failure and an exit code (both preserved);
no projection exceeds the raw; a **seeded synthetic secret absent** from storage, logs,
cards, notifications and full-result reads **including the raw-fallback and error paths**;
and a handle lookup refused without the run capability. A durability test asserts the raw +
handle persist before any projection publishes. In addition to F9's rejected args, seed
a prior worker result with a synthetic credential and a safe marker. Capture the actual
payload received by a recording downstream model, a cross-model reviewer and host chat,
including direct, fallback and replay deliveries and their diagnostics. Require the safe
marker on successful delivery and zero raw credential occurrences in every capture.

---

## 14. Honest scoping and the fail-closed discipline

Phase 1 reuses the Phase-0 honest-defer and fail-closed discipline (program design 3.1 item
5, section 10; Phase 0 spec 9.2, 9.6, 15.6; AGENTS.md: never fake a guarantee):

- **A genuinely missing capability is `unsupported`/`auth-required` with its exact
  prerequisite, never faked as `observed` or passed.** Applies to: an uninstalled harness;
  an unauthenticated harness (e.g. Antigravity on a consumer login); a host whose host-chat
  channel a probe cannot demonstrate; a host whose Workflow-compatible usage feed is not
  observed (standalone budget only); the OS boundary on an unprovisioned Windows runner; and
  **Linux real-worker execution until its boundary backend is provisioned** (section 1.3
  and Decision 5 in section 16.1).
- **Provisioned ≠ probe outcome.** A driver, emitter, validator or hook integration that
  Phase 1 **must deliver** is a **deliverable**; GATE-2 reporting an absent harness is an
  honest probe outcome, **not** evidence that the deliverable exists. The two are tracked
  separately (section 16.3); a missing launcher implementation, a failed denial or a
  mismatched receipt **on a provisioned runner** is a **failure**, never `unsupported`
  (section 12.2 and Decision 5 in section 16.1).
- **Fail closed, never downgrade.** When a boundary or required guarantee cannot be
  established, the restricted route is **refused** with a typed error, not silently
  downgraded. A read-only ceiling never widens; an over-ceiling child request is rejected;
  a credential-less child request is rejected.
- **Evidence, not claims.** A model's completion claim is never evidence; verification comes
  from a deterministic, **trusted-side** checker with a receipt (section 7.4), else the
  outcome is `unverified`. Missing coverage is an explicit `unknown`.

This section is the standing rule the capability records (section 12), the budget
telemetry-loss behaviour (section 6.3), the worker profile (section 7.7), the progress
host-chat posting (section 9.4), the credential boundary (section 13) and GATE-2/GATE-3 all
defer to.

---

## 15. The Phase 1 exit gate (runnable checks)

All run on Windows with a required external `AFW_WORK_ROOT`; GATE-1 also runs on Linux. The
runner imports each gate module explicitly and requires exactly one result per gate id
(GATE-1…GATE-3), so no gate is hidden by discovery. `bun run gate` runs the three checks,
prints a report, and writes `gate-report.json` (validated by the phase-discriminated
`gate-report.schema.json`); it exits 0 only when all three pass, exit 3 for an honestly
withheld (`unsupported`) leg with a named external prerequisite, non-zero for a failure. The
offline Tier 0/Tier 1 suites (including GATE-1) run in hosted CI on both platforms; GATE-2
and GATE-3 run only on the designated Windows runner (OQ-1 keeps paid acceptance off hosted
CI).

### GATE-1 — the normative fixture table at 100%
```
bun run gate:fixtures
```
Runs the full fixture table (section 5) with the `fake` and recording drivers,
deterministically, no model call, no network, on Windows and Linux, with the report binding
Windows and Linux fixture evidence to the **same revision**. The required set is exactly the section 5 table, F1 through F49 inclusive.
Each platform must report exactly one passing result per id and pass both controls in its
self-test. A missing, duplicate, extra, skipped or failing result fails GATE-1.

### GATE-2 — capability probes for every driver on Windows
```
bun run gate:probes
```
Runs the probe (section 12) for **all eight drivers** on Windows through the real execution
path, producing one capability record + linked probe report per concrete tuple, with a
witness per observed dimension, the production-matched bootstrap controls (section 12.2) and the
cross-run control-denial receipts (section 7.2). On a provisioned runner a missing launcher
implementation, a failed denial/control or a mismatched receipt is a **failure**; an absent
harness is an honest `unsupported`/`auth-required` with its exact prerequisite. The
harness-tools registry rows carry non-empty provenance. The probe must have **run for every
driver**; a record absent, or `observed` without its witness and receipts, fails the gate.

### GATE-3 — cross-harness workflows with writers in worktrees
```
bun run gate:cross-harness
```
Run two real writers on **at least two different harnesses** under the production-matched
Windows bootstrap in section 12.2. Give them independent checkouts, assigned refs,
scopes and pinned checkers. Observe both workers denied writes to shared git
administration and exercise section 7.2's concurrent cross-run denials. For each success
capture the immutable candidate, pass the trusted full-diff and payload check, persist
its receipt and then conditionally promote **that exact commit** (sections 7.3 and 7.4).

Exercise separate negative writers that fail a checker and add an unexpected in-checkout
file. Inspect the unchanged assigned refs and the denied candidates after takeover.
Interrupt a passing writer around ref publication and race two resumers. Require one
verified publication and zero duplicate effects. Explicitly merge **only the exact two
verified commit ids** on the expected integration base. Compare the newly introduced
commits and complete resulting tree against those ids and expected effects. The
failed payload, extra file and every unverified change must be absent.

Exercise the detached-client proof (section 8.4), narrowed-grant denial (section 7.6)
and real cross-model validation with actual identities and the same-family rejection
(section 11). Withhold GATE-3 as `unsupported` (exit 3) when an external confinement
prerequisite is missing. A missing implementation, failed denial or mismatched receipt
on a provisioned runner fails the gate (section 12.2 and Decision 5 in section 16.1).

### 15.4 The phase-discriminated gate report and sign-off

`gate-report.json` is a **discriminated union** that **preserves the Phase-0 report** (a
five-check `G-A…G-E` shape) and adds a Phase-1 shape requiring **exactly GATE-1…GATE-3**, a
**driver-inventory field** (the eight delivery/probe outcomes), an **emitter/validator
inventory** carried forward from Phase-0 §17.1 with per-item implementation / offline-
validation / live-provisioning status (section 16.3), **revision-bound Windows and Linux
GATE-1 fixture evidence**, the aggregate `unsupported` exit, and the **independent cross-model
verification record** (reviewer of a different model family; verdict + observed identity;
bound to the passing revision + evidence digest). The gate runner **rejects** the report when
the review is absent, same-family, stale or failed. Loosening the schema generically (which
could hide missing coverage) is not permitted; the Phase-1 shape requires its exact fields.

---

## 16. Decisions and open questions

### 16.1 Decisions

1. **The eight drivers** are `claude-cli`, `codex-exec` (+ `codex app-server`), `agy-cli`,
   `opencode`, `pi-rpc`, `hermes`, `copilot`, `acp-generic`; `fake` is the test driver. The
   **per-harness table (section 3.2) is authoritative** for primary and fallback selection;
   a fallback is a named concrete route that never switches credential route or widens the
   grant; harness tier is independent of driver count.
2. **The full script API** is `meta`, phase matching, `args`, `agent()`, `parallel()`,
   `pipeline()`, `log()`, `budget`, `workflow()`, with a **static preflight** rejecting a
   computed/getter `meta` and banned nondeterminism **before evaluation** (zero dispatch).
   Per-call option outcomes (`timeoutMs`, `permissions`, `playbook`, `budget`, routing) are
   defined; `phase` applies to group calls.
3. **The fixture table** (section 5) is F1–F49 (F1 restored to its Phase-0 zero-dispatch
   meaning); it is GATE-1 and runs with the `fake`/recording drivers on Windows and Linux.
4. **Budget** has the two contracts with an **atomic admission authority across the run tree**
   (and across siblings/host in Workflow-compatible mode via the shared turn identity);
   ordered budget observations; fail-closed telemetry-loss per mode; cancellation reaches the
   owning driver.
5. **The real OS execution-boundary launcher is implemented and provisioned in Phase 1**,
   with the **actual supervisor/transport/boundary changes** named (an `os-enforced` boundary
   variant; the supervisor gate admitting it; the transport accepting the confinement
   descriptor; a **launcher-owned bootstrap probe** confined from process creation that
   breaks the probe↔boundary circular dependency). Workers never touch shared git
   administration; the **supervisor owns per-operation commits** and the **trusted-side
   checker** derives effect status. Where unprovisioned, honest `unsupported` (exit 3); on a
   provisioned runner, a missing implementation or failed denial is a failure. **Linux
   real-worker execution is out of the exit gate**, specified as a probe prerequisite
   (section 1.3).
6. **Client-independent run ownership is new Phase-1 work**: a detachable supervisor, an
   on-disk registry, authenticated IPC, immediate runId+capability handoff, production MCP
   mounting of the five tools with a distinct top-level run-creation path and a
   progress-notification registration contract. The CLI/library no longer run an in-process
   supervisor; the grant ceiling is derived at the trusted receiver on every route, with a
   per-permission required-enforcement field and the effective grant in the replay hash.
7. **The compaction library is boundary-only and raw-first**, behind a **credential-redaction
   boundary applied before every framework-owned write and model or host-chat delivery**
   (including raw capture, fallback and error paths); the recoverable original is the credential-free admitted bytes; handles are
   capability-bound; a seeded secret is verified absent from every surface.
8. **The hardened `node:vm` debug engine** (program design 4.8) is delivered as a
   **trusted-only, opt-in, default-off** mode with a selection test; it is never selectable
   on a public route and never used to confine untrusted scripts (QuickJS-NG remains the
   production sandbox).
9. **Honest scoping** (section 14) is the standing rule: a missing capability is
   `unsupported`/`auth-required` with its exact prerequisite, filled by a probe; a required
   deliverable is tracked separately from a probe outcome; always fail-closed.
10. **All version numbers, model ids and machine paths live outside this spec**
    (`scripts/pins.json`, `AFW_WORK_ROOT`).

### 16.2 Minor decisions

- **Concurrency floor:** `max(1, min(16, CPUs−2))` — the small-host floor of 1 is an explicit
  clarification to program design 4.1; fixtures pin synthetic CPU counts 1, 2, 3 and a
  saturating count (section 5.E).
- **Fallback identity:** the section 3.2 table names the concrete ACP peer and mode for each
  available ACP fallback. The Pi ACP route remains unavailable pending a concrete binding
  and probe; Decision 1 of revision 1 (a uniform "generic ACP fallback") is superseded — no
  T1 harness lacks a primary driver, and OpenCode/Hermes use ACP as their **primary** path.

### 16.3 Emitter/validator and driver delivery inventory (carried forward from Phase-0 §17.1)

Phase 1 carries forward the Phase-0 §17.1 named inventory with **separate implementation,
offline-validation and live-provisioning status per item**, so GATE-2 reporting absent
hardware/credentials is never mistaken for a delivered emitter, validator, hook integration
or transport:

- **Emitters/validators Phase 1 brings online with its drivers** (each: implemented +
  offline-validated + live-provisioning status): the Hermes, Antigravity and Pi native-only
  emitters with their loader fixtures and validators (and the Hermes install scanner); the
  Codex native-hook trust/enablement step and the conditional native Codex emitter (only if a
  pinned Codex version rejects the portable route); the live portable installs for Codex,
  Cursor and Copilot CLI, with the **Cursor generic-ACP/portable path** identified.
- **Each of the eight drivers requires a shipping launch path** even when its **live** probe
  records an external prerequisite — the launch path is a deliverable; the live observation is
  a probe outcome.
- Emitters for harnesses Phase 1 does not provision (Gemini CLI, Kimi; `targets/skills/`)
  remain on their later-phase rows, listed with status so nothing is dropped silently.

### 16.4 Open questions

- **OQ-1 — gate venue (tightened).** Hosted CI is **limited to the offline suites** under the
  current AGENTS.md rule (authenticated acceptance and gate runs only on the designated
  Windows runner). Any change of acceptance venue (e.g. paid probes on hosted CI with BYOK
  credentials) is a **separate governance change**, not a routine default.
- **OQ-2 — pinned models per driver for the probes.** GATE-2 needs one cheap model per harness
  pinned in `scripts/pins.json`; confirm the exact ids (they change).
- **OQ-3 — provisioning list, separated from deliverables.** All eight drivers, their launch
  paths, emitters and the inventory of section 16.3 are **deliverables**. Which harnesses are
  installed and authenticated on the Phase-1 runner (hence which drivers' **live** probes
  reach `observed` vs honest `unsupported`/`auth-required`) is a provisioning question;
  confirm the provisioning list, understanding that an absent live probe never excuses a
  missing deliverable (section 14).
