// W6-XMV-C (decisions D2 and D17 item 7): the harness's own permission and sandbox layer for a
// confined worker. One closed table (`drivers/confined-settings.ts`) holds, per shipped launch route,
// the documented setting a confined launch carries; every shipped driver applies its route's entry if
// and only if the launch carries the verified operating-system confinement parameters. Offline: the
// launches go to recording launchers and transports; no harness, model or harness home is used, so the
// EFFECT of a setting on a real harness is not observed here.

import { describe, expect, test } from "bun:test";
import pins from "../../../scripts/pins.json";
import { productionRouteLaunches } from "../src/daemon.ts";
import { harnessTurnExercises } from "../src/boundary/route-exercise.ts";
import {
  NO_SETTING_REASONS, confinedLaunchAdditions, confinedSettingOf, confinedSettings, hasVerifiedConfinement, withConfinedArgv,
  type ConfinedSetting, type NoSettingReason,
} from "../src/drivers/confined-settings.ts";
import { ClaudeCliDriver } from "../src/drivers/claude-cli.ts";
import { CodexExecDriver } from "../src/drivers/codex-exec.ts";
import { AgyCliDriver } from "../src/drivers/agy-cli.ts";
import { ClaudeStreamProtocol, CodexProtocol, AgyStreamProtocol } from "../src/drivers/native-wire.ts";
import { AcpGenericDriver, type AcpDriverBase, type AcpTransport } from "../src/drivers/acp-generic.ts";
import { OpenCodeDriver } from "../src/drivers/opencode.ts";
import { HermesDriver } from "../src/drivers/hermes.ts";
import { NamedRouteOperations, type AuthorizedOpenCodeSession } from "../src/drivers/named-route.ts";
import { PiRpcDriver } from "../src/drivers/pi-rpc.ts";
import { CopilotDriver } from "../src/drivers/copilot.ts";
import { CopilotWire, PiWire } from "../src/drivers/tool-wire.ts";
import { readOnlyGrant } from "../src/permissions/grant.ts";
import type { ConfinementSpawn } from "../src/execution-boundary.ts";
import type { DispatchRequest } from "../src/drivers/types.ts";
import { routeContext } from "./support/route-evidence.ts";

/** The verified operating-system confinement parameters a confined launch carries. */
const VERIFIED: ConfinementSpawn = Object.freeze({
  osEnforced: true, account: "worker", jobObject: "job", breakaway: "disabled", writableRoots: Object.freeze([]),
  egress: Object.freeze({ mode: "default-deny", allow: Object.freeze(["127.0.0.1:46326"]) }),
});
/** A descriptor that does not present verified enforcement (the launcher refuses it; no setting is applied). */
const UNVERIFIED: ConfinementSpawn = Object.freeze({ ...VERIFIED, osEnforced: false });
const NOTHING = { argv: [], session: {}, config: [] };

/**
 * The independent expectation, read from the documentation of the pinned versions (Claude Code
 * 2.1.314, OpenCode 2.2.5): the argv each route with a setting adds, and the reason of every other route.
 */
const EXPECTED_ARGV: Readonly<Record<string, readonly string[]>> = {
  "claude-cli/stream": ["--disallowedTools", "WebSearch", "--permission-mode", "bypassPermissions"],
  "opencode/opencode-standalone": ["--auto"],
  "opencode/opencode-free-model": ["--auto"],
};
const EXPECTED_NONE: Readonly<Record<string, NoSettingReason>> = {
  "codex-exec/exec": "no-pinned-version",
  "codex-exec/app-server": "no-pinned-version",
  "agy-cli/stream": "no-pinned-version",
  "opencode/opencode-acp": "no-launch-setting",
  "opencode/opencode-http": "no-launch-setting",
  "pi-rpc/rpc": "no-pinned-version",
  "pi-rpc/json": "no-pinned-version",
  "pi-rpc/acp": "no-pinned-version",
  "hermes/hermes-acp": "no-pinned-version",
  "hermes/hermes-oneshot": "no-pinned-version",
  "copilot/json": "no-pinned-version",
  "acp-generic/claude-agent-acp": "setting-outside-pin",
  "acp-generic/codex-acp": "no-pinned-version",
  "acp-generic/agy-acp": "no-pinned-version",
  "acp-generic/copilot-acp": "no-pinned-version",
  "acp-generic/cursor-agent-acp": "no-pinned-version",
};

const MODEL = "m";
const EFFORT = "medium";
const PROMPT = "do it";
const PAIR = "provider/demo";
const FREE = "opencode/demo-free";

/** The argv each shipped driver launches WITHOUT a confined setting (the routes whose argv the drivers build). */
const BASE_ARGV: Readonly<Record<string, readonly string[]>> = {
  "claude-cli/stream": ["-p", "--output-format", "stream-json", "--verbose", "--model", MODEL, "--effort", EFFORT],
  "codex-exec/exec": ["exec", "--json", "-m", MODEL, "-c", "model_reasoning_effort=" + EFFORT, "-"],
  "codex-exec/app-server": ["app-server"],
  "agy-cli/stream": ["--input-format", "stream-json", "--output-format", "stream-json", "--model", MODEL, "--effort", EFFORT],
  "opencode/opencode-standalone": ["run", "--standalone", "--format", "json", "--model", PAIR + "#" + EFFORT],
  "opencode/opencode-free-model": ["run", "--standalone", "--format", "json", "--model", FREE + "#" + EFFORT],
  "hermes/hermes-oneshot": ["chat", "-q", PROMPT, "--oneshot", "--format", "stream-json", "-m", "demo", "--provider", "provider", "--reasoning", EFFORT],
  "pi-rpc/rpc": ["--mode", "rpc", "--model", MODEL, "--thinking", EFFORT, "--no-mcp"],
  "pi-rpc/json": ["--mode", "json", "--model", MODEL, "--thinking", EFFORT, "-p", "--no-mcp"],
  "copilot/json": ["--output-format", "json", "--model", MODEL, "--effort", EFFORT],
};

/** Where a confined launch places the additions: after the driver's own argv, before a trailing stdin marker. */
function placed(base: readonly string[], added: readonly string[]): string[] {
  return base.at(-1) === "-" ? [...base.slice(0, -1), ...added, "-"] : [...base, ...added];
}

const keyOf = (setting: Pick<ConfinedSetting, "driver" | "route">) => `${setting.driver}/${setting.route}`;

function request(model: string, confinement: ConfinementSpawn | undefined): DispatchRequest {
  return {
    opId: "op-1", callIdentity: "call-0", runId: "run-1", stepId: "call-0", attemptId: "op-1-a1", prompt: PROMPT, model, effort: EFFORT,
    grant: readOnlyGrant(), worktree: { path: "checkout", baseCommit: "c".repeat(40), owner: "run-1" }, interaction: "autonomous",
    timeoutMs: 5000, attachments: [], options: {}, ...(confinement ? { confinement } : {}),
  };
}

interface Launch { readonly command: string; readonly argv: readonly string[]; readonly mode: string }
interface Observed {
  /** Every child the driver asked the launcher to create. */
  readonly launches: readonly Launch[];
  /** ACP: what each `session/new` was opened with (the frame itself is built by the ACP transport). */
  readonly sessions: readonly unknown[];
  /** HTTP: every message request body sent on the authorized session. */
  readonly bodies: readonly unknown[];
}

/** A recording launcher: it records each launch and hands back a child whose output is `frames`, then ends. */
function recordingLauncher(frames: readonly unknown[] = []) {
  const launches: Launch[] = [];
  return {
    launches,
    requirePiBroker() { throw new Error("no broker is mounted for a text call"); },
    async stage(_req: DispatchRequest, name: string) { return "staged-" + name; },
    async open(_req: DispatchRequest, command: string, argv: readonly string[], mode: string) {
      launches.push({ command, argv: [...argv], mode });
      return {
        stdout: (async function* () {
          if (frames.length) yield new TextEncoder().encode(frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n");
        })(),
        stdin: { async write() { }, async end() { } },
        exited: Promise.resolve(0),
        async cancel() { },
      };
    },
  };
}

const launched = (launches: readonly Launch[]): Observed => ({ launches, sessions: [], bodies: [] });

/** An ACP transport that records what `session/new` was opened with and answers one text turn. */
function recordingAcp(route: string) {
  const sessions: unknown[] = [];
  const transport: AcpTransport = {
    launch: "scripted", route,
    async sessionNew(descriptor, req, source) {
      sessions.push({ descriptor: descriptor ?? null, source, cwd: req.worktree.path });
      return { sessionId: "session-1", reportedTools: [] };
    },
    async toolsList() { return []; },
    async setConfigOption(_sessionId, want) { return { applied: true, model: want.model, effort: want.effort }; },
    async prompt(sessionId) { return { kind: "text", text: "done", sessionId, turnId: "turn-1" }; },
  };
  return { transport, sessions };
}

async function acpProbe(make: (transport: AcpTransport) => AcpDriverBase, driver: string, route: string, confinement?: ConfinementSpawn): Promise<Observed> {
  const { transport, sessions } = recordingAcp(route);
  const result = await make(transport).dispatch(request(MODEL, confinement), routeContext(driver, route, "tool", MODEL, EFFORT));
  expect(result.value).toBe("done");
  return { launches: [], sessions, bodies: [] };
}

async function namedProbe(driver: "opencode" | "hermes", route: string, model: string, confinement?: ConfinementSpawn): Promise<Observed> {
  const launcher = recordingLauncher(driver === "hermes"
    ? [{ type: "result", session_id: "named", result: "done", is_error: false, model: "demo", provider: "provider", reasoning: EFFORT }]
    : [{ type: "text", sessionID: "named", part: { text: "done" } }, { type: "step_finish", sessionID: "named", part: { reason: "stop" } }]);
  class ProbeHermes extends HermesDriver { protected override readonly named = new NamedRouteOperations({ launcher }); }
  class ProbeOpenCode extends OpenCodeDriver { protected override readonly named = new NamedRouteOperations({ launcher }); }
  const instance = driver === "hermes" ? new ProbeHermes(undefined, { route: route as "hermes-oneshot" })
    : new ProbeOpenCode(undefined, { route: route as "opencode-standalone" });
  const result = await instance.dispatch(request(model, confinement), routeContext(driver, route, "tool", model, EFFORT));
  expect(result.value).toBe("done");
  return launched(launcher.launches);
}

async function httpProbe(confinement?: ConfinementSpawn): Promise<Observed> {
  const req = request(PAIR, confinement);
  const bodies: unknown[] = [];
  const launches: Launch[] = [];
  const session: AuthorizedOpenCodeSession = {
    sessionId: "original", binding: { runId: req.runId, opId: req.opId, attemptId: req.attemptId }, grant: req.grant,
    async request(path, init) {
      const body = JSON.parse(String(init.body)) as { model: { providerID: string; modelID: string }; variant: string };
      bodies.push([path, init.method, body]);
      return Response.json({ info: { id: "message", sessionID: "original", role: "assistant", modelID: body.model.modelID,
        providerID: body.model.providerID, variant: body.variant, finish: "stop" }, parts: [{ type: "text", text: "done" }] });
    },
  };
  class HttpPeer extends OpenCodeDriver {
    protected override readonly named = new NamedRouteOperations({ httpSession: session, launcher: {
      async open(_req: DispatchRequest, command: string, argv: readonly string[], mode: string) {
        launches.push({ command, argv: [...argv], mode });
        throw new Error("the HTTP route launches no child");
      } } });
  }
  const result = await new HttpPeer(undefined, { route: "opencode-http" }).dispatch(req, routeContext("opencode", "opencode-http", "tool", PAIR, EFFORT));
  expect(result.value).toBe("done");
  return { launches, sessions: [], bodies };
}

type Probe = (confinement?: ConfinementSpawn) => Promise<Observed>;

/** Each shipped route's own launch path, through its shipped driver and wire. */
const PROBES: Readonly<Record<string, Probe>> = {
  "claude-cli/stream": async (confinement) => {
    const launcher = recordingLauncher([{ type: "result", subtype: "success", result: "ok", session_id: "s" }]);
    await new ClaudeCliDriver(new ClaudeStreamProtocol("claude", launcher))
      .dispatch(request(MODEL, confinement), routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT));
    return launched(launcher.launches);
  },
  "codex-exec/exec": async (confinement) => {
    const launcher = recordingLauncher();
    await new CodexExecDriver(new CodexProtocol({ launcher })).dispatch(request(MODEL, confinement), routeContext("codex-exec", "exec", "native", MODEL, EFFORT));
    return launched(launcher.launches);
  },
  "codex-exec/app-server": async (confinement) => {
    const launcher = recordingLauncher();
    await new CodexExecDriver(new CodexProtocol({ launcher, mode: "app-server" }))
      .dispatch(request(MODEL, confinement), routeContext("codex-exec", "app-server", "native", MODEL, EFFORT));
    return launched(launcher.launches);
  },
  "agy-cli/stream": async (confinement) => {
    const launcher = recordingLauncher();
    await new AgyCliDriver(new AgyStreamProtocol({ launcher, auth: "api-key" }))
      .dispatch(request(MODEL, confinement), routeContext("agy-cli", "stream-json", "native", MODEL, EFFORT));
    return launched(launcher.launches);
  },
  "opencode/opencode-acp": (confinement) => acpProbe((t) => new OpenCodeDriver(t, { route: "opencode-acp" }), "opencode", "opencode-acp", confinement),
  "opencode/opencode-standalone": (confinement) => namedProbe("opencode", "opencode-standalone", PAIR, confinement),
  "opencode/opencode-http": (confinement) => httpProbe(confinement),
  "opencode/opencode-free-model": (confinement) => namedProbe("opencode", "opencode-free-model", FREE, confinement),
  "pi-rpc/rpc": async (confinement) => {
    const launcher = recordingLauncher();
    await new PiRpcDriver(new PiWire("rpc", launcher)).dispatch(request(MODEL, confinement), routeContext("pi-rpc", "pi --mode rpc", "tool", MODEL, EFFORT));
    return launched(launcher.launches);
  },
  "pi-rpc/json": async (confinement) => {
    const launcher = recordingLauncher();
    const categories = { credentialSource: "home", billingPrincipal: "provider" };
    const wire = new PiWire("json", launcher, categories);
    const fallback = { mode: "json" as const, launch: "scripted" as const, routeIdentity: wire.routeIdentity!, connect: wire.connect.bind(wire) };
    const req = request(MODEL, confinement);
    await new PiRpcDriver({ mode: "rpc", available: false, async connect() { throw new Error("wrong route"); } }, fallback).dispatch(req, {
      ...routeContext("pi-rpc", "pi --mode json", "tool", MODEL, EFFORT),
      fallbackAuthorization: { ...categories, peer: "pi --mode json", runId: req.runId, opId: req.opId, stepId: req.stepId,
        attemptId: req.attemptId, grant: req.grant, launch: "in-process" },
    });
    return launched(launcher.launches);
  },
  "pi-rpc/acp": async (confinement) => {
    // The shipped Pi driver refuses its ACP route as unsupported before any launch.
    const launcher = recordingLauncher();
    expect(new PiRpcDriver(new PiWire("rpc", launcher)).dispatchAcp(request(MODEL, confinement)).failure?.code).toBe("unsupported");
    return launched(launcher.launches);
  },
  "hermes/hermes-acp": (confinement) => acpProbe((t) => new HermesDriver(t, { route: "hermes-acp" }), "hermes", "hermes-acp", confinement),
  "hermes/hermes-oneshot": (confinement) => namedProbe("hermes", "hermes-oneshot", PAIR, confinement),
  "copilot/json": async (confinement) => {
    const launcher = recordingLauncher();
    await new CopilotDriver(new CopilotWire(launcher))
      .dispatch(request(MODEL, confinement), routeContext("copilot", "copilot -p --output-format json", "tool", MODEL, EFFORT));
    return launched(launcher.launches);
  },
  ...Object.fromEntries(["claude-agent-acp", "codex-acp", "agy-acp", "copilot-acp", "cursor-agent-acp"].map((peer) => [
    "acp-generic/" + peer, (confinement?: ConfinementSpawn) => acpProbe((t) => new AcpGenericDriver(t), "acp-generic", peer, confinement)])),
};

describe("the closed table of confined-launch settings (decision D17 item 7)", () => {
  test("the table walks exactly the shipped launch routes: a route without an entry, or an entry without a route, fails", () => {
    const launches = productionRouteLaunches();
    for (const launch of launches) {
      const setting = confinedSettingOf({ launch: launch.launch, executable: launch.executable });
      expect([launch.driver, launch.route, setting && keyOf(setting), setting?.harness]).toEqual([launch.driver, launch.route, `${launch.driver}/${launch.route}`, launch.harness]);
    }
    expect(confinedSettings()).toHaveLength(launches.length);
    // The witnessed turn registry names the same launch routes, so it can build its argv from this table.
    const turns = harnessTurnExercises();
    expect(turns).toHaveLength(confinedSettings().length);
    for (const turn of turns) expect([turn.id, confinedSettingOf({ launch: turn.route, executable: turn.harness }) !== undefined]).toEqual([turn.id, true]);
  });

  test("the table holds exactly the documented settings, route by route", () => {
    const byRoute = new Map(confinedSettings().map((setting) => [keyOf(setting), setting]));
    expect([...byRoute.keys()].sort()).toEqual([...Object.keys(EXPECTED_ARGV), ...Object.keys(EXPECTED_NONE)].sort());
    for (const [key, argv] of Object.entries(EXPECTED_ARGV)) {
      expect([key, byRoute.get(key)]).toMatchObject([key, { kind: "argv", argv, changes: ["approval-prompts"] }]);
    }
    for (const [key, code] of Object.entries(EXPECTED_NONE)) {
      expect([key, byRoute.get(key)]).toMatchObject([key, { kind: "none-available", reason: { code } }]);
    }
  });

  test("every entry is tied to its harness's pin: a re-pin fails until the entry is read again from the new version", () => {
    const harnesses = pins.harnesses as unknown as Readonly<Record<string, { readonly version?: string | null }>>;
    for (const setting of confinedSettings()) {
      const pinned = harnesses[setting.harness]?.version ?? null;
      expect([keyOf(setting), setting.pinnedVersion]).toEqual([keyOf(setting), pinned]);
      for (const basis of setting.basis) {
        expect(basis.read).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(basis.document.length * basis.section.length).toBeGreaterThan(0);
      }
      if (pinned === null) expect(setting).toMatchObject({ kind: "none-available", reason: { code: "no-pinned-version" } });
      if (setting.kind === "none-available") {
        expect(NO_SETTING_REASONS).toContain(setting.reason.code);
        expect(setting.reason.detail.length).toBeGreaterThan(80);
        expect(setting.basis.length).toBeGreaterThan(0);
      } else {
        // An applied setting rests on documentation read for exactly the pinned version.
        expect(setting.basis.length).toBeGreaterThan(0);
        for (const basis of setting.basis) expect(basis.version).toBe(pinned!);
        expect(setting.changes.length).toBeGreaterThan(0);
        expect(setting.effect.length * setting.sandbox.length).toBeGreaterThan(0);
      }
    }
  });

  test("a route whose launch argv or session frame the drivers do not build carries no setting, and no session or config entry exists yet", () => {
    // The ACP routes (their argv and `session/new` are built by the ACP transport) and the authorized
    // OpenCode HTTP session have no driver path for an addition: an entry there would not be applied.
    for (const setting of confinedSettings()) {
      if (!Object.hasOwn(BASE_ARGV, keyOf(setting))) expect([keyOf(setting), setting.kind]).toEqual([keyOf(setting), "none-available"]);
    }
    expect(confinedSettings().filter((setting) => setting.kind === "session" || setting.kind === "config")).toEqual([]);
  });

  test("the table, its entries and the additions it hands out are deeply frozen", () => {
    expect(Object.isFrozen(confinedSettings())).toBe(true);
    for (const setting of confinedSettings()) {
      expect(Object.isFrozen(setting)).toBe(true);
      expect(Object.isFrozen(setting.basis)).toBe(true);
      if (setting.kind === "argv") expect(Object.isFrozen(setting.argv)).toBe(true);
      if (setting.kind === "none-available") expect(Object.isFrozen(setting.reason)).toBe(true);
      const additions = confinedLaunchAdditions(setting, { confinement: VERIFIED });
      expect([Object.isFrozen(additions), Object.isFrozen(additions.argv), Object.isFrozen(additions.session), Object.isFrozen(additions.config)])
        .toEqual([true, true, true, true]);
    }
  });
});

describe("the one function the turn registry and the drivers share", () => {
  test("additions are handed out only under verified confinement; an untabled route is refused either way", () => {
    expect([hasVerifiedConfinement({}), hasVerifiedConfinement({ confinement: UNVERIFIED }), hasVerifiedConfinement({ confinement: VERIFIED })])
      .toEqual([false, false, true]);
    for (const setting of confinedSettings()) {
      expect(confinedLaunchAdditions(setting, {})).toEqual(NOTHING);
      expect(confinedLaunchAdditions(setting, { confinement: undefined })).toEqual(NOTHING);
      expect(confinedLaunchAdditions(setting, { confinement: UNVERIFIED })).toEqual(NOTHING);
      expect(confinedLaunchAdditions(setting, { confinement: VERIFIED })).toEqual({ ...NOTHING, argv: [...(EXPECTED_ARGV[keyOf(setting)] ?? [])] });
    }
    for (const launch of [{}, { confinement: VERIFIED }]) {
      expect(() => confinedLaunchAdditions({ launch: "stream-json", executable: "claude-unregistered" }, launch)).toThrow("no confined-launch setting");
      expect(() => withConfinedArgv({ launch: "unshipped", executable: "claude" }, ["-p"], launch)).toThrow("no confined-launch setting");
    }
  });

  test("the confined argv follows the route's own argv, keeps a trailing stdin marker last, and never changes its input", () => {
    const route = { launch: "stream-json", executable: "claude" };
    const added = EXPECTED_ARGV["claude-cli/stream"]!;
    const own = Object.freeze(["-p", "--model", MODEL]);
    expect(withConfinedArgv(route, own, { confinement: VERIFIED })).toEqual([...own, ...added]);
    expect(withConfinedArgv(route, ["exec", "--json", "-"], { confinement: VERIFIED })).toEqual(["exec", "--json", ...added, "-"]);
    const unconfined = withConfinedArgv(route, own, {});
    expect(unconfined).toEqual([...own]);
    expect(unconfined).not.toBe(own);
    expect(withConfinedArgv(route, own, { confinement: UNVERIFIED })).toEqual([...own]);
    expect(own).toEqual(["-p", "--model", MODEL]);
  });
});

// The default-budget sweep: each route test dispatches three times through recording launchers (no process, no
// listener, no timer waited on); the slowest plain duration was the first, "claude-cli/stream": 239 ms on Windows
// (it warms the shared dispatch path). Every route test carries an explicit budget of at least ten times that and
// never below 30 s.
const BUDGET_30_S = 30_000;

describe("each shipped route's launch carries its tabled setting only under verified confinement", () => {
  for (const launch of productionRouteLaunches()) {
    const key = `${launch.driver}/${launch.route}`;
    test(key, async () => {
      const probe = PROBES[key];
      if (!probe) throw new Error(`no launch probe for the shipped route ${key}`);
      const [unconfined, unverified, confined] = [await probe(), await probe(UNVERIFIED), await probe(VERIFIED)];
      const added = EXPECTED_ARGV[key] ?? [];
      const base = BASE_ARGV[key];
      if (base) {
        expect(unconfined.launches.map((l) => l.argv)).toEqual([[...base]]);
        expect(unverified.launches.map((l) => l.argv)).toEqual([[...base]]);
        expect(confined.launches.map((l) => l.argv)).toEqual([placed(base, added)]);
        for (const observed of [unconfined, unverified, confined]) {
          expect(observed.launches.map((l) => [l.command, l.mode])).toEqual([[launch.executable, launch.launch]]);
        }
      } else {
        // The driver builds no argv for this route: it launches nothing itself, and a confined dispatch
        // opens its session or sends its request exactly as an unconfined one does.
        expect(added).toEqual([]);
        expect([unconfined.launches, unverified.launches, confined.launches]).toEqual([[], [], []]);
        expect(unverified.sessions).toEqual(unconfined.sessions);
        expect(confined.sessions).toEqual(unconfined.sessions);
        expect(unverified.bodies).toEqual(unconfined.bodies);
        expect(confined.bodies).toEqual(unconfined.bodies);
        if (key !== "pi-rpc/acp") expect(unconfined.sessions.length + unconfined.bodies.length).toBe(1);
      }
    }, BUDGET_30_S);
  }
});
