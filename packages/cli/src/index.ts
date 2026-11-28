// @afw/cli public surface (spec section 9.4).
//
// The minimal `afw` CLI core for the proof: `build` / `build --check` (delegating
// to `@afw/build`), the control verbs `run` · `status` · `resume` · `stop`, and
// `probe:capabilities`. The core is exported for the conformance and acceptance
// suites to drive offline; the executable entry lives in `cli.ts`.

export { Cli, parseArgs } from "./runner.ts";
export type { CliDeps, CliResult, ParsedArgs, GrantFlag } from "./runner.ts";
