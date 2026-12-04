// The shipped route tables, the concrete GATE-2 route enumerator, the capability
// template policy labels and the trusted writer-rung attestation (spec section 3.2;
// plan phase-1-wave-6-7 sections 1.1 items 6 and 8, 4 and 5).
//
// The enumerator lists every Phase-1 driver's routes from the SAME tables the drivers
// select their modes from: shipped-table order, the primary first, names matching
// `ROUTE_NAME_PATTERN`, pin-key harness ids (`ACP_PEER_HARNESS` for the acp-generic
// peers) and the per-route requirements (paid, route items). Each list passes
// `checkRouteList` and matches the spec section 3.2 / plan section 5 table.

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import {
  ACP_PEER_HARNESS, DRIVER_HARNESS, PHASE1_DRIVER_IDS, ROUTE_NAME_PATTERN, checkRouteList, exercisedSubjectError, isProvisioningItemId,
  parsePhase1Pins, pinKeyOf,
  routeInventoryOf, routeRequiredItems, routeSubject, type Phase1DriverId,
} from "@afw/schemas";
import { readPhase1PinsAtRevision } from "../../../tests/acceptance/lib/phase1.ts";
import {
  ACP_FALLBACK_PEERS, ACP_GENERIC_ONLY_PEERS, ACP_GENERIC_PEER_ROUTES, AGY_CLI_ROUTES, CLAUDE_CLI_ROUTES, CODEX_EXEC_ROUTES, COPILOT_ROUTES,
  PI_RPC_ROUTES, driverRouteEnumerator, driverRouteTables, listDriverRoutes, routeEntriesFromRows,
  AcpGenericDriver, AgyCliDriver, ClaudeCliDriver, CodexExecDriver, CopilotDriver, HermesDriver, OpenCodeDriver, PiRpcDriver,
  OPENCODE_ROUTES, HERMES_ROUTES,
} from "../src/drivers/index.ts";
import { claudeCliTemplate } from "../src/drivers/claude-cli.ts";
import { codexExecTemplate } from "../src/drivers/codex-exec.ts";
import { agyCliTemplate } from "../src/drivers/agy-cli.ts";
import { acpGenericTemplate } from "../src/drivers/acp-generic.ts";
import { opencodeTemplate } from "../src/drivers/opencode.ts";
import { hermesTemplate } from "../src/drivers/hermes.ts";
import { piRpcTemplate } from "../src/drivers/pi-rpc.ts";
import { copilotTemplate } from "../src/drivers/copilot.ts";
import { capabilityTemplates } from "../src/capability.ts";
import { readOnlyGrant } from "../src/permissions/grant.ts";
import type { AgentDriver, DispatchRequest, DriverContext, WriterOutputSource } from "../src/drivers/types.ts";
import { RecordingAcpTransport, RecordingHermesTransport, RecordingOpenCodeTransport } from "./support/acp-transports.ts";
import { RecordingAgyTransport, RecordingClaudeTransport, RecordingCodexTransport } from "./support/native.ts";
import { routeContext } from "./support/route-evidence.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

/**
 * The provisioning item a named acp-generic peer requires, derived from the VOCABULARY
 * (independently of the enumerator under test): the peer's own item when the vocabulary
 * names one, else the generic peer item of a vocabulary that has no per-peer items.
 */
function peerItem(peer: string): string {
  const named = `route.acp-generic.${peer}.peer`;
  return isProvisioningItemId(named) ? named : "route.acp-generic.peer";
}

/** The expected spec section 3.2 / plan section 5 rows: [route, subject mode, paid, route items]. */
const EXPECTED: Record<Phase1DriverId, readonly (readonly [string, string, boolean, readonly string[]])[]> = {
  "claude-cli": [["stream", "stream-json", true, []]],
  "codex-exec": [["exec", "exec", true, []], ["app-server", "app-server", true, []]],
  "agy-cli": [["stream", "stream-json", true, []]],
  opencode: [
    ["opencode-acp", "opencode-acp", true, []], ["opencode-standalone", "opencode-standalone", true, []],
    ["opencode-http", "opencode-http", true, []], ["opencode-free-model", "opencode-free-model", false, ["route.opencode-free-model.reachable"]],
  ],
  "pi-rpc": [["rpc", "pi --mode rpc", true, []], ["json", "pi --mode json", true, []], ["acp", "pi acp", true, ["route.pi-acp.peer"]]],
  hermes: [["hermes-acp", "hermes-acp", true, []], ["hermes-oneshot", "hermes-oneshot", true, []]],
  copilot: [["json", "copilot -p --output-format json", true, []]],
  "acp-generic": [
    ["claude-agent-acp", "claude-agent-acp", true, [peerItem("claude-agent-acp")]], ["codex-acp", "codex-acp", true, [peerItem("codex-acp")]],
    ["agy-acp", "agy-acp", true, [peerItem("agy-acp")]], ["copilot-acp", "copilot-acp", true, [peerItem("copilot-acp")]],
    ["cursor-agent-acp", "cursor-agent-acp", true, [peerItem("cursor-agent-acp")]],
  ],
};

const HARNESS: Record<Phase1DriverId, string | undefined> = {
  "claude-cli": "claude", "codex-exec": "codex", "agy-cli": "agy", opencode: "opencode", "pi-rpc": "pi", hermes: "hermes", copilot: "copilot", "acp-generic": undefined,
};

describe("the concrete route enumerator lists every driver's shipped table", () => {
  test("all eight drivers: shipped-table order, routes[0] primary, valid names, pin-key harnesses, requirements, checkRouteList", () => {
    expect(Object.keys(driverRouteTables()).sort()).toEqual([...PHASE1_DRIVER_IDS].sort());
    for (const driver of PHASE1_DRIVER_IDS) {
      const routes = driverRouteEnumerator.listRoutes(driver);
      expect(checkRouteList(driver, routes)).toBe(routes);
      const actual: unknown = routes.map((r) => [r.route, r.subject.mode, r.requires.paid, [...r.requires.routeItems]]);
      expect(actual).toEqual(EXPECTED[driver].map(([route, mode, paid, items]) => [route, mode, paid, [...items]]));
      expect(routes.map((r) => r.primary)).toEqual(routes.map((_, i) => i === 0));
      for (const r of routes) {
        expect(ROUTE_NAME_PATTERN.test(r.route)).toBe(true);
        expect(r.subject).toMatchObject({ driver, adapterVersion: "0.0.0" });
        expect(r.subject.harness).toBe(HARNESS[driver] ?? ACP_PEER_HARNESS[r.route]!);
        // The trusted required items: runner + pin-key harness + route items (+ consent when paid).
        expect(routeRequiredItems(r)).toContain(`harness.${r.subject.harness}.installed` as never);
        expect(routeRequiredItems(r).includes("operator.live-spend-consent")).toBe(r.requires.paid);
      }
    }
  });

  test("the acp-generic rows are exactly the covered T1 ACP fallback peers, each with its harness's pin key", () => {
    expect(listDriverRoutes("acp-generic").map((r) => [r.route, r.subject.harness])).toEqual(Object.entries(ACP_PEER_HARNESS));
    expect(ACP_GENERIC_PEER_ROUTES.map((r) => r.name)).toEqual(Object.keys(ACP_PEER_HARNESS));
    // Every covered peer is either a dedicated driver's named fallback or reached ONLY through
    // acp-generic (a harness with no dedicated Phase-1 driver: Cursor); the two sets partition it.
    const generalOnly = [...ACP_GENERIC_ONLY_PEERS].sort();
    expect(generalOnly).toEqual(["cursor-agent-acp"]);
    for (const peer of generalOnly) {
      expect((Object.values(DRIVER_HARNESS) as (string | undefined)[]).includes(ACP_PEER_HARNESS[peer])).toBe(false);
    }
    expect([...(Object.values(ACP_FALLBACK_PEERS) as string[]), ...generalOnly].sort()).toEqual(Object.keys(ACP_PEER_HARNESS).sort());
    expect((Object.values(ACP_FALLBACK_PEERS) as string[]).some((peer) => generalOnly.includes(peer))).toBe(false);
  });

  test("the trusted inventory builds from the enumerator, and the lists are immutable", () => {
    const inventory = routeInventoryOf(driverRouteEnumerator, "rev-1");
    expect(Object.values(inventory.drivers).flat()).toHaveLength(Object.values(EXPECTED).flat().length);
    const claude = listDriverRoutes("claude-cli");
    expect(Object.isFrozen(claude) && Object.isFrozen(claude[0]) && Object.isFrozen(claude[0]!.subject) && Object.isFrozen(claude[0]!.requires.routeItems)).toBe(true);
    expect(() => (claude as RouteEntryMutable[]).push(claude[0]!)).toThrow();
    expect(() => listDriverRoutes("fake" as Phase1DriverId)).toThrow("not a Phase-1 driver");
  });

  // Plain: 44 / 46 / 42 ms on Windows, 4 ms on WSL2; spawns processes.
  test("every entry's pin-key harness resolves through the COMMITTED pins at HEAD (readPhase1PinsAtRevision)", () => {
    const repoRoot = join(import.meta.dir, "..", "..", "..");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const pins = readPhase1PinsAtRevision(repoRoot, head);
    for (const driver of PHASE1_DRIVER_IDS) {
      for (const entry of listDriverRoutes(driver)) {
        const key = pinKeyOf(driver, entry.route);
        expect(key).toBe(entry.subject.harness as never);
        expect(Object.hasOwn(pins.models, key!) && Object.hasOwn(pins.harnesses, key!)).toBe(true);
      }
    }
  }, BUDGET_30_S);

  test("an exercised subject completed from an entry with the runner tuple and filled pins passes the pin check", () => {
    const pins = parsePhase1Pins({
      harnesses: Object.fromEntries(["claude", "codex", "agy", "opencode", "pi", "hermes", "copilot"].map((h) => [h, { version: `${h}-v1` }])),
      models: Object.fromEntries(["claude", "codex", "agy", "opencode", "pi", "hermes", "copilot"].map((h) => [h, { id: `${h}-pinned-model-1` }])),
    });
    for (const driver of PHASE1_DRIVER_IDS) {
      for (const entry of listDriverRoutes(driver)) {
        const key = entry.subject.harness as keyof typeof pins.models;
        const subject = routeSubject(entry, { model: pins.models[key]!, harnessVersion: pins.harnesses[key]!, hostOS: "windows", policy: "phase-1" });
        expect(exercisedSubjectError(subject, driver, entry.route, pins, "phase-1")).toBeUndefined();
        expect(exercisedSubjectError({ ...subject, model: "a-label" }, driver, entry.route, pins, "phase-1")).toBe("subject model differs from the pinned model");
      }
    }
  });

  test("a malformed table is refused (no single primary, a non-pattern name, a foreign route item)", () => {
    const identity = { driver: "claude-cli" as const, adapterVersion: "0.0.0", harness: "claude" };
    expect(() => routeEntriesFromRows(identity, [{ name: "stream", mode: "stream-json", paid: true }])).toThrow("exactly one primary");
    expect(() => routeEntriesFromRows(identity, [{ name: "Stream JSON", mode: "stream-json", paid: true, primary: true }])).toThrow("not a shipped route-table name");
    expect(() => routeEntriesFromRows(identity, [{ name: "stream", mode: "m", paid: true, primary: true, routeItems: ["route.pi-acp.peer"] }])).toThrow("not its driver's");
    expect(() => routeEntriesFromRows({ ...identity, harness: "codex" }, CLAUDE_CLI_ROUTES)).toThrow("must carry harness claude");
  });
});

type RouteEntryMutable = ReturnType<typeof listDriverRoutes>[number];

describe("each driver dispatches under the mode its enumerated subject carries", () => {
  const ctx = { hostOS: "windows", workRoot: "/afw/work", policy: "phase-1", model: "m" } as DriverContext;
  const scripted = { launch: "scripted" as const, async connect() { throw new Error("not dispatched"); } };
  const cases: readonly (readonly [Phase1DriverId, string, AgentDriver])[] = [
    ["claude-cli", "stream", new ClaudeCliDriver(new RecordingClaudeTransport({ reply: () => ({ code: 0, stdout: "" }) }))],
    ["codex-exec", "exec", new CodexExecDriver(new RecordingCodexTransport({ reply: () => ({ code: 0, stdout: "" }) }))],
    ["codex-exec", "app-server", new CodexExecDriver(new RecordingCodexTransport({ mode: "app-server", reply: () => ({ code: 0, stdout: "" }) }))],
    ["agy-cli", "stream", new AgyCliDriver(new RecordingAgyTransport({ reply: () => ({ code: 0, stdout: "" }) }))],
    ...OPENCODE_ROUTES.map((r) => ["opencode", r.name, new OpenCodeDriver(new RecordingOpenCodeTransport({ route: r.name as never }), { route: r.name as never })] as const),
    ...HERMES_ROUTES.map((r) => ["hermes", r.name, new HermesDriver(new RecordingHermesTransport({ route: r.name as never }), { route: r.name as never })] as const),
    ["pi-rpc", "rpc", new PiRpcDriver({ ...scripted, mode: "rpc" })],
    ["pi-rpc", "json", new PiRpcDriver({ ...scripted, mode: "rpc", available: false }, { ...scripted, mode: "json" })],
    ["copilot", "json", new CopilotDriver(scripted)],
    ...ACP_GENERIC_PEER_ROUTES.map((r) => ["acp-generic", r.name, new AcpGenericDriver(new RecordingAcpTransport({ route: r.name }))] as const),
  ];
  for (const [driver, route, instance] of cases) {
    test(`${driver}/${route}`, async () => {
      const entry = listDriverRoutes(driver).find((e) => e.route === route)!;
      expect(entry).toBeDefined();
      const record = await instance.capability(ctx);
      expect([instance.id, instance.version, record.mode]).toEqual([driver, entry.subject.adapterVersion, entry.subject.mode]);
    });
  }

  test("the named fallback peers of the native and Copilot drivers are acp-generic rows", () => {
    for (const peer of Object.values(ACP_FALLBACK_PEERS)) expect(listDriverRoutes("acp-generic").some((e) => e.route === peer)).toBe(true);
    expect(PI_RPC_ROUTES.find((r) => r.name === "acp")).toMatchObject({ mode: "pi acp", routeItems: ["route.pi-acp.peer"] });
    expect([CODEX_EXEC_ROUTES, AGY_CLI_ROUTES, COPILOT_ROUTES].every((rows) => rows.filter((r) => r.primary).length === 1)).toBe(true);
  });
});

describe("capability template policy labels", () => {
  test("the Phase-1 drivers carry phase-1 by default; the Phase-0 drivers keep phase-0", () => {
    for (const make of [opencodeTemplate, hermesTemplate, agyCliTemplate, piRpcTemplate, copilotTemplate]) expect(make("windows", "default").policy).toBe("phase-1");
    for (const make of [claudeCliTemplate, codexExecTemplate, acpGenericTemplate]) expect(make("windows", "default").policy).toBe("phase-0");
    const shipped = capabilityTemplates();
    for (const id of ["opencode", "hermes", "agy-cli", "pi-rpc", "copilot"]) expect(shipped[id]!.policy).toBe("phase-1");
    for (const id of ["claude-cli", "codex-exec", "acp-generic"]) expect(shipped[id]!.policy).toBe("phase-0");
  });

  test("every template accepts an explicit policy and a live record carries its dispatch context's policy", async () => {
    for (const make of [opencodeTemplate, hermesTemplate, agyCliTemplate, acpGenericTemplate]) {
      expect(make("linux", "m", "probe-policy")).toMatchObject({ policy: "probe-policy", hostOS: "linux", model: "m" });
    }
    const live = await new OpenCodeDriver(new RecordingOpenCodeTransport()).capability({ hostOS: "windows", workRoot: "/w", policy: "phase-0", model: "m" });
    expect(live.policy).toBe("phase-0");
  });
});

describe("the trusted writer-rung attestation (writerOutputSource)", () => {
  const req = (over: { readonly textOnly?: boolean } = {}): DispatchRequest => ({
    opId: "op-1", callIdentity: "call-0", runId: "run-1", stepId: "call-0", attemptId: "op-1-a1", prompt: "p", model: "m", effort: "medium",
    grant: readOnlyGrant(), worktree: { path: "checkout", baseCommit: "c".repeat(40), owner: "run-1" }, interaction: "autonomous",
    timeoutMs: 1000, attachments: [], options: {}, ...(over.textOnly ? {} : { schema: { type: "object" } }),
  });
  type Attesting = AgentDriver & Required<Pick<AgentDriver, "writerOutputSource">>;
  const scripted = { launch: "scripted" as const, async connect() { throw new Error("not dispatched"); } };

  test("each adapter attests its structural rung for a schema-bearing request and nothing for a text request", () => {
    const rows: readonly (readonly [Attesting, WriterOutputSource | undefined])[] = [
      [new ClaudeCliDriver(new RecordingClaudeTransport({ reply: () => ({ code: 0, stdout: "" }) })) as Attesting, "native"],
      [new CodexExecDriver(new RecordingCodexTransport({ reply: () => ({ code: 0, stdout: "" }) })) as Attesting, "native"],
      [new AcpGenericDriver(new RecordingAcpTransport()) as Attesting, "result-tool"],
      [new AcpGenericDriver(new RecordingAcpTransport(), "repair") as Attesting, "repair"],
      [new OpenCodeDriver(new RecordingOpenCodeTransport()) as Attesting, "result-tool"],
      [new OpenCodeDriver(undefined, { route: "opencode-standalone" }) as Attesting, undefined],
      [new HermesDriver(undefined, { route: "hermes-oneshot" }) as Attesting, undefined],
      [new PiRpcDriver({ ...scripted, mode: "rpc" }) as Attesting, "result-tool"],
      [new PiRpcDriver({ ...scripted, mode: "rpc", available: false }) as Attesting, undefined],
      [new CopilotDriver(scripted) as Attesting, "result-tool"],
    ];
    for (const [driver, rung] of rows) {
      expect(driver.writerOutputSource(req())).toBe(rung);
      expect(driver.writerOutputSource(req({ textOnly: true }))).toBeUndefined();
    }
  });

  test("with a dispatch context the rung must match the route's probe evidence (a missing or different observation attests nothing)", () => {
    const claude = new ClaudeCliDriver(new RecordingClaudeTransport({ reply: () => ({ code: 0, stdout: "" }) })) as Attesting;
    expect(claude.writerOutputSource(req(), routeContext("claude-cli", "stream-json", "native", "m"))).toBe("native");
    expect(claude.writerOutputSource(req(), routeContext("claude-cli", "stream-json", "tool", "m"))).toBeUndefined();
    expect(claude.writerOutputSource(req(), routeContext("claude-cli", "other-mode", "native", "m"))).toBeUndefined();
    const { observed: _drop, ...unprobed } = routeContext("claude-cli", "stream-json", "native", "m");
    expect(claude.writerOutputSource(req(), unprobed)).toBeUndefined();
    const acp = new AcpGenericDriver(new RecordingAcpTransport()) as Attesting;
    expect(acp.writerOutputSource(req(), routeContext("acp-generic", "acp-peer", "tool", "m"))).toBe("result-tool");
    expect(acp.writerOutputSource(req(), routeContext("acp-generic", "acp-peer", "repair", "m"))).toBeUndefined();
  });

  test("a native driver on its named ACP fallback attests the fallback owner's rung, and nothing for an unrelated owner", () => {
    const identity = { peer: ACP_FALLBACK_PEERS["claude-cli"], credentialSource: "isolated profile", billingPrincipal: "worker login" };
    const owner = new AcpGenericDriver(Object.assign(new RecordingAcpTransport({ route: identity.peer }), { routeIdentity: identity }));
    const unavailable = new RecordingClaudeTransport({ available: false, reply: () => ({ code: 0, stdout: "" }) });
    expect((new ClaudeCliDriver(unavailable, { fallback: owner }) as Attesting).writerOutputSource(req())).toBe("result-tool");
    const stranger = new AcpGenericDriver(new RecordingAcpTransport({ route: "codex-acp" }));
    expect((new ClaudeCliDriver(unavailable, { fallback: stranger }) as Attesting).writerOutputSource(req())).toBeUndefined();
  });
});
