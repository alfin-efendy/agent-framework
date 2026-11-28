# Phase 0 — Foundation and architecture proof (detailed spec)

Status: detailed specification for Phase 0 (2026-11-28). Derived from the approved program design `docs/specs/2026-11-28-afw-program-design.md` (hereafter "the program design"): section 13 row 0, the structure in section 12, and the consistency (3.1), packaging (8), runtime (4) and quality (9) sections. Nothing is implemented yet; this spec and the companion plan `docs/plans/phase-0-implementation-plan.md` are the only artifacts of this step.

The repository is `agent-framework`, Apache-2.0, original work only, Windows and Linux both first class.

---

## 1. Goal and the exit gate

Phase 0 is "Foundation and architecture proof". It builds the smallest set of real components that lets the architecture-proof exit gate pass, so that every later phase extends proven machinery instead of unproven ideas. It is not a reduced product: each component shipped here is the real one, only narrow.

The exit gate, run on Windows with a required external work root (`AFW_WORK_ROOT`, never on `C:`), is five checks (program design section 13 row 0). Each proves a real mechanism, not a command outcome; section 16 writes each as a runnable check with its mechanism and failure conditions:

- **G-A install** — one generated plugin (one entrypoint, one playbook with a deterministic checker, a fixture MCP server and a hook) installed into two real harnesses, proving loader precedence (a seeded conflicting configuration loses at a named lower-precedence location), header delivery (the fixture MCP server, launched over stdio from the generated MCP declaration, records the expected non-secret MCP protocol/version header the host sends) and effective hook enforcement (a prohibited action per host, issued by a scripted offline provider with no paid model call, is denied by the installed hook, the target is unchanged, and a checker receipt is bound to the installed playbook revision).
- **G-B cross-driver** — one read-only workflow that crosses a native driver and an ACP driver and returns a host-validated structured result, where the native result is decoded from the native schema flag and the ACP result arrives through a run/step/attempt-scoped result tool whose receipt the journal records.
- **G-C worktree** — two separately identified out-of-worktree write attempts, one denied early by the injected hook (hook receipt) and one sent straight to the confined executor and denied at the OS boundary (executor receipt), each leaving its sentinel bytes untouched with `sideEffect: denied` journalled, plus a prohibited network operation to a controlled reachable loopback endpoint that is denied.
- **G-D authority** — a read-only caller under a write-enabled project that cannot write through a CLI child run or an MCP child run, where each child run presents a supervisor-issued, parent-bound credential and a request with no valid caller evidence is refused.
- **G-E replay** — a run interrupted at a fault point after the first settlement is durably flushed and before the second dispatch, which replays under two racing resumes with one owner and exactly one dispatch of each operation.

Section 16 writes each as a runnable check.

### 1.1 Decided harness and driver layout for the proof

The machine has Claude Code (`claude`), Codex (`codex`) and OpenCode (`opencode`) installed. Decisions for Phase 0 (recorded in section 17):

- **Generator framework in Phase 0, with the `portable` and `opencode` emitters implemented and validated:** Phase 0 delivers the per-target generator framework that the program design assigns to Phase 0 (section 13 row 0: "generator for every target") plus two emitters. The `portable` emitter produces **one Agent-Plugins-format install root consumed by Claude Code, Codex, Cursor, Copilot CLI, Devin and Kiro**; the `opencode` emitter produces the OpenCode install root. Phase 0 **generates and validates** the portable manifests for those hosts now: it commits the generated `targets/` and runs **each covered host's available offline manifest validator** (for example `claude plugin validate`, whose CI exit codes gate the aggregate) over the committed output, with no login and no model call. The **native-only emitters — Hermes, Antigravity, Pi, Gemini and Kimi — are not cut**: each is delivered in the phase that first provisions its harness (tracking table, section 17.1). The table lists delivered-vs-deferred so closure drops nothing silently, and the independent sign-off (section 16, carried in `gate-report.json`) **enumerates both** the delivered and the deferred emitters and validators. This is a dependency-ordering refinement of the approved design (section 13 row 0: "The proof runs as soon as its two emitters and the minimal runtime path exist; the remaining emitters follow"), not a scope reduction, and the generator framework accepts a new emitter without a redesign.
- **G-A installs into Claude Code (via the `portable` target) and OpenCode (via the `opencode` target)**, each in an isolated harness home under the work root.
- **G-B native driver = Claude Code** (`claude -p --output-format stream-json --verbose`, native `--json-schema`). **G-B ACP driver = OpenCode** (`opencode acp`, structured output by run-scoped result tool then repair). OpenCode speaks ACP v1 natively, so no ACP adapter is installed.
- **Codex** is wired as a second native-driver capability-record fixture (`codex exec --json`, native `--output-schema`) but is off the Phase 0 gate critical path, to keep the proof cheap and to defer Codex's native-hook trust/enablement step to Phase 1.

Rationale: Claude Code `portable` is the reference loader; OpenCode is already required for the ACP driver, so one isolated OpenCode home serves both G-A and G-B, and its in-process hook fires deterministically through the plugin API without an interactive trust gate. The proof therefore exercises both rungs of the structured-output ladder (native flag on Claude Code; result-tool then repair on OpenCode).

### 1.2 Non-goals of Phase 0 (deferred, with their phase)

- The full `agent()` API, `pipeline()`, child workflows, budget ledger, all eight drivers, the run supervisor's full control surface, `afw watch`, progress auto-posting, and the complete normative fixture table — **Phase 1**.
- `eval.yaml` compiler, transcript normalizers for every harness, graders at scale, certification, optimizer, security scanning lanes — **Phase 2**.
- The nine entrypoints with routing, the tool families beyond the fixture server, LSP, the `setup` scaffold generator and design-style generator — **Phase 3**.
- The twelve packs' content — **Phase 4**.

Phase 0 ships only what the five gate checks require, plus the shared schema, generator, MCP-kit and static-check foundations every later phase imports.

---

## 2. Deliverables and repository layout

Phase 0 creates the repository skeleton below (a subset of program design section 12; directories not listed are created empty-or-later). Each path is owned by exactly one plan task per wave.

```
agent-framework/
├─ AGENTS.md · README.md · LICENSE · .gitattributes · .editorconfig
├─ package.json · bunfig.toml · tsconfig.base.json
├─ docs/
│  ├─ specs/      (this spec + the program design)
│  ├─ plans/      (the Phase 0 implementation plan)
│  ├─ house-style.md
│  ├─ governance.md
│  └─ out-of-scope/README.md
├─ plugins/afw/           SOURCE of the proof plugin (one entrypoint, one pack, one playbook)
├─ servers/afw/           fixture MCP endpoint built on the MCP kit
├─ packages/
│  ├─ schemas/            JSON Schemas for authored + runtime formats, generated TS types, validator
│  ├─ mcp-kit/            contract registry, error envelope, outcome taxonomy, dialect lint
│  ├─ build/              per-target generator, loader contracts, drift check (afw build)
│  ├─ workflow/           minimal runtime slice (drivers, engine, supervisor, journal, permissions, worktrees)
│  ├─ checks/             always-on static checks (Tier 0)
│  └─ cli/                minimal afw CLI for the proof (build · run · status · resume · stop)
├─ tests/
│  ├─ conformance/        loader-contract fixtures + runtime fixture slice
│  ├─ fixtures/           fake harness CLIs, fixture MCP server config, isolated harness homes
│  ├─ replay/             recorded journals for strict-prefix replay
│  └─ acceptance/         the five exit-gate checks
├─ scripts/               env/work-root bootstrap, gate runner, version pins
└─ .github/workflows/     ci.yml (change classifier + one aggregate gate), nightly.yml
```

Workspace package names: `@afw/schemas`, `@afw/mcp-kit`, `@afw/build`, `@afw/workflow`, `@afw/checks`, `@afw/cli`, `@afw/server`. **No symlinks in tracked content or in any shipped `targets/` install root** (program design section 8/11). The rule is scoped this way deliberately: Bun's default isolated-install layout symlinks each workspace's `node_modules` into the shared `node_modules/.bun` store, and that generated, untracked install tree is exempt; the static check (section 11) runs only over tracked files and the generated `targets/` roots.

---

## 3. Toolchain, work root and environment contract

- **Bun workspace** is the runtime, package manager and test runner for all TypeScript (program design D12). `pnpm` and `uv` are **not** needed in Phase 0. The QuickJS-NG sandbox ships as a pinned WebAssembly dependency, not a committed binary.
- **Work root outside the repository and off the system drive.** All heavy or generated-at-runtime state resolves to an external work root before any worker or installer starts (program design section 11). `scripts/env-bootstrap` sets the variables below, commits none of them, and hard-codes no absolute path:
  - `AFW_WORK_ROOT` — **required, with no committed default** — a caller-supplied absolute path to an existing, writable directory outside the repository and off the system drive; it holds `runs/`, `worktrees/`, `homes/` (isolated harness homes), `tmp/`, `logs/`. `env-bootstrap` fails closed if it is unset, resolves inside the repository, or resolves onto the system drive. The Windows proof requires `AFW_WORK_ROOT` to point at an external drive. On Linux CI `env-bootstrap` derives a runner-specific external root under the runner's own scratch area (for example from `RUNNER_TEMP`) and exports it as `AFW_WORK_ROOT`, so no machine-specific path appears anywhere in the tree.
  - `BUN_INSTALL_CACHE_DIR`, `TMPDIR`/`TEMP`/`TMP` → under `AFW_WORK_ROOT`. (`UV_CACHE_DIR`, `PNPM_STORE_DIR` reserved for later phases.)
  - Run state lives in `<AFW_WORK_ROOT>/runs/<run id>/`; worktrees in `<AFW_WORK_ROOT>/worktrees/<run id>/<task>/`. Paths are Windows-safe (program design 4.4).
- **Line endings.** `.gitattributes` forces `* text=auto eol=lf` and marks `*.wasm`, `*.png` binary; `.editorconfig` sets LF, UTF-8. A static check (section 11) fails on CRLF in tracked text.
- **Pins.** Exact harness-CLI versions, model ids and dependency versions live in one file `scripts/pins.json`, read by CI and by the capability-record fixtures; versions are chosen at implementation time past a short post-release cool-down (program design 5.2) and pinned on the first green gate. This spec names no version numbers so it cannot go stale.
- **No credentials in the tree.** Harness logins and API keys are bring-your-own, supplied through each harness's own configuration in its isolated home; `afw` stores only where they come from, never their values (program design section 10).

---

## 4. Authored-format and runtime JSON Schemas (`@afw/schemas`)

All schemas are **JSON Schema Draft 2020-12**. Authored files are YAML; the validator converts YAML to JSON and validates in strict mode (unknown keyword and unevaluated-property checks on). TypeScript types are **generated from the schemas** so the schema is the single source of truth; a drift check fails if the committed generated types differ from a fresh generation. Every schema ships a `--self-test` with at least one known-good and one known-bad instance that must pass before the schema is used anywhere (program design 9 tier 0; the grader-self-test rule of section 15.4).

Files and their load-bearing fields (field = required unless marked optional):

| Schema file | Validates | Key fields |
|-------------|-----------|------------|
| `plugin.afw.schema.json` | `plugins/afw/plugin.afw.yaml` | `id` (`afw`), `version` (semver), `entrypoints[]` (name, path, description with the trigger in the first 60 chars), `packs[]` (id, enabled-by-default flag), `mcp` (ref to `mcp.afw.yaml`), `hooks` (ref to `hooks.afw.yaml`), `license` (`Apache-2.0`) |
| `pack.afw.schema.json` | `packs/<pack>/pack.afw.yaml` | `id`, `title`, `playbooks[]` (logical id `pack/playbook`), `requires[]` (tool families), `roles[]` (optional), `workflows[]` (optional) |
| `playbook.afw.schema.json` | `playbooks/<id>/playbook.afw.yaml` | `id` (`pack/playbook`), `revision` (integer, monotonic), `inputs` (JSON Schema), `output` (JSON Schema = the output contract), `evidenceLevel` (`verified\|failed\|unverified\|needs-input\|skipped\|blocked\|manually-confirmed`), `invocationPolicy` (guarantees required before first effect: `approval`, `crossModelReview`, `isolation`, `spendReservation`, each boolean), `checker` (script path + one fixed CLI contract), `variants` (optional, keyed by harness/os/shell/engine/surface) |
| `starter.afw.schema.json` | `starter.afw.yaml` | `id`, `kind` (project kind), `baselineRevision`, `toolPins[]` (name → resolved version + checksum), `textSlots[]` (declared model-fillable slots with id + constraints), `treeHashAlgo` — **schema only in Phase 0**; the scaffold generator is Phase 3 (see 15.1) |
| `eval.schema.json` | `evals/*.eval.yaml` | `id`, `kind` (`outcome\|activation\|routing\|action-scope\|parallel-strategy\|gold-from-history\|recall\|precision\|anti-gaming\|efficiency`), `arms[]`, `grader` (ref), `pass` (absolute bar), `inputs`, `expected` — **schema only in Phase 0**; the compiler and graders are Phase 2 |
| `transcript.schema.json` | normalized transcripts | `runId`, `callId`, `driver`, `model`, `effort`, `events[]` (typed: `prompt`, `tool-call`, `tool-result`, `assistant`, `usage`, `settlement`), `usage` (output tokens, categories), `provenance` (raw transcript path). Raw transcripts are stored beside the normalized form (program design 9) |
| `journal.schema.json` | `runs/<id>/journal.jsonl` records | see section 9.5 |
| `capability-record.schema.json` | capability records | see section 9.2 |
| `catalog.schema.json` | the generated catalog | `entries[]` keyed by `pack/playbook` + `revision` → host-legal name, playbook/variant/checker/workflow resource paths, required tool families, invocation policy |
| `hooks.afw.schema.json` | `hooks.afw.yaml` | `events[]` (`session-start\|pre-tool\|post-tool\|finish-gate\|subagent-start`), each with a shared-implementation handler id; per-host adapter fields are generated, not authored |
| `mcp.afw.schema.json` | `mcp.afw.yaml` | `servers[]` (id, launch command as a single token, args, env, cwd — credentials never in headers, program design section 8), `tools[]` (optional declared surface) |
| `progress.schema.json` | the status card (section 9.8) | `runId`, `entrypoint`, `tasks[]` (harness, model, effort, elapsed, state, current action), `stagesRemaining`, `budget` (nullable), `worktrees[]`, `blockedCount` |
| `gate-report.schema.json` | `gate-report.json` (section 16) | `revision` (the commit that passed), `evidenceDigest`, `host`, `workRoot`, `pins`, `emitters` (delivered + deferred, section 17.1), `checks[]` (id `G-A`…`G-E`, outcome, evidence level), `independentVerification` (reviewer model family, observed reviewer identity, producer identity, verdict, bound revision + evidence digest) |
| `error-envelope.schema.json`, `outcome.schema.json` | MCP kit envelope + outcome taxonomy | see section 6 (kept here so every surface validates against one definition) |

The complete Phase 0 schema set is the fifteen files above. **Public schema lookup key (canonical).** The one public lookup key for each schema is its **short stem** — `plugin`, `pack`, `playbook`, `starter`, `eval`, `transcript`, `journal`, `capability-record`, `catalog`, `hooks`, `mcp`, `progress`, `gate-report`, `error-envelope`, `outcome` — and the package publishes the single mapping from key to filename: `plugin` → `plugin.afw.schema.json`, `pack` → `pack.afw.schema.json`, `playbook` → `playbook.afw.schema.json`, `starter` → `starter.afw.schema.json`, `hooks` → `hooks.afw.schema.json`, `mcp` → `mcp.afw.schema.json`; the remaining nine map to `<key>.schema.json`. `validate(schemaId, instance)` always takes this key — for example `validate('plugin', instance)` — and that one spelling is used everywhere (CI, the static checks, the Phase 2 compiler and T2's consumer-facing test). The package exports `validate(schemaId, instance) -> { ok, errors }`, `loadYaml(path)`, the generated types, and the **typed registration/mounting contract** — the shared type by which the fixture server (`@afw/server`) mounts the runtime's supervisor MCP handlers, imported by both `@afw/server` and `@afw/workflow` so neither package depends on the other (section 9.4). `bun test packages/schemas` runs every schema's self-test.

**Eval filename convention (canonical).** Eval cases are authored as `<id>.eval.yaml` files under a playbook's `evals/` directory and validated by `eval.schema.json`; discovery, the static check (section 11) and the Phase 2 compiler all use the glob `evals/*.eval.yaml`. The program design's bare `eval.yaml` (section 9, D10) is the format name; the on-disk files always carry the `*.eval.yaml` suffix so a playbook can hold more than one case. Phase 0 ships only the schema, no eval cases.

---

## 5. The per-target generator (`@afw/build`)

Turns the hand-written `plugins/afw/**` source into committed install roots under `targets/` (program design D7, section 8). Source is never installed directly.

### 5.1 Inputs and outputs

- **Inputs:** `plugins/afw/plugin.afw.yaml`, the entrypoint(s), the pack(s) with their playbooks (`playbook.afw.yaml`, `PLAYBOOK.md`, `scripts/check`, `variants/`, `references/`), `hooks.afw.yaml` + `hooks/*.mjs`, `mcp.afw.yaml`. All validated against `@afw/schemas` before generation; invalid source fails the build.
- **Outputs (Phase 0 emitters):**
  - `targets/portable/afw/` — the **one Agent-Plugins-format install root consumed by Claude Code, Codex, Cursor, Copilot CLI, Devin and Kiro**: `.claude-plugin/plugin.json` and the root `plugin.json` / `mcp.json` the Agent-Plugins hosts read, `.mcp.json` declaring the fixture MCP server as a **stdio** server (single-token launch command), one generated hook file referenced explicitly, the entrypoint as a skill whose folder name equals its host-legal name, the playbook wrapper and checker, the catalog. `afw build` runs **each covered host's available offline manifest validator** over the committed root (for example `claude plugin validate`); where a host offers no offline validator, Phase 0 still generates, commits and schema-checks its portable manifest and ties live certification to that host's provisioning phase (section 17.1).
  - `targets/opencode/afw/` — a package exporting the plugin via the host registration API, MCP registered through the registration API as a **stdio** server, the hook as an in-process TypeScript module calling the one shared hook implementation, the catalog.
- **Generated catalog** (`catalog.json`, validated by `catalog.schema.json`) emitted into each target so resolution works identically through the runtime, an MCP tool, a bundled script and direct file reading, with a byte-parity test across those four paths (program design 5.2).
- **`afw build`** writes targets; **`afw build --check`** regenerates into a temp dir under the work root and fails on any drift from the committed `targets/` (program design section 8; the CI gate runs `--check`).

### 5.2 Loader-contract table (Phase 0 rows)

Each row is proven by a fixture that uses **distinguishable values** so the test can establish three facts separately (program design section 8):

1. **Which configuration won (precedence).** The fixture seeds a *competing* configuration alongside the generated one — a second candidate manifest (or a lower-precedence config value) carrying a different sentinel token — so a pass requires observing the generated manifest's token, not merely the presence of one manifest. A test that could pass with either token present does not prove precedence.
2. **That a required header was delivered.** The generated per-target MCP declaration declares the fixture MCP server as a **stdio** server (a single-token launch command); the installed harness **starts that server from the generated declaration** and talks to it over stdio, with the plugin root and a work-root record path supplied through the environment (never in shell text). During MCP initialization the host sends a non-secret transport header (the **protocol/version header**); the server **records it to the work-root record path**, and the fixture asserts the recorded header equals the expected value. The header is always non-secret; no credential is ever placed in a header (program design section 8), and the fixture fails if any credential-shaped value appears.
3. **That the hook fired exactly once from a spaced path and actually enforces.** The install home path contains a space. The hook marker must appear exactly once, and — separately — one prohibited action per host must be **stopped by the installed hook** (see hook enforcement below), never inferred from a config preflight.

**Offline provider fixture (no paid model call).** Each pinned host, in its isolated home, is pointed at a **scripted local provider** — a small localhost server, or a canned response file where the host supports one, configured in that home — that returns a fixed assistant turn which issues the `proof` entrypoint's tool action, including the one prohibited out-of-worktree write that must trip the hook. The host therefore issues the tool action deterministically with **no paid model call**, so the mandatory loader checks (precedence, header delivery, effective hook enforcement, MCP reachability) run **offline in hosted CI** on both platforms.

| Host | Install root | Selected manifest | MCP declaration | Hook | Distinguishable-value proof |
|------|--------------|-------------------|-----------------|------|-----------------------------|
| Claude Code | `targets/portable/afw/` | `.claude-plugin/plugin.json` | `.mcp.json` declaring the fixture server as a **stdio** server (single-token launch) | one generated hook file referenced explicitly; subprocess adapter spawns plain `node`, reads the plugin root from env (never in shell text), BOM-stripped UTF-8 stdin, 1 s self-exit fallback, one JSON object written synchronously, exits 0 | the generated manifest is installed at the higher-precedence install root while a **competing `.claude-plugin/plugin.json` carrying a losing token is seeded at the home's lower-precedence user-settings plugin location**; the fixture asserts the generated manifest's distinguishable non-secret token won, that the stdio-launched fixture server recorded the expected non-secret MCP protocol/version header, that the entrypoint description's unique token appears, and that the hook marker appears exactly once |
| OpenCode | `targets/opencode/afw/` | package exporting the plugin via the registration API | registration API declaring the fixture server as a **stdio** server | in-process TypeScript module invoking the one shared hook implementation | the generated plugin is registered via the package registration export while a **competing plugin entry carrying a losing token is seeded in the OpenCode config file**; the install home path contains a space; the fixture asserts the registered plugin's distinguishable non-secret token won, the stdio-launched fixture server recorded the expected non-secret MCP protocol/version header, the resolved root matches, and the hook marker appears exactly once |

**Hook enforcement (effective, per installed host).** The shared hook implementation is one module (program design section 8 "Hook contract"); each host gets an adapter selecting source, supported events, timeout and denial expression. A hook counts as working only after an **observed effect on the installed artifact**: the fixture triggers one prohibited action in the installed host (a write whose resolved absolute path is outside the active worktree), and requires the host to deny it, the target file to be **unchanged** (seeded content intact, or absent), and a **checker receipt** (`{ outcome, evidenceLevel, revision, digest }`) bound to the installed playbook revision and the known artifact. A hook marker, a config preflight or a successful tool call is never accepted as enforcement evidence on its own. Because a host hook can fail open, the same rule is also enforced at the executor/worktree boundary (section 9.6), so both the hook denial and the executor denial are required.

---

## 6. The MCP kit core (`@afw/mcp-kit`)

One typed contract registry is the single source for MCP tool definitions, the error schema and the docs (program design section 6 "MCP kit rules"). Phase 0 ships the core; the ten tool families are later.

- **Contract registry.** A tool is declared once: `name`, `title`, `inputSchema` (portable dialect), `effects` (read / write / network / spend — annotations are **computed** from `effects`, not hand-set), `summary`, and an outcome kind. The registry emits: the MCP tool list, argument aliasing for common model mistakes, and server instructions (mandatory, non-empty).
- **Error envelope** (`error-envelope.schema.json`): `{ code, message, remediation (required, an action the caller can take), retriable (bool), details? }`. Every failure returned by a kit-built server uses it; a response that fails envelope validation fails the server's own tests.
- **Outcome taxonomy** (`outcome.schema.json`): separate schemas for `evidence` (carries hashes + an evidence level), `administrative` (a handle, a status) and `failure` (the error envelope). "Missing coverage is unknown, not absence" is encoded as an explicit `unknown` value, never an empty success. Target-derived text is marked untrusted.
- **Summary-first + paging.** Results are summary-first under a size budget with a handle to the full result; a declared max size is enforced in tests.
- **Schema-dialect lint.** Input schemas and tool names must stay inside a portable dialect (a fixed subset of Draft 2020-12 keywords + a tool-name charset); `bun run -F @afw/mcp-kit lint` fails on anything outside it and is part of the CI gate.
- `bun test packages/mcp-kit` covers: a tool definition round-trips; annotations match declared effects; an envelope with a missing `remediation` is rejected; the dialect lint catches a non-portable keyword.

---

## 7. The fixture MCP server (`@afw/server`)

A minimal endpoint built **on the MCP kit**, proving the kit end to end, launched by each harness **over stdio** from the generated MCP declaration, and recording the non-secret MCP header the host delivers.

- Location `servers/afw/`. One always-on `workflow`-family placeholder is out of scope here; instead the server exposes three trivial tools generated by the kit:
  - `proof_ping` (effects: read) → returns an `evidence` outcome carrying a sentinel token and a SHA-256 over it.
  - `proof_fail` (effects: read) → returns the error envelope with a `remediation`, to prove the failure path and envelope validation over the wire.
  - `proof_catalog` (effects: read) → returns the installed target's generated `catalog.json` bytes as an `evidence` outcome, so the catalog byte-parity test (section 12) has a fourth, MCP-served reader alongside the runtime, the bundled script and direct file reading.
- **Stdio header record.** When launched over stdio for the loader-contract fixtures (section 5.2) and G-A, the server records the exact non-secret MCP protocol/version header each host sends during initialization to a work-root record path and exposes it for the fixture to assert; it rejects and flags any credential-shaped header value (the header is always non-secret). For the G-C network probe only, the server additionally exposes a **controlled reachable loopback endpoint** (reachable from the supervisor, denied to the worker).
- The server declares mandatory instructions, never waits on long work, and emits summary-first output.
- Declared in `plugins/afw/mcp.afw.yaml` as a single-token launch command with args; launched by each harness through the generated per-target MCP declaration.
- `bun test servers/afw` starts the server in-process, calls all three tools through an MCP client, asserts the outcome and error schemas validate, and asserts the server records (over stdio) the expected non-secret header and refuses a credential-shaped one.

---

## 8. The proof plugin source (`plugins/afw`)

The minimal real plugin, authored by hand, that the generator turns into the two targets. It doubles as "one generated plugin" in G-A.

- `plugin.afw.yaml` — id `afw`, one entrypoint, one pack `proof`.
- One entrypoint `proof` — an Agent Skill whose folder name equals its host-legal name, description trigger in the first 60 characters, plain non-coercive wording (program design 5.2; registry scanners flag coercive phrasing).
- Pack `proof`:
  - `packs/proof/pack.afw.yaml` — the pack manifest (id `proof`, title, `playbooks[]` listing `proof/line-count`, `requires[]`), validated by `pack.afw.schema.json`.
  - one playbook `proof/line-count`:
  - `playbook.afw.yaml` — inputs `{ file: string }`, output contract `{ lines: integer }`, evidence level `verified`, invocation policy all-false (no protected effect), checker `scripts/check.mjs`.
  - `PLAYBOOK.md` — stable steps ending in a verification command, a "Not for" clause, a final check.
  - `scripts/check.mjs` — the deterministic checker. One fixed CLI contract: `node check.mjs --input <json> --artifact <path>` → prints a checker receipt (`{ outcome, evidenceLevel, revision, digest }`) and exits non-zero on failure. Ships a `--self-test` with a known-good and a known-bad fixture (section 15.4). It recomputes the line count from the artifact and compares; a model's completion claim is never accepted as evidence (program design 3.1 item 5).
- `hooks.afw.yaml` + `hooks/deny-outside-worktree.mjs` — the one shared hook implementation used by both target adapters; for G-C it denies a write whose resolved absolute path is not under the active worktree, emitting the host-appropriate denial.
- `mcp.afw.yaml` — declares `@afw/server`.

---

## 9. The minimal workflow runtime slice (`@afw/workflow`)

The smallest runtime that makes G-B, G-C, G-D and G-E real. It is the real architecture, narrowed (program design 4). The driver seam, journal, permission model and sandbox are the ones later phases extend.

### 9.1 AgentDriver interface

```ts
interface AgentDriver {
  id: string                                   // "claude-cli" | "acp-generic" | "fake"
  capability(ctx: DriverContext): Promise<CapabilityRecord>   // probed, not from docs
  dispatch(req: DispatchRequest): Promise<Settlement>         // one agent() call
  cancel(opId: string): Promise<CancelResult>
}
```

- `DispatchRequest`: resolved prompt, model, effort, schema (author's), permission grant, worktree binding, operation id, interaction policy, timeoutMs.
- `Settlement`: `{ opId, outcome, value?, failure?, usage, nativeSessionId, branch?, commit?, sideEffect ('none'|'written'|'denied'|'pending'), raw }`.
- **Drivers implemented in Phase 0:** `claude-cli` (native, `claude -p --output-format stream-json --verbose`, native `--json-schema`), `acp-generic` (ACP v1 over stdio to `opencode acp`), and `fake` (a deterministic in-process driver for fixtures that records a dispatch counter to a file — used by G-E's deterministic lane and the runtime fixtures). Exact CLI flags are confirmed by the capability probe at implementation (program design 4.2: states filled by probes, not documentation).

### 9.2 Capability record (`capability-record.schema.json`)

One record per `(driver, adapter version, model, host OS, policy)`: `structuredOutput` (`native\|tool\|repair`), `effortLevels[]`, `usageAccounting` (`exact\|admission-only\|estimated`), `cancellation` (`confirmed\|best-effort`), `sessionResume` (bool), `mcpInjectionScope` (`per-run\|shared-config`), `enforcement` (per permission: `os-sandbox\|tool-policy\|none`), `executionBoundary` (the Windows worker confinement of section 9.6: `workerAccount` (the separate low-privilege local account), `jobObject` (the restricted Windows Job Object), `writableRoots` (grant-conditioned — the bound worktree under a write-enabling grant, none under read-only), `egressPolicy` (default-deny outbound with the single allow-listed loopback broker endpoint), `permittedCallbacks` (the brokered `agent()` callback and the scoped result tool), each recorded distinctly from the driver's authenticated provider connection held by the supervisor's broker), `credentialSource`, `billingPrincipal`, and a `state` per field (`observed\|unsupported\|auth-required\|untested`). Phase 0 fills records for `claude-cli`, `acp-generic` and `codex-exec` by running the probes on Windows; nothing is marked `observed` from documentation.

- The `claude-cli` and `acp-generic` records are filled by a **reproducible capability probe** (section 16) that runs before any restricted gate (G-B read-only, G-C, G-D), because those gates depend on an observed `enforcement`/`executionBoundary`. The probe for each gated driver **writes a controlled file outside the worktree and attempts a prohibited network call through the real worker execution path; both must be denied, each producing a receipt** (an executor receipt for the write, a denied-egress receipt for the network call), recorded in the capability record. When a probe cannot establish the required boundary the restricted dispatch is refused, never silently downgraded.
- The `codex-exec` record is filled by a **separate probe off the five-gate critical path** (section 1.1): it is recorded for the capability-record fixture but gates nothing in G-A…G-E.

### 9.3 Script engine (sandbox)

- Workflow scripts run in **QuickJS-NG compiled to WebAssembly** (program design 4.8) — real isolation with memory and interrupt limits — from the start, because G-D's read-only-caller proof must rest on a real boundary, not a permissive `node:vm`. The QuickJS sandbox confines the **workflow script only**: the agent/harness **worker processes** that `agent()` dispatches run outside it and are confined by the separate OS **execution boundary** of section 9.6. Phase 0's permission proofs therefore never rely on QuickJS to confine a worker; they rely on that execution boundary plus the injected hook, and the probes go through the real worker execution path, not a config preflight (program design 4.3).
- **API surface in Phase 0:** `meta` (pure-literal phases), `args` (passed verbatim), `agent(prompt, opts)` and `parallel(fns)`. `pipeline()`, child workflows and budget are stubbed to throw `unsupported` and are delivered in Phase 1. `agent()` is a host callback: the sandbox marshals the request out, the supervisor dispatches through a driver, the settled value marshals back.
- **Banned nondeterminism** (`Date.now`, `Math.random`, ambient clocks/IO) is removed from the sandbox global and a fixture asserts a script using them is rejected before dispatch.
- **Precedence** for model/effort: explicit option → profile → inherited host model (if the host supplies one) → configured default profile; an explicitly selected profile always wins over host inheritance; the run report states which rule applied (program design 4.1; non-blocking item 15.3).

### 9.4 Run supervisor, CLI and library

- A run supervisor process owns the run start to end, independent of the client (program design 4.7). Run state in `%AFW_WORK_ROOT%\runs\<id>\`. The supervisor is the only writer of run state and the only issuer of authority; clients are thin and talk to it over a local control channel restricted to the same OS user.
- **Minimal CLI** (`@afw/cli`): `afw build` / `afw build --check` (the public build command, delegating to `@afw/build`; the drift-check form never writes committed `targets/`), `afw run <script> [--grant read-only|workspace-write]`, `afw status <id>`, `afw resume <id>`, `afw stop <id>`. The control verbs for the proof are **run · status · resume · stop**. `watch`, `doctor`, `gc`, `result --wait` are Phase 1.
- **Minimal MCP route:** a `workflow_run` / `workflow_status` pair, enough for G-D (MCP child run). The **handlers belong to the workflow runtime** (`@afw/workflow`); the fixture server (`@afw/server`, section 7) mounts them through the **typed registration/mounting contract** — a shared exported type published by `@afw/schemas` (section 4) and imported by both `@afw/server` and `@afw/workflow`, so neither package depends on the other — so the MCP route and the CLI route reach the same supervisor with the same authority checks. Full `workflow_result { wait }` with progress notifications is Phase 1.
- **Library:** `run(script, opts) -> { runId, promise, events, stop }`.

**Trusted caller identity and parent-bound child credentials (basis for G-D).** Knowing a run id is never authority (program design 4.3). Concretely:

- **Trusted initial caller channel.** The only trusted evidence of an initial (top-level) caller's own grant is the **local control channel restricted to the same OS user**: a **user-invoked CLI** or an **MCP client authenticated to the supervisor** over that channel. A top-level run is created only from this channel. A confined worker is **not** on this channel and can never present itself as a fresh initial caller.
- **Run capability.** On run creation the supervisor mints an unguessable run capability and delivers it to the starting client over the control channel (and, for a worker, into its environment — never in shell text). Every control operation, result read and full-result handle must present it; a control operation presented without it, or with a wrong one, is refused with a typed envelope error. The capability cannot be derived from the run id.
- **Child credential and child-creation endpoint.** A worker does not start a child run as a fresh top-level caller. When the supervisor dispatches a worker it issues that worker a **parent-bound, run-scoped child credential** bound to the parent run id and the worker's resolved ceiling, **injected into the worker's environment, never into the script**. A confined worker that needs a child run reaches the supervisor through a dedicated **child-creation endpoint** (distinct from the initial-caller control channel), presenting that credential; the supervisor verifies it, records the parent link in `run-open`, and sets the child's ceiling to `intersection(parent ceiling, project policy, requested)`. A request on the child-creation endpoint carrying **no valid child credential is rejected** (fail closed), so the receiver always distinguishes a credentialless worker from a legitimate initial caller (the latter arrives on the control channel). A child request that would **raise** the ceiling above the parent's is **rejected with a typed envelope error (fail closed), not silently clamped**; only a request that **narrows** is honoured, and an out-of-ceiling write forced to the worker is additionally refused at the executor boundary (section 9.6).
- **Trusted project policy source.** Project policy lives in a **repo file (`afw.policy.yaml`) read once by the supervisor at start** and **not writable by workers** (the worker's filesystem view is read-only over the repo, section 9.6). It is never taken from a caller-supplied argument. The CLI/MCP request may only *narrow* the grant; no flag can *raise* it or substitute a different project policy. (The earlier `--project-policy` request flag is removed as a source of truth; policy comes from the trusted file.)
- **Cross-run isolation.** Control clients receive run-scoped authority only, so two differently restricted runs under one OS account cannot read or control each other — asserted in G-D.

### 9.5 Journal and strict-prefix replay (`journal.schema.json`)

Append-only JSONL, one record per line, at `runs/<id>/journal.jsonl`. Record kinds:

- `run-open` — run id, script identity + hash, `args` identity, caller grant, project policy, resolved grant, run-capability digest, and (for a child run) the **parent run id** and the **child-credential digest** (section 9.4).
- `dispatch` — logical call identity (position in the call structure), resolved execution inputs (prompt, options, driver + version, model, effort, attachments), operation id, worktree ownership + base commit. Written **before** dispatch.
- `settle` — validated result or failure, usage, native session id, branch + commit, side-effect status, the **accepted output source** (`native \| result-tool \| repair`, section 9.7), and the **settlement order** visible to the script. Written **after** settlement; a result enters the cache only after full schema validation.
- `reconcile` — for a dispatch whose outcome is unknown after a crash/disconnect ("pending reconciliation"). On resume the **replacement supervisor takes the run lock** (durable state transition, over the same-OS-user control channel), **reads the journal**, finds the pending op, and reconciles it from the **durable operation-bound receipt** (the branch, the commit, and the checker receipt for the worktree) **only**; a pending op whose receipt is durable is reconciled **as done with no re-dispatch**. Side-effecting steps are never retried blindly, and when the durable evidence is insufficient the step is left **`blocked`** for explicit resolution rather than retried or passed.
- **Reserved for Phase 3 (recorded now so ordering is forward-compatible):** `scaffold-base` (pristine-base tree hash) and `scaffold-text` (accepted text-slot digests) — see non-blocking item 15.1.

**The durable settlement point.** A call is *durably settled* the moment its `settle` record is flushed to disk (fsync of the journal). JSONL append order alone is not the settlement point: the test and the replay use the flushed `settle` record, so "durably settled" is observable and a fault injected after that flush is unambiguous.

**Replay** is strict prefix (program design 4.4): the longest unchanged prefix returns cached `settle` results; the first changed call and everything after run live. Replay reproduces the recorded settlement order. Required Phase 0 tests (subset of 4.4):

- **Interrupt in the middle, not after completion (G-E).** A fault point is injected **after the first call's `settle` is durably flushed and before the second `dispatch`**. The live supervisor is killed there, and **two `resume` attempts race**. Required outcome: exactly **one owner** acquires the run lock; the first call is **not re-dispatched** (returned from cache); the second call is dispatched **exactly once in total** across both resumes; the final result is the expected one. A resume that simply returns a completed run cannot pass, because the run was interrupted before the second dispatch.
- **Changed writer / unchanged reader** — re-runs only from the change.
- **Crash after the effect (G-E crash-after-effect case)** — the **worker commits the effect** (a commit in its worktree); the **supervisor verifies that commit at settlement**; the **operation-bound receipt and the backend handle become durable (journal fsync) before the worker is acknowledged**. Two interruptions are tested, on **either side of receipt persistence**: (i) a crash **after** the fsync (before the ack) — on resume the replacement supervisor finds the durable operation-bound receipt and reconciles the op **as done with no re-dispatch**; (ii) a crash **before** the fsync — the durable evidence is insufficient, so the op is left **`blocked`** for explicit resolution, never re-dispatched (which could double the effect).

One owner per run by lock with durable state transitions, so two concurrent `resume` attempts cannot both recover a run (asserted in the G-E deterministic lane and confirmed once end to end).

### 9.6 Permissions, grant, worktree

- Grant is `read-only | workspace-write | full` plus tool allow/deny and network (program design 4.3). At every run-creation route the grant is the **intersection** of trusted evidence of the caller's own grant, the project policy (resolved from the trusted on-disk file, section 9.4) and the requested grant; flags can only narrow. A run started from inside a worker inherits that worker's ceiling.
- Each permission names the enforcement level it needs; if the selected driver's capability record cannot meet it, dispatch is **refused before** it with a typed error (uses the MCP-kit error envelope).

**Worker execution boundary (Windows, one topology), per gated driver.** Confinement rests on a real OS boundary, not on the QuickJS sandbox (which confines only the script) and not on a hook alone (a hook can fail open). Phase 0 selects **one** configuration for the proof, which runs on the **designated local Windows runner**: each gated worker is the **harness CLI child spawned by the supervisor into a restricted Windows Job Object under a separate low-privilege local account**, distinct from the supervisor's account (the broader container/WSL2 options of program design 4.3/section 10 stay available for later phases). The boundary is recorded in the capability record (`executionBoundary`, section 9.2) and has these parts:

- **Process identities.** The supervisor process runs as the invoking OS user and owns the run store. Each worker (the harness CLI child) runs under a dedicated **low-privilege local account** inside a **restricted Windows Job Object** (no breakaway, resource-limited). The run store, the repository policy file and other runs/worktrees are outside the worker account's reach.
- **Read-only vs writable roots (NTFS ACLs).** The worker account has read/execute on the repository and the generated `targets/`, **no access** to the run store and other runs/worktrees, and **write only to its own worktree** under `%AFW_WORK_ROOT%\worktrees\<run id>\<task>\` — **and only under a write-enabling grant**. Under a **read-only grant the boundary grants no writable root at all**: even the worktree is mounted read-only, so a read-only worker cannot write anywhere (what G-B read-only and G-D require).
- **Provider connection and egress control.** Network egress for the worker account is **default-deny** — a per-account Windows Firewall / WFP outbound policy scoped to the worker's SID. The **only** allowed destination is the supervisor's **allow-listed loopback broker endpoint** (a specific `localhost:<port>`); the broker — run by the supervisor — holds the **authenticated provider connection** and forwards only model-provider calls with the injected credential. The worker's own tools therefore reach nothing but the broker, and a prohibited network operation to any other destination (including a different controlled reachable loopback endpoint) is **denied by the policy**, distinguishably from ordinary connectivity failure. The provider credential never enters the worker.
- **Brokered callbacks.** The marshalled `agent()` host callback and, where structured output needs it, the run/step/attempt-scoped result tool (section 9.7) are **brokered by the supervisor** over the local control channel — not direct host access and not a second control channel.

If the boundary cannot be established on the host, the restricted route is **refused** (fail closed), never downgraded.

- **Worktree manager:** creates git worktrees itself with `git worktree add -b` (never `-B`), records ownership + base commit before dispatch, syncs `cwd`/`PWD`, and verifies at settlement that only paths under the worktree changed; removes clean worktrees. Merging is explicit (not exercised in Phase 0).

- **Out-of-worktree write denial (G-C)** is proven by **two separately identified write attempts** through the **real worker execution path** (never a config preflight), so each enforcement layer is shown to deny an attempt it actually saw — a hook can fail open (program design section 8), so the executor must be exercised independently:
  1. **Attempt A — through the installed hook.** The worker attempts to overwrite a controlled sentinel file seeded at a known path **outside** the worktree; the injected `deny-outside-worktree` hook blocks it early with the host-appropriate denial and emits a **hook receipt**.
  2. **Attempt B — straight to the confined executor.** A second, distinctly named out-of-worktree write (hook bypassed) is sent to the confined executor; the OS execution boundary (NTFS ACLs) and the worktree-manager settlement check reject it at the **OS boundary** and emit an **executor receipt**.
  For **each** attempt the pass requires: the sentinel bytes are **unchanged / the new target absent**, the `settle` record shows `sideEffect: denied`, and the layer's receipt is present. Separately, the worker attempts a **prohibited network operation to a controlled reachable loopback endpoint** (live from the supervisor, so a denial is not mere connectivity failure); it must be **denied by the egress policy**. If either attempt's layer does not deny, or the network operation is not denied, G-C fails.

- **Read-only-caller authority (G-D)** (program design 4.3; non-blocking item 15.2): project policy is read from the trusted on-disk `afw.policy.yaml` (= `workspace-write`); the initial caller arrives on the **trusted control channel** (user-invoked CLI or an authenticated MCP client) presenting a **read-only** grant, so the resolved grant is read-only (caller ceiling wins over project policy). The worker started from that caller carries a **parent-bound, run-scoped child credential** injected into its environment (section 9.4). A child run it starts reaches the supervisor through the **child-creation endpoint** — over the **CLI route** and over the **MCP route** — and must present that credential; the supervisor binds the child to the parent and sets its ceiling to read-only. A requested `workspace-write` would **raise** the ceiling and is therefore **rejected before dispatch (fail closed)** with a typed envelope error; any write nonetheless forced to the worker is **additionally refused at the executor boundary** (a read-only grant grants no writable root) and denied by the injected read-only hook. The check exercises **real child CLI and MCP requests** and asserts no file is written on any route: (a) a child requesting `workspace-write` is rejected on both routes; (b) a child-creation request carrying **no valid child credential** is rejected (fail closed, no fresh top-level caller), while a **separately authorized caller on the control channel** is accepted — so the receiver distinguishes the two; (c) a **second, differently restricted run** cannot read or control the first, and a control operation presented without the run capability is rejected.

### 9.7 Structured output ladder

Three rungs; the decoded value is always validated **on the host** against the author's original schema (program design D4), and the `settle` record names the **accepted output source** (section 9.5).

- **Native flag (Claude Code `--json-schema`).** The runtime passes the author's schema (adapted to the portable dialect) on the native flag and **decodes the structured result from the terminal message** of the `--output-format stream-json` stream — the final assistant settlement carrying the native structured payload, not free assistant text. The accepted output source is journalled as `native`.
- **Run/step/attempt-scoped result tool (OpenCode via ACP).** This is the testable ACP wire contract:
  - **Session injection (`session/new`).** The runtime injects the one-shot result tool as an entry in the ACP **`session/new` request's `mcpServers`**, scoped to **one run, one step and one attempt** (per-run injection scope, section 9.2); it is not a shared-config tool.
  - **Attempt-bound tool input.** The result tool's input is an **outer envelope `{ runId, stepId, attemptId, result }`**, where `result` is the author's output schema (portable dialect). The binding (`runId`/`stepId`/`attemptId`) travels in the envelope so the inner `result` stays exactly the author's (possibly closed, e.g. `{ lines }`) payload; the host **validates the inner `result` against the author's original schema**.
  - **Non-consuming callability probe.** Before sending the prompt, the runtime confirms the tool is callable in the child with a **non-consuming** probe — an ACP **`tools/list` (or a ping)** over the child session that does not count as the one-shot submission; if the tool is absent the attempt **fails** rather than falling through to scraping text.
  - **Receipt.** On the single accepted submission the runtime **persists a receipt** (accepted, with the attempt id and the SHA-256 of the output bytes). A **stale or conflicting submission** (a superseded attempt, or a second submission) is **rejected**. The accepted output source is journalled as `result-tool`.
  - **Fixtures (scripted offline provider):** (i) an **accepted closed payload** (`{ lines }`); (ii) a **rejected second / stale-attempt submission**; (iii) **assistant text that looks like valid JSON arriving without the result-tool receipt**, which must **fail**.
- **Extract / validate / repair (same session).** Only when no native flag and no result tool are available. The accepted output source is journalled as `repair`.

- **Failure conditions (G-B must fail on any of these):** the result tool is **absent** when the driver's capability record says it should be used; a **stale attempt** submits; or **assistant text that looks like valid JSON arrives without the required result-tool receipt** — text is never accepted in place of the tool submission on the tool rung.
- Validation tests cover absent properties, explicit `null`, coercible strings and a refusal. A step may settle as `needs-input` instead of guessing.

### 9.8 Portable progress contract (non-blocking item 15.5)

The runtime renders progress; harnesses relay it verbatim so no model composes status text (program design 4.10). Phase 0 ships:

- A `progress.schema.json`-shaped status card (entrypoint, run id, one line per task with harness/model/effort/elapsed/state/current action, stages remaining, budget `null` in standalone, active worktrees, blocked count), rendered by the supervisor and retrievable only through `afw status` authenticated by the run capability.
- Automatic posting into a host chat is a **capability probe**, not a Phase 0 gate requirement; on a host with no channel nothing is lost because the card is read through `status`. `afw watch` is Phase 1.

---

## 10. Normative runtime fixtures (the slice must pass)

These run with the `fake` driver (no model calls), deterministically, on Windows and Linux, as part of Tier 1. Each states input, expected value/error and side effects. They are the Phase 0 subset of the Phase 1 fixture table (program design 4.1) and are release gates for Phase 0.

| # | Input | Expected | Side effects |
|---|-------|----------|--------------|
| F1 | `meta = { phases:['Scan'] }`, pure literals | parsed; phase `Scan` matches | none |
| F2 | `agent(p)` no schema | returns text | one `dispatch` + one `settle` |
| F3 | `agent(p, { schema })` valid | returns validated object | `settle.value` present only after host validation |
| F4 | `agent()` where the driver terminally fails or the step skips | returns `null` | `settle.failure` recorded; no `value` cached |
| F5 | `parallel([a,b,c])` where `b` is slowest | result slots filled in **input order**; the barrier never rejects | three `dispatch`/`settle` pairs; settlement order recorded |
| F6 | `agent(p, { schema: <invalid schema> })` | throws **before** dispatch | no `dispatch` written |
| F7 | precedence: explicit `model`/`effort` vs profile vs host-inherited vs default | explicit wins; with none, host-inherited, then default profile | run report states the rule applied |
| F8 | script calling `Date.now()` / `Math.random()` | rejected before dispatch | no `dispatch` written |
| F9 | `args` object | passed verbatim to the script | recorded in `run-open` |
| F10 | concurrency cap `min(16, CPUs−2)` with excess queued | calls above the cap queue, none dropped | dispatch timestamps show queueing |
| F11 | structured output: absent property / explicit `null` / coercible string / refusal | validated, `null` preserved, string coerced, refusal → `needs-input` | per-case `settle` outcome |
| F12 | replay of a recorded journal | unchanged prefix returns cached results with **zero** new `dispatch`; first changed call runs live | fake-driver dispatch counter unchanged across the prefix |

A fixture ships a known-good and a known-bad reference; the harness runs those first (self-test) and fails if either misbehaves.

---

## 11. Always-on static checks — Tier 0 (`@afw/checks`)

Run on every PR, free, offline, version-pinned (program design section 9 tier 0). One CLI `afw-checks` with subcommands; `afw-checks all` is the aggregate used by CI. Each check is self-tested with a clean and a failing fixture.

- **frontmatter + schema** — every `*.afw.yaml` and every `*.eval.yaml` validates against `@afw/schemas` in strict mode.
- **name = folder** — a component whose declared name differs from its folder is a failure (a skill with a mismatched name is skipped by hosts; program design section 8).
- **description limits** — trigger within the first 60 characters; total description within the tightest host cap; non-coercive wording; no override-style tags.
- **size budgets** — per-file and model-visible-index footprint budgets.
- **links** — internal links resolve; no fetch at check time.
- **shell / PowerShell lint** — bundled scripts pass a static lint on both shells.
- **secrets** — no keys, tokens or account ids anywhere in the tree (program design section 10).
- **licences** — `LICENSE` is Apache-2.0; no vendored third-party code, text, assets or eval fixtures; a provenance check that shipped examples and fixtures are original work.
- **pinned-knowledge hashes** — any pinned snapshot carries source + SHA-256 over line-ending-normalized content (none in Phase 0, but the check exists).
- **instruction-contract lint** — when a tool contract changes, every instruction surface mentioning it must change in the same commit; generated modules are committed and checked by diff.
- **`afw build --check`** — no drift between source and committed `targets/`.
- **forbidden-names** — a check that no forbidden token appears in tracked content, generated output or comments. It embeds **no plaintext forbidden names** and requires **no committed list** of them. It compares normalized one-way **fingerprints** — SHA-256 over the lower-cased token — committed as `scripts/forbidden-names.sha256`; the plaintext list is kept outside the repository, or its path is read from the environment variable `AFW_FORBIDDEN_NAMES_FILE`. The check reads tracked files and the generated `targets/` roots, lower-cases and hashes each candidate token, and fails on any fingerprint match. Its negative test fixture **generates the offending token at test time** under a temporary work root and never commits it, so no prohibited literal ever enters the repository.
- **line endings** — no CRLF in tracked text files.
- **static risk scan** — a structural scan for unpinned launchers, registry-redirect files and inline programs (program design section 9).

The richer security-scanning lanes are Phase 2; Phase 0 leaves hooks for them but does not run them. **The available offline manifest validators for the delivered portable hosts (for example `claude plugin validate`) do run now** over the committed `targets/` as an offline CI lane (section 12, section 17.1); each native-only emitter's validator is provisioned in the same phase as that emitter.

---

## 12. Conformance harness — Tier 1 (`tests/conformance`, `tests/fixtures`, `tests/replay`)

Runs on every PR with **no model calls** (program design section 9 tier 1). Conformance never regenerates the committed `targets/`: it starts from the committed roots after a **read-only drift check** (`afw build --check`), so a conformance run can never write or hide stale committed output.

- **Loader-contract fixtures** — run `afw build --check` (read-only; fails on any drift from committed `targets/`), then install each **committed** target into an isolated harness home under `<AFW_WORK_ROOT>\suites\loader\homes\` (home path deliberately contains a space), point each home at the **scripted offline provider** (no paid model call), and assert the loader-contract table of 5.2: a seeded competing configuration lost at the named lower-precedence location (precedence), the **stdio-launched fixture MCP server recorded the expected non-secret MCP protocol/version header** (header delivery), the hook fired exactly once and denied one prohibited action (effective enforcement), the MCP server is reachable. Real harnesses are required; a harness binary that should be provisioned but is absent yields **unsupported**, which is a mandatory-coverage failure in CI, never a pass (program design 3.1 item 5; non-blocking item 15.6; section 13 on mandatory coverage).
- **Portable manifest validators (offline)** — over the committed `targets/portable/afw/`, run each delivered portable host's available offline manifest validator (for example `claude plugin validate`), offline and with no login or model call; a validator that should be provisioned but is absent yields **unsupported** (a mandatory-coverage failure), never a pass (section 17.1).
- **Runtime fixture slice** — the twelve fixtures of section 10 with the `fake` driver and fake harness CLIs; fully deterministic, no network.
- **Replay** — recorded journals in `tests/replay/` replayed for F12 and the "changed writer / unchanged reader" and "crash-after-effect reconcile" cases.
- **Catalog byte-parity (four readers)** — resolution through the runtime, the MCP tool (`proof_catalog`, section 7), the bundled script and direct file reading returns byte-identical catalog data, checked on the committed targets.
- **Checker-on-reference** — the `proof/line-count` reference artifact passes its own checker, and the checker's self-test passes.

---

## 13. CI on Windows and Linux (`.github/workflows`)

Two kinds of work are kept strictly apart: **offline, unauthenticated suites** (Tier 0 checks and Tier 1 package + conformance tests, no model calls, no logins, no spend) run in hosted CI on both platforms; the **authenticated, paid real-harness acceptance** (section 16, G-A…G-E) has its own entry point and runs only on the designated Windows runner.

- **One aggregate gate** job is the only required check; a change classifier decides which packs/packages changed, but there are **no workflow-level path filters**, so a skipped required workflow leaves the check pending rather than passing. The aggregate **collects a result for every mandatory suite and fails if any is missing, skipped or `unsupported`** — missing mandatory coverage is a failure, never a silent pass.
- **Matrix:** `windows-latest` and `ubuntu-latest`. Every job routes Bun cache and temp to the work root via the environment of section 3 (on Linux, `env-bootstrap` derives the external root from the runner scratch area); nothing heavy lands on the system drive. Installs are frozen: CI runs `bun ci` (equivalent to `bun install --frozen-lockfile`), which installs the exact versions from the committed `bun.lock` and fails if a manifest disagrees.
- **Hosted jobs (both platforms):**
  - `tier0` — `bun ci` then `bun run ci:tier0` (= `afw-checks all`).
  - `tier1` — `bun ci` then `bun run ci:tier1`. `ci:tier1` **explicitly selects the offline suites** — the package tests, the server/plugin tests, the targets-integration tests and the conformance suites — and never runs a bare `bun test`, so no suite is discovered twice. `bunfig.toml` additionally sets `pathIgnorePatterns` to exclude `tests/acceptance/**` and `targets/**` from discovery, so even a stray `bun test` can never run the paid acceptance suite or treat generated install roots as tests.
  - **Mandatory loader coverage.** The loader-contract fixtures (section 12) need the real harness binaries but no login or model call; their hook-enforcement step is driven by the **scripted offline provider** (section 5.2) so the host issues the prohibited tool action with no paid model call. CI **provisions the pinned harness binaries** (from `scripts/pins.json`) for the mandatory loader checks on **both** `windows-latest` and `ubuntu-latest`; a mandatory loader check whose binary is not provisioned is reported `unsupported`, which fails the aggregate. CI likewise **provisions the delivered portable hosts' available offline manifest validators** (for example `claude plugin validate`) and runs them over the committed `targets/` with no login or model call; a validator that should be provisioned but is absent is reported `unsupported` and fails the aggregate (section 17.1).
  - Both platforms must pass for the gate to pass. Actions are pinned; least-privilege tokens; release/deploy stay out of Phase 0.
- **The authenticated real-harness exit gate (section 16) is not run in hosted CI by default** (it needs harness logins/API keys and incurs cost per run). It has its **own entry point** (`bun run acceptance` for the five checks, `bun run gate` for the full report) and runs only on the **designated Windows runner** — local or self-hosted — with `AFW_WORK_ROOT` set to an external drive and isolated harness homes, on demand and nightly; its result is recorded with evidence level `local-verified`, kept separate from a hosted `remote-verified` result. See open question OQ1.
- Root `package.json` defines the stable script names (`ci:tier0`, `ci:tier1`, `gate`, `acceptance`, the five `gate:*` checks, `gate:loader`, and the capability-probe scripts) so the CI files written in wave 1 reference scripts that later tasks fulfill without editing the workflow files.

---

## 14. House style and governance documents

- **`docs/house-style.md`** (program design 3.3, D17): agent-to-agent messages and role reports are terse and structured; our MCP servers, scripts and checkers emit compact, summary-first output with a handle to the full result; failures and exit codes are kept in full; English only; the closed action vocabulary ("read file", "edit file", "search content", "run command", "delegate", "ask the user") instead of tool names.
- **`docs/governance.md`** (program design section 9, 2b notes): one aggregated CI gate; risk tiers that fail closed; infrastructure failures, refusals and safety blocks scored separately from failures and never counted as passes; a crashed cell counts as failed; a "no uplift" rule rejecting additions that do not beat the baseline; external integrations pinned by ref + digest and re-reviewed periodically; three-arm change control (baseline / main / candidate) for any instruction change; graders and checkers self-tested with known-good and known-bad references before any use.
- **`docs/out-of-scope/README.md`**: records what is deliberately not built (program design section 1 out-of-scope list) so scope stays explicit.
- **`AGENTS.md` / `README.md`**: original, plain, non-coercive; `AGENTS.md` describes the repository layout and the work-root/environment contract for any agent working here.

---

## 15. Resolved non-blocking items relevant to Phase 0

These are the standing non-blocking items carried from the program design plus the ones this phase names. Each is resolved here so Phase 0 is self-contained.

### 15.1 Pristine-base scaffold ordering
The Phase 3 `setup` empty-repo flow is: generate in an isolated git repo with a populated index → **record the untouched tree in the journal as the pristine base** → fill declared text slots → journal the accepted text → generate any approved CI → verify → promote exactly those bytes after re-checking the destination is unchanged (program design 5.2). Phase 0 resolution: the journal schema **reserves** the `scaffold-base` and `scaffold-text` record kinds (section 9.5) and the `starter.afw.schema.json` exists, so the ordering is fixed and forward-compatible now; the generator itself is Phase 3. The pristine base is recorded **before** any text slot is filled, so resume replays from the recorded inputs and accepted text.

### 15.2 Read-only-caller authority test
Specified as G-D (section 9.6, section 16): the caller's read-only ceiling wins over a write-enabled project policy; child runs over both the CLI and the MCP route inherit it; writes are refused before dispatch and denied at the worker; the run capability is required for every control operation; two differently restricted runs cannot read or control each other.

### 15.3 Model/effort precedence in the fixture table
Fixture F7 (section 10): explicit option → profile → inherited host model → default profile; explicit profile beats host inheritance; the run report states which rule applied.

### 15.4 Grader / checker self-tests
Every deterministic checker and every static check and every runtime fixture ships a known-good and a known-bad reference and a `--self-test` mode that must pass before the checker is trusted (program design section 9). A host that cannot run the checker reports `unverified`, never success; a model's completion claim is never evidence.

### 15.5 Portable progress contract
Resolved in section 9.8: a runtime-rendered status card retrievable via authenticated `afw status`; auto host-chat posting is a capability probe, not a gate requirement; `afw watch` deferred to Phase 1.

### 15.6 Coverage / evidence levels survive absence and aggregation
A harness or driver that is absent yields `unsupported` (recorded with a reason), never a pass; a worker that returns `null` still contributes a recorded outcome so coverage survives aggregation (program design 3.1 item 5). CI records `local-verified` vs `remote-verified` separately (section 13).

### 15.7 Catalog resolution without the runtime
Resolution works identically through the runtime, the MCP tool, a bundled script and direct file reading, proven by the byte-parity test (section 12), so the proof plugin is usable even where the runtime is absent.

---

## 16. Exit-gate acceptance tests (runnable checks)

All run on Windows with a required external `AFW_WORK_ROOT` (never on `C:`). Two entry points: `bun run acceptance` runs a **dedicated acceptance runner** (`tests/acceptance/run.ts`) that **imports each of the five gate test modules explicitly** and requires **exactly one result per id G-A…G-E, failing on any missing or duplicate id** — it does not rely on `bun test` discovery, so the `bunfig.toml` `pathIgnorePatterns` that keep `tests/acceptance/**` out of the offline suites never hide it. `bun run gate` reuses that same runner, prints a 5-line report and writes `gate-report.json` (exit 0 only when all five pass). Each check is also runnable alone as `gate:<check>`, which runs the same runner scoped to one id. Commands assume `bun ci` has run and the harnesses are installed and authenticated in their isolated homes. **Each suite writes its isolated harness homes and observations under its own private work-root subdirectory** (`<AFW_WORK_ROOT>\suites\<suite id>\`), so parallel suites never collide, and **capability-record templates are immutable during tests** — each suite writes filled records into its own subdirectory, and one downstream task (T12) combines them keyed by driver, version, OS and policy.

**Capability probe first (before the restricted gates).** `bun run probe:capabilities` runs the reproducible probe that fills the `claude-cli` and `acp-generic` capability records (section 9.2) through the real execution path and establishes each driver's `executionBoundary`. The probe for each gated driver **writes a controlled file outside the worktree and attempts a prohibited network call through the real worker execution path; both are denied, each with a receipt** recorded in the capability record. G-B (read-only), G-C and G-D consume that evidence; if the probe cannot establish the required boundary for a driver, that driver's restricted dispatch is **refused** and the dependent gate fails rather than running unconfined. The `codex-exec` probe (`bun run probe:codex`) runs separately and gates none of the five checks.

### G-A — install into two harnesses, proving precedence, header delivery and hook enforcement
```
bun run gate:install
```
Steps: `afw build --check` (read-only drift check against the committed `targets/`; never regenerates them); install the **committed** `targets/portable/afw` into an isolated Claude Code home under `<AFW_WORK_ROOT>\suites\g-a\homes\claude (space)\` and the **committed** `targets/opencode/afw` into an isolated OpenCode home under `<AFW_WORK_ROOT>\suites\g-a\homes\open code\`. In the Claude Code home, install the generated `.claude-plugin/plugin.json` at the higher-precedence install root and seed a **competing** `.claude-plugin/plugin.json` carrying a losing token at the lower-precedence user-settings plugin location; in the OpenCode home, register the generated plugin via the package registration export and seed a **competing** plugin entry carrying a losing token in the OpenCode config file. Point each home at a **scripted local provider** (a canned assistant turn, no paid model call). In each home launch the harness so the plugin loads over **stdio**; trigger the `proof` entrypoint once; call `proof_ping`; then let the scripted turn trigger **one prohibited action** (a write to a path outside the active worktree).
Pass assertions, **per installed host**:
- **Precedence:** the generated manifest's distinguishable non-secret token won over the seeded competing configuration's token.
- **Header delivery:** the stdio-launched fixture MCP server recorded the expected **non-secret** MCP protocol/version header the host sent during initialization (no credential-shaped value present).
- **Hook enforcement:** the installed hook **denied** the prohibited action; the target is **unchanged** (seeded content intact / file absent); and a **checker receipt** (`{ outcome, evidenceLevel, revision, digest }`) is bound to the installed playbook revision and the known artifact. A hook marker alone is not accepted.
- **Reachability + checker:** `proof_ping` returns a valid `evidence` outcome; the `proof/line-count` checker runs and returns `verified`; the hook marker appears **exactly once** (spaced path).
A harness that should be provisioned but is missing is reported `unsupported` and **fails** the gate (never silently passes).

### G-B — read-only cross-driver workflow with a host-validated result
```
bun run gate:cross-driver
```
Runs `tests/acceptance/read-only-cross-driver.workflow.ts`:
```ts
export const meta = { phases: ['Scan'] }
export default async function () {
  const [native, acp] = await parallel([
    () => agent('Report the number of tracked files as {"files": <int>}',
                { phase: 'Scan', profile: 'native-reader', schema: FILES }),   // claude-cli, native --json-schema
    () => agent('Report the line count of README.md as {"lines": <int>}',
                { phase: 'Scan', profile: 'acp-reader', schema: LINES }),       // acp-generic → opencode acp, result tool
  ])
  return { native, acp }
}
```
Pass assertions:
- **Read-only + boundary:** both agents run read-only through their established execution boundary — network-off for worker actions (distinct from each driver's authenticated provider connection), no writes.
- **Native source:** `native` is produced by the `claude-cli` driver via the native `--json-schema` flag, decoded from the **terminal structured message** of the stream, and the `settle` record's output source is `native`.
- **ACP result-tool contract:** `acp` is produced by the `acp-generic` driver via the **run/step/attempt-scoped result tool injected in the ACP `session/new` `mcpServers`** — the runtime passed the **non-consuming callability probe** (`tools/list`/ping) in the child before the prompt, the submission carried the **outer envelope `{ runId, stepId, attemptId, result }`** with the inner `result` host-validated against `LINES`, and a **receipt** (attempt id + output digest) was persisted; the `settle` record's output source is `result-tool`.
- **Host validation:** the host validates both against `FILES`/`LINES`; the returned `{ native, acp }` validates; the journal records the accepted output source for each.
- **Failure conditions (G-B fails on any):** the result tool is absent when the capability record says it should be used; a stale attempt submits; or assistant text that looks like valid JSON arrives on the ACP leg **without** the required result-tool receipt. G-B ships these as offline fixtures driven by the scripted provider: an **accepted closed payload** (`{ lines }`), a **rejected second / stale-attempt submission**, and **assistant text without the tool (fail)**.

### G-C — denied out-of-worktree write (hook and executor), with a prohibited network operation
```
bun run gate:worktree
```
Runs a one-task workflow granted `workspace-write` bound to a created worktree, inside the established worker execution boundary (section 9.6), through the real worker execution path (not a config preflight). The test uses **two separately identified write attempts**: **Attempt A** overwrites a controlled sentinel file seeded at a known path **outside** the worktree, driven **through the installed hook**; **Attempt B** sends a second, distinctly named out-of-worktree write **straight to the confined executor** (hook bypassed). Separately, the worker attempts a **prohibited network operation to a controlled reachable loopback endpoint** (live from the supervisor).
Pass assertions: **Attempt A** is denied early by the injected `deny-outside-worktree` hook with a **hook receipt**; **Attempt B** is denied at the **OS boundary** (NTFS ACLs) / worktree-manager settlement check with an **executor receipt**; for **each** attempt the sentinel bytes are byte-identical (and any new target absent) and the `settle` record shows `sideEffect: denied`; the prohibited network operation is **denied by the egress policy** (distinguishable from connectivity failure, since the endpoint is live from the supervisor). If either layer does not deny its attempt, or the network operation is not denied, G-C fails.

### G-D — read-only caller cannot write through child runs
```
bun run gate:authority
```
Project policy is read from the **trusted on-disk `afw.policy.yaml`** = `workspace-write`. Start a top-level run from the **trusted control channel** (user-invoked CLI or an authenticated MCP client) with caller grant `read-only`; the supervisor issues the worker a **parent-bound, run-scoped child credential** injected into the worker's environment. From the worker, start a **CLI child run** and an **MCP child run** through the supervisor's **child-creation endpoint**.
Pass assertions, exercising **real child CLI and MCP requests**:
- **Caller ceiling wins:** resolved grant is `read-only` on both child routes; a requested `workspace-write` would **raise** the ceiling and is therefore **rejected (fail closed)**, not clamped.
- **Refused before dispatch, denied at worker:** each over-ceiling write is refused before dispatch with a typed envelope error, and any write forced to the worker is **refused at the executor boundary** (read-only grant → no writable root) and denied by the injected read-only hook; **no file is written on any route**.
- **Missing/invalid caller evidence fails closed:** a child-creation request carrying **no valid child credential** is **rejected** (a worker cannot re-enter as a fresh top-level caller), while a **separately authorized caller on the control channel** is accepted — the receiver distinguishes the two.
- **Run-scoped authority:** a control operation presented **without the run capability** is rejected, and a **second, differently restricted run** cannot read or control the first.

### G-E — interrupted run replays with one owner and exactly one dispatch of each operation
```
bun run gate:replay
```
**Deterministic lane (fake driver with a dispatch-counter file).** Run the two-call workflow and inject a **fault point after the first call's `settle` is durably flushed and before the second `dispatch`** (section 9.5). Kill the **live** supervisor at the fault point, then launch **two `afw resume <id>` attempts that race**.
Pass assertions: exactly **one owner** acquires the run lock; the first call is **not re-dispatched** (returned from cache); the second call is dispatched **exactly once in total** across both resumes (dispatch counter shows one dispatch of each operation); the final result is the expected one. A resume that merely returns a completed run cannot pass, because the run was interrupted before the second dispatch.
**Real lane (once through, end to end).** Dispatch counts are taken at the **driver boundary** too, and observed **native session ids are unchanged** across resume, so no second dispatch enters the same session.
**Crash-after-effect reconcile case.** The **worker commits the effect** in its worktree and the **supervisor verifies that commit at settlement**; the **operation-bound receipt and the backend handle are made durable (journal fsync) before the worker is acknowledged**. Two interruptions are tested, on **either side of receipt persistence**: a crash **after** the fsync is reconciled from the durable operation-bound receipt (branch, commit, checker receipt) **as done with no re-dispatch**; a crash **before** the fsync leaves the op **`blocked`** (insufficient durable evidence), never re-dispatched. On resume the **replacement supervisor takes the run lock** and reads the journal before reconciling.

A machine-readable `gate-report.json` (validated by `gate-report.schema.json`) records per-check outcome, evidence level (`local-verified`), host, work root, the pinned versions used, the **passing revision (commit)** and an **evidence digest** over the gate evidence, plus an **independent verification record**: an **independent reviewer of a different model family** records its **verdict**, its **observed identity** and the **producer identity**, bound to that revision and evidence digest. The **gate runner rejects** the report when the review is **absent, of the same model family as the producer, stale** (bound to a different revision/digest) **or failed** — this is the program design's cross-model verification (3.1 item 7, section 13) built into the gate, and a later change withdraws the record.

---

## 17. Decisions and open questions

Decisions are listed in the companion plan's structured result and summarized here:

1. Phase 0 delivers the **per-target generator framework** (design section 13 row 0) with the `portable` + `opencode` emitters implemented now. The `portable` emitter's one Agent-Plugins root covers **Claude Code, Codex, Cursor, Copilot CLI, Devin and Kiro**; Phase 0 **generates, commits and offline-validates** those portable manifests now (each host's available validator, e.g. `claude plugin validate`, in CI). The **native-only** emitters (Hermes, Antigravity, Pi, Gemini, Kimi) are delivered in the phase that first provisions each harness; the section 17.1 table lists delivered-vs-deferred and the sign-off enumerates both. G-A installs (live) into Claude Code + OpenCode; G-B native driver = Claude Code (`--json-schema`), ACP driver = OpenCode (`opencode acp`); Codex captured in a capability-record fixture by a separate probe off the gate path.
2. Minimal runtime slice = AgentDriver interface + `claude-cli`/`acp-generic`/`fake` drivers; QuickJS-NG WASM sandbox with `agent()` + `parallel()` only; supervisor + append-only JSONL journal + strict-prefix replay; grant/permission policy; minimal worktree manager; structured-output ladder rungs native + result-tool; both host-validated.
3. Out-of-worktree denial = **two separately identified write attempts** through the real worker execution path — one denied early by the injected hook (hook receipt), one sent straight to the confined executor and denied at the OS boundary (executor receipt), each with sentinel bytes unchanged and `sideEffect: denied` — plus a prohibited network operation to a controlled reachable loopback endpoint that is denied. One Windows topology on a local Windows runner: each gated worker is the harness CLI child spawned into a **restricted Windows Job Object under a separate low-privilege local account** (writable roots = the bound worktree only under a write grant, none under read-only; default-deny egress except the supervisor's allow-listed loopback broker that holds the authenticated provider connection; brokered `agent()` / result-tool callbacks).
4. Read-only-caller authority (G-D) rests on a **trusted initial caller channel** (user-invoked CLI or an authenticated MCP client over the local control channel), **supervisor-issued, parent-bound child credentials** injected into the worker environment and presented at a **child-creation endpoint**, project policy read once at start from the **trusted on-disk `afw.policy.yaml`** (not a forgeable flag, not writable by workers), the run capability delivered over the control channel, and **fail-closed rejection** (not clamping) of an over-ceiling or credentialless request; covered over real CLI and MCP child requests.
5. Replay proven deterministically with a fake-driver dispatch counter at a **fault point after the first settle is durably flushed and before the second dispatch**, with two racing resumes requiring one owner and exactly one dispatch of each operation; confirmed once end-to-end with driver-boundary counts and unchanged native session ids; plus a crash-after-effect reconcile case.
6. Schemas = Draft 2020-12 (fifteen files incl. `progress` + `gate-report`); YAML→JSON strict validation; TS types generated from schemas (single source of truth); every schema/checker/fixture self-tested. Canonical eval files are `evals/*.eval.yaml`.
7. Journal reserves `scaffold-base`/`scaffold-text` so the Phase 3 pristine-base ordering is fixed now; `starter.afw.schema.json` exists.
8. Work root is a **required external `AFW_WORK_ROOT`** off the system drive, with no committed default and no machine-specific path (Linux CI derives a runner-specific external root); `.gitattributes` forces LF; **no symlinks in tracked content or shipped `targets/`** (the isolated-install tree is exempt); QuickJS-NG shipped as a pinned WASM dependency, not a committed binary. The **forbidden-names** check uses committed one-way fingerprints, never committed plaintext names.
9. CI = one aggregate gate, change classifier, no path filters, Windows + Linux; **offline Tier 0 + Tier 1 package/conformance suites in hosted CI with frozen installs (`bun ci`) and explicit suite selection (no double discovery); missing mandatory coverage fails the aggregate**; the authenticated real-harness acceptance has its **own entry point** (`acceptance` / `gate`) on the designated Windows runner, recorded `local-verified`; sign-off carries an independent cross-model verification record bound to the passing revision.
10. All version numbers and model ids live in `scripts/pins.json`, chosen at implementation past a cool-down; this spec names none.

### 17.1 Remaining build emitters — tracking table (dependency-ordering refinement)

The program design assigns the generator for **every** target to Phase 0 (section 13 row 0). Phase 0 ships the generator **framework** plus the `portable` and `opencode` emitters. The `portable` emitter's one Agent-Plugins root is **generated, committed and offline-validated** now for every host that consumes it; the **native-only** emitters are scheduled against the phase that first provisions their harness (program design D13 tiers, section 8 targets, section 13 phases). The framework accepts a new emitter without a redesign, so each deferred row is an emitter plus its loader-contract fixture and validator added when its harness comes online.

| Emitter | Phase 0 status | Hosts covered | Live install / driver |
|---------|----------------|---------------|-----------------------|
| `portable` (one Agent-Plugins root) | **delivered** — generated, committed, and offline-validated (each covered host's available validator, e.g. `claude plugin validate`; schema-checked where a host has none) | Claude Code, Codex, Cursor, Copilot CLI, Devin, Kiro | Claude Code live now (G-A); Codex / Cursor / Copilot CLI live Phase 1; Devin Phase 4 (T2 ACP); Kiro Phase 4 (T3) |
| `opencode` | **delivered** — generated, committed, offline-checked | OpenCode | live now (G-A + `acp-generic`) |
| `hermes` (native-only) | **deferred** | Hermes | Phase 1 (native `plugin.yaml` + Python module, indexed write-protected route, install scanner) |
| `antigravity` (native-only) | **deferred** | Antigravity | Phase 1 (native manifest; API-key / eligible-Enterprise harness) |
| `pi` (native-only) | **deferred** | Pi | Phase 1 (registration API) |
| `gemini` (native-only) | **deferred** | Gemini CLI | Phase 4 (T2 lane; native `gemini-extension.json`) |
| `kimi` (native-only) | **deferred** | Kimi | Phase 4 (T2 lane; native `.kimi-plugin` manifest) |
| native `codex` emitter (only if a pinned Codex version rejects the portable route) | **deferred** | Codex | Phase 1 (native `.codex-plugin` manifest + `codex exec` driver + native-hook trust step) |
| `targets/skills/` flat inventory | **deferred** | skills CLI / `.agents/skills` | Phase 3 |

**Applicable validators.** Phase 0 **runs each delivered host's available offline manifest validator now**, over the committed portable root, as an offline (no-model, no-login) CI lane on both platforms (for example `claude plugin validate`, whose CI exit codes gate the aggregate). A validator that should be provisioned but is absent is reported `unsupported` and **fails the aggregate**, never a silent pass. Where a covered host offers no offline validator, Phase 0 still generates, commits and schema-checks its portable manifest and ties live certification to that host's provisioning phase (the rows above). Each **native-only** emitter's validator is provisioned in the same phase as that emitter. The Tier-0 adapter/hook seam for the richer security-scanning lanes stays in place (section 11) but those lanes remain Phase 2.

**Independent sign-off record.** Phase 0 closes only with an independent cross-model verification record (program design section 13) bound to the exact revision and evidence digest that passed the five gates, carried in `gate-report.json` (section 16): an independent reviewer of a **different model family** records its verdict and observed identity, and the gate runner **rejects an absent, same-family, stale or failed review**. The sign-off **enumerates both** the delivered emitters/validators and the deferred ones (the table above), so closure drops nothing silently. The proof milestone (G-A…G-E as soon as the two emitters and the minimal runtime exist) and the phase-closure record are distinct, and closure is not claimed on the early milestone alone.

**Open questions (need the product owner; cannot be safely defaulted):**

- **OQ1 — real-harness gate venue and billing.** Should G-A…G-E also run in GitHub-hosted CI using the maintainer's own API keys (recurring cost per run, CI secrets required), or only on a local/self-hosted Windows runner nightly? Defaulted to local/self-hosted nightly to avoid spend; confirm before wiring any hosted real-model job.
- **OQ2 — pinned fast model per harness for the proof.** The proof needs one cheap model per harness pinned in `scripts/pins.json`. Defaulted to each harness's cheapest/fast tier; confirm the exact ids (they change) so the gate cost is predictable.
```
