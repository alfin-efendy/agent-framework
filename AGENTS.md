# AGENTS.md — rules for any agent working in this repository

These rules are binding for every agent (human or model) that edits this
repository. They exist so the tree stays original, portable, reproducible and
safe to run on both Windows and Linux.

## Original work only

- Everything here is **original work**, licensed **Apache-2.0**. Copy nothing:
  no third-party source, text, assets, prose, schemas or test fixtures are
  vendored, and none are reproduced from any other project. A provenance check
  requires that shipped examples and fixtures are original.
- Do not name any third-party inspiration project, research source or person in
  committed content. You may name only the **harnesses the framework targets**
  (for example Claude Code, Codex, OpenCode, Cursor, Copilot CLI, Devin, Kiro,
  Hermes, Antigravity, Pi, Gemini CLI, Kimi), the **open standards and protocols**
  it implements (for example the Model Context Protocol, the Agent Client
  Protocol, JSON Schema, Apache-2.0) and the **tools actually driven** (for
  example Bun, git, QuickJS-NG, TypeScript).

## Language

- **English only** in all code, comments, docs, messages and identifiers.

## Toolchain

- **Bun first.** Bun is the runtime, package manager and test runner for all
  TypeScript. Use `pnpm` **only** where Node.js itself is required, and `uv` for
  Python. Neither `pnpm` nor `uv` is needed in Phase 0.
- **Frozen installs.** Only the one bootstrap install writes `bun.lock`. Every
  other install is frozen (`bun ci` = `bun install --frozen-lockfile`) and must
  not change the lockfile or any manifest. If you need a dependency, it is added
  to a manifest and the lockfile in a single, reviewed step — never ad hoc.
- **One owner for manifests, pins and the lockfile.** The dependency pins live in
  `scripts/pins.json` with a one-line note per pin. Do not add, remove or re-pin a
  dependency without updating `scripts/pins.json` in the same change.

## Credentials — bring your own

- Harness logins and API keys are **bring-your-own**, supplied through each
  harness's own configuration inside its isolated home under the work root. This
  framework records only **where** a credential comes from, never its value.
- **Commit no secret**, token, API key or account id anywhere in the tree — not in
  code, config, headers, fixtures, journals or comments. A secrets static check
  runs on every change. Credentials never travel in MCP headers or in shell text.

## The work root — no machine-specific paths

- All heavy or generated-at-runtime state resolves to a **required external work
  root** addressed only through the `AFW_WORK_ROOT` environment variable. It lives
  **outside the repository and off the system drive**.
- **Never commit a machine-specific absolute path** (no `C:\...`, no `/home/...`,
  no drive letters) in any file. Derive paths from `AFW_WORK_ROOT` via
  `scripts/env-bootstrap.ts`, which fails closed when the variable is unset,
  resolves inside the repository, or resolves onto the system drive. On Linux CI it
  derives a runner-specific external root from the runner's own scratch area.

## Line endings and file shape

- **LF line endings** for every tracked text file. `.gitattributes` forces
  `* text=auto eol=lf`; `.editorconfig` sets LF and UTF-8. The line-ending static
  check fails on any CRLF in tracked text.
- **No symlinks** in tracked content or in any shipped `targets/` install root.
  (Bun's generated, untracked isolated-install tree under `node_modules` is
  exempt; the checks run only over tracked files and the generated `targets/`.)

## The forbidden-names static check

- A static check fails if any **forbidden token** appears in tracked content,
  generated output or comments. It embeds **no plaintext forbidden names** and
  requires **no committed list**: it compares one-way fingerprints (SHA-256 over
  the lower-cased token) committed as `scripts/forbidden-names.sha256`. The
  plaintext list is kept **outside the repository**, or its path is read from the
  `AFW_FORBIDDEN_NAMES_FILE` environment variable. Never commit a plaintext
  forbidden name, even in a test fixture — the negative fixture generates the
  offending token at test time under a temporary work root and discards it.

## Commit and denylist discipline

- Keep `node_modules/` and the external work root **out of version control** (see
  `.gitignore`). Never commit build outputs except the intentionally committed
  `targets/` install roots, which are generated only through the public `afw`
  build command and checked for drift with `afw build --check`.
- Make each change pass the aggregate gate: the Tier 0 static checks
  (`bun run ci:tier0`) and the offline Tier 1 suites (`bun run ci:tier1`) on both
  Windows and Linux. When a tool contract changes, every instruction surface that
  mentions it changes in the same commit (the instruction-contract lint).
- The authenticated, paid real-harness acceptance (`bun run acceptance`,
  `bun run gate`) runs only on the designated Windows runner with `AFW_WORK_ROOT`
  on an external drive — never in hosted CI by default.

## Repository layout

See `README.md` for the directory map. In short: `packages/*` hold the libraries,
`servers/afw` the fixture MCP server, `plugins/afw` the proof plugin source,
`tests/*` the conformance, replay and acceptance suites, `scripts/` the
environment and gate tooling, and `docs/` the spec, plan, house style and
governance. Each path is owned by exactly one task per wave; do not edit another
task's source.
