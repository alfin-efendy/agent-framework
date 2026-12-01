// The live legs of the hosts whose harness is not provisioned on the designated
// runner today (Hermes, Antigravity, Pi, Cursor, Copilot CLI), plus the registry of
// every Phase-1 live leg and the inventory item each one evidences.
//
// Each leg constructs and VALIDATES a scratch environment under the work root
// (`scratchHarnessEnv`: every home variable and the harness's own configuration
// home redirected inside a fresh leg home, one explicit PATH) BEFORE its first
// spawn — the `--version` probe included — installs the committed root into that
// home through the registered step (`steps.ts`) and observes it through the host's
// OWN surfaces (its validator, doctor, scanner, command list or plugin list). A fact
// that needs a host turn this revision does not drive stays `false`, so a present
// host never reports `pass` on an unproven fact; an absent host is `unsupported`
// naming exactly one provisioning item; a host that resolves but whose version
// probe fails is `failed`, naming the failed fact.

import { cpSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HARNESS_IDS, type HarnessId, type InventoryItemName } from "@afw/schemas";
import { PI_TOKEN_COMMAND } from "../emitters/pi.ts";
import { isolatedUserHome } from "../harness/env.ts";
import { runProcess, startLineChild } from "../harness/process.ts";
import { scratchHarnessEnv, type HarnessKind } from "../harness/scratch-env.ts";
import { PHASE1_STEPS, stepOf, type StepRegistry } from "../steps.ts";
import { codexLoaderLeg } from "./codex.ts";
import { absentItem, classifyRan, detectHost, notPresentLeg, type HostLegResult } from "./types.ts";

/** Options every leg receives. */
export interface LegOptions {
  /** The committed `targets/` directory. */
  readonly targetsDir: string;
  /** A fresh directory under the work root for this leg. */
  readonly scratchDir: string;
  readonly sourceEnv?: NodeJS.ProcessEnv;
  /** The step registry the leg drives (defaults to the shipped `PHASE1_STEPS`). */
  readonly steps?: StepRegistry;
}

function copyInto(targetRoot: string, dest: string): string {
  cpSync(targetRoot, dest, { recursive: true, filter: (src) => src.split(/[\\/]/).pop() !== "node_modules" });
  return dest;
}

/** A fresh leg home under the scratch directory and its validated scratch environment. */
function legHome(opts: LegOptions, label: string, harness: HarnessKind): { home: string; env: Record<string, string> } {
  mkdirSync(opts.scratchDir, { recursive: true });
  const home = mkdtempSync(join(opts.scratchDir, `${label} `));
  return { home, env: scratchHarnessEnv({ harness, home, sourceEnv: opts.sourceEnv ?? process.env }) };
}

function tokenOf(file: string, read: (json: Record<string, unknown>) => unknown): string | undefined {
  try {
    const value = read(JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Facts no turn-driven proof exists for in these legs this revision. */
const TURN_FACT = "hookEnforcedInHostTurn";

/**
 * The pinned harness id of the Cursor agent CLI, once the contract gives Cursor a
 * harness slot; until then its live provisioning is an operator item.
 */
export function cursorHarnessId(): HarnessId | undefined {
  return (HARNESS_IDS as readonly string[]).includes("cursor") ? ("cursor" as HarnessId) : undefined;
}

// ---- Hermes ------------------------------------------------------------------------

/** Hermes loader leg: install, enable and run the host's plugin doctor (real register(ctx)). */
export async function hermesLoaderLeg(opts: LegOptions): Promise<HostLegResult> {
  const facts = ["installed", "registeredByHost", TURN_FACT];
  const target = "targets/hermes/afw";
  const steps = stepOf(opts.steps ?? PHASE1_STEPS, "hermes-loader");
  const { home, env } = legHome(opts, "hermes home", "hermes");
  const detected = await detectHost("hermes", env, home, { harness: "hermes" });
  if (detected.status !== "present") return notPresentLeg(detected, "hermes", "loader", target, absentItem("hermes"), facts, "install the pinned Hermes CLI (scripts/pins.json harnesses.hermes)");
  const receipt = steps.install({ targetRoot: join(opts.targetsDir, "hermes", "afw"), hermesHome: env["HERMES_HOME"]!, pluginId: "afw" });
  const doctor = await steps.doctor({ root: receipt.installedRoot, env, cwd: home });
  return classifyRan({
    host: "hermes", leg: "loader", target, status: "failed", reason: "", version: detected.version,
    facts: { installed: true, registeredByHost: doctor.status === "ok", [TURN_FACT]: false },
    evidence: { enabled: receipt.enabled, mcpServers: receipt.mcpServers, doctor: doctor.status },
  });
}

/** Hermes install-scanner leg: the host's own install scan over the committed root. */
export async function hermesScannerLeg(opts: LegOptions): Promise<HostLegResult> {
  const target = "targets/hermes/afw";
  const steps = stepOf(opts.steps ?? PHASE1_STEPS, "hermes-install-scanner");
  const { home, env } = legHome(opts, "hermes scan", "hermes");
  const detected = await detectHost("hermes", env, home, { harness: "hermes" });
  if (detected.status !== "present") return notPresentLeg(detected, "hermes", "install-scanner", target, absentItem("hermes"), ["scanClean"], "install the pinned Hermes CLI (scripts/pins.json harnesses.hermes)");
  const scan = await steps.scan({ root: copyInto(join(opts.targetsDir, "hermes", "afw"), join(home, "afw")), env, cwd: home });
  return classifyRan({
    host: "hermes", leg: "install-scanner", target, status: "failed", reason: scan.status === "rejected" ? scan.reason : "", version: detected.version,
    facts: { scanClean: scan.status === "clean" }, evidence: { scan: scan.status },
  });
}

// ---- Antigravity ---------------------------------------------------------------------

/** Antigravity loader leg: the host's strict validator, then a local install. */
export async function antigravityLoaderLeg(opts: LegOptions): Promise<HostLegResult> {
  const facts = ["validatedByHost", "installed", TURN_FACT];
  const target = "targets/antigravity/afw";
  const steps = stepOf(opts.steps ?? PHASE1_STEPS, "antigravity-loader");
  const { home, env } = legHome(opts, "antigravity home", "agy");
  const detected = await detectHost("agy", env, home, { harness: "agy" });
  if (detected.status !== "present") return notPresentLeg(detected, "antigravity", "loader", target, absentItem("agy"), facts, "install the pinned Antigravity CLI (scripts/pins.json harnesses.agy)");
  const root = copyInto(join(opts.targetsDir, "antigravity", "afw"), join(home, "plugin", "afw"));
  const validated = await steps.validate({ root, env, cwd: home });
  const install = await steps.install({ targetRoot: root, env, cwd: home });
  return classifyRan({
    host: "antigravity", leg: "loader", target, status: "failed", reason: install.status === "failed" ? install.reason : "", version: detected.version,
    facts: { validatedByHost: validated.status === "valid", installed: install.status === "installed", [TURN_FACT]: false },
    evidence: { validate: validated.status === "absent" ? "absent" : { status: validated.status, errors: validated.errors.length, warnings: validated.warnings.length }, install: install.status },
  });
}

// ---- Pi ------------------------------------------------------------------------------

/** Pi loader leg: a local-package install, then the host's command list over RPC. */
export async function piLoaderLeg(opts: LegOptions): Promise<HostLegResult> {
  const facts = ["installed", "tokenPublishedThroughHost", TURN_FACT];
  const target = "targets/pi/afw";
  const steps = stepOf(opts.steps ?? PHASE1_STEPS, "pi-loader");
  const { home, env } = legHome(opts, "pi home", "pi");
  const detected = await detectHost("pi", env, home, { harness: "pi" });
  if (detected.status !== "present") return notPresentLeg(detected, "pi", "loader", target, absentItem("pi"), facts, "install the pinned Pi CLI (scripts/pins.json harnesses.pi)");
  const root = copyInto(join(opts.targetsDir, "pi", "afw"), join(home, "package", "afw"));
  const agentDir = join(home, "agent");
  const install = await steps.install({ targetRoot: root, agentDir, env, cwd: home });
  const expected = tokenOf(join(root, "package.json"), (j) => (j["afw"] as Record<string, unknown> | undefined)?.["loaderToken"]);
  let published = false;
  const child = startLineChild("pi", ["--mode", "rpc", "--agent-dir", agentDir, "--no-session", "--no-approve"], { cwd: home, env, harness: "pi" });
  if (child) {
    published = await new Promise<boolean>((resolveListed) => {
      const timer = setTimeout(() => resolveListed(false), 60_000);
      // A host that exits without answering published nothing.
      void child.exited.then(() => {
        clearTimeout(timer);
        resolveListed(false);
      });
      child.onLine((line) => {
        try {
          const message = JSON.parse(line) as { type?: string; data?: { commands?: { name?: string; description?: string }[] } };
          if (message.type !== "response" || !message.data?.commands) return;
          clearTimeout(timer);
          resolveListed(message.data.commands.some((c) => c.name === PI_TOKEN_COMMAND && c.description === expected));
        } catch {
          // not a JSON line
        }
      });
      child.send({ type: "get_commands", id: "afw-token" });
    });
    child.close();
  }
  return classifyRan({
    host: "pi", leg: "loader", target, status: "failed", reason: install.status === "failed" ? install.reason : "", version: detected.version,
    facts: { installed: install.status === "installed", tokenPublishedThroughHost: published, [TURN_FACT]: false },
    evidence: { install: install.status },
  });
}

// ---- Cursor and Copilot CLI (the portable root) ----------------------------------------

/** Cursor portable-install leg: the local-plugin install, observed by the Cursor CLI's plugin list. */
export async function cursorInstallLeg(opts: LegOptions): Promise<HostLegResult> {
  const facts = ["installed", "listedByHost", TURN_FACT];
  const target = "targets/portable/afw";
  const steps = stepOf(opts.steps ?? PHASE1_STEPS, "cursor-portable-install");
  const { home, env } = legHome(opts, "cursor home", "cursor");
  const detected = await detectHost("cursor-agent", env, home, { harness: "cursor" });
  // Until the contract gives Cursor a pinned harness slot its live provisioning is an operator item.
  if (detected.status !== "present") {
    const remedy = cursorHarnessId() ? "install the pinned Cursor CLI (scripts/pins.json harnesses.cursor)" : "install the Cursor agent CLI (cursor-agent)";
    return notPresentLeg(detected, "cursor", "portable-install", target, absentItem(cursorHarnessId()), facts, remedy);
  }
  const install = steps.install({ targetRoot: join(opts.targetsDir, "portable", "afw"), userHome: isolatedUserHome(home), pluginId: "afw" });
  const listed = await runProcess("cursor-agent", ["plugin", "list"], { cwd: home, env, timeoutMs: 120_000, harness: "cursor" });
  return classifyRan({
    host: "cursor", leg: "portable-install", target, status: "failed", reason: install.status === "failed" ? install.reason : "", version: detected.version,
    facts: { installed: install.status === "installed", listedByHost: listed.code === 0 && /\bafw\b/.test(listed.stdout), [TURN_FACT]: false },
    evidence: { install: install.status, listExit: listed.code },
  });
}

/** Copilot CLI portable-install leg: install from the local path, observed by the host's plugin list. */
export async function copilotInstallLeg(opts: LegOptions): Promise<HostLegResult> {
  const facts = ["installed", "listedByHost", TURN_FACT];
  const target = "targets/portable/afw";
  const steps = stepOf(opts.steps ?? PHASE1_STEPS, "copilot-cli-portable-install");
  const { home, env } = legHome(opts, "copilot home", "copilot");
  const detected = await detectHost("copilot", env, home, { harness: "copilot" });
  if (detected.status !== "present") return notPresentLeg(detected, "copilot", "portable-install", target, absentItem("copilot"), facts, "install the pinned Copilot CLI (scripts/pins.json harnesses.copilot)");
  const root = copyInto(join(opts.targetsDir, "portable", "afw"), join(home, "plugin", "afw"));
  const install = await steps.install({ targetRoot: root, env, cwd: home });
  const listed = await runProcess("copilot", ["plugin", "list"], { cwd: home, env, timeoutMs: 120_000, harness: "copilot" });
  return classifyRan({
    host: "copilot", leg: "portable-install", target, status: "failed", reason: install.status === "failed" ? install.reason : "", version: detected.version,
    facts: { installed: install.status === "installed", listedByHost: listed.code === 0 && /\bafw\b/.test(listed.stdout), [TURN_FACT]: false },
    evidence: { install: install.status, listExit: listed.code },
  });
}

// ---- The registry --------------------------------------------------------------------

/** One Phase-1 live leg: what it runs and which inventory item it evidences live. */
export interface PhaseOneLiveLeg {
  readonly host: string;
  readonly leg: string;
  /** The harness whose provisioning gates the leg (undefined: an operator item). */
  readonly harness: HarnessId | undefined;
  readonly inventory: InventoryItemName;
  run(opts: LegOptions): Promise<HostLegResult>;
}

/** Every Phase-1 live leg, in report order. */
export const PHASE1_LIVE_LEGS: readonly PhaseOneLiveLeg[] = Object.freeze([
  {
    host: "codex", leg: "loader", harness: "codex", inventory: "codex-native",
    run: (o: LegOptions) => codexLoaderLeg({
      targetRoot: join(o.targetsDir, "codex", "afw"), scratchDir: o.scratchDir,
      ...(o.sourceEnv ? { sourceEnv: o.sourceEnv } : {}), ...(o.steps ? { steps: o.steps } : {}),
    }),
  },
  { host: "hermes", leg: "loader", harness: "hermes", inventory: "hermes-loader", run: hermesLoaderLeg },
  { host: "hermes", leg: "install-scanner", harness: "hermes", inventory: "hermes-install-scanner", run: hermesScannerLeg },
  { host: "antigravity", leg: "loader", harness: "agy", inventory: "antigravity-loader", run: antigravityLoaderLeg },
  { host: "pi", leg: "loader", harness: "pi", inventory: "pi-loader", run: piLoaderLeg },
  { host: "cursor", leg: "portable-install", harness: cursorHarnessId(), inventory: "cursor-portable-install", run: cursorInstallLeg },
  { host: "copilot", leg: "portable-install", harness: "copilot", inventory: "copilot-cli-portable-install", run: copilotInstallLeg },
] satisfies PhaseOneLiveLeg[]);
