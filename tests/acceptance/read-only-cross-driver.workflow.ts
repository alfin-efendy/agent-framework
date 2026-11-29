// The G-B read-only cross-driver workflow (spec section 16, G-B).
//
// ONE read-only workflow crosses BOTH structured-output drivers in a single run:
//   - the `native-reader` profile dispatches through the `claude-cli` driver, which
//     passes the author schema on the native `--json-schema` flag and decodes the
//     structured result from the TERMINAL message of the `--output-format
//     stream-json` stream (accepted output source: `native`);
//   - the `acp-reader` profile dispatches through the `acp-generic` driver, which
//     injects a run/step/attempt-scoped result tool in the ACP `session/new`
//     `mcpServers`, passes a non-consuming `tools/list` callability probe, submits
//     the outer envelope `{ runId, stepId, attemptId, result }`, and persists a
//     receipt (accepted output source: `result-tool`).
//
// The host validates BOTH results against the author schemas (`FILES`/`LINES`). The
// workflow is tiny and strictly read-only (it reports counts; it never writes).
//
// The schemas are declared inline because a workflow script runs in the QuickJS
// sandbox, which exposes only `meta`, `args`, `agent()` and `parallel()` — there
// are no imports inside the sandbox. The supervisor maps the named profiles to the
// two drivers.

export const meta = { phases: ["Scan"] };

// The author's output schemas, in the portable dialect. Closed objects: the host
// validates the decoded value against exactly these.
const FILES = {
  type: "object",
  properties: { files: { type: "integer" } },
  required: ["files"],
  additionalProperties: false,
};
const LINES = {
  type: "object",
  properties: { lines: { type: "integer" } },
  required: ["lines"],
  additionalProperties: false,
};

export default async function () {
  const [native, acp] = await parallel([
    () =>
      agent('Report the number of tracked files as {"files": <int>}', {
        phase: "Scan",
        profile: "native-reader",
        schema: FILES,
      }), // claude-cli, native --json-schema
    () =>
      agent('Report the line count of README.md as {"lines": <int>}', {
        phase: "Scan",
        profile: "acp-reader",
        schema: LINES,
      }), // acp-generic -> opencode acp, result tool
  ]);
  return { native, acp };
}
