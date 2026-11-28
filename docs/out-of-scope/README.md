# Out of scope

What this repository deliberately does **not** build, recorded so scope stays
explicit. An item here is a decision, not an oversight.

## Deliberately not built (program-level)

The six program-level exclusions approved in the program design
(`docs/specs/2026-11-28-afw-program-design.md`, section 1). Each is a standing scope
decision for the whole project, not a phase deferral:

- **No GUI or hosted service.** The framework ships as libraries, a CLI and an MCP
  endpoint; it does not build a graphical interface or operate a hosted service.
- **No bundled third-party binaries or restricted assets.** Nothing is vendored: no
  third-party binaries, and no copyleft or non-commercial assets. Isolation runtimes
  such as QuickJS-NG ship as pinned dependencies, never as committed binaries.
- **No auto-merging of optimizer output.** Optimizer results are proposals; a human
  decision merges them. The framework never merges an optimization automatically.
- **No vendor subscription logins offered as a product feature.** Harness logins and
  API keys are bring-your-own, supplied through each harness's own configuration; the
  framework records only where a credential comes from, never its value, and does not
  offer subscription logins as a feature.
- **No model-provider proxy.** The framework does not sit between the user and a model
  provider as a proxy; each driver uses the harness's own authenticated connection.
- **No replacing a harness's native subagents.** The runtime drives harnesses through
  the `AgentDriver` interface; it does not reimplement or replace each harness's own
  native subagent mechanism.

## Deferred to later phases (with the phase)

The following are intentionally **not** in Phase 0. They are scheduled, not
dropped; the Phase 0 spec (section 1.2 and section 17.1) is the source of truth.

- **Phase 1** — the full `agent()` API, `pipeline()`, child workflows, the budget
  ledger, all eight drivers, the run supervisor's full control surface, `afw watch`,
  progress auto-posting, the complete normative fixture table, and the native-only
  emitters whose harnesses are first provisioned then (Hermes, Antigravity, Pi), and
  a native Codex emitter only if a pinned Codex version rejects the portable route.
- **Phase 2** — the `eval.yaml` compiler, transcript normalizers for every harness,
  graders at scale, certification, the optimizer, and the richer security-scanning
  lanes (the Tier 0 adapter/hook seam for them stays in place now).
- **Phase 3** — the nine entrypoints with routing, the tool families beyond the
  fixture server, LSP, the `setup` scaffold generator (its journal record kinds and
  `starter` schema are reserved now), the design-style generator, and the
  `targets/skills/` flat inventory.
- **Phase 4** — the twelve packs' content, and the `gemini` and `kimi` native-only
  emitters.

## Not run yet in Phase 0

- The authenticated, paid real-harness acceptance gate does not run in hosted CI by
  default; it runs only on the designated Windows runner (open question OQ1).
- Live certification for a covered portable host that offers no offline manifest
  validator is tied to that host's provisioning phase; Phase 0 still generates,
  commits and schema-checks its portable manifest.
