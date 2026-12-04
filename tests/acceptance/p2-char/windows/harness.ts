// The pinned harness binaries the probe starts: enumerated from the version pins, located
// as already installed programs (never installed by the probe), each run with a fresh
// isolated home (every home, configuration, data, cache and temporary variable redirected
// under the work root) and an environment built from scratch, so no credential or setting
// of the operator reaches it. No run contacts a model: `version` and `help` exit at once,
// and a `start` runs only inside a route whose network containment the probe verified.

import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HarnessCommand, HarnessContext, HarnessRun, Placement, UnmeasurableItem } from "./record.ts";
import { launch, type LaunchContext } from "./launch.ts";
import { createDirectoryWithSddl } from "./win32.ts";

export interface PinnedHarness {
  readonly harness: string;
  readonly pin: string;
}

/** Every harness slot whose version pin is set (a `null` pin is never guessed). */
export function pinnedHarnesses(pins: unknown): PinnedHarness[] {
  const harnesses = (pins as { harnesses?: Record<string, unknown> } | null)?.harnesses ?? {};
  const out: PinnedHarness[] = [];
  for (const [harness, slot] of Object.entries(harnesses)) {
    if (harness.startsWith("$")) continue;
    const version = (slot as { version?: unknown } | null)?.version;
    if (typeof version === "string" && version.length > 0) out.push({ harness, pin: version });
  }
  return out.sort((a, b) => a.harness.localeCompare(b.harness));
}

/** The program a package-manager command shim starts (`"%dp0%\<relative>" %*`), relative to the shim. */
export function shimTarget(shimText: string): string | undefined {
  const match = /"%dp0%\\([^"]+\.exe)"/i.exec(shimText);
  return match ? match[1] : undefined;
}

/** The first dotted version number a program printed. */
export function parseVersion(output: string): string | null {
  return /(?<![\d.])(\d+\.\d+\.\d+)(?!\d)/.exec(output)?.[1] ?? null;
}

/** The first denial a program itself reported, if any (an error name or message and what follows it on the line). */
export function firstReportedDenial(output: string): string | null {
  const match = /(EACCES|EPERM|access is denied|permission denied|access denied)[^\r\n]{0,160}/i.exec(output);
  return match ? match[0] : null;
}

/** Whether a start stopped at the harness's own authentication gate (its output says it is not logged in). */
export function reachedAuthenticationGate(output: string): boolean {
  return /not logged in|please run \/login|invalid api key|authentication required|unauthori[sz]ed/i.test(output);
}

/** The transport answered: a stream-json initialisation line, or a JSON-RPC response to request 1. */
export function transportResponded(harness: string, stdout: string): boolean {
  const lines = stdout.split(/\r?\n/);
  if (harness === "opencode") return lines.some((line) => line.includes('"jsonrpc"') && line.includes('"id":1') && (line.includes('"result"') || line.includes('"error"')));
  return lines.some((line) => line.trimStart().startsWith("{") && line.includes('"type":"system"') && line.includes('"subtype":"init"'));
}

/** Error lines from log files the harness wrote inside its own isolated home (at most three). */
export function homeLogErrors(home: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || found.length >= 3) return;
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry);
      let stat;
      try {
        stat = statSync(path);
      } catch {
        continue;
      }
      if (stat.isDirectory()) walk(path, depth + 1);
      else if (/\.log$/i.test(entry) && stat.size < 4 * 1024 * 1024) {
        for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
          if (/level=ERROR|\bERROR\b|\berror:/i.test(line) && found.length < 3) found.push(line.slice(0, 300));
        }
      }
    }
  };
  walk(home, 0);
  return found;
}

/** Locate the installed executable of a harness: the program on PATH, through its command shim when it is one. */
export function locateInstalled(harness: string): { path?: string; via: string } {
  const found = Bun.which(harness);
  if (!found) return { via: "not on PATH" };
  if (/\.exe$/i.test(found)) return { path: realpathSync.native(found), via: "PATH executable" };
  const shim = /\.cmd$/i.test(found) ? found : existsSync(`${found}.cmd`) ? `${found}.cmd` : undefined;
  if (!shim) return { via: "PATH entry is neither an executable nor a command shim" };
  const target = shimTarget(readFileSync(shim, "utf8"));
  if (!target) return { via: "command shim names no executable" };
  const path = join(dirname(shim), target);
  return existsSync(path) ? { path: realpathSync.native(path), via: "command shim target" } : { via: "command shim target missing" };
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return `sha-256:${hash.digest("hex")}`;
}

const HOME_VARIABLES = ["home", "appdata", "localappdata", "xdg-config", "xdg-data", "xdg-cache", "xdg-state", "temp", "config"] as const;

/**
 * Create a fresh home whose DACL grants the runner and the mechanism's identity (and, for
 * a container, a low integrity label so the low-integrity child may write), and return the
 * environment that redirects every home-like variable into it.
 */
export function isolatedHome(home: string, userSid: string, identitySid: string | null, lowLabel: boolean, systemRoot: string): Record<string, string> {
  const grant = identitySid ? `(A;OICI;0x1301bf;;;${identitySid})` : "";
  createDirectoryWithSddl(home, `D:P(A;OICI;FA;;;${userSid})${grant}${lowLabel ? "S:(ML;OICI;NW;;;LW)" : ""}`);
  const sub = (name: string) => {
    const dir = join(home, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const dirs = Object.fromEntries(HOME_VARIABLES.map((name) => [name, sub(name)])) as Record<typeof HOME_VARIABLES[number], string>;
  return {
    SystemRoot: systemRoot,
    windir: systemRoot,
    PATH: `${join(systemRoot, "System32")};${systemRoot}`,
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    ComSpec: join(systemRoot, "System32", "cmd.exe"),
    OS: "Windows_NT",
    NUMBER_OF_PROCESSORS: process.env.NUMBER_OF_PROCESSORS ?? "1",
    PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE ?? "AMD64",
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    APPDATA: dirs.appdata,
    LOCALAPPDATA: dirs.localappdata,
    XDG_CONFIG_HOME: dirs["xdg-config"],
    XDG_DATA_HOME: dirs["xdg-data"],
    XDG_CACHE_HOME: dirs["xdg-cache"],
    XDG_STATE_HOME: dirs["xdg-state"],
    TEMP: dirs.temp,
    TMP: dirs.temp,
    TMPDIR: dirs.temp,
    CLAUDE_CONFIG_DIR: dirs.config,
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    NO_COLOR: "1",
    TERM: "dumb",
  };
}

/** The tested command per harness and command kind; `undefined` when no pre-authentication start is declared. */
export function harnessCommand(harness: string, command: HarnessCommand): { args: string[]; stdin?: string; closeStdin: boolean; stopWhen?: (out: string) => boolean } | undefined {
  if (command === "version") return { args: ["--version"], closeStdin: true };
  if (command === "help") return { args: ["--help"], closeStdin: true };
  if (harness === "claude") {
    // The native driver's transport (`claude -p --output-format stream-json`), with a prompt on
    // standard input and no credential: it stops at its authentication gate.
    return { args: ["-p", "--output-format", "stream-json", "--verbose"], stdin: "afw characterization probe\n", closeStdin: true };
  }
  if (harness === "opencode") {
    // The ACP transport (`opencode acp`): one `initialize` request, which needs no authentication.
    const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    return {
      args: ["acp"], stdin: `${initialize}\n`, closeStdin: false,
      stopWhen: (out) => transportResponded("opencode", out),
    };
  }
  return undefined;
}

export interface HarnessRunRequest {
  readonly harness: string;
  readonly binary: string;
  readonly placement: Placement;
  readonly context: HarnessContext;
  readonly command: HarnessCommand;
  readonly launchContext: LaunchContext;
  readonly identitySid: string | null;
  readonly lowLabel: boolean;
  readonly home: string;
  readonly ioDir: string;
  readonly userSid: string;
  readonly systemRoot: string;
  readonly grants: readonly string[];
  readonly skip?: { readonly reason: string; readonly item?: UnmeasurableItem };
}

const head = (text: string) => text.slice(0, 400);

export async function runHarness(request: HarnessRunRequest): Promise<HarnessRun> {
  const declared = harnessCommand(request.harness, request.command);
  const argv = declared ? [request.binary, ...declared.args] : [request.binary];
  const base = { harness: request.harness, context: request.context, placement: request.placement, command: request.command, argv, grants: request.grants };
  if (request.skip) {
    return { ...base, outcome: "skipped", skipReason: request.skip.reason, ...(request.skip.item ? { skipItem: request.skip.item } : {}) };
  }
  if (!declared) return { ...base, outcome: "skipped", skipReason: "no pre-authentication start is declared for this harness" };
  const environment = isolatedHome(request.home, request.userSid, request.identitySid, request.lowLabel, request.systemRoot);
  const result = await launch({
    ctx: request.launchContext,
    application: request.binary,
    argv,
    environment,
    cwd: environment.HOME!,
    ioDir: request.ioDir,
    ioName: `${request.harness}-${request.context}-${request.placement}-${request.command}`,
    userSid: request.userSid,
    ...(declared.stdin !== undefined ? { stdinText: declared.stdin } : {}),
    closeStdin: declared.closeStdin,
    budgetMs: request.command === "start" ? 30_000 : 60_000,
    ...(declared.stopWhen ? { stopWhen: declared.stopWhen } : {}),
  });
  if (!result.created) return { ...base, outcome: "create-failed", ...(result.createCode !== undefined ? { createCode: result.createCode } : {}), durationMs: result.durationMs };
  const combined = `${result.stdout}\n${result.stderr}`;
  return {
    ...base,
    outcome: "ran",
    ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
    terminatedByProbe: result.terminatedByProbe,
    durationMs: result.durationMs,
    ...(result.jobProcessesTotal !== null ? { jobProcessesTotal: result.jobProcessesTotal } : {}),
    stdoutHead: head(result.stdout),
    stderrHead: head(result.stderr),
    stdoutDigest: `sha-256:${createHash("sha256").update(result.stdout).digest("hex")}`,
    observedVersion: request.command === "version" ? parseVersion(result.stdout) : null,
    transportResponded: request.command === "start" ? transportResponded(request.harness, result.stdout) : null,
    authenticationGate: request.command === "start" ? reachedAuthenticationGate(result.stdout) : null,
    firstReportedDenial: firstReportedDenial(combined),
    homeLogErrors: homeLogErrors(request.home),
  };
}
