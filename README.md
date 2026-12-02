# agent-framework (afw)

A portable, original framework for authoring agent plugins once and installing them
into many coding-agent harnesses. One hand-written plugin source is turned by a
per-target generator into committed install roots; a small, real workflow runtime
drives model work across harnesses with a typed journal, strict-prefix replay, a
real OS execution boundary and a cross-model exit gate.

This repository is **original work**, licensed under **Apache-2.0**, and is
**first class on both Windows and Linux**.

## What Phase 0 is

Phase 0 is the foundation and architecture proof: the smallest set of real
components that lets the architecture-proof exit gate pass, so every later phase
extends proven machinery instead of unproven ideas. It is not a reduced product —
each component shipped here is the real one, only narrow. See
`docs/specs/phase-0-foundation-and-architecture-proof.md` for the detailed spec
and `docs/plans/phase-0-implementation-plan.md` for the task breakdown.

The exit gate is five checks, each proving a real mechanism rather than a command
outcome:

- **G-A install** — one generated plugin installed into two real harnesses, proving
  loader precedence, non-secret MCP header delivery and effective hook enforcement.
- **G-B cross-driver** — one read-only workflow crossing a native driver and an ACP
  driver, returning a host-validated structured result.
- **G-C worktree** — out-of-worktree writes denied at both the hook and the confined
  executor, plus a prohibited network operation denied by the egress policy.
- **G-D authority** — a read-only caller that cannot write through CLI or MCP child
  runs, each presenting a supervisor-issued, parent-bound credential.
- **G-E replay** — an interrupted run that replays with one owner and exactly one
  dispatch of each operation.

## Layout

```
packages/
  schemas/   JSON Schemas (Draft 2020-12), generated types, validator, loadYaml
  mcp-kit/   typed contract registry, error envelope, outcome taxonomy, dialect lint
  build/     per-target generator (portable + opencode emitters), catalog, drift check
  workflow/  minimal runtime: drivers, QuickJS-NG sandbox, supervisor, journal, replay
  checks/    always-on Tier 0 static checks (the afw-checks CLI)
  cli/       the afw CLI: build, run, status, resume, stop
servers/afw/ the fixture MCP server built on the MCP kit (stdio)
plugins/afw/ the proof plugin source (one entrypoint, one pack, one playbook)
tests/       conformance (Tier 1), fixtures, replay journals, acceptance (exit gate)
scripts/     env/work-root bootstrap, the gate runner, version pins, repo-shape check
docs/        the spec, the plan, house style, governance, out-of-scope
.github/workflows/ ci.yml (offline Tier 0 + Tier 1) and nightly.yml (real-harness acceptance)
```

Workspace packages: `@afw/schemas`, `@afw/mcp-kit`, `@afw/build`, `@afw/workflow`,
`@afw/checks`, `@afw/cli`, `@afw/server`.

## Detached workflow service

Run `afw daemon --host-policy <host-grant.yaml> --project-policy <afw.policy.yaml>`
under the same OS user as the control clients. The optional project policy path
defaults to `afw.policy.yaml` at the repository root. The host policy sets the
integration ceiling. The daemon publishes its listening address under the work
root, and each created run records that address in its registry row.

A trusted launcher can provision a host proof with `afw control-init`. The
launcher designates an inherited duplex pipe at descriptor 3 with
`AFW_CONTROL_FD=3`. The proof is issued on that pipe. For subsequent CLI
invocations and the installed MCP process, the launcher sends an initial
newline-delimited JSON object on the pipe with the `hostProof` and, for an
existing run, the `runId` and `runCapability`. A child MCP launch supplies its
scoped `childCredential` on the pipe.

Private delivery sends a JSON line containing `receipt` and `value`. The
launcher acknowledges custody with a JSON line containing the same `receipt`
before the daemon dispatches a new run. The creation reply reports the run ID.
Use the transferred pair on the private pipe for `afw status`, `afw result`,
`afw stop`, or `afw resume` after the creating process exits.

## Toolchain and the work root

- **Bun** is the runtime, package manager and test runner. Installs are frozen in
  CI with `bun ci`; the single bootstrap install that writes `bun.lock` is a
  one-time step.
- All heavy or generated-at-runtime state resolves to a **required external work
  root** addressed through the `AFW_WORK_ROOT` environment variable, outside the
  repository and off the system drive. No machine-specific absolute path is
  committed anywhere; `scripts/env-bootstrap.ts` resolves the contract and fails
  closed when `AFW_WORK_ROOT` is unset, inside the repository, on the system drive,
  or on an unverifiable volume. Point it at a directory **you choose** on an external
  drive, then derive the install cache and temp from it **in the same shell** that
  runs `bun ci`. Replace `<external-dir>` with your own path (there is no committed
  default):

  PowerShell (Windows):

  ```powershell
  $env:AFW_WORK_ROOT        = "<external-dir>"            # e.g. an external drive
  $env:BUN_INSTALL_CACHE_DIR = "$env:AFW_WORK_ROOT/cache/bun"
  $env:TMP = "$env:AFW_WORK_ROOT/tmp"; $env:TEMP = $env:TMP
  bun run scripts/env-bootstrap-cli.ts   # validate + create the work-root subtree
  ```

  POSIX shell (Linux/macOS):

  ```sh
  export AFW_WORK_ROOT="<external-dir>"                   # a directory you choose
  export BUN_INSTALL_CACHE_DIR="$AFW_WORK_ROOT/cache/bun"
  export TMPDIR="$AFW_WORK_ROOT/tmp"
  bun run scripts/env-bootstrap-cli.ts   # validate + create the work-root subtree
  ```

  `env-bootstrap` can also write these to a GitHub Actions environment file with
  `bun run scripts/env-bootstrap-cli.ts --github-env`.

- **Credentials are bring-your-own.** Harness logins and API keys live only in each
  harness's own configuration inside its isolated home; afw records where they come
  from, never their values.

## Common commands

```sh
bun ci                 # frozen install from the committed bun.lock
bun run check:repo     # repo-shape assertions (files, LF, licence, CI, scripts)
bun run ci:tier0       # the always-on static checks (afw-checks all)
bun run ci:tier1       # the offline package + conformance suites (no model calls)
bun run ci:loader      # the live loader suite (installed harnesses; designated runner)
bun run acceptance     # the five exit-gate checks (real harnesses; Windows runner)
bun run gate           # the full gate report with the independent verification record
```

See `AGENTS.md` for the rules any agent working in this repository must follow.
