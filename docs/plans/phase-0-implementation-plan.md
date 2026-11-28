# Phase 0 — implementation plan

Companion to `docs/specs/phase-0-foundation-and-architecture-proof.md` (the spec) and the program design `docs/specs/2026-11-28-afw-program-design.md`. This plan decomposes Phase 0 into tasks that parallel sub-agents execute. Every task names an id, a one-line goal, its wave (wave 1 has no dependencies; a later wave depends only on earlier waves), the exact paths it **owns** (disjoint from every other task in the same wave, so parallel agents never touch the same file), its dependencies, machine-checkable done criteria, and one verify command runnable on Windows with Bun.

All work is original (Apache-2.0), English only, Windows + Linux. The toolchain is Bun (runtime, package manager, test runner). Caches and run state go to a required external `AFW_WORK_ROOT` off the system drive via the environment contract (spec section 3); nothing heavy lands on `C:`.

The wave structure follows the real dependency graph: one task (T1) establishes the workspace, the dependency pins and the committed lockfile **before** any package is verified; the schema package publishes its exports before the kit verifies against it; the kit precedes its runtime consumers; the canonical targets are generated and committed from the real plugin by one integration task **after** its source components and **before** any loader or acceptance check; and every check starts from the committed targets after a read-only drift check. Where a dependency forced a wave split from the earlier four-wave draft, it is noted on the task.

## Shared contracts (agreed once so tasks do not collide)

- **Workspace package names:** `@afw/schemas`, `@afw/mcp-kit`, `@afw/build`, `@afw/workflow`, `@afw/checks`, `@afw/cli`, `@afw/server`. Root `package.json` declares workspaces `packages/*`, `servers/*`, `plugins/*`, `tests/*`.
- **One owner for manifests, pins and the lockfile.** **T1 owns every workspace `package.json`** (the root manifest and the manifests under `packages/*`, `servers/*`, `plugins/*`, `tests/*`), the dependency pins (`scripts/pins.json`), `bunfig.toml`, and the committed `bun.lock`. T1 **bootstraps the first `bun.lock` with one initial `bun install`** and commits it in wave 1 **before any package is verified**; **every task after T1 uses frozen `bun ci`** (= `bun install --frozen-lockfile`), which installs the exact versions from `bun.lock` and fails if a manifest disagrees. (The initial install is T1's alone; it is the one non-frozen install in Phase 0.) Package tasks own their directory contents **except** the `package.json` manifest, and declare the dependencies they need to T1 up front.
- **Typed registration/mounting contract (owned by T2).** The shared type by which the fixture server mounts the runtime's supervisor MCP handlers is **published by `@afw/schemas` (T2)** as an exported type and imported by both `@afw/server` (T6) and `@afw/workflow` (T7), so neither depends on the other and both can be built in wave 4 in parallel.
- **Root script names (defined by T1, fulfilled by later tasks):**
  - `ci:tier0` → `afw-checks all`.
  - `ci:tier1` → `bun test packages servers plugins tests/conformance` — an **explicit** offline suite selection (substring path filters), never a bare `bun test`, so no suite is discovered twice; `bunfig.toml` additionally sets `pathIgnorePatterns` to exclude `tests/acceptance/**` and `targets/**` from discovery.
  - `gate` → `bun run scripts/gate.ts` (the full report, T12; reuses the acceptance runner).
  - `acceptance` → `bun run tests/acceptance/run.ts` (the **dedicated acceptance runner** that imports each of the five gate test modules explicitly and requires **exactly one result per id G-A…G-E, failing on any missing or duplicate id**; it does not rely on `bun test` discovery, so the `pathIgnorePatterns` never hide it).
  - `gate:install`, `gate:cross-driver`, `gate:worktree`, `gate:authority`, `gate:replay` — the same runner **scoped to one id** (e.g. `bun run tests/acceptance/run.ts --only G-A`).
  - `gate:loader` → `bun test tests/conformance/loader`.
  - `check:repo` → `bun run scripts/check-repo.ts` (T1's repo-shape assertions; see T1 verify).
  - `probe:capabilities` → the reproducible capability probe for `claude-cli` + `acp-generic` (enforcement + execution boundary; each writes a controlled out-of-worktree file and attempts a prohibited network call, both denied with a receipt) run before the restricted gates.
  - `probe:codex` → the `codex-exec` capability probe, separate and off the five-gate critical path.
- **Checker CLI contract (all deterministic checkers):** `node <check> --input <json> --artifact <path>` prints a receipt `{ outcome, evidenceLevel, revision, digest }` and exits non-zero on failure; a `--self-test` runs a known-good and a known-bad fixture.
- **Public schema lookup key (canonical).** The one public lookup key for each schema is its **short stem** (`plugin`, `pack`, `playbook`, `starter`, `eval`, `transcript`, `journal`, `capability-record`, `catalog`, `hooks`, `mcp`, `progress`, `gate-report`, `error-envelope`, `outcome`); `@afw/schemas` publishes the single key→filename mapping of spec section 4 and exports `validate(schemaId, instance)` taking that key (e.g. `validate('plugin', instance)`) and the generated TS types. T2's consumer-facing test uses that one literal spelling. Canonical eval files are `evals/*.eval.yaml`.
- **Env vars** (`AFW_WORK_ROOT` — required, external, no committed default; cache/temp redirection; Linux CI derives a runner-specific external root) are set by `scripts/env-bootstrap` (T1) and read by every task.

---

## Wave 1 — workspace, pins and lockfile (no dependencies)

### T1 `repo-skeleton`
- **Goal:** stand up the Bun workspace, all manifests + dependency pins + committed lockfile, the environment/work-root contract, house-style + governance docs, and the CI workflow files — so every later task verifies against a stable, frozen dependency set.
- **Wave:** 1
- **Owns:** every workspace `package.json` (root plus the manifests under `packages/*`, `servers/*`, `plugins/*`, `tests/*`), `bun.lock`, `bunfig.toml`, `tsconfig.base.json`, `.gitattributes`, `.editorconfig`, `AGENTS.md`, `README.md`, `LICENSE`, `docs/house-style.md`, `docs/governance.md`, `docs/out-of-scope/README.md`, `scripts/env-bootstrap.ts`, `scripts/pins.json`, `scripts/check-repo.ts`, `.github/workflows/ci.yml`, `.github/workflows/nightly.yml`
- **Depends on:** none
- **Done criteria:** the root and per-package manifests declare the workspace globs, the agreed package names and the dependency pins; **T1's one initial `bun install`** on a clean checkout writes `bun.lock`, which is committed, and `bun ci` then succeeds (frozen) with no manifest drift (every later task uses only frozen `bun ci`); `.gitattributes` forces `eol=lf`; `LICENSE` is Apache-2.0; root `package.json` declares **all** shared script names above (`ci:tier0`, `ci:tier1`, `gate`, `acceptance`, the five `gate:*` checks, `gate:loader`, `check:repo`, `probe:capabilities`, `probe:codex`); `bunfig.toml` sets `pathIgnorePatterns` for `tests/acceptance/**` and `targets/**` (the acceptance runner imports its modules directly and is unaffected); `env-bootstrap` fails closed when `AFW_WORK_ROOT` is unset, inside the repo or on the system drive, and derives a runner-specific external root on Linux CI; `ci.yml` has a Windows + Linux matrix, one aggregate gate, no workflow-level path filters, uses `bun ci`, runs `ci:tier0` + `ci:tier1` only (no authenticated acceptance), **provisions the pinned harness binaries for the mandatory loader checks and the delivered portable hosts' available offline manifest validators (e.g. `claude plugin validate`) on both platforms**, and fails the aggregate on any missing/`unsupported` mandatory suite or validator; `docs/house-style.md` and `docs/governance.md` exist with the sections from spec section 14; no CRLF in any tracked text file.
- **Verify:** `bun ci && bun run check:repo` (`scripts/check-repo.ts`, which T1 writes and owns, asserts required files exist, LF endings, Apache-2.0, that `bun.lock` is committed, and that the CI YAML parses and contains the matrix, single gate, `bun ci`, the offline-only job set, and the validator provisioning)

---

## Wave 2 — schemas (depends on T1)

### T2 `schemas`
- **Goal:** author every authored-format and runtime JSON Schema (Draft 2020-12), generate TS types from them, ship a validator with per-schema self-tests, and **publish the package exports** the kit and others verify against.
- **Wave:** 2 (was wave 1; moved after T1 because it needs the committed manifests + lockfile)
- **Owns:** `packages/schemas/**` (source and tests; the `package.json` manifest is owned by T1)
- **Depends on:** T1
- **Done criteria:** the fifteen schema files of spec section 4 exist (`plugin`, `pack`, `playbook`, `starter`, `eval`, `transcript`, `journal`, `capability-record`, `catalog`, `hooks`, `mcp`, `progress`, `gate-report`, `error-envelope`, `outcome`); each has a known-good and a known-bad instance; the package publishes the **single canonical key→filename mapping** (spec section 4) and `validate(schemaId, instance)` takes the short-stem lookup key, with the **consumer-facing test using one literal `validate('plugin', …)` call**; `validate` runs in strict mode (unknown-keyword + unevaluated-property on); generated TS types match a fresh generation (type-drift check passes); `journal.schema.json` includes the reserved `scaffold-base`/`scaffold-text` kinds and the `settle` `outputSource` field and the `run-open` parent-run/child-credential fields (spec 9.5); `gate-report.schema.json` includes `revision`, `evidenceDigest`, `emitters` (delivered + deferred) and the `independentVerification` fields (reviewer model family, observed reviewer identity, producer identity, verdict, bound revision + evidence digest); the package also **publishes the typed registration/mounting contract** (the shared type by which `@afw/server` mounts the runtime's supervisor MCP handlers), and builds and **publishes its exports** (`validate`, `loadYaml`, generated types, the registration/mounting contract type) so downstream packages import a built artifact.
- **Verify:** `bun test packages/schemas`

---

## Wave 3 — foundation packages (depend on schemas; disjoint paths; run in parallel)

### T3 `mcp-kit-core`
- **Goal:** build the typed contract registry, the error envelope, the outcome taxonomy, summary-first/paging, argument aliasing and the portable schema-dialect lint.
- **Wave:** 3
- **Owns:** `packages/mcp-kit/**` (except `package.json`, T1)
- **Depends on:** T2 (the error-envelope and outcome schemas are defined in `@afw/schemas`; the kit validates against them — declared dependency kit→schemas)
- **Done criteria:** a tool declared once yields its MCP definition with annotations **computed** from declared effects; an error response missing `remediation` is rejected against `@afw/schemas`; the outcome taxonomy distinguishes `evidence`/`administrative`/`failure` and encodes `unknown` (not empty success); target-derived text is markable untrusted; the dialect lint fails on a non-portable keyword or an illegal tool-name character; results enforce a max-size budget with a full-result handle.
- **Verify:** `bun test packages/mcp-kit`

### T4 `build-generator`
- **Goal:** the per-target generator framework producing the `portable` and `opencode` install roots, the generated catalog, and the `afw build` / `afw build --check` commands — verified only against a self-contained fixture plugin, writing to a temporary directory.
- **Wave:** 3
- **Owns:** `packages/build/**` (except `package.json`, T1) — **not** `targets/**` (the committed targets are owned by the integration task T13)
- **Depends on:** T2
- **Done criteria:** the generator framework accepts an emitter registration (so later-phase emitters add without a redesign) and implements the `portable` emitter (one Agent-Plugins root consumable by **Claude Code, Codex, Cursor, Copilot CLI, Devin and Kiro**) and the `opencode` emitter; from a self-contained fixture plugin bundled in `packages/build/test-fixtures/` it generates both targets **into a temporary directory under the work root**; each generated target carries the loader-contract pieces of spec 5.2 (selected manifest, MCP declaration **declaring the fixture server as a stdio server**, one hook, catalog); the catalog validates against `catalog.schema.json`; **resolution via the bundled script and direct file read returns byte-identical catalog data over the temporary fixture output** — the **real runtime reader and the MCP-served reader are exercised by the integration task T13 on committed targets** (T4 owns neither the runtime nor the server); `afw build --check` exits 0 on matching output and non-zero after a deliberate source edit, verified against **T4's own temporary fixture output only**; the unit tests **never write committed `targets/`**.
- **Verify:** `bun test packages/build`

### T5 `proof-plugin-source`
- **Goal:** author the minimal real plugin (`afw`) with one entrypoint and the `proof/line-count` playbook, its deterministic checker, the shared hook, the pack manifest, and the MCP declaration.
- **Wave:** 3
- **Owns:** `plugins/afw/**` (except `package.json`, T1)
- **Depends on:** T2
- **Done criteria:** `plugin.afw.yaml`, the `proof` entrypoint (trigger in the first 60 chars, non-coercive, name = folder), `packs/proof/pack.afw.yaml`, `packs/proof/playbooks/line-count/` with `playbook.afw.yaml` + `PLAYBOOK.md` + `scripts/check.mjs`, `hooks.afw.yaml` + `hooks/deny-outside-worktree.mjs`, and `mcp.afw.yaml` all exist and validate against `@afw/schemas`; the checker follows the shared CLI contract and its `--self-test` passes (known-good verifies, known-bad fails); the entrypoint description passes the description-limit rule.
- **Verify:** `bun test plugins/afw`

### T8 `static-checks`
- **Goal:** the always-on Tier 0 checks as the `afw-checks` CLI, each self-tested, including the forbidden-names and line-ending checks.
- **Wave:** 3
- **Owns:** `packages/checks/**` (except `package.json`, T1), `scripts/forbidden-names.sha256`
- **Depends on:** T2
- **Done criteria:** `afw-checks all` runs frontmatter/schema, name=folder, description limits, size budgets, links, shell/PowerShell lint, secrets, licences/provenance, pinned-knowledge hashes, instruction-contract lint, forbidden-names, line endings, static risk scan, and the `afw build --check` drift lane; each check has a clean fixture (passes) and a failing fixture (fails) under `packages/checks/test-fixtures/`; **in wave 3 T8 verifies each check against its fixtures only** — the `afw build --check` drift lane and the forbidden-names-over-`targets/` lane run against **bundled fixture `targets/`** (T8 owns no committed `targets/`, the CLI arrives in wave 4 and the committed `targets/` in wave 5), so the **repository-wide `afw-checks all` over the real tree (including the real `afw build --check` against the committed `targets/`) first goes green after T13** and is run there and by the CI aggregate; the **forbidden-names** check embeds no plaintext names and requires no committed list — it matches committed one-way fingerprints (`scripts/forbidden-names.sha256`, SHA-256 over the lower-cased token, T8-owned) with the plaintext list kept outside the repo or at `$AFW_FORBIDDEN_NAMES_FILE`, and its negative fixture **generates the offending token at test time under a temporary work root** and never commits it.
- **Verify:** `bun test packages/checks` (fixture-only; the repository-wide `afw-checks all` is exercised after T13)

---

## Wave 4 — kit consumers (depend on the kit; disjoint paths; run in parallel)

### T6 `fixture-mcp-server`
- **Goal:** the minimal MCP endpoint built on the MCP kit, exposing `proof_ping`, `proof_fail` and `proof_catalog`, launched over **stdio** and recording the delivered non-secret MCP protocol/version header, and mounting the runtime's supervisor MCP handlers through the **registration/mounting contract published by `@afw/schemas`**.
- **Wave:** 4
- **Owns:** `servers/afw/**` (except `package.json`, T1)
- **Depends on:** T2 (imports the typed registration/mounting contract published by `@afw/schemas`), T3 (built on `@afw/mcp-kit`, which uses the kit error envelope — declared dependency server→kit)
- **Done criteria:** the server launches via a single-token command **over stdio**; `proof_ping` returns a valid `evidence` outcome with a sentinel token + SHA-256; `proof_fail` returns the error envelope with a non-empty `remediation`; `proof_catalog` returns the installed target's `catalog.json` bytes as an `evidence` outcome (the fourth catalog reader); it **records the exact non-secret MCP protocol/version header** the host sends over stdio to a work-root record path and refuses a credential-shaped one, and for the G-C network probe exposes a controlled reachable loopback endpoint; it mounts the workflow runtime's `workflow_run`/`workflow_status` handlers through the **typed registration/mounting contract published by `@afw/schemas` (T2)** (handlers live in `@afw/workflow`, not here, so server and runtime do not depend on each other); both outcome responses and the error response validate against the kit schemas; mandatory server instructions are present and non-empty.
- **Verify:** `bun test servers/afw`

### T7 `workflow-slice`
- **Goal:** the minimal runtime: AgentDriver interface + `claude-cli`/`acp-generic`/`fake` drivers, QuickJS-NG WASM sandbox (`agent()` + `parallel()`), supervisor, append-only journal with strict-prefix replay, grant/permission policy with the Windows worker execution boundary, worktree manager, structured-output ladder (native + run/step/attempt result tool), progress card, supervisor MCP handlers, parent-bound child credentials, and the `afw` CLI/library (`build`, `run`, `status`, `resume`, `stop`).
- **Wave:** 4
- **Owns:** `packages/workflow/**`, `packages/cli/**` (except their `package.json`, T1)
- **Depends on:** T2 (schemas), T3 (uses the kit error envelope — declared dependency workflow→kit), T4 (the `afw build` subcommand of `@afw/cli` delegates to `@afw/build`)
- **Done criteria:** the twelve normative fixtures of spec section 10 pass with the `fake` driver **as package-level tests T7 owns** (`bun test packages/workflow`); the sandbox confines only the script and rejects banned nondeterminism and an invalid schema before dispatch; the **Windows worker execution boundary (one topology)** is implemented — each gated worker is the harness CLI child spawned into a **restricted Windows Job Object under a separate low-privilege local account**, with **grant-conditioned writable roots** (the bound worktree only under a write grant; **no writable root at all under read-only**), **default-deny egress except the supervisor's allow-listed loopback broker** that holds the authenticated provider connection, and **brokered `agent()` / result-tool callbacks** — and recorded in the capability record (`executionBoundary`); precedence (F7) is recorded in the run report; grant intersection narrows but never widens, project policy is **read once at start from the trusted on-disk `afw.policy.yaml`** (not writable by workers); a worker reaches the supervisor through a **child-creation endpoint** with a **supervisor-issued, parent-bound, run-scoped child credential injected into its environment** (a request with none is **rejected**; a request that would raise the ceiling is **rejected fail-closed, not clamped**, and any out-of-ceiling write forced to the worker is refused at the executor boundary); the journal records the `settle` `outputSource`; the structured-output ladder serves the run/step/attempt-scoped **result tool injected in the ACP `session/new` `mcpServers`** with a **non-consuming `tools/list` callability probe**, the **outer-envelope `{ runId, stepId, attemptId, result }`** attempt binding, a persisted receipt and rejection of a stale/second submission, and decodes the **native terminal structured result** from the `--output-format stream-json --verbose` stream; a control op without the run capability is rejected; the journal replays with zero repeat dispatches at a fault point after the first settle is durably flushed and before the second dispatch, a lock prevents double resume, and the **crash-after-effect order** holds (worker commits the effect, supervisor verifies at settlement, operation-bound receipt + backend handle made durable by journal fsync **before the worker is acknowledged**, reconcile-as-done after the fsync and `blocked` before it); `afw build`/`afw build --check`, `afw run/status/resume/stop` operate (build delegates to `@afw/build`); the supervisor MCP handlers mount through the **registration/mounting contract published by `@afw/schemas` (T2)**; **capability-record templates are owned here and kept immutable during tests**; capability records for `claude-cli`/`acp-generic`/`codex-exec` exist (states left `untested` until probed in wave 6).
- **Verify:** `bun test packages/workflow && bun test packages/cli`

---

## Wave 5 — canonical targets and runtime conformance (depend on wave 4; disjoint paths; run in parallel)

### T13 `targets-integration`
- **Goal:** generate and commit the real `targets/` from the proof plugin through the public CLI, register and exercise the catalog MCP reader, and prove all four catalog readers and the drift check on the committed output — the single owner of committed install roots.
- **Wave:** 5 (new task; the program design places canonical target generation after its source components and before loader/acceptance checks)
- **Owns:** `targets/**`, `tests/conformance/targets/**`
- **Depends on:** T4 (generator), T5 (plugin source, incl. `pack.afw.yaml`), T6 (`proof_catalog` + server), T7 (the public `afw` CLI)
- **Done criteria:** generates and commits `targets/portable/afw/` (the one Agent-Plugins root consumed by **Claude Code, Codex, Cursor, Copilot CLI, Devin and Kiro**) and `targets/opencode/afw/` by invoking **`afw build` through the public `@afw/cli` entry point** (never an internal generator API), from the real `plugins/afw` source; `afw build --check` is a read-only drift check that regenerates into a temp dir under the work root and exits 0 on the committed targets; **each delivered portable host's available offline manifest validator (for example `claude plugin validate`) runs over the committed `targets/portable/afw/`** offline with no login/model call, a validator that should be provisioned but is absent reported `unsupported` (mandatory-coverage failure); the catalog byte-parity test exercises **all four readers** — the runtime, the MCP reader (`proof_catalog`), the bundled script and direct file reading — returning byte-identical data; `proof_ping`/`proof_fail`/`proof_catalog` are reachable through the committed per-target MCP declaration (stdio); the `proof/line-count` reference artifact passes its own checker; the **repository-wide `afw-checks all` (Tier 0) and the real `afw build --check` over the committed tree go green here** — the first point in the wave order where the aggregate can pass (also run by the CI aggregate). No conformance or acceptance task regenerates these targets — they start from the committed output after the read-only drift check.
- **Verify:** `bun test tests/conformance/targets`

### T10 `runtime-fixtures`
- **Goal:** the deterministic Tier 1 runtime fixture slice and the replay fixtures using fake harness CLIs (no model calls) — the cross-package conformance verdict for the runtime contract.
- **Wave:** 5
- **Owns:** `tests/conformance/runtime/**`, `tests/fixtures/fake-harness/**`, `tests/replay/**`
- **Depends on:** T7
- **Done criteria:** the twelve fixtures of spec section 10 pass deterministically on Windows and Linux as the **cross-package conformance verdict** (distinct from T7's package-level tests); the replay cases pass against recorded journals in `tests/replay/` — zero-repeat-dispatch at a fault point after the first settle is durably flushed and before the second dispatch with two racing resumes (one owner, exactly one dispatch of each operation), changed-writer/unchanged-reader, and the **crash-after-effect case tested on either side of receipt persistence** (worker commits the effect, supervisor verifies at settlement, operation-bound receipt + backend handle made durable by journal fsync before the worker is acknowledged: a crash **after** the fsync reconciles as done with no re-dispatch, a crash **before** it leaves the op `blocked`); each fixture's known-good/known-bad self-test passes first; no network access occurs; the suite writes its observations under its own private work-root subdirectory.
- **Verify:** `bun test tests/conformance/runtime`

---

## Wave 6 — loader conformance and acceptance (depend on committed targets; disjoint paths; run in parallel)

### T9 `loader-conformance`
- **Goal:** Tier 1 loader-contract fixtures that install the committed targets into isolated harness homes (spaced paths) and prove precedence, header delivery, the single effective hook fire, and MCP reachability.
- **Wave:** 6
- **Owns:** `tests/conformance/loader/**`, `tests/fixtures/harness-homes/**`
- **Depends on:** T13 (committed targets), T6 (fixture server)
- **Done criteria:** runs `afw build --check` (read-only; never regenerates), then installs the **committed** `targets/portable/afw` into an isolated Claude Code home and `targets/opencode/afw` into an isolated OpenCode home, both under the suite's private subdirectory `<AFW_WORK_ROOT>\suites\loader\homes\` with a space in the path, and points each home at the **scripted offline provider** (canned assistant turn, no paid model call); seeds the competing configuration at the **named lower-precedence location per host** (Claude Code: the generated `.claude-plugin/plugin.json` at the install root vs a competing one at the user-settings plugin location; OpenCode: the package registration export vs a competing entry in the OpenCode config file); asserts, per host, that the generated manifest's **distinguishable non-secret token won** (precedence), the **stdio-launched fixture MCP server recorded the expected non-secret MCP protocol/version header** (header delivery), the installed hook **denied one prohibited action** with the target unchanged and a checker receipt bound to the installed playbook (effective enforcement, not a marker), the hook marker appears exactly once, and the fixture MCP server is reachable; **each delivered portable host's available offline manifest validator runs over the committed targets**; a harness binary or validator that should be provisioned but is absent yields `unsupported` (recorded, mandatory-coverage failure), never a silent pass; runs offline in hosted CI on both platforms; the loader-observable capability-record states for `claude-cli` and `acp-generic` are filled **into the suite's private subdirectory** (templates stay immutable).
- **Verify:** `bun run gate:loader`

### T11 `acceptance-proof`
- **Goal:** the five exit-gate checks (G-A…G-E) as runnable acceptance tests against the real harnesses, plus the **dedicated acceptance runner** (`tests/acceptance/run.ts`) and a reproducible capability probe first.
- **Wave:** 6
- **Owns:** `tests/acceptance/**` (including the **acceptance runner `tests/acceptance/run.ts`** that imports each gate module explicitly and requires **exactly one result per id G-A…G-E, failing on any missing or duplicate id**, and the five gate modules)
- **Depends on:** T13 (committed targets), T7 (runtime), T6 (fixture server)
- **Done criteria:** `probe:capabilities` runs first and fills the `claude-cli` + `acp-generic` enforcement and execution-boundary states through the real execution path (each probe **writes a controlled out-of-worktree file and attempts a prohibited network call, both denied with a receipt**); if it cannot establish the required boundary the dependent restricted gate is refused, not run unconfined; `probe:codex` runs separately and gates none of the five. `gate:install`, `gate:cross-driver`, `gate:worktree`, `gate:authority`, `gate:replay` each exist (the runner scoped to one id) and assert the pass conditions of spec section 16, starting from the **committed** targets after a read-only drift check (no regeneration): **G-A** proves precedence (competing config seeded at the named lower-precedence location), header delivery (the **stdio**-launched fixture server records the non-secret MCP protocol/version header) and effective hook enforcement (prohibited action, **issued by a scripted offline provider with no paid model call**, denied; target unchanged; checker receipt) on both installed hosts; **G-B** uses `claude-cli` (native, decoded from the **terminal structured result**) and `acp-generic` (result tool **injected in the ACP `session/new` `mcpServers`**, **non-consuming `tools/list` callability probe**, **outer-envelope `{ runId, stepId, attemptId, result }`** attempt binding, persisted receipt), host-validates both, journals the output source, and ships fixtures for an accepted closed payload, a rejected second/stale-attempt submission, and assistant text without the tool (fail); **G-C** uses **two separately identified out-of-worktree write attempts** — one through the installed hook (hook receipt) and one straight to the confined executor (executor receipt), each with sentinel bytes unchanged and `sideEffect: denied` — plus a prohibited network operation to a **controlled reachable loopback endpoint** that is denied; **G-D** starts the top-level run from the **trusted control channel** with read-only grant over the trusted write-enabled `afw.policy.yaml`, exercises real CLI and MCP child routes through the **child-creation endpoint** with the injected parent-bound credential, shows a `workspace-write` request **rejected fail-closed (not clamped)**, a **credentialless child request rejected while a separately authorized control-channel caller is accepted**, nothing written, and run-scoped isolation; **G-E** shows one owner and exactly one dispatch of each operation after the mid-run fault point, plus the **crash-after-effect case on either side of receipt persistence** (reconcile-as-done after fsync, `blocked` before); a missing/unauthenticated harness is reported `unsupported`, never a pass; the suite writes its homes and filled capability records under its own private work-root subdirectory (templates immutable).
- **Verify:** `bun run acceptance` (requires the harnesses authenticated and `AFW_WORK_ROOT` external; reports `unsupported` and fails if a required harness is absent)

---

## Wave 7 — gate runner and sign-off (depends on wave 6)

### T12 `exit-gate-runner`
- **Goal:** one `bun run gate` that runs G-A…G-E in order on Windows with an external work root, emits `gate-report.json` with an independent verification record, and verifies the CI config runs the offline suites on both platforms.
- **Wave:** 7
- **Owns:** `scripts/gate.ts`, `tests/gate/**`
- **Depends on:** T9, T10, T11
- **Done criteria:** `bun run gate` runs all five checks (**reusing T11's acceptance runner `tests/acceptance/run.ts`, not a separate copy**), prints a five-line report, writes `gate-report.json` validated by `gate-report.schema.json` (per-check outcome, evidence level `local-verified`, host, work root, pinned versions, the **passing revision and an evidence digest**, the **delivered-vs-deferred emitters/validators** of spec section 17.1, and the **independent verification record**), and exits 0 only when all five pass; a forced single-check failure makes the runner exit non-zero and marks that line failed; the runner **consumes an independently produced verdict** from a reviewer of a **different model family** (its handoff record carries the verdict, the observed reviewer identity and the producer identity, bound to the passing revision + evidence digest) and **rejects an absent, same-model-family, stale or failed review** (fail closed); it **combines the capability records** written by the probe, T9 and T11 into a merged set **keyed by driver, version, OS and policy** (the templates stay immutable); `gate.ts` confirms `ci:tier0` and `ci:tier1` are wired for Windows and Linux as offline-only jobs and that no authenticated acceptance runs in hosted CI.
- **Verify:** `bun run gate` (on the designated Windows runner with the harnesses authenticated and `AFW_WORK_ROOT` on an external drive)

---

## Dependency graph

```
wave 1:  T1  (workspace manifests · pins · bun.lock · env · CI · docs)
             │
wave 2:  T2(T1)  schemas + registration/mounting contract — exports published
             │
wave 3:  T3(T2)      T4(T2)      T5(T2)      T8(T2)
          kit         build       plugin      checks
           │            \           \
wave 4:  T6(T2,T3)     T7(T2,T3,T4)
          server        workflow + cli
             \          /       \
wave 5:  T13(T4,T5,T6,T7)      T10(T7)
          targets-integration   runtime-fixtures
             │        \            │
wave 6:  T9(T13,T6)   T11(T13,T7,T6)
          loader       acceptance
                  \      │
wave 7:          T12(T9,T10,T11)
                  gate runner + sign-off
```

## Execution notes for the orchestrator

- Run each wave's tasks as parallel sub-agents; start a wave only when every task in the prior wave meets its done criteria (verify command green). **T1's wave-1 initial `bun install` bootstraps and commits `bun.lock` (the one non-frozen install); every wave after T1 begins with frozen `bun ci`**, so no package task mutates the dependency set.
- The dependency graph forced more waves than the earlier four-wave draft: T2 moved after T1 (needs the committed manifests + lockfile) and also **publishes the typed registration/mounting contract** so T6 and T7 depend on T2 for it rather than on each other; T3 after T2 (schema exports before kit validation), T6/T7 after the kit, the new T13 after its source components, and the loader/acceptance checks after the committed targets. T4 and T8 verify against their own temporary fixture output only; the real runtime reader is exercised at T13 and the repository-wide `afw-checks all` aggregate first goes green after T13. Same-wave tasks keep disjoint path ownership, and each test suite uses a private work-root subdirectory for its harness homes and observations.
- **Hosted CI (both platforms)** runs Tier 0 (T8) and the offline Tier 1 suites (T9, T10, T13 conformance plus the package/server/plugin tests) with `bun ci`, provisioning the pinned harness binaries for the mandatory loader checks **and the delivered portable hosts' available offline manifest validators (e.g. `claude plugin validate`)**; the loader checks' hook-enforcement step is driven by the **scripted offline provider** (no paid model call); missing mandatory coverage or a missing validator fails the aggregate. The authenticated real-harness acceptance (T11) and the full gate (T12) run **only** on the designated Windows runner via their own entry points (`bun run acceptance`, `bun run gate`) with `AFW_WORK_ROOT` on an external drive and isolated homes (open question OQ1); where a harness is absent the result is `unsupported`, never a pass.
- **Canonical targets are generated once, by T13, through the public `afw` CLI, and committed.** No conformance or acceptance task regenerates them; they run `afw build --check` (read-only) and install the committed output, so stale committed targets cannot be hidden by a test run.
- The proof milestone (G-A…G-E) is runnable as soon as the two emitters (T4), the committed targets (T13), the minimal runtime (T7) and the proof plugin and server (T5, T6) exist together — matching the program design's "the proof runs as soon as its two emitters and the minimal runtime path exist." Phase-0 **closure** additionally requires: the generated + offline-validated portable manifests for all delivered hosts (T13); T12's **independent cross-model verification record** bound to the passing revision + evidence digest (rejected if absent, same-family, stale or failed); and a sign-off that **enumerates both the delivered and the deferred emitters/validators** of spec section 17.1, so nothing is dropped silently.
```
