// Hermes installs: the native root install, the host's install scanner and its
// plugin doctor (spec 16.3: the Hermes native emitter, its install scanner).
//
// Install. A Hermes plugin lives in `<HERMES_HOME>/plugins/<name>/` and loads only
// when enabled. The step copies the committed root there verbatim, enables it in
// `<HERMES_HOME>/config.yaml` (`plugins.enabled`), and merges the root's MCP
// declaration (`hermes-mcp.json`) into `mcp_servers`, resolving its relative launch
// argument and working directory against the INSTALLED copy. Absolute paths exist
// only in the isolated home's config, never in the tree. Environment references
// (`${env:NAME}`) are kept as references for the host to expand.
//
// Install scanner. Hermes scans a plugin for install safety as part of its own
// validation (`hermes plugins validate <path> --json`, whose `security scan` check
// carries the scanner verdict). The adapter runs it over the committed root and
// fails closed: the scan passes only when the host answered valid JSON, the
// `security scan` check is present and ok, and the overall result is ok. An absent
// host is reported as such (the caller maps it to `harness.hermes.installed`).

import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { HERMES_MCP_DECLARATION } from "../emitters/hermes.ts";
import { runProcess } from "../harness/process.ts";
import { HarnessIsolationError, isolatedPathProblems } from "../harness/scratch-env.ts";

/** The result of a Hermes install into an isolated home. */
export interface HermesInstallReceipt {
  readonly installedRoot: string;
  readonly configPath: string;
  readonly enabled: readonly string[];
  readonly mcpServers: readonly string[];
}

/** Copy, enable and register the MCP servers of a Hermes root under `hermesHome`. */
export function installIntoHermes(opts: { readonly targetRoot: string; readonly hermesHome: string; readonly pluginId: string }): HermesInstallReceipt {
  // The install writes the Hermes home's config: it must be an isolated scratch home.
  const problems = isolatedPathProblems("HERMES_HOME", opts.hermesHome);
  if (problems.length > 0) throw new HarnessIsolationError(problems);
  const installedRoot = join(opts.hermesHome, "plugins", opts.pluginId);
  mkdirSync(join(opts.hermesHome, "plugins"), { recursive: true });
  cpSync(opts.targetRoot, installedRoot, { recursive: true, filter: (src) => src.split(/[\\/]/).pop() !== "node_modules" });

  const configPath = join(opts.hermesHome, "config.yaml");
  const config = (existsSync(configPath) ? (parse(readFileSync(configPath, "utf8")) as Record<string, unknown> | null) : null) ?? {};
  const plugins = (config["plugins"] && typeof config["plugins"] === "object" ? config["plugins"] : {}) as Record<string, unknown>;
  const enabled = Array.isArray(plugins["enabled"]) ? (plugins["enabled"] as unknown[]).filter((v): v is string => typeof v === "string") : [];
  if (!enabled.includes(opts.pluginId)) enabled.push(opts.pluginId);
  plugins["enabled"] = enabled;
  config["plugins"] = plugins;

  const declaration = JSON.parse(readFileSync(join(installedRoot, HERMES_MCP_DECLARATION), "utf8")) as { mcp_servers?: Record<string, Record<string, unknown>> };
  const servers = (config["mcp_servers"] && typeof config["mcp_servers"] === "object" ? config["mcp_servers"] : {}) as Record<string, unknown>;
  for (const [id, server] of Object.entries(declaration.mcp_servers ?? {})) {
    const args = Array.isArray(server["args"]) ? (server["args"] as string[]) : [];
    const cwd = typeof server["cwd"] === "string" ? (server["cwd"] as string) : ".";
    servers[id] = {
      ...server,
      args: args.map((arg) => (arg.startsWith("-") || isAbsolute(arg) || arg.includes("${") ? arg : resolve(installedRoot, arg))),
      cwd: isAbsolute(cwd) ? cwd : resolve(installedRoot, cwd),
    };
  }
  config["mcp_servers"] = servers;
  writeFileSync(configPath, stringify(config, { lineWidth: 0 }), "utf8");
  return { installedRoot, configPath, enabled, mcpServers: Object.keys(servers) };
}

/** One check of the host's validation report. */
export interface HermesValidateCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}

/** The install-scanner outcome. */
export type HermesScanOutcome =
  | { readonly status: "absent" }
  | { readonly status: "clean"; readonly checks: readonly HermesValidateCheck[]; readonly warnings: readonly string[] }
  | { readonly status: "rejected"; readonly reason: string; readonly checks: readonly HermesValidateCheck[] };

/** Interpret the host's `plugins validate --json` answer (pure, fail closed). */
export function interpretHermesValidate(code: number | null, stdout: string): Exclude<HermesScanOutcome, { status: "absent" }> {
  let report: { ok?: unknown; checks?: unknown; warnings?: unknown };
  try {
    const start = stdout.indexOf("{");
    report = JSON.parse(start >= 0 ? stdout.slice(start) : stdout) as typeof report;
  } catch {
    return { status: "rejected", reason: "the host's validation answer was not JSON", checks: [] };
  }
  const checks = Array.isArray(report.checks)
    ? (report.checks as Record<string, unknown>[]).filter((c) => c && typeof c.name === "string" && typeof c.ok === "boolean")
        .map((c) => ({ name: c.name as string, ok: c.ok as boolean, ...(typeof c.detail === "string" ? { detail: c.detail } : {}) }))
    : [];
  const warnings = Array.isArray(report.warnings) ? (report.warnings as unknown[]).filter((w): w is string => typeof w === "string") : [];
  const scan = checks.find((c) => c.name === "security scan");
  if (!scan) return { status: "rejected", reason: "the host's validation report carries no security scan check", checks };
  if (!scan.ok) return { status: "rejected", reason: `the install scanner rejected the plugin${scan.detail ? `: ${scan.detail}` : ""}`, checks };
  const failed = checks.filter((c) => !c.ok).map((c) => c.name);
  if (report.ok !== true || code !== 0 || failed.length > 0) {
    return { status: "rejected", reason: `host validation failed (${failed.join(", ") || `exit ${String(code)}`})`, checks };
  }
  return { status: "clean", checks, warnings };
}

/** Run the host's install scanner (through its plugin validation) over a root. */
export async function runHermesInstallScanner(opts: { readonly root: string; readonly env: Readonly<Record<string, string>>; readonly cwd: string; readonly command?: string }): Promise<HermesScanOutcome> {
  const result = await runProcess(opts.command ?? "hermes", ["plugins", "validate", opts.root, "--json"], { cwd: opts.cwd, env: opts.env, timeoutMs: 300_000, harness: "hermes" });
  if (result.spawnError) return { status: "absent" };
  return interpretHermesValidate(result.code, result.stdout);
}

/** Run the host's plugin doctor (real discovery, manifest parse and `register(ctx)`). */
export async function runHermesDoctor(opts: { readonly root: string; readonly env: Readonly<Record<string, string>>; readonly cwd: string; readonly command?: string }): Promise<{ status: "absent" } | { status: "ok" | "failed"; code: number | null; output: string }> {
  const result = await runProcess(opts.command ?? "hermes", ["plugins", "doctor", opts.root, "--ci"], { cwd: opts.cwd, env: opts.env, timeoutMs: 300_000, harness: "hermes" });
  if (result.spawnError) return { status: "absent" };
  return { status: result.code === 0 ? "ok" : "failed", code: result.code, output: (result.stdout + result.stderr).slice(0, 4000) };
}
