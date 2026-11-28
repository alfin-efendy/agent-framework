# Fake harness command-line programs

These are deterministic command-line stand-ins for the agent harnesses the
runtime targets, used only by the offline runtime conformance slice
(`tests/conformance/runtime/`) and described by spec sections 9.1, 9.7, 10 and 12
and plan task T10. They let the real `claude-cli` and `acp-generic` drivers of
`@afw/workflow` be exercised end to end over actual child processes, while staying
fully deterministic and offline.

They make **no model call and no network call**. Each program reads only its argv,
its environment and (for `claude.mjs`) an optional scripted-responses file, then
writes a fixed result to stdout and exits. The same inputs produce byte-identical
output on Windows and Linux. The authenticated, paid real-harness connections are
proven separately on the designated Windows acceptance runner (task T11); nothing
here is a model and nothing here reaches the network.

## Programs

- `claude.mjs` — stands in for `claude -p <prompt> --output-format stream-json
  --verbose [--json-schema <schema>]`. It first VALIDATES the invocation shape: it
  refuses (non-zero exit) any call that is not `--output-format stream-json
  --verbose`, or a schema-bearing call missing `--json-schema`, so the fixture
  proves the native driver really issues those flags. It then emits a `stream-json`
  stream: a system init event, one assistant message, and a terminal `result`
  event. A schema-bearing call reports a terminal `structured_output`; a schema-less
  call reports terminal `result` text. The native rung decodes only the terminal
  event, never the intermediate assistant text — so the `no-structured` scripted
  mode places a SCHEMA-VALID decoy object in BOTH the assistant message and the
  terminal `result` text while omitting `structured_output`, which makes a
  schema-bearing call fail with `native-decode-failed` rather than scrape either
  field (a text-scraping driver would have accepted the decoy).
- `opencode-acp.mjs` — stands in for `opencode acp`. The real ACP connection is a
  persistent stdio session; this fake is deliberately simplified to one
  deterministic invocation per ACP operation (`session-new`, `tools-list`,
  `prompt`). The one piece of cross-invocation state a real session keeps — WHICH
  result tool was injected for this session and the run/step/attempt it is scoped
  to — is persisted to a session-state file under `AFW_FAKE_ACP_STATE_DIR` (itself
  under the external work root), so `tools-list` and `prompt` genuinely depend on
  what `session-new` installed. The transport passes the actual injected descriptor;
  the `AFW_FAKE_ACP_MODE` environment variable selects the behaviour so one program
  covers the result-tool rung's known-good and known-bad references:
  - `good` — the injected tool is installed, listed, and the prompt submits the
    outer envelope `{ runId, stepId, attemptId, result }` bound to the installed scope.
  - `broken-injection` — the transport withholds the descriptor, so nothing is
    installed; the live `tools/list` is empty and the attempt fails (a broken session
    injection must fail).
  - `absent-tool` — the tool IS installed (and advertised by `session/new`) but the
    live `tools/list` hides it, proving the authoritative non-consuming probe — not
    the advertisement — gates the attempt.
  - `text-no-tool` — the prompt returns assistant text that merely looks like JSON,
    with no tool submission (must fail; text is never accepted in place of the
    submission on the tool rung).
  - `stale-submission` — the prompt submits with a superseded attempt id derived from
    the installed scope (rejected).

## Driving them

`transports.ts` publishes `SubprocessClaudeTransport` and `SubprocessAcpTransport`,
which implement the `ClaudeTransport` and `AcpTransport` seams of `@afw/workflow`
by spawning these programs with the current runtime binary (`process.execPath`), so
a `.cmd`/`.bat` shim never rejects a `--json-schema` argument. The conformance
suite registers the `claude-cli` / `acp-generic` drivers over these transports and
drives them through the committed supervisor exactly as a real run would.
