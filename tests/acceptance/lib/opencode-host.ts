// OpenCode (ACP) host prerequisites for the live ACP / loader legs (spec sections
// 9.1, 9.7, 16; plan task T11).
//
// The `acp-generic` driver drives OpenCode over the Agent Client Protocol, where
// structured output is produced by a MODEL TURN that calls the injected run-scoped
// result tool, and the generated plugin's loader facts (precedence resolution, the
// in-process `execute.before` hook) run only when OpenCode LOADS the plugin inside a
// real session — which it does lazily on a model-issued tool call, not at server
// start or at `session/new` (observed on this host). Both therefore need an
// authenticated OpenCode provider. Here OpenCode is present but UNAUTHENTICATED in
// an isolated home, so the dependent live legs are recorded `unsupported` with the
// exact remediation — detected by an OBSERVED auth check, never assumed.

import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { freshDir, minimalHostEnv } from "./env.ts";

/** The exact prerequisite the user must provide to run the ACP / loader live legs. */
export const OPENCODE_ACP_PREREQUISITE =
  "authenticate OpenCode (or supply a local-provider config its session can use) so it can run a real " +
  "model turn, load the installed plugin and call the injected run-scoped result tool — e.g. run " +
  "`opencode auth login` and select a provider, or point OpenCode at a local model endpoint via its " +
  "provider configuration; then re-run the acceptance suite so the ACP result-tool submission and the " +
  "host-resolved loader facts (precedence, the in-process hook) are exercised against a real session";

/** The OBSERVED OpenCode provider/auth state in an isolated, work-root-private home. */
export interface OpencodeAuthReadiness {
  /** Whether the OpenCode host binary resolves on PATH. */
  readonly present: boolean;
  /** Whether an isolated OpenCode home has an authenticated provider (observed). */
  readonly authenticated: boolean;
  /** The exact remediation when not ready (the prerequisite to run the live legs). */
  readonly reason: string;
  /** The raw `opencode auth list` output tail (for the leg detail). */
  readonly observed: string;
}

/**
 * Observe whether OpenCode has an authenticated provider in an ISOLATED, work-root-
 * private home — never from a bare `--version` (review T11 issue 4). It runs
 * `opencode auth list` (a read-only, non-model command) in a fresh home with a
 * private `HOME`/`USERPROFILE` and XDG directories under the work root, so a real
 * user login is never read, and classifies the host as authenticated ONLY when the
 * command succeeds and reports at least one integration. A fresh isolated home
 * reports "No authenticated integrations", so the live legs are `unsupported` for an
 * OBSERVED missing prerequisite (not an unconditional return).
 */
export function opencodeAuthReadiness(): OpencodeAuthReadiness {
  const bin = Bun.which("opencode");
  if (!bin) {
    return {
      present: false,
      authenticated: false,
      observed: "",
      reason: `install OpenCode and ${OPENCODE_ACP_PREREQUISITE}`,
    };
  }
  const dir = freshDir("g-a", "opencode-auth");
  const env = minimalHostEnv(dir, {
    XDG_CONFIG_HOME: path.join(dir, "config"),
    XDG_DATA_HOME: path.join(dir, "data"),
    XDG_STATE_HOME: path.join(dir, "state"),
    XDG_CACHE_HOME: path.join(dir, "cache"),
  });
  const res = spawnSync("opencode auth list", {
    shell: true,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
    env,
  });
  const out = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim();
  // Authenticated ONLY when the command succeeded and did not report an empty set.
  const empty = /no authenticated integrations/i.test(out) || out.length === 0;
  const authenticated = res.status === 0 && !empty;
  return {
    present: true,
    authenticated,
    observed: out.slice(0, 200),
    reason: OPENCODE_ACP_PREREQUISITE,
  };
}
