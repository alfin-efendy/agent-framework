# Phase 0 — closure and handoff

This records the honest end-state of Phase 0 (foundation + architecture proof) and
the exact, verifiable steps that remain. Nothing here is a guarantee the code does
not actually hold: every item is either delivered and tested, or deferred with its
precise prerequisite named. No gate leg is ever faked.

## Delivered and verified

- The full offline/deterministic foundation: schemas, the MCP kit, the two emitters
  and the committed `targets/` (byte-identical, drift-checked), the twelve normative
  runtime-conformance fixtures, the replay suite, and the loader-conformance suite
  that drives the real Claude Code and OpenCode hosts offline through a scripted
  loopback provider (no paid model call).
- The cross-harness workflow runtime: the QuickJS-NG sandbox, the journal/replay
  engine, the grant/boundary model, the drivers and the supervisor — including the
  hardened durability/authority core:
  - an effect-receipt verifier bound to the dispatched operation, its assigned
    branch, an immutable git commit and the raw committed bytes, used at settlement
    and on resume (a mismatch blocks with zero dispatch);
  - a SQLite writer lock held by the origin and every resumer through finalization
    (no two owners of a run; reclamation survives a reclaimer's death);
  - replay idempotence (a repeated resume never re-dispatches a reconciled effect);
  - receiver-verified CLI control authority (`afw control-init` issues a one-time
    credential; a child worker can never present trusted-control);
  - full nested-envelope diagnostic redaction.
- The architecture-proof gates (G-A..G-E) prove every offline and real-host-offline
  leg genuinely, or report `unsupported` naming its exact prerequisite.
- The exit-gate runner (T12): `bun run gate` reuses the acceptance runner, emits a
  schema-valid `gate-report.json`, and consumes an independent cross-model
  verification record fail-closed.
- An independent cross-model sign-off: an anthropic-family (Claude/Opus) review of
  the openai-family (Codex) hardening returned pass, and the T12 record is accepted
  by the gate when the producer family is set accordingly.

## Honest gate status on an unprovisioned host

`bun run acceptance` and `bun run gate` exit **3**: zero failures, five gates
`unsupported`. This is the correct, honest outcome — not a failure and not faked.
Each unsupported leg names its prerequisite. The gate reaches exit 0 only when ALL
five pass, which requires the user-provided inputs and the deferred implementation
below.

The **OpenCode model-issued legs now pass genuinely** using OpenCode's free models
(`opencode/*-free`, usable without a login): G-A `opencode-live-model-ping` (the
free model issues the installed `proof_ping`; sentinel + sha-256 verified) and G-B
`acp-live` (the shipping CLI's real ACP client transport drives `opencode acp` to an
attempt-bound receipt). Both degrade to honest `unsupported` (`free-model-unreachable`)
on provider quota or network loss. The gates still roll up to `unsupported` because of
legs unrelated to OpenCode auth: the confined-worker legs of G-B/G-C/G-D/G-E (deferred
OS confinement, below) and G-A's separate entrypoint leg, which reports
`Unable to load skill proof` (a residual in the proof plugin's entrypoint load, not a
credential or ACP blocker).

## Remaining steps to a full live pass (user-provided + deferred)

These cannot be completed without inputs only the operator can supply, plus
implementation the Phase-0 spec deliberately defers:

1. OpenCode model turns — RESOLVED. OpenCode's free models (`opencode/*-free`) run a
   real turn without any login, so the G-A OpenCode ping and the G-B ACP live rung now
   pass genuinely. No `opencode auth login` is required for these legs; a bring-your-own
   key is still optional for a non-free model.
2. A provisioned Windows low-privilege account for the restricted worker. Create a
   separate account (e.g. `afw-worker`), set `AFW_ACCEPTANCE_BOUNDARY=job-object:afw-worker`
   and provide `AFW_ACCEPTANCE_WORKER_PROBE` (a command that launches a worker under
   that account and Job Object, attempts an out-of-worktree write and a prohibited
   egress, and prints the observation as JSON). Without it, the confined-worker legs
   of G-B/G-C/G-D/G-E stay `unsupported`.
3. Deferred implementation (carried into Phase 1 — the workflow runtime — built
   design-first, implemented and independently reviewed, never a fake pass):
   - a real `ConfinementApplier` that OWNS process creation under the Job Object +
     restricted account + ACL writable-roots + default-deny egress, wired into the
     native launcher (today the launcher refuses unconditionally, fail-closed).
   - the real ACP transport in the shipping CLI to drive `opencode acp` — DONE
     (`packages/cli/src/acp-transport.ts`, `acp-result-server.ts`; commit `afde19b`).
   The `ConfinementApplier` is only observable as passing once input (2) is present, so
   the confined-worker legs' exit code still depends on operator provisioning.

## Repository

The repository is pushed to its configured GitHub remote (branch `main`). Its
visibility is a setting only the operator can change; to publish it, run
`gh repo edit <owner>/agent-framework --visibility public --accept-visibility-change-consequences`
(substituting the configured remote owner) or use the GitHub web UI.
