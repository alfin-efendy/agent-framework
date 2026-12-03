# agent-framework — program design

Status: approved program-level design (2026-11-28). Nothing is implemented yet. Each phase in section 13 gets its own detailed specification and implementation plan before work on it starts.

## 1. Purpose, goals, scope policy

Three products in one repository:

1. **One plugin, `afw`** — nine entrypoints and 12 domain packs that `setup` switches on, installable into many agent harnesses from one source.
2. **Workflow runtime (`afw`)** — runs workflow scripts with the semantics of Claude Code's Workflow tool, where every `agent()` call may target a different harness and model.
3. **Quality pipeline** — static checks, cross-harness conformance tests, evals, certification and optimization.

Goals, in priority order:

1. **Consistency** — whatever harness or model executes a task, the result meets the same contract.
2. **Quality** — everything is evaluated, and independently verified by a different model family.
3. **Speed** — work is decomposed into parallel sub-agent workflows wherever that is safe.
4. **Complete knowledge** — agents get full best-practice playbooks, deep reference packs and live tools, not a minimal subset.
5. **Ease of use** — a user remembers nine entrypoints, not 150-plus procedure names.

Scope policy: the project is built properly and completely from the start. There is no MVP cut and no backlog tier; work is ordered by technical dependency only. Safeguards (authorization gates, approval before publishing, consent for likeness and voice, licence rules) stay — they are not capability limits.

Out of scope: a GUI or hosted service; bundling third-party binaries or copyleft / non-commercial assets; auto-merging optimizer output; offering vendor subscription logins as a product feature; a model-provider proxy; replacing each harness's native subagents.

## 2. Decisions

| # | Decision | Main reason |
|---|----------|-------------|
| D1 | Sub-agents are driven through an `AgentDriver` interface with capability records. ACP v1 is one first-class generic driver; native headless drivers are used where they give stronger guarantees. | ACP runs N heterogeneous agents in parallel but has no standard structured output, only reports usage, names options differently per agent, and v2 is still a Preview. |
| D2 | The workflow contract is implemented in our runtime and specified by a normative fixture table derived from the Workflow script contract (section 4.1). | Same-named vendor primitives behave differently. |
| D3 | Resume is strict-prefix replay from an orchestrator-owned journal that records settlement order. | Matches the Workflow script contract; content hashes cannot reproduce the winner of a race. |
| D4 | Structured output ladder: native schema flag → run-scoped result tool over MCP → extract / validate / repair; the author's original schema is always validated on the host. | Only three harnesses have native schema output. |
| D5 | Permissions: the caller's grant is the upper bound; a step is refused before dispatch when the worker cannot enforce it. Workers start from a verified profile with inherited MCP, hook and permission configuration stripped. | Some harness shells run with full host authority; user-installed hooks can rewrite commands and defeat text-matching deny rules. |
| D6 | Budget has two explicit contracts: Workflow-compatible (only with an observed host usage feed) and standalone. | The Workflow budget contract counts the host's main loop too. |
| D7 | Packaging: hand-written source lives outside install roots; `afw build` generates committed install targets; each host has a loader contract proven by fixtures. | Loader precedence and file names differ per harness; root-as-plugin layouts break in practice. |
| D8 | Two layers of instruction: **entrypoints** (few, model-visible skills) and **playbooks** (many, loaded on demand). Both are harness-neutral, use a closed action vocabulary instead of tool names, and keep frontmatter to Agent Skills spec fields. | Skill listings are budgeted (about 1% of context in one harness, 60 characters per description in another); 150 listed skills cannot work. |
| D9 | One plugin and one MCP endpoint in front of isolated tool-family processes enabled by setup. A tool family is built when a job is stateful, long-running, auth-heavy or needs typed contracts; otherwise a playbook drives a CLI. All families share one MCP kit. | Entrypoints and runtime must exist exactly once; a single plugin needs no cross-plugin lookup; tool catalogs cost tokens. |
| D10 | Evals use one harness-neutral case format, one normalized transcript format, paired arms and a harness × model certification matrix. | Measures consistency directly. |
| D11 | LSP: one registry generates native configs where supported; elsewhere an MCP bridge or a diagnostics playbook. Binaries are never bundled. | Native LSP exists only in a few harnesses. |
| D12 | Toolchain: Bun workspace; pnpm only when Node.js is required; uv for Python. Every heavy write path resolves to a configurable work root outside the repository. | Keeps the repository and the system drive clean. |
| D13 | Harness tiers. T1 (drivers + conformance + certification): Claude Code, Codex, OpenCode, Pi, Hermes, Antigravity. T2 (generated targets + vendor validator, driven through generic ACP): Cursor, Copilot CLI, Gemini CLI, Kimi, Devin. T3 (derived targets, validator only): Kiro, Windsurf, Cline, Qwen and similar. | T1 is the priority list for this project. |
| D14 | Own the runtime and the driver interface (section 4.9). | No existing engine matches the Workflow script contract on every driver, and the runtime is the core of the product. |
| D15 | Knowledge has three layers: own version-pinned packs (primary), live documentation lookup behind a provider interface with a lock and a journal, and discovery files. | Hosted lookup services change ranking and content without notice. |
| D16 | Playbooks name capabilities and tiers, never model versions. A generated provider registry maps them to concrete models and prices. | Model churn breaks instructions that name versions. |
| D17 | Token efficiency: a house style for agent-to-agent messages and compact tool output, plus compaction only at boundaries the runtime owns. External compressors are optional and certified as a profile. | Measured gains are modest and lossy compression has hidden failures from agents. |
| D18 | Tool differences are handled by a probed harness-tools registry with provenance, not a fixed table. | Tool surfaces vary by OS, mode and version. |
| D19 | `brainstorm` yields a **spec** and a **plan** made of **tasks**, kept as local files and optionally published to document systems and trackers through the user's own MCP connections; a published task is a **ticket**. | One vocabulary across all domains; `implement` needs a machine-readable plan; teams already work in those tools. |

## 3. Architecture

```
 user or host agent ── entrypoint (setup · brainstorm → implement · rewrite · fix · audit · tech-debt · optimize · help)
        │  1 route (script)   2 load playbook   3 launch workflow   4 run checker   5 report + next step
        ▼
 MCP tools: workflow_run / status / result / stop      (or CLI: afw run …, or the library)
        ▼
 ┌────────────────────────────────────────── afw runtime ───────────────────────────────────────────┐
 │ run supervisor · script engine (QuickJS-WASM sandbox) · scheduler · journal (strict-prefix replay) │
 │ budget ledger · worktree manager · permission policy · run-scoped result tool · event bus          │
 │ ───────────────────────── AgentDriver interface + capability records ────────────────────────── │
 │ claude-cli │ codex-exec / app-server │ agy-cli │ opencode │ pi-rpc │ hermes │ copilot │ acp-generic │
 └──────────────────────────────────────────────────────────────────────────────────────────────────┘
        ▼ each agent runs in its own process / session, in its own git worktree when isolated
 Claude Code · Codex · Antigravity · OpenCode · Pi · Hermes · Copilot · any ACP agent
```

### 3.1 How consistency across harnesses and models is achieved

1. **Contracts, not prose.** Every playbook is written for the weakest plausible executor: inputs, steps that each end in a verification command, an output contract, machine-checkable done criteria, STOP conditions, and a "Not for" clause naming the neighbouring playbook.
2. **Exact values and scripted choices.** Numbers instead of adjectives; banned patterns a script can find; where taste would vary by model (palettes, type pairings, defaults), a script picks from curated pools; reference code is copied verbatim and checked as unedited.
3. **Mechanical steps are scripts.** Anything deterministic ships as a bundled cross-platform script with one fixed command-line contract.
4. **Schema-validated handoffs.** Values passed between agents are validated by the runtime against the author's schema.
5. **Every playbook has a versioned contract and a trusted checker.** The checker is a deterministic script. It runs on both entry points: the runtime runs it for workflow steps, and the playbook's own final step runs it when a host follows the playbook directly. Outcomes are explicit (verified, failed, unverified, needs-input, skipped, blocked, manually confirmed) and carry an evidence level; a host that cannot run the checker reports `unverified`, never success. A completion claim made by the model is never accepted as evidence.
6. **Runtime instruction selection.** Playbook text stays stable; steps that differ by harness, OS, shell, engine or surface come from topic catalogs chosen by a script, served identically through the MCP tool, the bundled script and direct file reading, with a byte-parity test.
7. **Cross-model verification.** Work produced by one model family is checked by another; the runtime verifies the actual producer and reviewer families.
8. **Certification.** A certificate is awarded per (playbook revision, checker revision, harness, driver, resolved model, OS, policy) only when every required case meets its absolute pass requirement over repeated trials. Missing evidence, infrastructure failures, refusals and provider safety blocks are distinct outcomes and never count as passes. A certificate is withdrawn when any bound revision changes or a re-run fails; a fix for one model is re-run on the whole matrix. Routing on an absent or stale certificate is an explicit policy (`refuse | warn | allow`). Certification is bound to the shipped inventory: a playbook omitted from an edition is recorded as not shipped, and the complete edition keeps the full requirement.
9. **Normalized controls.** Effort (`low … max`) and model tiers (`fast | balanced | deep`) are mapped per driver and per model; a setting a driver cannot apply fails before dispatch.
10. **Closed action vocabulary.** Playbooks say "read file", "edit file", "search content", "run command", "delegate", "ask the user"; the generated per-harness mapping comes from the probed harness-tools registry, which also records behavioural differences (edit semantics, offsets, ask-user limits) and conflicting host defaults that certification must test.
11. **Briefing and interaction contract for role agents.** Sub-agents often do not see project context files, so every brief is self-contained. Each step has an interaction policy and each driver an observed interaction capability: where a child can reach the user through the driver the question is routed by session, otherwise the role returns `needs-input` instead of guessing. Forbidden delegation is enforced at the driver's actual dispatch entry points.

### 3.2 Knowledge layer

- **Layer A — own packs (primary).** Each pack ships version-pinned knowledge built from primary sources; every snapshot records source URL, commit and a SHA-256 over line-ending-normalized content. Engine and library facts are pinned with characterization tests rather than copied numbers; an existing project's pinned version always wins over the pack's baseline.
- **Layer B — live documentation lookup** behind a provider interface (a documentation-lookup MCP as the default provider). Library ids and versions come from a docs lock derived from the project's lockfiles; each lookup is journaled with the full request, authorization scope, requested and observed versions and the exact response bytes (or a durable reference to them), and replayed on resume; evals run on recorded responses, with a separate live-drift lane.
- **Layer C — discovery files** (`llms.txt`, documentation index files) for finding sources only.
- Instruction text is never fetched at install time or at run time from a moving branch.
- A refresh workflow per pack (parallel research, then validation by a different model family) proposes updates as reviewed pull requests.

### 3.3 Efficiency layer

- House style: agent-to-agent messages and role reports are terse and structured; our MCP servers, scripts and checkers emit compact, summary-first output with a handle to the full result.
- A small compaction library is applied only at boundaries the runtime owns (tool results it relays, transcripts it stores). Exact raw capture, durable storage and handle creation happen in one operation, and a lossy version is published only after that succeeds. It falls back to the original when a transform fails or is not smaller, never emits more than the raw output, and keeps failures and exit codes in full.
- External compressors and terse-style plugins installed in a user's harness are detected by `afw doctor`, recorded in the run report and excluded from workers unless an "efficiency profile" containing them is certified: paired off / on arms with the same pass bar, critical values (failing test, assertion, exit code) visible or retrievable, and a deliberately lossy compressor the matrix must catch. The permission-denial probes are run with the exact compressor and hook revision enabled, and the capability record is bound to that profile.

## 4. Workflow runtime

### 4.1 Script API and normative fixtures

A superset of the Workflow script API of Claude Code. Extra `agent()` options: `harness`, `profile`, `playbook`, `permissions`, `timeoutMs`; `model` may be written `harness:model`. Precedence is explicit option, then profile, then inherited setting. Profiles live in project config, for example `explorer = { harness: claude, model: opus, effort: xhigh }` and `validator = { harness: codex, model: gpt-6.2-astra, effort: xhigh }`.

```js
const found = await agent(explorePrompt, { phase: 'Explore', profile: 'explorer', schema: FINDINGS })
const verdicts = await parallel((found?.items ?? []).map(f => () =>
  agent(validatePrompt(f), { phase: 'Validate', profile: 'validator', schema: VERDICT })))
```

The contract is a normative fixture table that every release must pass, covering at least: pure-literal `meta` and phase matching; `agent()` returning text without a schema and a validated object with one; `null` on terminal failure or skip; `parallel()` as a barrier that never rejects and fills result slots in input order; `pipeline()` without a barrier, `(prev, original, index)` arguments, a thrown stage skipping only that item's remaining stages, an ordinary `null` stage value passing through; caps (`min(16, CPUs − 2)` concurrent with excess calls queued, 1,000 agents per run, 4,096 items accepted and 4,097 rejected with an explicit error); an invalid schema failing before dispatch; child workflows sharing concurrency, agent count, abort signal and budget, one nesting level; `args` passed verbatim; banned nondeterminism; model and effort inheritance. When neither `model` nor a profile is given, the agent inherits the host session's model if the host provides it, otherwise the configured default profile; an explicitly selected profile always wins over host inheritance. The run report states which rule applied. Each fixture states its input, the expected value or error and the expected side effects; the table is a deliverable of the Phase 1 spec and a release gate.

### 4.2 Drivers and capability records

| Harness | Primary driver | Fallback | Model / effort | Structured output | Unattended auth |
|---------|----------------|----------|----------------|-------------------|-----------------|
| Claude Code | `claude -p --output-format stream-json --verbose` | ACP adapter `claude-agent-acp` | `--model`, `--effort` | native `--json-schema` | own login for local single-user runs; API key in CI |
| Codex | `codex exec --json`, then `codex app-server` | ACP adapter `codex-acp` | `-m`, `-c model_reasoning_effort=` | native `--output-schema` | ChatGPT login locally; API key in CI |
| Antigravity | `agy -p --output-format stream-json` | `agy acp` | `--model`, `--effort` | native `--json-schema` | API key or eligible Enterprise only (consumer plans exclude wrappers) |
| OpenCode | `opencode acp` | `opencode run --standalone --format json`, HTTP server | ACP: advertised `model` and `effort` options, verified before prompting; CLI: `provider/model#variant` | result tool → repair | provider keys or supported subscriptions |
| Pi | `pi --mode rpc` | `pi --mode json`, an ACP adapter | `--model`, `--thinking` | terminating tool / result tool | provider keys |
| Hermes | `hermes acp` | `hermes chat -q --oneshot --format stream-json` | `-m`, `--provider`, `--reasoning` | result tool → repair | provider keys |
| Copilot CLI | `copilot -p --output-format json` | `copilot --acp` | `--model`, `--effort` | result tool | Copilot subscription |
| Other ACP agents | `acp-generic` | — | config options by category | result tool | per agent |

A capability record exists per (driver, adapter version, model, host OS, policy) and holds: structured output (native / tool / repair), effort levels, usage accounting (exact / admission-only / estimated), cancellation (confirmed / best-effort), session resume, MCP injection scope (per run / shared config), and enforcement level for each permission (OS sandbox / tool policy / none). States are `observed`, `unsupported`, `auth-required`, `untested`, filled by conformance probes, not by documentation. The credential source and billing principal are recorded per transport; a fallback driver never silently switches credential route. The harness-tools registry (tool names, parameters and behavioural differences per harness, version, OS and mode) is filled by the same probes and carries a provenance field.

### 4.3 Permissions and isolation

- The caller's grant (`read-only | workspace-write | full`, tool allow / deny lists, network) is the upper bound for the script, its child workflows and any fallback driver. Scripts may narrow it, never widen it.
- Grant issuance: at every run-creation route (CLI, MCP, library) the grant is the intersection of trusted evidence of the current caller's own grant, the project policy and the requested grant. Flags and requests can only narrow it, and a run started from inside a worker inherits that worker's ceiling. If a host cannot convey its caller's effective grant, the connection is bound to an independently enforced ceiling or the route is refused. The supervisor binds the result to an unguessable run capability that every control operation, result read and full-result handle requires. Phase 0 proves it: a read-only caller under a write-enabled project cannot write through child runs, even inside the workspace.
- Two differently authorized workers under one OS login cannot be separated by file permissions alone. Restricted workers therefore run inside an OS boundary whose file view excludes the run store and other runs (a harness sandbox, a container or WSL2, or a low-privilege account), and the browser control endpoint is reachable only from inside that boundary. Where no such boundary exists, the restricted route is refused.
- The grant travels with the step: it applies to the actual executor process, client-side callbacks, MCP tools the runtime injects, fallback drivers and reads of cached results. Control clients receive run-scoped authority, so two differently restricted runs under one OS account cannot read or control each other. Windows probes go through the real execution path: a prohibited write, prohibited network access, and cross-run control denial.
- Each permission in a grant names the enforcement level it requires. If the selected worker's capability record cannot meet it, dispatch is refused with a typed error. Harnesses whose shell runs with the host user's full authority are eligible for restricted grants only inside an OS isolation boundary (container or sandboxed user); otherwise they run `full` grants only.
- ACP permission requests are answered by selecting an agent-offered option consistent with the grant; if none exists the request fails closed. Every pending request has a timeout.
- The runtime creates git worktrees itself (`git worktree add -b`, never `-B`), records ownership and base commit before dispatch, syncs `cwd` and `PWD`, commits successful writer output and removes clean worktrees. Merging is explicit.
- A fresh session or thread per agent, and an isolated browser session per worker.
- Workers start from a verified profile: MCP servers, hooks, permission settings and provider overrides inherited from the user's harness configuration are stripped or recorded. A command-rewriting hook found in a worker's configuration is a policy violation unless the efficiency profile that contains it is certified. A configuration preflight is not accepted as proof of a sandbox; the probe runs through the real execution path.

### 4.4 Journal and replay

- Before dispatch the journal records: logical call identity (position in the script's call structure), script and `args` identity, resolved execution inputs (prompt, options, driver and version, model, effort, attachments), operation id, worktree ownership and base commit.
- After settlement it records: validated result or failure, usage, native session id, branch and commit, side-effect status, and the settlement order visible to the script. Replay reproduces that order.
- Strict prefix: the longest unchanged prefix returns cached results; the first changed call and everything after it run live.
- A dispatch whose outcome is unknown after a crash or disconnect is "pending reconciliation"; side-effecting steps are never retried blindly. A result enters the cache only after full schema validation.
- One owner per run: takeover is by lock with durable state transitions, so two concurrent `resume` attempts cannot both recover a run. The backend handle is persisted as soon as it exists, and a pre-assigned idempotency key is used where the harness supports one. A pending write is reconciled only from defined evidence (branch, commit, receipt); effects that cannot be reconciled stay blocked for explicit resolution.
- Required tests: duplicate prompts with different answers; a race won by the second-listed call; an edit in the middle invalidating the suffix; a changed writer followed by an unchanged reader; a crash after the effect and before settlement followed by simultaneous resume attempts; interrupted runs replaying with zero repeat dispatches for durably settled calls.
- Paths are Windows-safe; run state lives under the work root.

### 4.5 Budget

- **Workflow-compatible contract** — offered only for a host integration observed to supply a stable turn identity and current output-token accounting. One admission authority per turn is shared by the host loop, all sibling runs and their children; usage sources are deduplicated; accounting must be complete for the host and every admitted worker; once `spent()` reaches `total`, further `agent()` calls throw. With no target, `total` is `null` and `remaining()` is `Infinity`.
- Replay feeds the recorded budget observations through the cached prefix and applies the live ledger only to new work, so earlier control flow is reproduced. What standalone mode does on telemetry loss is fixed before dispatch.
- **Standalone contract** — the runtime owns a ledger for the run only; the run report says so.
- In both: the unit is output tokens; cumulative counters are charged by delta; cost, context occupancy and provider token categories are tracked separately; missing telemetry is recorded as unknown; "refuse the next call" is distinguished from "stop generation already running", and each driver declares which it supports.

### 4.6 Structured output

Native flag where the driver has one; otherwise a result tool served by the runtime over MCP, bound to one run, step and attempt (late or conflicting submissions are rejected, and the runtime verifies the tool is callable in the child before relying on it); otherwise extract, validate and repair in the same session. Schema adaptation happens at the driver boundary; the decoded value is validated against the author's schema, with tests for absent properties, explicit `null`, coercible strings and refusals. A step may also settle as `needs-input` when the worker lacked information only the user has; the runtime returns that to the entrypoint instead of letting the worker guess.

### 4.7 Run ownership and exposure

- A run supervisor process owns the run from start to end, independent of the client that started it. Run state lives in `<work root>/runs/<run id>/`.
- Clients (CLI, MCP server, library) are thin: they find runs through the on-disk registry and talk to the supervisor over a local control channel restricted to the same OS user. Prompts, raw transcripts and full-result handles are read through that channel with the run capability; on-disk run files are outside the file view of restricted workers.
- CLI: `afw run | status | result | stop | resume | doctor | gc`. MCP: `workflow_run` returns a run id immediately; `workflow_status`, `workflow_result { wait }` with progress notifications, `workflow_stop`, `workflow_guide`. Library: `run()` returning `{ runId, promise, events, stop }`.
- `afw doctor` reports installed harnesses, versions and credential source per transport, returning `unknown` or `auth-required` when it cannot establish them; it never reads credential files.
- Retention: raw transcripts and run state have a configurable expiry; `afw gc` never collects a run that is running, paused or awaiting reconciliation.

### 4.8 Sandbox and pattern library

- Scripts run in QuickJS-NG compiled to WASM (real isolation, memory and interrupt limits); a hardened `node:vm` engine is opt-in for debugging trusted scripts.
- A pattern library ships as saved workflows and authoring guidance: adversarial verify, perspective-diverse verify, judge panel, loop-until-dry, completeness critic, cross-model validate, advisor-executor.

### 4.9 Why the runtime is owned

The runtime is built in this repository instead of being adopted from an existing engine.

- Existing workflow engines for coding agents were measured against the contract in section 4.1 and none met it on every driver. Typical gaps: no effort or budget control, isolated worktree edits discarded, a whole run halted by one schema failure, non-contiguous reuse of results on resume, a script sandbox that is not a security boundary, and reliance on a single transport.
- The runtime is the core of the product: consistency, replay, budgets and permissions all depend on its exact behaviour, so that behaviour has to be specified and tested here.
- The driver seam stays under our control, so an external engine or protocol client can still be wrapped as a driver later.

### 4.10 Progress display

The runtime renders progress; harnesses relay it verbatim, so the same run looks the same everywhere and no model composes its own status text.

- The supervisor renders one status card per run (entrypoint, run id and plan; a line per task — harness, model, effort, elapsed, state and the current file or action; the stages still to come; the budget; the active worktrees; the blocked count). It is always retrievable through authenticated `afw status` and `afw watch`; automatic posting into the host chat at phase changes and completion is promised only on hosts that demonstrate that channel, which is a capability probe.
- When a run waits for the user it reports what is awaited — an approval at a named gate, or a `needs-input` question — with the evidence so far. Approval is bound to a trusted human, the run, the pending gate and the exact revision; `needs-input` has an explicit answer operation; skip, stop and transcript reads are bound to the run authority, because knowing a run id is not authority over it.
- `afw watch` in a separate terminal shows the same tree live, with skip-agent, stop-run and open-transcript controls. On a host with no progress channel nothing is lost: the card is read through status and watch.

## 5. Plugins, entrypoints, playbooks

### 5.1 One plugin, twelve packs

`afw` is a single plugin. Entrypoints, the runtime integration and the MCP endpoint exist exactly once; domain content lives in packs that `setup` switches on per project.

| Pack group | Packs | Tool families (off until enabled) |
|------------|-------|-----------------------------------|
| Engineering | `software`, `game`, `security`, `docs` | engine-jobs; security (scope guard, scan ledger); vuln-intel |
| Creative | `video`, `audio`, `design` | media-worker; provider-registry; consent-provenance; render-preview |
| Business | `social`, `seo`, `office`, `report`, `productivity` | seo-crawler; publish-gateway; render-preview |

A pack that is off costs nothing at run time: its hooks exit immediately, its tool families are not listed, and its playbooks are not loaded. Mandatory stages never depend on an optional pack: the checks every pipeline promises (verification, security review of code diffs, secrets check, supply-chain audit before installing third-party components, approval gates) ship in the core and are always on. `setup` and the catalog hold a dependency map of required stages and shared tool families. A route whose required pack is disabled, or absent from this edition, returns `blocked` and says which of the two; a shared family stays available while any enabled pack needs it; each edition's inventory is bound to its release and certification evidence. Native LSP configuration ships as optional per-language add-ons generated from the LSP registry, because a language server only makes sense where its binary is installed. If a host's install scanner or an organisation's policy rejects a pack, the generator can emit an edition without it; the source stays one tree.

### 5.2 Entrypoints

The model-visible skills are nine entrypoints. Each description puts its trigger in the first 60 characters and lists the kinds of request it covers, so a task stated without a command still reaches the right entrypoint.

| Entrypoint | Stages | Notes |
|------------|--------|-------|
| `setup` | probe → choose packs and model profiles → install what is missing → write config | works on an empty or an existing repository (see below) |
| `brainstorm` | clarify → parallel research with independent validation → approaches (judge panel) → spec → approval → plan → approval → hand-off to `implement` | dialogue. Spec and plan are each reviewed by another model family before their gate. It can stop after research (a cited report) or after the approved spec (section 5.3) |
| `implement` | execute the approved plan with parallel workers (code in worktrees; documents, media and other artifacts in job folders) → review or critique by another model family, including a security review of code diffs → verify (checkers, tests, renders) → ship or publish behind approval | takes the plan from `brainstorm`. Because the plan is a file, it can be resumed in a later session or on another harness |
| `rewrite` | inventory and understand the existing thing (parallel readers) → capture its behaviour or meaning (characterization tests, golden outputs, outline) → target spec and plan with parity criteria → approval → transform in parallel slices → parity check of old against new by another model family → cut over behind approval | turns something that exists into a new form while preserving behaviour or meaning: port, migrate, modernize or re-architect code; upgrade an engine or framework; restructure, translate or repurpose content. After approval it uses the same execution stages as `implement` |
| `fix` | reproduce → diagnose (parallel hypotheses) → patch → verify → ship | hotfix mode for live incidents: smallest safe patch on the release branch, expedited gates, immediate release, automatic follow-up task for the full fix |
| `audit` | scope → parallel finders by dimension → validation by another model family → prioritized report → hand-off to `fix` or `brainstorm` | examines what already exists: code, security, SEO, docs, design, accessibility, third-party skills / plugins / MCP servers |
| `tech-debt` | map the system (parallel readers per subsystem) → write the architecture documentation as it is (context, components, data flows, dependencies, decisions found, diagrams as code) → every claim checked against the source by another model family → debt register (evidence, impact, effort, risk) → prioritized paydown plan → approval → hand-off to `rewrite`, `fix` or `brainstorm` | makes an existing system understandable and plans the paydown. Differs from `audit`, which measures against a standard and reports findings. Outputs live under `docs/architecture/` and can be published like a spec; debt items can be published as tickets |
| `optimize` | metric and baseline → candidates → paired measurement → keep only improvements → report | performance, token cost, SEO, playbook quality |
| `help` | — | status of runs, what is waiting for the user (approvals, needs-input), next step, which entrypoint fits |

New work enters through `brainstorm` and is carried out by `implement`. Work that starts from something existing and must keep its behaviour or meaning enters through `rewrite`. `brainstorm` scales down: for a small, unambiguous request it confirms a one-step plan and hands off at once. Stages are addressable: an entrypoint can stop before a stage (for example `implement` up to verify) and be resumed at it later. Pipelines scale to the task: a plan step that maps to a single playbook runs that playbook and its checker; larger plans fan out. Approval stages are never skipped. A quick standalone review is `audit` routed to a single playbook for the supplied diff or file. `implement` can adopt an artifact built elsewhere through a one-task plan that records its identity, provenance and the review or verification evidence still missing before anything is published.

`rewrite` captures the existing thing from whatever sources apply, and combines them: source code (a structure map, characterization tests, golden outputs); a running web application or service (route inventory, accessibility and DOM snapshots, screenshots, API contracts inferred from traffic, recorded user flows); a desktop, mobile or compiled application (features, data formats and API surface, through the reverse-engineering MCP server); and documents or media (outline, structure, timing). Black-box inspection of a running product runs only against a target the user owns or is authorized to inspect — the same authorization assertion as active security testing — and whatever is captured becomes the parity tests the rewritten result must pass.

`setup` has three scopes and is safe to re-run; `afw doctor` is its check-only form. **Machine** (once): harnesses, credential sources, tools, model profiles, work root. **Existing repository**: a read-only onboarding pass first — stack, engine, package managers, CI and test commands, existing agent configuration (context files, skills, hooks, MCP servers), existing version pins (which win over pack baselines), a docs lock derived from the lockfiles — then a report of what it found and proposes. It never re-scaffolds; adding a missing piece such as a pipeline or a design style is a separately approved addition with an explicit file list, and discovery itself stays read-only. It writes only its own configuration, after approval, and flags hooks or tools that would interfere with workers.

**Empty repository** — `setup` initialises a real project, not just configuration. Because models invent packages, use stale versions and vary between runs, the scaffold is produced by a deterministic generator rather than written by a model, and a model fills only declared text slots. The flow: probe → choose the project kind and starter (an approved spec from a prior `brainstorm`, with its recorded seed state, is itself an initialization input whose files and history are preserved; an unknown stack goes to `brainstorm` first) → resolve tool versions from registry data at generation time, past a short post-release cool-down, recording checksums → preview, bound to the starter, template, resolved tool artifacts, options and destination state, with approval → generate in an isolated git repository with a populated index and record the untouched tree in the journal as the pristine base → fill the declared text slots and journal the accepted text → generate any approved CI files → verify the final tree → promote exactly those bytes after re-checking that the destination has not changed since the preview → optional remote creation, first push and branch protection, each behind its own approval. Resume replays from the recorded inputs and accepted text, and any omitted optional check is recorded as such. A starter is a playbook with a `starter.afw.yaml` contract and lives in its domain pack; the shared baseline, the version resolver and the remote steps live in the always-on core. Starters are tested by comparing tree hashes across harnesses and models, where only the text slots may differ.

A project with a user interface also gets a **design style** at initialisation: `design/style.tokens.json` (the values, in the W3C design-token format, with per-medium groups for documents, slides, video, social and game), `DESIGN.md` (intent and rules, in the open DESIGN.md format, its value tables generated from the tokens and checked against them), and `design/style.lock.json` (seed, pool revisions and file digests). A script deals the archetype, palette and type pairing from our own curated pools from that seed, so the same seed gives identical token files on every harness and model; a model writes only the prose and may not introduce literal values. The style is built from a neutral archetype, or through `rewrite` from the user's own existing product — never from another organisation's brand identity. The design pack owns these files, and the software, office, social, video, docs and game packs read them so one project looks consistent across every medium. `design-style-check` verifies structure, the token schema, token-to-document sync, contrast and target size, scales, the motion budget, font licences and per-medium limits (broadcast safe areas, caption limits, minimum text sizes for television and consoles). Design-style certification is split: the scripted token files must be byte-identical, accepted model prose is replayed from the journal, and fresh prose is judged on meaning.

**CI/CD** is generated when wanted, from one provider-neutral description whose commands also run locally. The generated pipeline runs format, lint, type check, test and build behind one aggregate required check, pins its actions, uses least-privilege tokens, and keeps release and deployment behind approval. Its one mandatory security gate is the core `pipeline-check`, for which `afw audit --static` is an exact alias (same inputs, checks and exit statuses). Offline validation and verified enforcement are recorded separately: the pipeline is validated offline before `setup` reports done, but delivery stays disabled until the authenticated provider route confirms that release and deployment actually require approval for the intended account, environment and ref. The secrets and variables the user must add are listed by name and their presence is checked from metadata only, without reading them. The same generator adds a pipeline to an existing repository that lacks one.

Security work through `audit` has three depths. **Static and passive** review (code audit, secrets, dependencies and SBOM, infrastructure-as-code, threat model) runs with no special gate. **Supply-chain audit** covers third-party skills, plugins and MCP servers before installation (section 10). **Authorized penetration testing** is the active depth: it runs only against a target the user owns or is contracted to test, and only after a machine-readable engagement scope (`engagement.afw.yaml`: targets, exclusions, time windows, rate limits, allowed techniques, data handling, contacts, stop conditions) and the user's authorization assertion are recorded. Its flow: resolve and pin the scope → passive reconnaissance → discovery (ports, services, technology, TLS) → known-issue scanning → an agent stage for what scanners cannot find (access control, authentication, business logic, multi-step flows), using engagement-owned test identities and an approved access matrix → confirmation of each candidate by another model family with a minimal proof that changes nothing → scoring and a report → hand-off to `fix`, then retest. Every planned check produces a coverage record against its target or identity pair — pass, fail, not-applicable or not-tested, with an explicit reason for the last (refused, access denied, unknown provider outcome, or confirmation unavailable) — and findings link to it; supported findings export as SARIF while the full coverage record is kept for the report and the retest. Findings map to OWASP Top 10 and the API and LLM lists, CWE (with versioned testing-guide ids) and CVSS 4.0. The methodology, tooling and safety boundary are in section 10; the numeric limits are configurable defaults the engagement owns, and anything that could disrupt or damage a third party stays off until the engagement turns it on.

How an entrypoint runs:

1. It gathers the minimum input (or reads it from the failing test, issue or file given).
2. A routing script — not model judgement — selects pack, playbook, pipeline and model profiles from the request and project type.
3. It launches the pipeline through the runtime and follows progress.
4. The playbook checkers validate the result against the contract.
5. It presents result and evidence and names the next step.

`setup`, `brainstorm` and `help` are dialogues in the main session that call workflows for sub-steps. Without the runtime, a playbook runs inline only when its invocation policy allows it. The policy declares which guarantees must exist before the first effect (approval, cross-model review, isolation, spend reservation). If the host can supply them, inline work proceeds and the result is marked "not cross-model verified"; protected effects always go through the approved gateway; if a mandatory gate is unavailable the entrypoint returns `blocked`. `verified` is accepted only from a checker receipt bound to the playbook revision and the actual artifact or effect.

Entrypoints find playbooks through one generated catalog inside the plugin, keyed by logical playbook id (`pack/playbook`) and revision, giving the host-legal name (`pack-playbook`), the playbook, variant, checker and workflow resources, the required tool families and the invocation policy. Resolution works identically through the runtime, the MCP tool, a bundled script and direct file reading (byte-parity tested), so it also works without the runtime. A pack that is switched off yields `blocked` with the instruction to enable it; an ambiguous request is asked back to the user (`needs-input` inside workflows).

Only the nine entrypoints are registered as model-visible skills. Where a harness can hide skills from the model index, each playbook is also a user-invocable wrapper with a host-legal unique name; elsewhere playbooks are reached only through the catalog. Hermes does not list plugin skills in its automatic index, so its target installs the entrypoints through an indexed, write-protected route that a fixture must prove. An optional session bootstrap introducing the entrypoints is switched on or off in `setup`; like all our instruction text it uses plain, non-coercive wording, because registry scanners rate coercive phrasing and override-style tags as prompt injection.

### 5.3 Spec, plan and tasks

`brainstorm` produces up to two artifacts, each behind its own approval gate.

| Artifact | Answers | Content |
|----------|---------|---------|
| **spec** | what and why | problem, goals and non-goals, users, requirements, chosen approach with rejected alternatives, decisions, acceptance criteria, risks, open questions. The template follows the pack (product requirements for software, game design for games, creative brief and script for media, report brief, engagement scope for security), and a project may title it as it likes — for example "PRD" |
| **plan** | how and in what order | **tasks** written for the weakest plausible executor: context, steps, verification command, done criteria, dependencies, parallel lanes, the playbook and model profile each task uses. One human-readable document and one machine-readable task list are generated from the same source; `implement` consumes the task list |

- **Stop points.** After research (a cited report), after the approved spec, or after the approved plan. At the spec gate the entrypoint asks whether to continue to the plan; the default is set per project. A plan can be produced later from an approved spec; if the spec changed since approval, the change is shown and re-approval is required.
- **Local files are the source of truth**: `docs/specs/<date>-<slug>/spec.md`, `plan.md` and the task list, with revision, approval and remote links recorded beside them. Approval is bound to the spec revision and the canonical digest of the task list; tasks carry stable ids, dependencies, resolved playbook revisions and completion receipts, so another session or harness can verify the plan and resume it.
- **Publishing is optional and set per project.** The spec goes to a document system (Confluence, Notion). The plan goes to a tracker (Jira, Linear, GitHub Issues) as one parent item with one **ticket** per task, carrying dependencies and a link back to the spec. Publishing runs from the main session through the document and tracker MCP servers already connected to the user's harness; the framework holds no tokens. Publishing follows the journal rules of section 4.4: intent is persisted per spec, plan and stable task id before each write; an uncertain create is reconciled (through the connector's idempotency key, or by finding the stamped item) before any retry; updates are conditional on the last seen remote version where the connector supports it, and a conflicting or unprovable write is blocked and shown as a difference to resolve. Approval binds the exact revision, account, destination and visibility; a bounded standing approval can cover routine status updates. When a connector is unavailable, for example in a headless run, approved local work is kept and the publish is queued — never dropped and never silently skipped.
- **During `implement`**, task status flows to the tracker (started, in review, done, blocked, with evidence links), and changes people made in the tracker (closed, re-prioritized, re-assigned) are read before work starts.

### 5.4 Playbook anatomy (source)

`playbook.afw.yaml` (identity, version, inputs, output contract, evidence level, invocation policy) · `PLAYBOOK.md` (stable steps, "Not for" clause, gotchas, dated version notes, final check) · `variants/` (steps by harness, OS, shell, engine, surface) · `scripts/` including `check` · `references/` · `evals/`. Pack level: `roles/`, `workflows/`, `knowledge/`, `hooks.afw.yaml` + `hooks/*.mjs`, `mcp.afw.yaml`. Generated per harness: the catalog, wrappers whose folder name equals their host-legal name, invocation metadata, role files, hook registrations, MCP declarations.

### 5.5 Catalog (everything is in scope)

Core checks (always on, not part of any pack) — verify, diff-security-review, secrets-check, supply-chain-audit, pipeline-check (a headless static CI command backed by named core checks, with a failing exit status when a required check is incomplete), approval gates, and the project-scaffold baseline, the version resolver, and the design-style schema, curated pools, generator and `design-style-check` that `setup` uses; the richer design playbooks stay in the design pack, so a software starter can initialise and run its generated CI with the design and security packs absent.

Engineering packs
- **software** (19) — spec-driven-change, code-review, test-strategy, ci-failure-triage, incident-debugging, browser-verification, diagnostics, api-contract, database-change, codebase-migration, characterization-tests, port-or-upgrade, architecture-map, debt-register, infra-as-code, frontend-from-design, project-starter, ci-pipeline, release-delivery. Roles: implementer, reviewer, test-engineer. Workflows: migrate, ci-triage, map-architecture.
- **game** (20) — engine-setup, engine-upgrade, design-brief, design-docs, run-and-observe, balance-sim, asset-pipeline, perf-profile, localization, release-publish, roblox-project-setup, roblox-typecheck-lint, roblox-test, roblox-publish, godot-project-setup, godot-test, godot-export, unity-pipeline, unreal-pipeline, ci-pipeline. Roles: game-designer, gameplay-programmer, engine-specialist, qa-playtester. Workflows: playable-slice, balance-sweep, playtest-fix-loop.
- **security** (21) — engagement-scope, code-audit, diff-review, finding-validate, fix-and-verify, security-policy, sast-scan, secrets-scan, dependency-sbom-audit, threat-model, vuln-triage-intel, iac-cloud-posture, web-api-dast, reverse-engineering, dfir-triage, agent-supply-chain-audit, compliance-mapping, recon, network-scan, web-pentest, api-pentest. Roles: analyst, auditor, investigator, threat-modeler. Workflows: security-audit, deep-security-audit, security-diff-review, fix-verify, triage-findings, threat-model-review, pentest.
- **docs** (12) — diataxis-audit, readme, api-reference, diagram-as-code, lint, changelog-release-notes, site-setup, adr, llms-txt, doc-test, i18n, codebase-explainer. Roles: technical-writer, docs-reviewer. Workflows: docs-audit, api-docs-sync.

Creative packs
- **video** (11) — media-probe, transcode-reframe, captions-subtitles, talking-head-cut, platform-export, render-qa, highlights-shorts, motion-graphics, generative-video, likeness (gated), nle-bridge. Roles: video-editor, media-qa-reviewer. Workflows: batch-cutdowns, caption-qa.
- **audio** (11) — loudness-normalize, transcribe-diarize, voiceover-tts, voice-clone (gated), speech-cleanup, mix-and-duck, podcast-production, stem-separation, music-sfx, analysis, daw-bridge. Role: audio-engineer. Workflows: podcast-master, batch-normalize.
- **design** (16) — brief, tokens, visual-direction, web-page, ui-review, accessibility, motion, motion-review, stress-test, variants, critique, logo, brand-identity, icons, ux-copy, taste-rules. Roles: visual-designer, design-critic, accessibility-auditor. Workflows: design-critique, variants-tournament, logo-concepts, ui-polish-loop, motion-audit, brand-rollout. This pack owns the brand and UI design tokens that software, office, social, video and docs read.

Business packs
- **social** (9) — post-composer, content-calendar, repurpose, schedule-post, analytics-report, platform-compliance, publish-direct, community-inbox, listening. Roles: strategist, copywriter. Workflow: campaign-pack.
- **seo** (10) — technical-audit, core-web-vitals, search-console-insights, structured-data, keyword-serp-research, content-brief, ga4-report, sitemap-robots-hreflang, ai-search-visibility, monitoring. Roles: auditor, content-strategist. Workflows: site-audit, content-gap.
- **office** (11) — docx, xlsx, pptx, pdf, doc-convert, brand-kit, markdown-slides, typst, mail-merge, cloud-office, office-doctor. Role: document-builder. Workflow: document-build-review.
- **report** (11) — brief, data-to-report, chart, html-to-pdf, status, qa, incident-postmortem, pentest, audit, research, executive-summary. Roles: analyst, fact-checker. Workflow: data-report.
- **productivity** (12) — setup, daily-plan, weekly-review, meeting-notes, task-capture, handoff, inbox-triage, meeting-prep, standup-update, decision-log, grill-plan, notes-vault. Role: chief-of-staff. Workflow: weekly-review.

Totals: 1 plugin, 12 packs, 9 model-visible entrypoints, 163 playbooks plus the core checks, 27 roles, 31 domain workflows plus the core pattern library (cross-validate, research-sweep, advisor-executor, judge-panel, loop-until-dry) and one pipeline per entrypoint, 1 MCP endpoint with 10 tool families, about 28 LSP entries. Playbook ids are unique as `pack/playbook`.

External integrations are declared as pinned prerequisites and never bundled: a browser-automation CLI built for agents as the default browser driver (with Playwright for tests and Chrome DevTools MCP for performance work); GitHub and error-tracking connectors; the Godot and Roblox Studio MCP servers and the engines' own toolchains (Rojo, luau-lsp, selene, StyLua, the Godot CLI); static-analysis, secret and dependency scanners (Semgrep, gitleaks, osv-scanner, trivy); ffmpeg, whisper.cpp and a local text-to-speech model; scheduler and platform connectors; analytics and search-console connectors and Lighthouse; LibreOffice, Pandoc, Typst and Quarto; Vale, lychee, Mermaid and D2; Confluence, Notion, Jira, Linear, GitHub Issues and Slack through the MCP servers the user has connected.

Domain principles: game work is playable-first, and Roblox and Godot have their own correctness-critical playbooks built on the real toolchains; security review is agentic source review with an evidence contract (source, control, sink, counterevidence; dispositions; suppression only on counterevidence), sealed by the host; video and audio own the ffmpeg editing verbs and hand motion graphics to dedicated tools; design quality is mostly checked by script, with a vision-capable critic from another model family and human checkpoints for the rest; reports require every number and citation to be traceable.

## 6. The MCP endpoint and the MCP kit

`afw` exposes one MCP endpoint in front of isolated tool-family processes.

| Tool family | Purpose | Used by |
|-------------|---------|---------|
| workflow (always on) | run / status / result / stop; catalog and instruction selector | all |
| engine-jobs | thin adapter over each engine's own job interface: headless build, test and execution jobs; a job-result contract that separates job success from test success; locks and a cloud rate limiter; save and publish are distinct operations, each bound to the approved bytes, destination and account | game |
| security | scope guard, scan ledger and seal, evidence with hashes — authoritative only for calls routed through it | security |
| vuln-intel | cached, rate-limited vulnerability lookups with receipts | security |
| media-worker | job lifecycle, typed probe / loudness / caption outputs, artifact store | video, audio |
| provider-registry | capability and tier → model, price, schema; quotes with the actual inputs and atomic spend reservation | video, audio, design |
| consent-provenance | consent ledger, provenance signing, AI-disclosure fields | video, audio |
| render-preview | convert documents; render pages, charts and diagrams to images inside network and filesystem boundaries | office, report, docs, design |
| seo-crawler | resumable crawl jobs and a queryable crawl store | seo |
| publish-gateway | approval bound to account / content revision / media / visibility / schedule; operation intent, idempotency and receipts; rate and spend ledger. It holds connection references only — the write is performed by the user's authenticated connector or vendor tool | social, game |

The endpoint process holds no secrets. Families that handle untrusted content (renderers, crawlers) are isolated from families that hold authority (signing, publishing approvals, spend). Credentials stay with the user's authenticated vendor process or connected service: the framework stores a connection reference, the approved account and destination, the operation intent and the receipt, and the authenticated route performs the write or the paid call after the gate has checked that binding. A route that cannot establish the approved account blocks before dispatch. Family enablement and connection references are scoped to the project and the caller, and authorization is checked on every call. Toggling a family announces a tool-list change, and a client that calls a stale tool gets a typed error. A job ledger on disk lets in-flight jobs survive a family crash and restart; submit intent is persisted before dispatch and the provider request id as soon as it arrives.

MCP kit rules: one typed contract registry generates the MCP tools, CLI commands, docs and error schema; each tool declares its effects and annotations are computed from them; one error envelope with a required remediation action; an outcome taxonomy with separate schemas for evidence, administrative results and failures; argument aliasing for common model mistakes; answers never wait on long work (jobs return handles); mandatory server instructions; results summary-first under a size budget with paging; "missing coverage is unknown, not absence"; target-derived text is marked untrusted; input schemas and tool names stay inside a portable dialect checked in CI; servers are published as exact-pinned packages with the credential source, prerequisites and channel declared per family; drift checks on every generated artifact.

## 7. LSP

- `lsp/registry.yaml` is the single source: language → server, install recipe, licence, file extensions, init options.
- Generated natively where the harness supports LSP (Claude Code, Copilot CLI, Hermes). Elsewhere: an MCP bridge (referenced, not bundled, when copyleft) or the `software/diagnostics` playbook that runs the compiler / linter CLI. Configuration acceptance and actual launch are tested separately.
- `afw lsp doctor | install` checks or installs servers and never bundles binaries.
- General: TypeScript, Python, Go, Rust, C/C++, C#, Java, Kotlin, PHP, Ruby, Swift, Lua, Bash, PowerShell, SQL, YAML, JSON, TOML, Dockerfile, Terraform, HTML/CSS, Markdown. Game: GDScript (through our TCP-to-stdio bridge), Luau, C# for Unity / Godot, clangd for Unreal, GLSL / HLSL / WGSL.

## 8. Packaging and distribution

Source (`plugins/`) is never installed directly. `afw build` writes install roots under `targets/`; CI fails on drift. Loader contract per host — each row is proven by fixtures that use distinguishable values to show which configuration won, that a required header arrived, and that a hook fired exactly once from a path containing spaces:

| Host | Install root | Selected manifest | MCP declaration | Hooks |
|------|--------------|-------------------|-----------------|-------|
| Claude Code | `targets/portable/<plugin>/` | `.claude-plugin/plugin.json` | `.mcp.json` | one generated hook file referenced explicitly |
| Codex | `targets/codex/<plugin>/` by default (in 0.172.0 the portable loader returned no hook sources); the portable route stays a candidate and the fixture decides per pinned version | `.codex-plugin/plugin.json` | declared in the native manifest | native hook registration, with trust and enablement steps documented |
| Copilot CLI | `targets/portable/<plugin>/` | root `plugin.json` (exact Agent Plugins 1.0.0 schema) | root `mcp.json` with its own schema | `com.github.copilot/hooks/hooks.json`; agents, commands, rules and LSP under `com.github.copilot/` |
| Cursor | `targets/portable/<plugin>/`, or a dedicated root if the fixture fails | `.cursor-plugin/plugin.json` | launch lines without plugin-root variables | Cursor format |
| Devin | `targets/devin/<plugin>/` | `.devin-plugin/plugin.json` | root `.mcp.json` | root `hooks.json` |
| Antigravity | `targets/antigravity/<plugin>/` | native `plugin.json` | `mcp_config.json` | root `hooks.json` |
| Hermes | `targets/hermes/<plugin>/` | `plugin.yaml` + Python module | registered by the module / config | Python hooks |
| OpenCode | `targets/opencode/<plugin>/` | package exporting `Plugin.define` | registration API | TypeScript hooks |
| Pi | `targets/pi/<plugin>/` | `package.json` with a `pi` key | registration API | extension events |
| Gemini CLI | `targets/gemini/<plugin>/` | `gemini-extension.json` | `mcpServers` in the manifest | `hooks/hooks.json` (the path Gemini loads) |
| Kimi | `targets/kimi/<plugin>/` | `.kimi-plugin/plugin.json` | `mcpServers` in the manifest | manifest hooks |

- Every shipped route has its install and enable steps, credential mechanism and unsupported components written down. Portable manifests cannot carry secrets: credentials come from the user's own host configuration or environment, and `setup` only records where they are.
- **Hook contract.** Behaviour is specified per event (session start, before a tool call, after a tool call, finish gate, sub-agent start) in one shared implementation. Each host gets an adapter that selects the root source, the supported events, the timeout and how a denial is expressed (on Antigravity, for example, a launcher relative to the working directory and the documented successful JSON denial). Subprocess adapters start plain `node`, never place a path in shell text, read stdin with a UTF-8 decoder (BOM stripped) and a self-exit timer, and write one JSON object synchronously. In-process adapters (OpenCode, Pi, Hermes) call the same implementation through the host plugin API. Among hosts that share an install root, no hook file uses a name another host auto-loads. A hook counts as working only after an observed effect on the installed artifact, after trust and enablement — the fixture must see the prohibited action stopped. Because a host hook can fail open, every mandatory rule is also enforced at the executor or gateway; hooks give early feedback, not the guarantee. The shared outside-worktree hook can also leave a consultation record: when the environment variable `AFW_HOOK_CONSULTATION_FILE` names an existing regular file, it appends one bounded JSON line per decision (the handler, the decision, the first affected path as given, the resolved paths it judged) — append only, never creating or truncating a file, and a failed append never changes the decision or the hook's output. The record is written by the hook's own principal, so it is evidence only together with operating-system facts about the same target, never on its own.
- **Instruction-contract lint.** When a tool contract changes, every instruction surface that mentions it must change in the same commit; generated modules are committed and checked by diff; no instruction text is fetched at install time.
- Each Hermes target is run through Hermes' own install scanner in CI; agent-facing documents in the security pack are written so they pass it.
- `targets/skills/` is a flat, explicit inventory for the `skills` CLI and `.agents/skills` installs; skill name equals folder name everywhere.
- Root marketplaces for Claude, Codex and Cursor point into `targets/`.
- Releases: one component for the plugin, one for the server package and one per LSP add-on, tags `<component>--v<semver>`, versions synced into every generated manifest, built from an immutable ref.
- Acceptance is tested on the installed artifact in an isolated home per harness, with checks derived from the components promised for that plugin and host, plugin-qualified role ids, a fixture credential delivered through the intended route, and two plugins installed together.

## 9. Quality pipeline

| Tier | When | What |
|------|------|------|
| 0 Static | every PR, free | strict frontmatter and schema validation, name = folder, description limits, size budgets, links, shell / PowerShell lint, secrets, licences, provenance of shipped examples and eval fixtures (original work only), pinned-knowledge hashes, instruction-contract lint, `afw build --check`, vendor validators, static risk scan |
| 1 Conformance | every PR, no model calls | install each target into an isolated home; loader-contract fixtures; MCP Inspector checks; runtime fixture table with fake harness CLIs; replay of recorded transcripts; every shipped reference artifact passes its own playbook's checker; context-footprint gate for the model-visible index |
| 2 Smoke | PR, changed packs only | one run per changed playbook on one model, deterministic graders |
| 3 Certification matrix | nightly and before release | every playbook × T1 harness × chosen models, repeated trials per arm, with-plugin versus without-plugin |
| 4 Optimize | weekly or on demand | description optimizer with train / validation / untouched-test split; a reflective body optimizer behind an adapter whose rollout dispatches the whole harness × model matrix, gated on (case × cell) pairs with repeated trials and no per-cell regression; a separate optimizer for MCP tool descriptions; the optimizer only proposes — the matrix decision is taken before any incumbent is replaced, and graders pass the optimizer an allow-listed transcript, never gold answers; output is a pull request with a schema-checked evidence bundle |

- One case format (`eval.yaml`) compiled to the `claude plugin eval` layout (format 1.1), to other native runners and to `afw` workflow jobs. One normalized transcript format; raw transcripts are kept beside it.
- Eval kinds: outcome, activation (graded as three observable events — the host selected the entrypoint, the routing script made its decision, the selected playbook revision was delivered — accepting host-native invocation or delivery evidence, with negative controls for a wrong router, preloaded content and a missing pack), routing (entrypoint → playbook, no model call needed for the routing script), action scope, parallel strategy, gold-from-history (cases mined from real repository history and pinned to immutable objects), seeded-defect recall and precision, anti-gaming, efficiency (paired compression off / on).
- Each grader returns pass / fail / unsupported / missing-evidence and is self-tested with a known-good and a known-bad reference before any paid run. Infrastructure errors, refusals and safety blocks are scored separately. Crashed cells count as failed.
- Both arms of a comparison are materialized through the same packager, in temporary directories outside any repository, with host context files and memory disabled; the pipeline must detect a seeded difference and report none for an identical-revision control. Model evals run under deny-by-default filesystem profiles that hide labels and graders.
- Change control for instructions: a change to an entrypoint, playbook or role merges only with a three-arm comparison (baseline, main, candidate) on a target case and a regression case.
- Generative media is certified at two levels: provider routes live, with judges and human review; playbooks across harness × model with deterministic graders against a fixture provider. Visual review goes to a worker verified to accept images. Shell-granting Claude evals run on WSL2 or Linux runners.
- Governance: one aggregated CI gate; risk tiers that fail closed; external integrations pinned by ref and digest and re-reviewed periodically; a "no uplift" rule rejects additions that do not beat the baseline.
- Security scanning of what we ship. Scanners sort content for review; none can certify it safe, so they gate together with review and never replace it.
  - Every pull request, offline and version-pinned: our own instruction lint (structural rules, coercive-language and override-tag patterns, unpinned launchers, registry-redirect files, inline programs), open-source skill scanners in their offline modes, an offline static MCP scan over generated tool lists, the Hermes install scan on the Hermes target, vendor plugin validation, static analysis, secret scanning and dependency scanning.
  - Nightly and before release, with our own keys: LLM-judge scanners and red-team runs against our MCP tool families.
  - At release only, opt-in: cloud scanners that upload content (some terms grant the vendor rights over uploads) and dependency-reputation services that receive manifests and lockfiles only.
  - After publishing: registry audit verdicts for every published skill are polled, and a "fail" is handled as an incident.
  - Findings from all scanners are merged into one finding schema with SARIF export. The scanners required for each lane and edition are declared before execution: a required scanner that fails, is skipped or cannot reconcile its inventory blocks the release, while an opt-in upload scanner that is switched off is simply not applicable. Every finding holds the release until it is fixed or an authorized reviewer clears it against the exact artifact and scanner revisions, with counterevidence and an expiry; the highest severity wins; a block imposed by a host's own installer cannot be cleared by us. Fixtures cover the full-size Hermes edition, a benign security-education text and a true positive. Each scanner sits behind an adapter with a versioned contract and fixtures (clean result, finding, partial scan, usage error, unknown schema). A pass requires the scan to be reconciled against the expected inventory of the generated package (skills, hooks, servers, tools, launch commands), and the offline advisory database is recorded with its digest and age. Allow-list entries live outside install roots and carry a reason, counterevidence and an expiry. Security-education text in the security pack is written to pass these scanners and is covered by fixtures.

## 10. Safety, licensing, authentication

- Least privilege is enforced at the execution boundary (section 4.3), not by a playbook or a single MCP server. Delegation to further agents is itself a permission.
- Authorized penetration testing (the active depth of `audit`) runs only with a recorded engagement scope and the user's authorization assertion. That assertion is how the user takes responsibility, and it is what separates authorized testing from an attack tool; the framework ships nothing whose default is to reach a target with no authorization record. The numeric limits (rate, concurrency, scan depth) are defaults the engagement can raise — the framework does not cap the user — but it does require the scope. The authorization is a human decision recorded by the runtime as an immutable receipt bound to the exact scope and re-verified on resume — never a model-produced field or an auto-answered permission prompt — and the scope names the authorized origins, paths, tenants and network destinations separately, because pinning an address does not by itself keep approved and excluded paths apart.
- Agents never compose a scanner command line. The security tool family exposes typed operations that a script renders into argument templates pinned per tool version, because dangerous capabilities hide behind ordinary flags and tool defaults are unsafe for production.
- Scope is enforced at an independently controlled boundary, not only in the wrapper. Active tools run inside an isolated scope cell (a network namespace or a VM; a VM or WSL2 on Windows) with default-deny egress, an allow-list resolved from the scope, a pinned resolver, rate limiting and a dead-man lease; worker agents stay network-off. Isolation is a runtime capability proven by evidence (worker tools, inherited MCP, host services, peers, platform), and an active profile stays disabled until that boundary is proven. A wrapper check or a packet capture does not by itself prove compliance, and traffic the boundary cannot inspect is recorded as unverified, never as pass. Before any live contact — discovery, scanning, the agent stage and `rewrite` black-box capture, inline or resumed — the route must prove it can enforce every applicable scope restriction (origins, paths, tenants, destinations) and refuse when it cannot; an `unverified` verdict after contact is too late. Harmful-action opt-ins, test identities, numeric limits and the validity window are each bound to the human receipt, and raising a limit changes only the rate under a newly approved scope — it never implicitly enables another technique.
- The engagement, not the run, is the unit of authorization and accounting: every live lease honours the engagement's current approval, remaining window and shared limits, and a stop or an expiry withdraws the boundary authority for in-flight work before contact is reported as ceased. Two concurrent runs and a resume after expiry are covered.
- Actions that could disrupt or damage a third party — denial of service, destructive payloads, mass targeting, detection evasion, and credential attacks beyond the agreed limit — are off by default and enabled only per authorized engagement.
- Rate budgets are separate for packets, new connections and application requests, each with burst and per-target semantics, shared across all parallel workers; each checker measures the quantity its policy promises.
- Credentials stay in the user's authenticated process. Evidence passes a redaction boundary before any framework-owned write: the compaction library of section 3.3, the journal, transcripts, status cards, models and reports all receive only a credential-free, independently checked projection, and if a safe projection cannot be produced the step returns an error and an opaque reference the engagement permits, never the raw secret. A seeded secret must reach none of those surfaces, including error output. Redaction is not disclosure authority: the approved scope also binds which evidence fields or artifact types may leave the vault, to which recipients and provider routes, and for how long, and every projection — including fallback reviewers, screenshots and any automatic chat post — is checked against that before it is persisted or delivered; if an approved reviewer cannot be given enough evidence the step blocks rather than widening disclosure. Every action is written to a hash-chained ledger.
- Provider behaviour is a distinct outcome — refused, safety-blocked, provider-substituted and access-denied are recorded separately, and cyber work may need a provider access programme, which the capability records track.
- nmap and other tools whose licence treats a purpose-built wrapper as a derivative work are supported fully but installed by the user, and the adapter calls the installed binary; permissively licensed tools are the default. Before the adapter is distributed, its licence pin, its execution-and-parsing behaviour, any use of the tool's data files, and the reviewed basis for shipping that adapter under Apache-2.0 are recorded, and permission is obtained if that basis requires it. The static source review keeps its evidence contract (source, control, sink, counterevidence; dispositions; suppression only on counterevidence), the static profile is built from reviewed tool ids and enforced at dispatch, and findings are kept local and redacted before publication.
- Publishing (social, stores, game platforms) needs approval at the point where a write can become public, bound to the exact artifact and destination; unattended agents get a draft-only path; saved and published uploads are distinct operations; cookie-based platform authentication is forbidden.
- Likeness and voice: face, lip-sync, avatar and voice-clone playbooks are gated on a recorded consent entry; outputs carry provenance marking and an AI-disclosure field; watermark removal is refused.
- Design styles are built from neutral archetypes or derived from the user's own product; the framework never reproduces another organisation's brand identity or trade dress and ships no brand's colours, fonts or logos.
- Paid generation and API calls: estimated spend reserved atomically across parallel jobs; the run records whether the provider guarantees a ceiling; provider job ids persisted before any resume can resubmit.
- Third-party skills, plugins and MCP servers are audited before installation by the core supply-chain audit. `setup` calls it directly, and it gives the same verdict whether the security pack is enabled, disabled or absent from the edition: quarantine → inventory → offline scanners → agentic review verified by another model family → verdict BLOCK / REVIEW / INCOMPLETE / PASS with an evidence bundle → approval → an install lock that detects later changes. The security pack's `agent-supply-chain-audit` playbook reuses it for an explicit, deeper audit through `audit`. Registry and vendor verdicts are reputation signals looked up by public identifier; egress is approved per operation, artifact and destination before any acquisition or inference — including the hosted models used for the agentic review — and both reviewer and verifier are recorded in the receipt; no answer means unknown, not pass; dynamic testing runs only in a sandbox.
- Browser automation: allowed operations, session identity and approvals are owned by our adapter; each worker gets an isolated browser session; browser binaries and profiles live under the work root.
- Licensing: the repository is Apache-2.0 and contains only original work — no third-party code, text, assets or eval fixtures are copied in. External tools are invoked as separately installed programs; copyleft and non-commercial tools are never vendored. Knowledge packs cite the primary documentation they were built from.
- Authentication is bring-your-own: users supply their own logins, API keys and connector tokens, and the framework never ships, stores, proxies or shares credentials. Always spawn the vendor's own binary and never reuse its tokens; the credential source is recorded per transport and deployment mode; CI uses the maintainer's own API keys; Antigravity workers require the user's own API key or an eligible Enterprise plan.

## 11. Machine and toolchain

- A configurable work root outside the repository holds everything heavy: run state, worktrees, eval artifacts, harness homes and logs used for isolation, temp directories, Bun cache, pnpm store, uv cache and Python environments, model downloads. Paths are resolved before any worker or installer starts.
- Bun workspace for all TypeScript; pnpm only for tools that require Node.js; uv for Python (pinned 3.12 / 3.13 where packages need it).
- Parallelism is capped by available memory as well as CPU count.

## 12. Repository structure

```
agent-framework/
├─ AGENTS.md · README.md · LICENSE · package.json · bunfig.toml
├─ docs/            specs/ · research/ · adr/ · house-style.md · out-of-scope/
├─ plugins/         SOURCE, hand-written, never installed directly
│  └─ afw/          plugin.afw.yaml · entrypoints/<name>/ · workflows/ · bootstrap/
│     └─ packs/<pack>/  playbooks/<id>/ (playbook.afw.yaml · PLAYBOOK.md · variants/ · scripts/ · references/ · evals/)
│                       roles/ · workflows/ · knowledge/ · hooks.afw.yaml · hooks/ · mcp.afw.yaml
│        packs: software · game · security · docs · video · audio · design · social · seo · office · report · productivity
├─ targets/         GENERATED + COMMITTED install roots (afw build)
│  ├─ portable/<plugin>/   Agent Plugins + Claude + Cursor + Copilot
│  ├─ codex/ · antigravity/ · hermes/ · opencode/ · pi/ · devin/ · gemini/ · kimi/
│  └─ skills/              flat inventory for the skills CLI
├─ .claude-plugin/marketplace.json · .agents/plugins/marketplace.json · .cursor-plugin/marketplace.json
├─ packages/
│  ├─ workflow/     engine · supervisor · scheduler · journal · budget · worktrees · permissions · drivers/
│  ├─ cli/          afw
│  ├─ build/        generator · loader contracts · harness-tools registry · drift check
│  ├─ eval/         eval.yaml compiler · transcript normalizers · graders · certification · optimizer adapters
│  ├─ mcp-kit/      contract registry · error envelope · schema dialect lint
│  ├─ compaction/   boundary compaction with recoverable originals
│  └─ schemas/      JSON Schemas for *.afw.yaml, eval.yaml, transcripts, journal
├─ servers/afw/     endpoint · families/ (workflow, engine-jobs, security, vuln-intel, media-worker, provider-registry,
│                   consent-provenance, render-preview, seo-crawler, publish-gateway)
├─ lsp/             registry.yaml · bridges/godot-stdio/
├─ tests/           conformance/ · fixtures/ (fake harness CLIs, fixture MCP server, fixture provider) · replay/
├─ scripts/         release · version sync
└─ .github/workflows/   ci (change classifier + one gate) · nightly · release
```

## 13. Phases

Ordered by dependency; nothing is cut. Every phase has its own spec → plan → implementation cycle, is built with parallel sub-agent workflows, and is validated by a different model family before it closes.

| Phase | Content | Exit gate |
|-------|---------|-----------|
| 0 Foundation and architecture proof | repo, Bun workspace, schemas, generator for every target, MCP kit core, hook contract, static checks, CI on Windows and Linux, house style and governance, conformance harness. The proof runs as soon as its two emitters and the minimal runtime path exist; the remaining emitters follow | on Windows with an external work root: one generated plugin (entrypoint, playbook with checker, fixture MCP server, hook) installed in two real harnesses; one read-only workflow crossing a native driver and an ACP driver; a host-validated structured result; a denied out-of-worktree write; a read-only caller under a write-enabled project unable to write through CLI or MCP child runs; an interrupted run replayed with zero repeat dispatches |
| 1 Workflow runtime | all eight drivers, full API, journal and replay, budgets, worktrees, permissions, result tool, run supervisor, CLI, MCP server, library, progress UI, doctor, pattern library, harness-tools registry, compaction | fixture table at 100%; capability probes for every driver on Windows; cross-harness workflows with writers in worktrees |
| 2 Quality pipeline | `eval.yaml`, transcript normalizers for every T1 harness, graders with self-tests, tiers 0–4, certification, optimizer adapters, human-review lane, security scanning | seeded difference detected, identical-revision control clean, first certification table produced |
| 3 Entrypoints, tool families, LSP | the nine entrypoints with routing and their pipelines, the core checks (including the pre-install supply-chain audit, the project scaffold, the design-style generator and the pipeline generator that `setup` uses), the tool families on the MCP kit, LSP registry and add-ons, `afw lsp doctor / install`, Godot bridge | routing evals pass on the T1 matrix; each entrypoint outcome gate closes when its first real playbook, workflow, checker and server family exist in Phase 4; each tool family passes contract, conformance and tool-selection evals |
| 4 Packs | the 12 packs as parallel workstreams, starting with `software` and `game`, each with all playbooks, roles, workflows, knowledge and evals | per pack: loader-contract conformance on every T1 and T2 target, and a certificate for every playbook on the T1 matrix |
| 5 Release | marketplace and registry publishing, documentation site, upgrade gates | first tagged releases |

Phase 0's exit gate is the first acceptance test of the real components, not a reduced product. Phases 1 and 2 overlap after Phase 0; Phases 3 and 4 overlap, a server family being built with the first pack that needs it.

## 14. Risks and open questions

Risks: monthly churn in harness CLIs and ACP (pinned versions, capability probes, upgrade gates); loader precedence surprises (loader contracts with fixtures); vendor terms on programmatic use; token cost of the certification matrix; ACP v2 not frozen; size of the build (163 playbooks, 10 tool families, 8 drivers) — handled by dependency ordering, parallel workstreams and gates; routing quality of nine entrypoints is now a single point of failure, so routing has its own eval kind and a no-model routing script.

Decisions (2026-11-28):

- One plugin `afw`; nine entrypoints (`setup`, `brainstorm`, `implement`, `rewrite`, `fix`, `audit`, `tech-debt`, `optimize`, `help`); research is a stage of `brainstorm`; the artifacts are named spec, plan and task, and a published task is a ticket.
- Phase 4 starts with the `software` and `game` packs (Godot and Roblox first); the other packs follow as parallel workstreams.
- The repository is public on GitHub under the Apache-2.0 licence. Everything in it is original work: no third-party code, text or assets are copied in. The CLI and the plugin are both named `afw`.
- Credentials are bring-your-own: every user supplies their own harness logins, API keys and connector tokens, and the framework never ships, stores, proxies or shares credentials. Antigravity workers need the user's own API key, never a consumer login. CI for this repository uses the maintainer's own keys as repository secrets.
- Certification matrix: one deep and one fast model per T1 harness (12 cells), with exact model ids pinned in configuration because model names change.
- `audit` includes authorized penetration testing (OWASP-based: nmap, a known-issue scanner, a dynamic web scanner and schema-driven API testing); limits are configurable defaults the engagement owns, actions that could harm a third party are off by default, and nmap is supported fully but installed by the user.
- `setup` on an empty repository initialises a real project (software, game or other) with a deterministic scaffold, a design style (a DESIGN.md file plus design tokens) and, when wanted, a CI/CD pipeline.

Remaining open points, none of which blocks Phase 0: the package scope on the registry; which media-generation providers to support first.
