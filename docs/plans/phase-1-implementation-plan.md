# Phase 1 — implementation plan

Companion to `docs/specs/phase-1-workflow-runtime.md` (the converged Phase 1 spec, revision 3
— it passed both cross-model review rounds and is authoritative and final) and to the program
design `docs/specs/2026-11-28-afw-program-design.md`. This plan decomposes Phase 1 into tasks
that parallel sub-agents execute. It writes **no implementation code**; it is the orchestration
blueprint. It reuses the Phase 0 wave/owned-path discipline exactly (`docs/plans/phase-0-implementation-plan.md`):
every task names an id, a one-line goal, its wave, the exact paths it **owns** (disjoint from
every other task in the same wave, so parallel agents never touch the same file), the spec
sections and fixture ids it implements, its concrete deliverable, its machine-checkable
acceptance (one command/fixture/gate), and its dependencies (task ids).

All work is original (Apache-2.0), English only, LF endings, Windows + Linux. The toolchain is
Bun (runtime, package manager, test runner); `pnpm` only where Node.js is required; `uv` for
Python (neither is needed in Phase 1). Heavy and generated-at-runtime state resolves under the
required external `AFW_WORK_ROOT` off the system drive via `scripts/env-bootstrap.ts`; no
machine-specific absolute path and no reference-repo name appears anywhere in the tree. The
only harness names used are the ones AGENTS.md permits (Claude Code, Codex, OpenCode, Cursor,
Copilot CLI, Devin, Kiro, Hermes, Antigravity, Pi, Gemini CLI, Kimi); the only standards named
are the Model Context Protocol (MCP), the Agent Client Protocol (ACP), JSON Schema and
Apache-2.0; the only tools driven are Bun, git, QuickJS-NG and TypeScript.

---

## 0. Orchestration model (how parallel sub-agents avoid clobbering)

Phase 1 parallelises **within** packages (Phase 0 owned each package wholesale by one task;
Phase 1 needs many sub-agents inside `@afw/workflow`). Three rules keep that safe, and the
dependency-ordered waves below are built to satisfy all three.

### 0.1 Disjoint owned paths within a wave

Every task lists the exact files/directories it owns. **No two tasks in the same wave own any
overlapping path**, so parallel agents never edit one file. A path may be owned by different
tasks in **different** waves (waves run strictly in sequence), which is how a file grows across
the phase without concurrent writers. Any accidental overlap within one wave is a plan bug; the
graph below has none.

### 0.2 Shared chokepoints have exactly one owner per wave

The files that many tasks would otherwise all want to touch are assigned a single owner per
wave:

- **All `package.json` manifests, `scripts/pins.json`, `bun.lock`, root workspace config** —
  owned for the whole phase by the Wave-1 lead task **W1-MANIFEST**. It performs the one
  non-frozen install; every other task uses frozen `bun ci` (`bun install --frozen-lockfile`)
  and declares any new dependency to W1-MANIFEST **up front** so it is pinned once (AGENTS.md:
  one owner for manifests, pins and the lockfile). No other task edits any manifest or the lock.
- **`packages/schemas/src/index.ts` (schemas barrel) + `packages/schemas/src/registry.ts`** —
  owned by **W1-SCHEMAS** (the only task touching `@afw/schemas`).
- **`packages/workflow/src/index.ts` (the workflow barrel)** — a chokepoint touched by every
  wave that adds a workflow-package symbol. It is owned by **the integration task of that wave**
  (`W1-CONTRACTS` in wave 1, then `W2-INT`, `W3-INT`, `W4-INT`). Feature tasks never edit the
  barrel; they export from their own files and the wave's integration task re-exports and
  verifies. (Same file, one owner per wave — allowed because waves are sequential.)
- **`packages/workflow/src/drivers/index.ts` (drivers barrel)** — owned by `W1-CONTRACTS` in
  wave 1 (type exports only) and by **W3-INT** in wave 3 (the eight driver exports).
- **`packages/workflow/src/capability.ts` (capability-template aggregator)** — owned by
  **W3-INT**; each driver task exports its own template from its own driver file, and W3-INT
  aggregates them.
- **`packages/cli/src/index.ts`, `servers/afw/src/index.ts`, `packages/compaction/src/index.ts`** —
  each sits in a package touched by exactly one task per wave, so that task owns its own barrel.
- **The production composition root** (the detached daemon entry that imports *all* concrete
  implementations — drivers, boundary, redactor, supervisor, server mount) is a chokepoint
  owned by **W4-INT**, mirroring Phase 0's single integration task (T13).

### 0.3 Same-wave tasks never import each other's new code; they compose through earlier-wave contracts

The hardest rule and the reason the wave graph is shaped as it is: **within a wave, no task may
import a symbol another same-wave task is still writing.** When task B must use task A's
capability, one of the following holds instead:

- B composes A through an **interface/contract published in an earlier wave** (schemas data
  shapes in `@afw/schemas`; pure TypeScript seams in `@afw/workflow/src/contracts/**` and
  `drivers/types.ts`), with the concrete A injected at runtime by the wave's integration/
  composition task — exactly how Phase 0 let `@afw/server` (T6) and `@afw/workflow` (T7) both
  build in one wave against the registration/mounting contract published by `@afw/schemas` (T2),
  depending on neither each other; or
- A and B are placed in **different waves** so the dependency runs strictly backward.

The "Shared cross-task contracts" list in section 1 enumerates every seam that makes this work,
and each task's **Depends on** field is expressed only in earlier-wave task ids. The supervisor
(the natural composition root) therefore takes its drivers, boundary, redactor, journal writer
and budget authority as **injected interfaces**, never as direct imports of its wave-mates; the
one place concrete wiring happens is W4-INT.

### 0.4 Per-wave integration + verification gate, then an independent cross-model review

Each wave ends with its integration task (or, for a single-task wave, the task itself) running
the **wave gate**: `bun run ci:tier0` (the always-on Tier 0 static checks) + `bun run ci:tier1`
(the offline Tier 1 suites) + **the wave's own new tests/fixtures**, on both Windows and Linux
where the suite is offline. Only when the gate is green does the orchestrator request an
**independent cross-model verification** of that wave from a reviewer of a **different model
family** (the configured independent reviewer; its handoff record carries the verdict and the
observed reviewer identity, bound to the reviewed revision), exactly as Phase 0's sign-off and
spec section 15.4 require. The next wave starts only after that review passes. If one subsystem
does not converge after roughly two review rounds, the orchestrator switches that subsystem to
the reviewer fixing its own findings (workspace-write) rather than another produce/review round,
per the standing escalation rule. No wave fakes a leg to pass its gate (section 8).

---

## 1. Shared contracts and conventions (agreed once so tasks do not collide)

- **Workspace package names (Phase 0 set, plus one new):** `@afw/schemas`, `@afw/mcp-kit`,
  `@afw/build`, `@afw/workflow`, `@afw/checks`, `@afw/cli`, `@afw/server`, and **new
  `@afw/compaction`**. Root `package.json` workspaces already glob `packages/*`, so the new
  package is covered; W1-MANIFEST adds its manifest and any pins.
- **Test layout convention.** Each `@afw/workflow` task owns a source subtree **and** the
  matching test file(s) under `packages/workflow/test/<area>.test.ts` (the Phase-0 layout). Two
  tasks never own the same test file. A task's verify command filters to its own files
  (e.g. `bun test packages/workflow/test/sandbox.test.ts`), so parallel agents' package-level
  tests are disjoint too.
- **New root script names (defined by W1-MANIFEST, fulfilled by later tasks), added to the
  Phase-0 set:**
  - `gate:fixtures` → the GATE-1 runner (section 15, spec) — the full F1–F49 table with the
    `fake` and recording drivers, offline, one result per id, on Windows and Linux.
  - `gate:probes` → the GATE-2 runner — the eight-driver capability probe on Windows.
  - `gate:cross-harness` → the GATE-3 runner — cross-harness writers in worktrees on Windows.
  - `gate` is extended (W7-GATE) to run GATE-1…GATE-3, emit the phase-discriminated
    `gate-report.json`, and exit 3 for an honestly-withheld `unsupported` leg.
  - The Phase-0 script names (`ci:tier0`, `ci:tier1`, `gate:loader`, `acceptance`,
    `probe:capabilities`, `probe:codex`, `check:repo`, `gate:install/…/replay`) are preserved;
    the Phase-0 `gate-report` G-A…G-E shape is preserved by the discriminated union (section 15.4).
- **Shared cross-task contracts (published early; composed later).** These are the seams that
  let same-wave tasks avoid importing each other (section 0.3). Each is published in the wave
  shown and never edited again except by its owner:
  - *Schema data shapes* — published by **W1-SCHEMAS** in `@afw/schemas`: `grant` (per-permission
    `enforcement`), `budget` (ordered observations, modes), `approval`, `probe-report`, extended
    `capability-record`, `harness-tools-registry`, extended `progress` (plan, pending item,
    standalone ledger), phase-discriminated `gate-report`, and the extended `journal` record set.
    Also the **extended registration/mounting contract** type (two-name mount + a
    progress-notification channel, spec 8.3) and the **IPC control-channel message shapes**.
  - *Pure runtime seams* — published by **W1-CONTRACTS** in `@afw/workflow`
    (`src/contracts/**`, `src/drivers/types.ts`): the extended `AgentDriver` seam
    (operation-scoped backend-handle callback, honest side-effect reporting, recovery-mapping
    fields, dispatch-guard unchanged), `DriverContext` (per-worker brokered `agent()`/result-tool
    callbacks), the `WorkerExecutionBoundary` interface (+ `BoundaryConfig`/`BoundaryEstablishment`),
    the `McpBrokerTransport` interface (result-tool-through-broker), the `CommitService` and
    `WriterVerification` interfaces, the `JournalWriter` interface (so the commit service and
    budget write records without importing the concrete journal), the cross-run `AdmissionAuthority`
    interface, the `Redactor` interface (so every write site calls redaction against an interface),
    the IPC client/server transport interfaces, and the on-disk run-registry format + reader.
    Driver declarations have only type dependencies. Persisted and transmitted values use the
    generated schema types or the shared IPC codec. Wave-1 integration compiles both packages
    together and validates their producers against the public readers.
  - *Grant algebra and author-schema validation* — published by **W1-CONTRACTS**
    (`src/permissions/grant.ts`, `src/structured/author-schema.ts`): grant type, canonicalisation
    (for the replay hash), intersection, and the strongest-required enforcement minima
    (`none < tool-policy < os-sandbox`); plus author-schema well-formedness + validation +
    portable-dialect adaptation. The `grant` schema (W1-SCHEMAS) and this algebra must agree;
    the wave-1 gate checks it.
- **Checker CLI contract (unchanged from Phase 0):** `node <check> --input <json> --artifact
  <path>` prints `{ outcome, evidenceLevel, revision, digest }`, exits non-zero on failure, and
  has a `--self-test`. The trusted supervisor runs the pinned checker from trusted material
  against the immutable candidate (spec 7.4).
- **One nesting level; cross-tree caps.** `workflow()` allows exactly one nesting level; the
  per-tree agent-count cap is 1,000; the admission authority is atomic across the run tree (and,
  in Workflow-compatible mode, across siblings/host via the shared turn identity). These
  constants are fixed here so the sandbox (W2-SBX), budget (W2-BUD) and scheduler (W4-SUP) agree.
- **Honest-defer and fail-closed discipline (spec section 14)** binds every task: a genuinely
  missing capability is `unsupported`/`auth-required` with its exact prerequisite, never faked;
  a required deliverable (a driver's launch path, an emitter, the launcher) is tracked
  separately from a probe outcome; a boundary that cannot be established refuses fail-closed.

---

## Wave 1 — foundations: manifests, schemas, runtime seams, package skeleton

Everything depends on these. W1-MANIFEST is the serial lead (it writes the one lockfile); the
other three wave-1 tasks begin after W1-MANIFEST commits `bun.lock`, and run in parallel on
disjoint paths.

### W1-MANIFEST `manifests-pins-lockfile`
- **Goal:** add the `@afw/compaction` manifest, pin every new Phase-1 dependency once, bootstrap
  the single updated lockfile, and declare the new root script names — so every later task
  verifies against a frozen dependency set.
- **Owns:** every workspace `package.json` (root + `packages/*` incl. the **new**
  `packages/compaction/package.json` + `servers/*` + `plugins/*` + `tests/*`), `scripts/pins.json`,
  `bun.lock`, `bunfig.toml`, root workspace config.
- **Implements:** spec section 2 (layout), 13.3 (new package), AGENTS.md toolchain rules.
- **Deliverable:** the one non-frozen `bun install` on a clean checkout, committed `bun.lock`;
  `@afw/compaction` declared; `scripts/pins.json` updated with a one-line note per new pin;
  root `package.json` declares `gate:fixtures`, `gate:probes`, `gate:cross-harness` plus the
  preserved Phase-0 scripts.
- **Acceptance:** `bun ci && bun run check:repo` (frozen install succeeds with no manifest drift;
  LF endings; no machine path; new package and scripts present).
- **Depends on:** none.

### W1-SCHEMAS `schemas`
- **Goal:** publish/extend every Phase-1 schema, regenerate TypeScript types, extend the
  registration/mounting contract and IPC message shapes, each with known-good/known-bad fixtures
  and a `--self-test`.
- **Owns:** `packages/schemas/**` (incl. the schemas barrel and registry; the manifest is
  W1-MANIFEST's).
- **Implements:** spec 13.3 and the schema references throughout — new `grant.schema.json`
  (per-permission `enforcement`, 7.6), `budget.schema.json` (ordered observations + two modes,
  6.2–6.4), `approval.schema.json` (human/run/gate/exact-revision binding, 9.3),
  `probe-report.schema.json` (12.1–12.2), `harness-tools-registry.schema.json` (12.3); **extended**
  `capability-record.schema.json` (per-dimension witnesses + cross-run control-denial, 12.2),
  `progress.schema.json` (plan, pending item, standalone ledger, 9.2), `gate-report.schema.json`
  (phase-discriminated union preserving Phase-0 G-A…G-E, 15.4), and `journal.schema.json`
  (Phase-1 format tag; grant-bearing dispatches, early key/handle checkpoints, candidate/receipt/
  ref publication, revocation/reconciliation, ordered usage/read/refusal/recovery observations,
  pending/resolved human decisions; `text`-vs-`result-tool` settlement invariants; Phase-0
  round-trip, 6.1/13.3). Extends the registration/mounting contract with a progress-notification
  channel (8.3) and publishes the IPC control-channel message shapes.
- **Deliverable:** all new/extended schemas + regenerated committed types (drift check green) +
  per-schema self-tests + the extended contract/IPC types exported from the barrel.
- **Acceptance:** `bun test packages/schemas` (incl. the type-drift check and every self-test).
- **Depends on:** W1-MANIFEST.

### W1-CONTRACTS `runtime-contracts` (wave-1 integration owner for `@afw/workflow`)
- **Goal:** publish the pure runtime seams and foundational pure utilities every later wave
  composes against, and extend the driver interface for durable handles.
- **Owns:** `packages/workflow/src/drivers/types.ts`, **new** `packages/workflow/src/contracts/**`,
  `packages/workflow/src/permissions/grant.ts`, `packages/workflow/src/structured/author-schema.ts`,
  and (as wave-1 barrel owner) `packages/workflow/src/index.ts` and
  `packages/workflow/src/drivers/index.ts`; its tests `packages/workflow/test/{contracts,grant,author-schema}.test.ts`.
- **Implements:** spec 3.1 (extended `AgentDriver` seam, backend-handle callback, honest
  side-effect, recovery-mapping fields, dispatch-guard preserved), 7.6 (grant algebra +
  enforcement minima), the `author-schema`/portable-dialect utility (3.2/4.3), and the seam list
  in section 1 above.
- **Deliverable:** the barrels export the TypeScript seams. The driver interface has no runtime
  imports. Its capability, error and durable evidence types come from the schema package.
- **Acceptance:** `bun test packages/workflow/test/contracts.test.ts packages/workflow/test/grant.test.ts packages/workflow/test/author-schema.test.ts && bun ci`.
- **Depends on:** W1-MANIFEST and the W1-SCHEMAS wire contracts at integration.

### W1-COMPACT `compaction-skeleton`
- **Goal:** stand up `@afw/compaction` with its public surface, the `Redactor` interface and the
  raw-first contract types, so wave-2 write sites can compose against it.
- **Owns:** `packages/compaction/**` (source, barrel, tests; manifest is W1-MANIFEST's).
- **Implements:** spec 13 (the package exists), 13.1 (the redaction-boundary interface shape),
  13.2 (raw-first contract types). Implementation is filled in wave 2.
- **Deliverable:** package builds; exports the `Redactor` interface + raw-first types + stubs
  that throw `unimplemented` where not yet filled.
- **Acceptance:** `bun test packages/compaction`.
- **Depends on:** W1-MANIFEST.

**Wave-1 gate (owned by W1-CONTRACTS as integration):** `bun run ci:tier0 && bun run ci:tier1`
plus the four tasks' tests, on Windows and Linux; grant schema (W1-SCHEMAS) ↔ grant algebra
(W1-CONTRACTS) agreement checked; then the independent cross-model review.

---

## Wave 2 — runtime core (the modules the supervisor composes)

Each task depends only on wave 1 and owns disjoint paths. None imports another wave-2 task's new
code: they compose through the wave-1 seams (`JournalWriter`, `AdmissionAuthority`, `Redactor`,
`CommitService`, `McpBrokerTransport`) and are wired by the supervisor/composition in wave 4.

### W2-SBX `sandbox`
- **Goal:** complete the `workflow()` script API and add the static preflight.
- **Owns:** `packages/workflow/src/sandbox/**` (`prelude.ts`, `engine.ts`, `marshal.ts`, **new**
  `preflight.ts`); `packages/workflow/test/{sandbox,preflight,parallel,pipeline}.test.ts`.
- **Implements:** spec 4.1 (replace the `pipeline`/`workflow`/`budget` stubs with real
  implementations; add `log()`), 4.2 (syntax-level static preflight **before evaluation**: `meta`
  literal-only, banned nondeterminism, lexical binding resolution, zero dispatch on rejection),
  4.3 (per-call option plumbing into the host callbacks), 4.1 item limits. Host-callback contract
  for `agent()`/`budget`/`log`/child `workflow()` (the ledger and scheduler are injected).
  **Fixtures:** F1, F5, F6, F8, F13, F14, F15, F16, F17, F18, F20, F31, F32, F33, F34, F35, F36,
  F37, F38 (the script-API/preflight behaviour; F4's null-on-failure and the item-vs-agent-cap
  split in F19/F20 at the sandbox level).
- **Deliverable:** full API + preflight; pre-dispatch schema rejection (via W1 author-schema).
- **Acceptance:** `bun test packages/workflow/test/sandbox.test.ts packages/workflow/test/preflight.test.ts packages/workflow/test/parallel.test.ts packages/workflow/test/pipeline.test.ts`.
- **Depends on:** W1-CONTRACTS, W1-SCHEMAS.

### W2-BUD `budget-ledger`
- **Goal:** the budget ledger with both contracts, ordered observations, dedup, fail-closed
  telemetry loss, and the cross-tree admission algebra.
- **Owns:** **new** `packages/workflow/src/budget/**`; `packages/workflow/test/budget.test.ts`.
- **Implements:** spec 6.2 (Workflow-compatible + standalone contracts), 6.3 (telemetry-loss
  fail-closed per mode), 6.4 (ordered observations, reservations/releases, debit-once), 4.3
  (`budget` per-call cap, `call-budget-refused`), 6.6 admission algebra (implements the wave-1
  `AdmissionAuthority` interface; the cross-run **owner** is wired in W4). **Fixtures:** F25, F26
  (with W2-PRG), F27, F28, F29 (with W2-DUR), F39 (with W2-SBX/W4), F30/F44 observation feed
  (with W2-DUR replay).
- **Deliverable:** ledger + admission authority, deterministic, offline.
- **Acceptance:** `bun test packages/workflow/test/budget.test.ts`.
- **Depends on:** W1-CONTRACTS, W1-SCHEMAS.

### W2-DUR `durability-core`
- **Goal:** the journal + replay engine, the run lock, the worktree manager, the
  supervisor-owned commit service and trusted-side writer verification — one atomic durable
  protocol.
- **Owns:** `packages/workflow/src/journal/**` (incl. the relocated `run-lock.ts` and **new**
  `replay.ts`, `identities.ts`), `packages/workflow/src/worktree.ts`, **new**
  `packages/workflow/src/commit-service.ts`, **new** `packages/workflow/src/writer-verification.ts`,
  **new** `packages/workflow/src/checker-runner.ts`, `packages/workflow/src/effect-verifier.ts`;
  `packages/workflow/test/{journal-replay,worktree,commit-service,writer-verify,run-lock,effect-verify,effect-crash}.test.ts`.
- **Implements:** spec 6.1 (append-only journal, fsync-before-dispatch/before-release, strict
  prefix at full scale, logical call/stage/item identities, public revised-script replay engine,
  budget-observation replay ordering), 3.1 recovery mapping + backend-handle checkpoint engine,
  7.1 (worktree manager with `add -b`), 7.3 (the supervisor-owned commit service durable sequence
  — candidate capture, quarantine, CAS ref promotion, publication record, explicit merge), 7.4
  (writer verification: full base-to-candidate diff vs permitted paths/kinds, unexpected-file
  denial, pinned-checker run, receipt), F41 crash-recovery cut table. Writes via the wave-1
  `JournalWriter`/`CommitService` interfaces; uses a git test double offline. **Fixtures:** F12,
  F30, F41, F42 (with W3-B double), F43 (with W4 receiver), F44, F47, F48, F49; and the durable
  side of F29.
- **Deliverable:** journal/replay/worktree/commit/verify as a coherent, offline, deterministic
  protocol with its git test double.
- **Acceptance:** `bun test packages/workflow/test/journal-replay.test.ts packages/workflow/test/commit-service.test.ts packages/workflow/test/writer-verify.test.ts packages/workflow/test/worktree.test.ts packages/workflow/test/run-lock.test.ts`.
- **Depends on:** W1-CONTRACTS, W1-SCHEMAS.

### W2-STR `structured-output-core`
- **Goal:** the transport-agnostic structured-output cores: native terminal decode, the
  run/step/attempt result-tool session (envelope, callability probe, receipt, stale/second
  rejection), rung mechanics and plain-text settlement.
- **Owns:** `packages/workflow/src/structured/native.ts`, `packages/workflow/src/structured/result-tool.ts`;
  `packages/workflow/test/structured.test.ts`.
- **Implements:** spec 3.2 (rung selection mechanics: native terminal decode; result-tool
  callability + accepted/rejected submission; plain-text terminal settlement with
  `outputSource:"text"`, no schema flag, no receipt), 7.5 (the run/step/attempt outer envelope +
  receipt; the broker-routing is expressed via the wave-1 `McpBrokerTransport` interface, wired
  in W4). **Fixtures:** F2, F3, F11 (with W1 author-schema), F46 (with W4 approval).
- **Deliverable:** the cores, offline, consumed by wave-3 drivers.
- **Acceptance:** `bun test packages/workflow/test/structured.test.ts`.
- **Depends on:** W1-CONTRACTS, W1-SCHEMAS.

### W2-IPC `ipc-transport`
- **Goal:** the authenticated same-user local control-channel transport and the on-disk
  run-registry format/reader shared by the daemon (server) and clients (CLI, library).
- **Owns:** **new** `packages/workflow/src/ipc/**` (transport primitive, same-user auth, framing,
  private reply/handoff channel, registry format + reader/writer primitives);
  `packages/workflow/test/ipc.test.ts`.
- **Implements:** spec 8.1 (authenticated local control channel restricted to the same OS user;
  on-disk run registry at `<work root>/runs/<run id>/`; discovery metadata only; bearer material
  kept out of argv/shell/MCP headers/logs), the IPC message shapes from W1-SCHEMAS.
- **Deliverable:** client/server transport + registry primitives, offline-testable with a pair
  of in-process endpoints.
- **Acceptance:** `bun test packages/workflow/test/ipc.test.ts`.
- **Depends on:** W1-CONTRACTS, W1-SCHEMAS.

### W2-PRG `progress-renderer`
- **Goal:** extend the progress card renderer (pure function) for the run plan, the pending item
  with evidence, and the configured standalone ledger.
- **Owns:** `packages/workflow/src/progress.ts`; `packages/workflow/test/progress.test.ts`.
- **Implements:** spec 9.2 (card schema extensions rendering), 9 (one task line per active worker;
  closed action vocabulary; runtime renders, no model composes). Renders redacted content (the
  redactor is applied by the write site; the renderer is a pure projection of already-admitted
  data).
- **Deliverable:** schema-validated renderer against the extended `progress` schema; consumed by
  both the supervisor (card data) and the CLI `watch` in wave 4.
- **Acceptance:** `bun test packages/workflow/test/progress.test.ts`.
- **Depends on:** W1-SCHEMAS.

### W2-RDC `redaction-compaction`
- **Goal:** fill `@afw/compaction`: the raw-first capture + the credential-redaction boundary
  function used before every framework-owned write and before model/host-chat delivery.
- **Owns:** `packages/compaction/**` (implementation; the package is wave-2's only toucher so it
  owns its barrel too).
- **Implements:** spec 13.1 (credential-free inputs/writes/direct delivery; recoverable original =
  credential-free admitted bytes; capability-bound handles; seeded secret absent from every
  surface; `credential-bearing-input` refusal for args), 13.2 (raw-first contract: atomic
  admitted-raw capture + handle before any lossy projection; fall back to raw; keep failures/exit
  codes; never emit larger than raw). Implements the wave-1 `Redactor` interface; write-site tasks
  (journal in W2-DUR, card in W2-PRG, logs/transcripts/notifications in W4-SUP, model delivery in
  W3 drivers / result tool) call it through that interface and inject the concrete redactor at
  composition (W4-INT). **Fixtures:** the section 13.3 compaction/redaction fixtures and F9's
  credential branch (with W2-SBX args).
- **Deliverable:** the redaction boundary + raw-first compaction, offline, with the seeded-secret
  and durability tests.
- **Acceptance:** `bun test packages/compaction` (incl. `redaction` cases;
  `packages/workflow/test/redaction.test.ts` integration lands when write sites wire it in wave 4).
- **Depends on:** W1-COMPACT, W1-SCHEMAS.

### W2-INT `wave-2-integration`
- **Goal:** wire the wave-2 modules into the workflow barrel and run the wave gate.
- **Owns:** `packages/workflow/src/index.ts` (barrel, add wave-2 exports).
- **Acceptance:** `bun run ci:tier0 && bun run ci:tier1` + all wave-2 task tests, Windows + Linux;
  then independent cross-model review.
- **Depends on:** W2-SBX, W2-BUD, W2-DUR, W2-STR, W2-IPC, W2-PRG, W2-RDC.

---

## Wave 3 — worker execution layer: the eight drivers and the OS boundary

The eight drivers are partitioned so **no two tasks share a file** (`drivers/types.ts` is wave-1;
`drivers/index.ts` and `capability.ts` are W3-INT's). Drivers consume the wave-2 structured cores
and receive their broker via `DriverContext` (wave-1), so they never import the boundary or each
other. The boundary implements the wave-1 `WorkerExecutionBoundary` interface.

### W3-D1 `drivers-native`
- **Goal:** the three native-rung drivers.
- **Owns:** `packages/workflow/src/drivers/claude-cli.ts` (extend), **new**
  `packages/workflow/src/drivers/codex-exec.ts`, **new** `packages/workflow/src/drivers/agy-cli.ts`,
  plus each file's co-located recording transport and exported capability template;
  `packages/workflow/test/drivers-native.test.ts`.
- **Implements:** spec 3.2 rows 1–3 (Claude Code `claude -p … stream-json` native `--json-schema`
  + `claude-agent-acp` fallback; Codex `codex exec --json`/`codex app-server` native
  `--output-schema` + `codex-acp` fallback; Antigravity `agy -p … stream-json` native
  `--json-schema` + `agy acp` fallback, `auth-required` on a consumer login), 3.1 (backend-handle
  callback emission + recovery mapping per row), 3.2 model/effort wire controls, the recording
  transport that asserts actual flags/options sent. **Fixtures (recording routes):** contributes
  to F2, F3, F7, F23, F24, F41.
- **Deliverable:** three drivers + recording transports + capability templates (states
  `untested` until GATE-2 probes fill them).
- **Acceptance:** `bun test packages/workflow/test/drivers-native.test.ts`.
- **Depends on:** W1-CONTRACTS, W2-STR.

### W3-D2 `drivers-acp`
- **Goal:** the ACP-primary / result-tool→repair drivers and the ACP permission-request contract.
- **Owns:** `packages/workflow/src/drivers/acp-generic.ts` (extend), **new**
  `packages/workflow/src/drivers/opencode.ts`, **new** `packages/workflow/src/drivers/hermes.ts`,
  plus recording transports + templates; `packages/workflow/test/drivers-acp.test.ts`.
- **Implements:** spec 3.2 rows 4, 6, 8 (OpenCode `opencode acp` native ACP + standalone/HTTP
  fallbacks, free-model route as a distinct route; Hermes `hermes acp` + oneshot fallback;
  `acp-generic` to a named peer/mode), 7.6 ACP permission requests (replace unconditional
  cancellation: broker verifies session/attempt/action/target vs the step grant, selects the
  least-privileged offered id or denies, per-request deadline bounded by the step), 3.2 ACP
  model/effort via `session/set_config_option`, result-tool injection via `session/new`
  `mcpServers`. **Fixtures:** contributes to F2, F3, F24, F40 (ACP variant), the ACP recording
  permission cases of 7.6, F41 (ACP locators).
- **Deliverable:** three ACP drivers + recording transports (including the recording ACP
  permission transport) + templates.
- **Acceptance:** `bun test packages/workflow/test/drivers-acp.test.ts`.
- **Depends on:** W1-CONTRACTS, W2-STR.

### W3-D3 `drivers-tool`
- **Goal:** the remaining result-tool drivers.
- **Owns:** **new** `packages/workflow/src/drivers/pi-rpc.ts`, **new**
  `packages/workflow/src/drivers/copilot.ts`, plus recording transports + templates;
  `packages/workflow/test/drivers-tool.test.ts`.
- **Implements:** spec 3.2 rows 5, 7 (Pi `pi --mode rpc`/`--mode json`, Pi ACP unavailable until
  a concrete peer/mode is configured and probed → honest `unsupported`; Copilot CLI
  `copilot -p --output-format json` + `--acp` fallback), native-MCP result-tool injection route
  for Copilot CLI/Pi, 3.2 model/effort controls, 3.1 handle/recovery per row. **Fixtures:**
  contributes to F2, F3, F24, F41.
- **Deliverable:** two drivers + recording transports + templates.
- **Acceptance:** `bun test packages/workflow/test/drivers-tool.test.ts`.
- **Depends on:** W1-CONTRACTS, W2-STR.

### W3-B `execution-boundary`
- **Goal:** the real OS execution-boundary launcher with per-worker effective identity, per-worker
  broker, and the launcher-owned bootstrap probe; honest-defer where unprovisioned.
- **Owns:** `packages/workflow/src/execution-boundary.ts` (extend), **new**
  `packages/workflow/src/boundary/**` (os-launcher, per-worker identity, per-worker broker
  endpoint, bootstrap-probe, verified worker profile), `packages/workflow/src/transports.ts`
  (real process-backed transports); `packages/workflow/test/execution-boundary.test.ts`,
  `packages/workflow/test/hold-seam.test.ts`.
- **Implements:** spec 7.2 (distinct effective identity per concurrent worker; own-checkout-only
  access; peer worktree / run-store / peer-run control denied; per-worker brokered connection and
  callbacks; the cross-run control-denial dimension via a real two-worker probe — offline double
  here, real path in GATE-2/3), 7.7 (verified worker profile: stripped/recorded inherited MCP/
  hooks/permissions/overrides, fresh session per agent, browser control disabled → `unsupported`),
  12.2 launcher-owned bootstrap (confined from process creation, production launcher/identity/Job
  restrictions/writable roots/broker/egress, binds receipts to the configuration digest),
  Decision 5 (`os-enforced` boundary variant; the transport accepts the confinement descriptor;
  the probe↔boundary circular dependency broken by the launcher-owned bootstrap). Implements the
  wave-1 `WorkerExecutionBoundary` + `McpBrokerTransport`. **Honest-defer:** where the Windows
  runner's OS confinement is unprovisioned, dispatch refuses fail-closed with the exact missing
  prerequisite; Linux real-worker dispatch is refused fail-closed (out of the exit gate, spec 1.3).
  **Fixtures:** F42 (offline test-double boundary); real path feeds GATE-2/GATE-3.
- **Deliverable:** the launcher + per-worker identity/broker + bootstrap probe (deliverable launch
  path for all eight drivers even where a live probe is `unsupported`), plus the offline
  test-double boundary.
- **Acceptance:** `bun test packages/workflow/test/execution-boundary.test.ts packages/workflow/test/hold-seam.test.ts`.
- **Depends on:** W1-CONTRACTS, W2-DUR (uses the commit/worktree seams for confined write scopes).

### W3-INT `wave-3-integration`
- **Goal:** export the eight drivers and aggregate capability templates; run the wave gate.
- **Owns:** `packages/workflow/src/drivers/index.ts` (barrel, eight drivers), `packages/workflow/src/capability.ts`
  (aggregate the per-driver templates each driver task exported), `packages/workflow/src/index.ts`
  (export drivers + boundary); `packages/workflow/test/{drivers,capability,cross-driver}.test.ts`
  (cross-driver aggregate verdict).
- **Acceptance:** `bun run ci:tier0 && bun run ci:tier1` + all wave-3 tests, Windows + Linux;
  then independent cross-model review.
- **Depends on:** W3-D1, W3-D2, W3-D3, W3-B.

---

## Wave 4 — surfaces: detached supervisor, CLI, MCP family, library

Surfaces compose the wave-2 core and wave-3 execution layer through injected interfaces. The
supervisor takes its drivers, boundary, redactor, journal writer and budget authority as options
(never importing its wave-mates); CLI and library are IPC **clients** (wave-2 `ipc`), not
in-process constructors; the MCP server mounts via the wave-1 registration contract. The one
place concrete implementations are imported together is **W4-INT** (the production composition
root), exactly as Phase 0 concentrated wiring in its integration task.

### W4-SUP `supervisor-daemon`
- **Goal:** the client-independent, detachable supervisor with the full control surface: registry
  writes, authenticated IPC server, scheduler, cross-run admission owner, deadline/cancellation
  routing to the owning driver, approval/needs-input decision operations, receiver-derived grant,
  and the MCP handler registration extended with progress notifications.
- **Owns:** `packages/workflow/src/supervisor/**` (`supervisor.ts`, `mcp-handlers.ts`,
  `credentials.ts`, `precedence.ts`, **new** `registry-writer.ts`, `ipc-server.ts`, `scheduler.ts`,
  `admission-owner.ts`, `approval.ts`, `needs-input.ts`), `packages/workflow/src/permissions/policy.ts`;
  `packages/workflow/test/{supervisor,mcp-handlers,permissions,approval,scheduler,admission-owner}.test.ts`.
- **Implements:** spec 8.1 (process owns the run end-to-end, outlives its creator; run state under
  `<work root>/runs/<run id>/`; run-capability minting + private handoff; public clients cannot
  recover an owner capability from a run id), 8.3 (distinct top-level run-creation path vs the
  child-only handler; progress-notification registration contract), 6.5/6.6 (precedence resolved
  at the receiver; the cross-run **admission owner** keyed by the shared turn identity; scheduler
  at full scope — concurrency `max(1,min(16,CPUs−2))`, per-run and per-tree agent caps;
  cancellation reaches the owning driver and distinguishes request from confirmation; deadline
  resolves the call independently of the writer's effect under the operation lock), 7.6 (trusted
  ceiling from a supervisor-registered host integration over private IPC; project policy from
  trusted `afw.policy.yaml`; intersect ceiling/policy/restrictions; per-permission enforcement
  minima; bind the grant to executor/child-credential/callbacks/injected tools/fallback; check at
  every receiver), 9.3 (persist pending item; authenticated human Answer/Approve decision ops
  bound to human/run/gate/exact-revision, journaled under the run lock; one continuation), 13.1
  (redaction before transcript/log/notification writes via the injected redactor). Routes the
  result tool through the per-worker broker (wiring the wave-2 `McpBrokerTransport` into the
  wave-2 result-tool session). **Fixtures:** F4, F7/F23 (precedence/`routing-conflict`), F10/F19/F21
  (scheduler + child admission), F39 deadline, F40 (playbook/grant binding), F43 (receiver-derived
  authority), F45 (approval), F46 (pending/refused), F29 cancellation side.
- **Deliverable:** the detached supervisor + full control surface, offline with the `fake` driver
  and the git test double.
- **Acceptance:** `bun test packages/workflow/test/supervisor.test.ts packages/workflow/test/mcp-handlers.test.ts packages/workflow/test/approval.test.ts packages/workflow/test/scheduler.test.ts`.
- **Depends on:** W2-BUD, W2-DUR, W2-IPC, W2-STR, W2-RDC, W2-PRG, W3-INT (driver seam + capability
  set; concrete drivers injected, not imported).

### W4-CLI `cli`
- **Goal:** the full CLI over authenticated IPC: `run | status | result[--wait] | stop | resume
  --script | doctor | gc | watch | build`.
- **Owns:** `packages/cli/**` (incl. its barrel; manifest is W1-MANIFEST's);
  `packages/cli/test/*.test.ts`.
- **Implements:** spec 8.2 (reroute `run/status/stop/resume/build` from Phase 0's in-process
  supervisor to the detached supervisor over IPC; immediate run-id + capability handoff on the
  private control descriptor; `result <id> [--wait]` streaming progress then final result,
  summary-first with a handle; `resume <id> --script <revised>` CLI-only revised-script selection
  under the run capability + receiver-derived authority; `--grant` may only narrow), 9.1/9.3
  (`afw watch` live tree with skip-agent/stop-run/open-transcript + Answer/Approve, each bound to
  the run capability and a trusted interactive human), 10 (`afw doctor` read-only inventory that
  **never reads credential files** — per-harness installed/version/credential-source, external
  compressors/terse plugins/rewriting hooks; `afw gc` under the run-ownership protocol with a
  re-check at deletion, never collecting a running/paused/awaiting-reconciliation run). Consumes
  the wave-2 IPC client + the wave-2 progress renderer for display. **Fixtures:** F12 (public
  revised-script resume path), F45 (`watch` answer/approve), the `doctor`/`gc` tests of section 10.
- **Deliverable:** the CLI core (exported for suites) + executable entry, offline against the
  `fake` driver and a git test double.
- **Acceptance:** `bun test packages/cli`.
- **Depends on:** W2-IPC, W2-PRG, W1-SCHEMAS (IPC message + capability shapes).

### W4-MCP `mcp-family`
- **Goal:** mount the always-on `workflow` tool family in the shipped server via the extended
  registration contract.
- **Owns:** `servers/afw/**` (incl. its barrel; manifest is W1-MANIFEST's); `servers/afw` tests.
- **Implements:** spec 8.3 (`workflow_run` top-level + child-creation distinct; `workflow_status`;
  `workflow_result { wait }` with progress notifications; `workflow_stop`; `workflow_guide` with
  catalog/instruction byte-parity), the extended two-name registration + progress-notification
  channel (mounts handlers through the contract published by `@afw/schemas`; does **not** import
  `@afw/workflow`), rejection of client-supplied/registered test drivers on public routes. Keeps
  the Phase-0 proof tools.
- **Deliverable:** the server exposes the five workflow tools' mount point + progress-notification
  plumbing, offline-testable with a stub registration.
- **Acceptance:** `bun test servers/afw`.
- **Depends on:** W1-SCHEMAS (the registration/mounting + progress-notification contract).

### W4-LIB `library`
- **Goal:** the library `run()` handle + events + private handoff over IPC.
- **Owns:** `packages/workflow/src/library.ts`; `packages/workflow/test/library.test.ts`.
- **Implements:** spec 8.4 (`run(script, opts)` returns a nonempty `runId`, completion `promise`,
  `events`, `stop` as soon as creation is acknowledged; a private `handoff` writing id+capability
  to a designated private control pipe; connects over authenticated IPC; receiver-derived
  ceiling). Connects via the wave-2 IPC client; does not construct an in-process supervisor.
- **Deliverable:** the library handle, offline against the detached supervisor fixture.
- **Acceptance:** `bun test packages/workflow/test/library.test.ts`.
- **Depends on:** W2-IPC, W1-SCHEMAS.

### W4-INT `wave-4-integration` (production composition root)
- **Goal:** wire concrete drivers + boundary + redactor + supervisor + server mount + IPC server
  into the detached daemon entry; export surfaces from the barrel; run the wave gate.
- **Owns:** **new** `packages/workflow/src/daemon.ts` (the production composition that constructs
  the supervisor with the eight concrete drivers, the concrete boundary, the concrete redactor and
  the journal writer, mounts the `@afw/server` workflow family via the registration contract, and
  starts the IPC server), `packages/workflow/src/index.ts` (export supervisor, library, daemon);
  `packages/workflow/test/{detached-client,composition}.test.ts`.
- **Implements:** spec 8.1/8.4 detached-client wiring (the offline detached-client proof against
  the recording driver; the real proof is GATE-3), 13.1 redactor injection at every write site.
- **Acceptance:** `bun run ci:tier0 && bun run ci:tier1` + all wave-4 tests, Windows + Linux; then
  independent cross-model review.
- **Depends on:** W4-SUP, W4-CLI, W4-MCP, W4-LIB.

---

## Wave 5 — content and offline verification

Two parallel tasks on disjoint directories; both depend on the full runtime (waves 1–4).

### W5-GATE1 `conformance-fixtures` (GATE-1)
- **Goal:** implement the complete normative fixture table F1–F49 with the `fake` and recording
  drivers, deterministically and offline, as the GATE-1 deliverable.
- **Owns:** `tests/conformance/runtime/**` (the F1–F49 rows + the shared offline harness
  `_harness.ts`), `tests/fixtures/**` (fake harness CLIs + recording/scripted transports per
  driver + the git test double glue), `tests/replay/**` (recorded journals: budget observations,
  grant-narrowed, revised-script resume, crash-recovery cuts).
- **Implements:** spec section 5 (every row F1–F49, each with input/expected/side-effects, a
  known-good and known-bad reference and a `--self-test` run first), 5.A–5.L subject index, and
  the **GATE-1 runner** (`gate:fixtures`) that imports each fixture module explicitly and requires
  **exactly one passing result per id**, on Windows and Linux bound to the same revision; a
  missing/duplicate/extra/skipped/failing row fails the gate.
- **Deliverable:** F1–F49 at 100% with self-tests; the one-result-per-id runner.
- **Acceptance:** `bun run gate:fixtures` (offline, Windows and Linux) and
  `bun test tests/conformance/runtime`.
- **Depends on:** W4-INT (and the per-component owners whose contracts each row exercises — see
  the coverage matrix).

### W5-PAT `pattern-library`
- **Goal:** ship the seven saved pattern-library workflows and their authoring guidance, each a
  real `workflow()` script with a documented contract, verified against the `fake` driver.
- **Owns:** `plugins/afw/**` (the saved workflows + authoring guidance; manifest is
  W1-MANIFEST's); its Tier-1 tests under `plugins/afw`.
- **Implements:** spec section 11 (adversarial verify, perspective-diverse verify, judge panel,
  loop-until-dry, completeness critic, cross-model validate, advisor-executor; capabilities/tiers
  named, never model versions; closed action vocabulary; adversarial verify rests on a trusted
  supervisor-run checker; cross-model validate requires different model families and receives only
  the checked evidence projection). Each pattern produces its declared output contract
  deterministically against the `fake` driver.
- **Deliverable:** seven workflows + guidance + Tier-1 tests; the cross-model-validate pattern is
  exercised for real (with the same-family negative control) in GATE-3.
- **Acceptance:** `bun test plugins/afw`.
- **Depends on:** W4-INT.

**Wave-5 gate:** `bun run ci:tier0 && bun run ci:tier1 && bun run gate:fixtures` + `bun test
plugins/afw`, Windows + Linux; then independent cross-model review. (Either task may own the
light integration step; no new barrel is introduced.)

---

## Wave 6 — real-harness acceptance (Windows runner)

> Build-ready partition for waves 6 and 7 (supersedes W6-ACC/W7-GATE below): `docs/plans/phase-1-wave-6-7.md`.

### W6-ACC `real-acceptance` (GATE-2 + GATE-3)
- **Goal:** the authenticated Windows-runner suite: the eight-driver capability probes + the
  harness-tools registry fill (GATE-2), and the cross-harness writers + commit-service + merge
  gate + detached-client proof + narrowed-grant denial + real cross-model validate (GATE-3) — with
  honest-defer everywhere a prerequisite is unprovisioned.
- **Owns:** `tests/acceptance/**` (the probe runners, the GATE-2/GATE-3 gate modules, the shared
  acceptance libs, the capability-record/probe-report/registry fill, and the acceptance runner),
  plus the probe scripts under `scripts/` for the per-driver probes.
- **Implements:** spec section 12 (GATE-2: run the probe for **all eight drivers** on Windows
  through the **real execution path**; one capability record + linked probe report per concrete
  `(driver, harness, mode/transport, version, model, OS, policy)`; per-dimension witness + failure
  outcome, 12.2; the launcher-owned production-matched bootstrap controls; the cross-run
  control-denial receipts of 7.2; harness-tools-registry rows with non-empty provenance, 12.3), and
  section 15 GATE-3 (two real writers on ≥2 harnesses in independent checkouts; supervisor
  captures each candidate, checks full diff + payload, promotes only the exact verified commit;
  negative writers — failing checker and unexpected in-checkout file — quarantined; interrupt a
  passing writer around ref publication and race two resumers; explicit merge of only the exact
  verified commit ids; concurrent cross-run denials, 7.2; the detached-client proof, 8.4; the
  narrowed-grant denial, 7.6; real cross-model validation with actual producer/reviewer identities
  **and the same-family negative control**, section 11). **Honest-defer:** on a provisioned runner
  a missing launcher implementation, a failed denial/control or a mismatched receipt is a
  **failure**; an absent/unauthenticated harness is an honest `unsupported`/`auth-required` naming
  the exact prerequisite; where the OS confinement prerequisite is missing, GATE-3 is withheld
  `unsupported` (exit 3) and never faked. OQ-1/2/3 (gate venue, pinned probe models, provisioning
  list) are **provisioning inputs, not blockers** — an absent live probe never excuses a missing
  deliverable.
- **Deliverable:** GATE-2 records/reports/registry for every driver; GATE-3 verified cross-harness
  merge + the four embedded proofs; all with honest `unsupported`/`auth-required`/exit-3 where
  unprovisioned.
- **Acceptance:** `bun run gate:probes` and `bun run gate:cross-harness` (on the designated
  Windows runner with `AFW_WORK_ROOT` external; `unsupported`/exit-3 where a prerequisite is
  absent, failure on a provisioned regression).
- **Depends on:** W5-GATE1 (shared recording transports/harness), W5-PAT (the cross-model-validate
  pattern), W4-INT.

**Wave-6 gate:** the two gate commands plus `ci:tier0`/`ci:tier1`; then independent cross-model
review before sign-off.

---

## Wave 7 — gate runner, phase-discriminated report, sign-off

### W7-GATE `exit-gate-runner`
- **Goal:** one `bun run gate` that runs GATE-1…GATE-3 on Windows (GATE-1 also on Linux), emits
  the phase-discriminated `gate-report.json`, and closes only with an independent cross-model
  verification record.
- **Owns:** `scripts/gate.ts` (extend), `tests/gate/**`.
- **Implements:** spec section 15 (the runner imports each gate module explicitly and requires
  exactly one result per gate id GATE-1…GATE-3; exit 0 only when all three pass, exit 3 for an
  honestly-withheld `unsupported` leg with a named prerequisite, non-zero for a failure), 15.4 (the
  **phase-discriminated gate report** — a discriminated union preserving the Phase-0 G-A…G-E shape
  and adding the Phase-1 shape with exactly GATE-1…GATE-3, the driver-inventory field, the
  emitter/validator inventory carried forward from Phase-0 §17.1 with per-item implementation/
  offline-validation/live-provisioning status (spec 16.3), revision-bound Windows+Linux GATE-1
  fixture evidence, the aggregate `unsupported` exit, and the independent cross-model verification
  record; the runner **rejects** an absent/same-family/stale/failed review and does not loosen the
  schema). Confirms `ci:tier0`/`ci:tier1` are wired for Windows and Linux as offline-only hosted-CI
  jobs and that no authenticated acceptance runs in hosted CI (OQ-1).
- **Deliverable:** `bun run gate` producing the validated phase-discriminated report with the
  review record bound to the passing revision + evidence digest.
- **Acceptance:** `bun run gate` (on the designated Windows runner; emits and validates
  `gate-report.json`; exits per the rules above).
- **Depends on:** W5-GATE1, W6-ACC.

**Phase-1 sign-off (W7-GATE as integration):** the full aggregate (`ci:tier0` + `ci:tier1` +
`gate:fixtures` on both platforms; `gate:probes` + `gate:cross-harness` + `gate` on the Windows
runner), the phase-discriminated report, and the final independent cross-model verification record
bound to the passing revision — mirroring the Phase-0 closure discipline.

---

## Dependency graph

```
wave 1:  W1-MANIFEST  (all package.json · pins · bun.lock · scripts)
              │   (lead; others start after bun.lock is committed)
         ┌────┼───────────────┬──────────────────┐
     W1-SCHEMAS         W1-CONTRACTS          W1-COMPACT
     (schemas)      (seams+grant+author;      (compaction
                     owns workflow barrels)    skeleton)
              │
wave 2:  W2-SBX  W2-BUD  W2-DUR  W2-STR  W2-IPC  W2-PRG  W2-RDC   → W2-INT (barrel+gate)
         (each depends on W1-CONTRACTS/W1-SCHEMAS; compose via wave-1 seams only)
              │
wave 3:  W3-D1   W3-D2   W3-D3   W3-B        → W3-INT (drivers barrel + capability.ts + gate)
         (drivers consume W2-STR; boundary uses W2-DUR; broker via wave-1 DriverContext)
              │
wave 4:  W4-SUP        W4-CLI      W4-MCP     W4-LIB   → W4-INT (daemon composition root + barrel)
         (supervisor injects drivers/boundary/redactor; CLI/library are IPC clients;
          server mounts via the wave-1 registration contract)
              │
wave 5:  W5-GATE1 (F1–F49, GATE-1)      W5-PAT (pattern library)
              │                              │
wave 6:  W6-ACC (GATE-2 probes + registry + GATE-3 cross-harness; honest-defer)
              │
wave 7:  W7-GATE (GATE-1..3 runner + phase-discriminated report + independent review + sign-off)
```

Justification for the ordering (where it departs from the four conceptual groupings in the task):
the task's conceptual "Wave 1" is realised as my wave 1 **plus** the manifest lead and the pure
runtime seams, because the `AgentDriver` seam extension and the grant/author-schema utilities are
foundations every later wave composes against (section 0.3); the manifest/lockfile owner must
precede any frozen `bun ci` (Phase 0 made this its own wave for the same reason). The task's
"Wave 3 (drivers + boundary + surfaces)" is split into my waves 3 (execution layer) and 4
(surfaces) because the surfaces compose the drivers/boundary/result-tool — keeping them in one
wave would force same-wave imports the chokepoint rules forbid; splitting makes every dependency
run strictly backward. The task's "Wave 4 (verification + content)" is split into waves 5
(offline GATE-1 + content), 6 (authenticated GATE-2/GATE-3 on the Windows runner, which cannot run
in hosted CI per OQ-1) and 7 (the gate runner, which must follow the gate modules, exactly as
Phase 0's T12 followed T11).

---

## Coverage matrix A — spec deliverables → task(s)

| Deliverable (spec) | Task(s) |
|---|---|
| New/extended schemas: grant, budget, approval, probe-report, harness-tools-registry, capability-record, progress, gate-report (phase-discriminated), journal (13.3) | W1-SCHEMAS |
| `@afw/compaction` package + credential-redaction boundary + raw-first contract (13) | W1-COMPACT (skeleton), W2-RDC (impl) |
| Extended `AgentDriver` seam: backend-handle callback, honest side-effect, recovery mapping (3.1) | W1-CONTRACTS (seam), W2-DUR (recovery engine), W3-D1/D2/D3 (handle emission per route) |
| Grant model at full scope + per-permission enforcement minima (7.6) | W1-CONTRACTS (algebra), W4-SUP (receiver), W2-DUR (hash) |
| Sandbox: full `workflow()` API + `log()` + static preflight (4.1–4.3) | W2-SBX |
| Budget: two contracts, delta, dedup, telemetry-loss fail-closed, ordered observations (6.2–6.4, 4.3) | W2-BUD |
| Cross-run admission authority (6.6) | W2-BUD (algebra), W4-SUP (cross-run owner + scheduler) |
| Journal + replay with budgets, strict-prefix, logical identities, revised-script resume engine (6.1) | W2-DUR |
| Worktree manager + supervisor-owned commit service + trusted-side writer verification (7.1–7.4) | W2-DUR |
| Result tool: run/step/attempt scope, rung-fixed, plain-text settlement (core) | W2-STR |
| Result tool: per-worker broker routing + per-driver injection + ACP permission negotiation (7.5/7.6) | W3-D2 (ACP), W3-D1/D3 (injection), W3-B (broker), W4-SUP (wiring) |
| OS execution-boundary launcher + per-worker identity + bootstrap probe + verified worker profile (7.2/7.7/12.2, Decision 5) | W3-B (impl), W6-ACC (live probe/GATE-3) |
| Authenticated local IPC + on-disk run registry (8.1) | W2-IPC (transport+registry), W4-SUP (server), W4-CLI/W4-LIB (clients) |
| Client-independent detachable supervisor + scheduler + full control surface (8.1, 6.5/6.6, 7.6, 9.3) | W4-SUP |
| Production MCP `workflow` family mounting (8.3) | W4-MCP (server), W4-SUP (handler registration + progress notifications) |
| CLI: run/status/result{wait}/stop/resume/doctor/gc/watch/build (8.2, 9.1/9.3, 10) | W4-CLI |
| Library handle + events + handoff (8.4) | W4-LIB |
| Progress UI: card extensions, watch, approvals/needs-input, host-chat probe (9) | W2-PRG (renderer), W4-SUP (decision ops + card data), W4-CLI (watch), W6-ACC (host-chat probe) |
| Credential-redaction boundary at every framework-owned write + model/host delivery (13.1) | W2-RDC (function), callers: W2-DUR (journal), W2-PRG (card), W4-SUP (logs/transcripts/notifications), W3 drivers + W2-STR (model delivery); injected by W4-INT |
| Pattern library (7 saved workflows + guidance) (11) | W5-PAT |
| Probed harness-tools registry + capability records (12) | W6-ACC (fill), W1-SCHEMAS (schemas) |
| GATE-1 fixture table F1–F49 (5, 15) | W5-GATE1 |
| GATE-2 eight-driver probes (12, 15) | W6-ACC |
| GATE-3 cross-harness + commit service + merge gate + detached-client/grant/cross-model proofs (7, 8.4, 11, 15) | W6-ACC |
| Gate runner + phase-discriminated report + independent cross-model verification (15, 15.4) | W7-GATE |
| Emitter/validator + driver delivery inventory carried forward (16.3) | W7-GATE (report inventory); driver launch paths are deliverables in W3-D1/D2/D3 + W3-B |
| Honest-defer / fail-closed discipline (14) | binds all tasks; enforced at W3-B, W6-ACC, W7-GATE |

## Coverage matrix B — fixtures F1–F49 → implementing task(s)

All rows are authored and run by **W5-GATE1** (GATE-1); the task(s) below own the contract each
row exercises.

| Fixture | Contract / implementing task(s) |
|---|---|
| F1 | meta, zero dispatch — W2-SBX |
| F2 | plain-text vs explicit-schema settlement — W2-STR, W3-D1/D2/D3 |
| F3 | native / tool-receipt / same-session repair provenance — W2-STR, W3-D1/D2/D3 |
| F4 | `agent()` returns null on failure/skip — W2-SBX, W4-SUP |
| F5 | parallel input-order, barrier never rejects — W2-SBX |
| F6 | invalid schema throws before dispatch — W1-CONTRACTS (author-schema), W2-SBX |
| F7 | model/effort precedence per field — W4-SUP (precedence), W3 drivers (wire) |
| F8 | banned nondeterminism, static preflight — W2-SBX |
| F9 | credential-bearing args refusal + safe replay — W2-RDC, W2-SBX |
| F10 | concurrency floor/ceiling, queueing — W4-SUP (scheduler) |
| F11 | validation: required/optional/nullable/coercion — W1-CONTRACTS (author-schema), W2-STR |
| F12 | public revised-script resume — W2-DUR (replay), W4-CLI (resume) |
| F13 | non-literal meta rejected pre-eval — W2-SBX |
| F14 | undeclared phase throws pre-dispatch — W2-SBX |
| F15 | parallel thunk throws synchronously — W2-SBX |
| F16 | pipeline stage args, no barrier — W2-SBX |
| F17 | pipeline stage throws (typed per-item error) — W2-SBX |
| F18 | pipeline ordinary null passes through — W2-SBX |
| F19 | agent-request cap (1,000/1,001) — W4-SUP (scheduler), W2-SBX |
| F20 | pure-item cap (4,096/4,097), no dispatch — W2-SBX |
| F21 | child workflow shared admission/cancel/accounting — W2-SBX (workflow()), W2-BUD, W4-SUP |
| F22 | one nesting level; routes cannot reset depth — W2-SBX, W4-SUP |
| F23 | routing conflict / selector precedence — W4-SUP (precedence) |
| F24 | applied transport model/effort controls, `setting-unsupported` — W3-D1/D2/D3 |
| F25 | budget exhaustion + unlimited mode — W2-BUD |
| F26 | standalone ledger reporting on card — W2-BUD, W2-PRG |
| F27 | telemetry loss: standalone + Workflow-compatible recovery — W2-BUD |
| F28 | per-source deltas, duplicates charge zero — W2-BUD |
| F29 | late-writer fencing + budget exhaustion + cancellation — W2-BUD, W2-DUR, W4-SUP |
| F30 | replay of ordered budget observations — W2-DUR, W2-BUD |
| F31 | `log()` order, reproduced on replay — W2-SBX |
| F32 | declared phase matches, dispatched — W2-SBX |
| F33 | computed-literal meta rejected pre-eval — W2-SBX |
| F34 | getter meta rejected pre-eval — W2-SBX |
| F35 | indirect ambient access rejected over whole module — W2-SBX |
| F36 | parallel rejecting-promise + held sibling — W2-SBX |
| F37 | pipeline stage overlap / independence — W2-SBX |
| F38 | group phase inheritance + override — W2-SBX |
| F39 | per-call budget cap + `timeoutMs` deadline — W2-BUD, W2-SBX, W4-SUP |
| F40 | playbook + narrowed step grant + enforcement minimum — W4-SUP, W2-DUR (checker), W3-D2 (ACP variant) |
| F41 | provider lookup + local commit crash recovery — W2-DUR, W3 drivers (locators) |
| F42 | concurrent-worker isolation (test double) — W3-B, W2-DUR |
| F43 | receiver-derived authority in replay + direct read denial — W2-DUR, W4-SUP |
| F44 | budget branch replay, cached→live boundary — W2-DUR, W2-BUD |
| F45 | human answer/approve decisions — W4-SUP, W4-CLI (watch) |
| F46 | invalid / provider-refused / pending-answer outcomes — W2-STR, W4-SUP |
| F47 | failing checker despite worker pass claim — W2-DUR (writer verification) |
| F48 | unexpected in-checkout file → scope-denied — W2-DUR (writer verification) |
| F49 | false no-effect claim → inspect, verify, promote — W2-DUR (commit service) |

---

## Honest-defer callouts (never faked)

- **OS launcher → GATE-3.** W3-B delivers the launcher as a **deliverable** (a shipping launch
  path for all eight drivers). Where the designated Windows runner's OS confinement is
  unprovisioned, GATE-3 (W6-ACC) is reported `unsupported` with its exact prerequisite and exits 3
  — never faked (spec 1.1/14/15, Decision 5). On a provisioned runner, a missing implementation, a
  failed denial or a mismatched receipt is a **failure**, not `unsupported`.
- **Probes → GATE-2.** W6-ACC must run the probe for **every** driver, but an absent or
  unauthenticated harness yields an honest `unsupported`/`auth-required` record naming the exact
  missing prerequisite (e.g. Antigravity on a consumer login; a host whose Workflow-compatible
  usage feed or host-chat channel a probe cannot demonstrate). A fabricated `observed` or an
  `observed` without its witness/receipts fails the gate.
- **Linux real-worker execution** is out of the exit gate: GATE-1 runs on Linux (offline), real
  Linux dispatch is refused fail-closed until a Linux boundary backend is provisioned (spec 1.3) —
  W3-B refuses it with the exact missing backend named.
- **Browser control is disabled in Phase 1** (W3-B verified worker profile): any browser capability
  reports `unsupported` until per-worker isolation + an in-boundary control endpoint exist.
- **OQ-1/2/3 are provisioning inputs, not blockers.** Gate venue (hosted CI offline-only), the
  pinned cheap probe model per harness, and which harnesses are installed/authenticated on the
  runner are provisioning questions resolved into `scripts/pins.json` / the runner setup; an absent
  **live** probe never excuses a missing **deliverable** (spec 16.4, 14).

---

## Execution notes for the orchestrator

- Run each wave's tasks as parallel sub-agents; start a wave only when every task in the prior
  wave meets its acceptance (verify command green) **and** the independent cross-model review of
  that wave has passed. W1-MANIFEST's single `bun install` is the one non-frozen install of the
  phase; every task after it uses frozen `bun ci`.
- Same-wave tasks keep disjoint path ownership and compose only through earlier-wave contracts
  (section 0.3). The per-wave integration task (`W1-CONTRACTS`, `W2-INT`, `W3-INT`, `W4-INT`) is
  the sole owner of the shared barrels/aggregators/composition root for its wave; feature tasks
  never edit them.
- The heaviest single task is **W5-GATE1** (F1–F49). Its sub-agent may internally parallelise by
  the subject groups 5.A–5.L, but it owns the fixture harness and the one-result-per-id runner as
  one unit so the self-test and GATE-1 inventory stay internally consistent. **W4-SUP** and
  **W6-ACC** are the next heaviest (the composition-heavy supervisor and the authenticated
  Windows-runner suite respectively) and may need the review-and-fix escalation if they do not
  converge in two review rounds.
- Hosted CI (both platforms) runs Tier 0 + the offline Tier 1 suites including `gate:fixtures`
  (GATE-1) with frozen `bun ci`; the authenticated `gate:probes`/`gate:cross-harness`/`gate` run
  **only** on the designated Windows runner with `AFW_WORK_ROOT` external (OQ-1). A missing
  mandatory offline suite fails the aggregate; a missing live harness is `unsupported`, never a
  pass.
- No task fakes a leg to pass its wave gate; a boundary that cannot be established refuses
  fail-closed with its exact prerequisite (spec 14).

### Ordering risks (called out)

1. **Grant schema ↔ grant algebra (wave 1).** `grant.schema.json` (W1-SCHEMAS) and the grant
   canonicalisation/enforcement algebra (W1-CONTRACTS) are produced in parallel and must agree;
   the wave-1 gate must assert their agreement explicitly, or shift the algebra to depend on the
   schema (one extra serialisation) if drift appears.
2. **Redactor injection timing.** Write sites (W2-DUR journal, W2-PRG card, W4-SUP logs) call the
   `Redactor` interface but the concrete redactor is injected only at W4-INT. Each write-site
   task must ship against the interface with an injected test redactor, or its own tests cannot
   prove the seeded-secret-absent property until wave 4; W5-GATE1's F9/13.3 rows are the
   end-to-end check. Keep the interface stable from wave 1.
3. **Supervisor as composition root (wave 4).** W4-SUP is large and must take drivers/boundary/
   redactor/journal/budget as injected interfaces, not imports; if any wave-3/2 contract proves
   insufficient, resist editing a wave-mate's file — extend the wave-1 seam in a follow-up and
   re-run the earlier wave rather than creating an intra-wave-4 dependency.
4. **GATE-3 ↔ pattern library (waves 5→6).** GATE-3's real cross-model validation uses the
   cross-model-validate pattern from W5-PAT; keeping W5-PAT in wave 5 (before W6-ACC) avoids a
   same-wave dependency, but if the pattern's contract changes during W6-ACC, treat it as a
   wave-5 regression (re-run W5-PAT's gate) rather than editing the shipped pattern from the
   acceptance task.
5. **Provisioning vs deliverable conflation.** The single biggest honesty risk: a sub-agent
   reporting an unprovisioned live probe as a delivered feature. W6-ACC and W7-GATE must keep the
   driver-delivery inventory (16.3) separate from the probe outcomes in the phase-discriminated
   report, and the gate runner must reject a report that blurs them.
