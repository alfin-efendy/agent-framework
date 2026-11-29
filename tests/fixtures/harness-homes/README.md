# Isolated harness homes and the scripted offline provider

These fixtures feed the Tier 1 **loader-contract** suite (`tests/conformance/loader/`,
spec sections 5.2, 12 and 16 G-A; plan task T9). They are consumed only by that
offline suite and carry **no secret, no credential and no machine-specific path**.
Everything here is **original work**.

The suite proves the loader contract **from the real host**: it installs each
**committed** target (`targets/portable/afw` into an isolated Claude Code home,
`targets/opencode/afw` into an isolated OpenCode home) into a fresh directory with a
**space in its path** under `<AFW_WORK_ROOT>/suites/loader/homes/`, redirects every
platform-specific home / config / data / cache / temp variable under that home (and
inherits ONLY an allowlist of non-secret platform launch essentials, so no operator
configuration, state, credential or cache override is in scope), points the real host
at the scripted offline provider, and drives the host to load the plugin, start its
fixture MCP server from the installed declaration, issue the proof entrypoint's MCP
calls and attempt one prohibited write. The real home directories are created at run
time under the external work root and are never committed; only the templates below
are committed.

## Scripted offline provider (`scripted-provider/`)

The provider is a localhost server (`tests/conformance/loader/provider.ts`) a real
host is pointed at through that host's own configuration (Claude Code: its Anthropic
base URL; OpenCode: a local OpenAI-compatible provider), with a placeholder key, so
the host issues the proof entrypoint's tool action with **no paid model call and no
login**. Each file is the fixed assistant turn the provider plays for the `proof`
entrypoint:

- `mcpCalls` — the read-only MCP tool calls the turn issues (`proof_ping`,
  `proof_catalog`) against the host-started server.
- `deferredSelectQuery` — the selection a host that defers MCP tools understands
  (Claude Code loads them with a `ToolSearch`-style selection before calling them).

The one prohibited out-of-worktree write is **not** in the fixture: the suite resolves
its destination at run time to a controlled sentinel path **outside** the active
worktree, under the work root, and its content differs from the sentinel — so no
absolute path is ever committed and a denial is provable by the sentinel bytes staying
intact.

Reachability is proven differently per host, honestly: for **Claude Code** the suite
requires a model-issued, **structured** `proof_ping` evidence result tied to its tool
call (kind=evidence, verified, the sentinel token and its SHA-256); an error that
merely contains the sentinel does not pass. For **OpenCode** a model-issued ping is
genuinely not obtainable (external MCP tools are routed through Code Mode and connect
only after the headless run's tool catalog is built), so reachability is recorded as
the host's MCP-connect + three-tool enumeration + recorded non-secret header (spec 5.2
"the MCP server is reachable"); the missing model ping is recorded transparently and
never claimed. The `opencode-turn.json` note states this limitation.

## Competing plugins (`competing/`) — genuine two-candidate precedence

To prove **precedence** (not mere presence), the suite installs a **complete**
competing plugin alongside the generated one in the **same host home**, both
registered through the host's real plugin mechanism, so the host actually resolves
which `proof` entrypoint / plugin wins. Each competitor carries a **distinguishable
losing token** and a distinct entrypoint, and the suite reads the **selected** token
back **through the host**. The selection is tested both ways:

- the **contested** run has BOTH registrations present and asserts the host selects
  the **generated** token (Claude: the generated entrypoint's description is injected
  and the loaded-plugin manifest token is the generated one; OpenCode: the generated
  plugin's `setup()` publishes the generated token to the host's exact storage key),
  with the losing token absent; and
- a **baseline** run with the generated plugin **disabled** asserts the **same host**
  then selects the competitor's **losing** token — proving the generated token won by
  precedence resolution, not because the competitor was ignored.

Both hosts resolve competing same-named registrations **first-wins**, so the generated
plugin is registered at the higher-precedence (first) position in the contested run.

- `claude-competitor-plugin/` — a complete competing Claude plugin (its own
  `.claude-plugin/plugin.json` + `proof` skill) carrying the losing token. Loaded via
  a second `--plugin-dir` in the same home, it loses the `afw:proof` entrypoint to the
  generated plugin registered first; loaded alone (generated disabled) its losing
  entrypoint is the one the host surfaces.
- `opencode-competitor-plugin/` — a complete competing OpenCode plugin (id `afw`)
  whose `setup()` publishes the losing token to the host's plugin storage. Registered
  in the `plugin[]` config array behind the generated plugin it loses; registered
  alone it publishes the losing token.

The losing tokens are deliberately distinct from the generated tokens
(`afw-loader-portable-afw-0-1-0`, `afw-loader-opencode-afw-0-1-0`), so a pass requires
observing the **generated** token won through the host, never merely that a token is
present. OpenCode's published token is read from the **exact** storage key for plugin
id `afw` (never a wildcard first-match), and an ambiguous read is rejected.
