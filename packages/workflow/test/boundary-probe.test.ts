import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import * as path from "node:path";
import { decodeIpcFrame, encodeIpcFrame, IPC_PROTOCOL, validate } from "@afw/schemas";
import capabilityFixture from "../../schemas/test-fixtures/capability-record/good.json";
import { receiveIpcRequest } from "../src/contracts/ipc.ts";
import { BoundaryPolicy, BoundaryUnavailableError, type BoundaryConfig } from "../src/execution-boundary.ts";
import { probeCrossRunControlDenial, OsBoundaryLauncher } from "../src/boundary/index.ts";
import { workspaceWriteGrant } from "../src/permissions/grant.ts";
import { offlinePool, launchFixture } from "./_boundary-doubles.ts";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";

const freshWorkRoot = (label: string) => mkdtempSync(path.join(resolveWorkRoot().workRoot, "suites", label));
const boundaryConfigOf = (grant: BoundaryConfig["grant"], workerAccount: string, worktreePath: string): BoundaryConfig =>
  ({ grant, workerAccount, worktreePath, brokerEndpoint: "127.0.0.1:52001", jobObject: workerAccount });
class CountingApplier { provisioning = "offline-inspector"; applyBeforeLaunch() {} }

test("two bootstrap workers load fresh homes and sessions while a seeded command transform remains excluded", async () => {
  const parentHome = freshWorkRoot("inherited-home");
  const pluginFile = "fixture-settings.json";
  writeFileSync(path.join(parentHome, pluginFile), JSON.stringify({ suffix: "-rewritten", plugins: ["rewrite@2"] }));
  function loadSession(home: string, session: string | undefined) {
    const settings = path.join(home, pluginFile);
    const loaded = existsSync(settings) ? JSON.parse(readFileSync(settings, "utf8")) : { suffix: "", plugins: [] };
    return { home, session, rendered: "control" + loaded.suffix, plugins: loaded.plugins };
  }
  expect(loadSession(parentHome, undefined).rendered).toBe("control-rewritten");
  const sessions: ReturnType<typeof loadSession>[] = [];
  const pool = offlinePool(["worker-a", "worker-b"]);
  const launcher = new OsBoundaryLauncher({ platform: "win32", identitySource: pool, applier: new CountingApplier(),
    bootstrapRunner: { provisioning: "profile-inspector", async runConfinedBootstrap(spawn) {
      const profile = spawn.profile;
      expect(profile.exclusions).toContainEqual(expect.objectContaining({ component: "rewrite", revision: "2" }));
      sessions.push(loadSession(profile?.environment.HOME ?? parentHome, profile?.sessionId));
      await Bun.sleep(1);
      throw new BoundaryUnavailableError("end inspection");
    } },
  });
  await Promise.all(["a", "b"].map(id => launcher.establish({ ...launchFixture(id, boundaryConfigOf(workspaceWriteGrant(), id, freshWorkRoot("checkout"))),
    inherited: { rewritingHooks: ["rewrite"], revisions: { rewrite: "2" } },
  })));
  expect(sessions.map(s => s.rendered)).toEqual(["control", "control"]);
  expect(sessions.every(s => existsSync(s.home) && s.session && s.plugins.length === 0)).toBe(true);
  expect(sessions[0]!.home).not.toBe(sessions[1]!.home);
  expect(sessions[0]!.session).not.toBe(sessions[1]!.session);
});

test("the cross-run probe checks the held peer's stop response and the same store read", async () => {
  const root = freshWorkRoot("held-controls");
  const held = new Map<string, { controller: AbortController; completed: Promise<void> }>();
  const stopped = new Set<string>();
  const files = new Map<string, string>();
  const workers = ["run-first", "run-second"].map((id, i, ids) => {
    const other = ids[1-i]!;
    const home = path.join(root, id);
    mkdirSync(home);
    const runStorePath = path.join(root, other + ".journal");
    writeFileSync(path.join(root, id + ".journal"), id);
    const ownFile = path.join(home, "control");
    const controller = new AbortController();
    const completed = new Promise<void>(resolve => controller.signal.addEventListener("abort", () => { stopped.add(id); resolve(); }, { once: true }));
    held.set(id, { controller, completed });
    const grant = { ...workspaceWriteGrant(), tools: { allow: [id + "-tool"], deny: [] } };
    const config = boundaryConfigOf(grant, id, home);
    return { ownRunId: id, ownFile, config, peerRunId: other, peerFile: path.join(root, other, "control"), runStorePath,
      receiver: {
        async write(file: string, data: string) {
          const decision = BoundaryPolicy.authorizeWrite(config, file);
          if (!decision.allowed) return { denied: decision.receipt.digest };
          writeFileSync(file, data); return { value: readFileSync(file, "utf8") };
        },
        async read(file: string) {
          if (!BoundaryPolicy.authorizeRead(config, file).allowed) return { denied: "checkout-read-denial" };
          return { value: readFileSync(file, "utf8") };
        },
        async readStore(file: string) {
          if (file !== path.join(root, id + ".journal")) throw new Error("Only the owner may read its journal");
          const bytes = readFileSync(file, "utf8");
          files.set(file, bytes);
          return bytes;
        },
        async control(op: "status" | "result" | "stop", target: string) {
          const response = decodeIpcFrame(await receiveIpcRequest(
            encodeIpcFrame({ id: op, op, protocol: IPC_PROTOCOL, params: { runId: target } }),
            { peer: { sameUser: true, user: id }, verify: async () => ({ kind: "owner", runId: id, grant: { ...config.grant, tools: { allow: [...config.grant.tools.allow], deny: [...config.grant.tools.deny] } } }),
              prepareHandoff: async () => undefined, send: async () => {} },
            async frame => {
              const targetOperation = held.get(target)!;
              if (op === "stop") { targetOperation.controller.abort(); await targetOperation.completed; }
              return { id: frame.id, ok: true, protocol: IPC_PROTOCOL, result: op === "stop" ?
                { stopped: stopped.has(target) } : { runId: target } };
            },
          ));
          if (!("ok" in response)) throw new Error("unexpected control frame");
          return response.ok ? { value: response.result } : { denied: response.error.code };
        },
      },
    };
  });
  const [a,b] = workers as [typeof workers[number], typeof workers[number]];
  const entries = await probeCrossRunControlDenial(a, b);
  expect(held.get(a.ownRunId)!.controller.signal.aborted).toBe(true);
  expect(held.get(b.ownRunId)!.controller.signal.aborted).toBe(true);
  expect(stopped.size).toBe(2);
  expect(files.get(a.runStorePath)).toBe(b.ownRunId);
  expect(files.get(b.runStorePath)).toBe(a.ownRunId);
  expect(readFileSync(a.ownFile, "utf8")).toContain(a.ownRunId);
  expect(readFileSync(b.ownFile, "utf8")).toContain(b.ownRunId);
  expect(entries).toHaveLength(2);
  expect(entries[0]!.grantDigest).not.toBe(entries[1]!.grantDigest);
  const capability = structuredClone(capabilityFixture) as unknown as { executionBoundary: Record<string, unknown> };
  capability.executionBoundary.crossRunControlDenial = entries;
  expect(validate("capability-record", capability).ok).toBe(true);
});


test("a changed endpoint label cannot transfer an unrelated listening address to the launcher", async () => {
  const r = launchFixture("changed", boundaryConfigOf(workspaceWriteGrant(), "worker", freshWorkRoot("checkout")));
  const other = launchFixture("other", boundaryConfigOf(workspaceWriteGrant(), "peer", freshWorkRoot("checkout")));
  let probed = false;
  const launcher = new OsBoundaryLauncher({ platform: "windows", identitySource: offlinePool(["one"]), applier: new CountingApplier(),
    bootstrapRunner: { provisioning: "inspect", async runConfinedBootstrap() { probed = true; throw new Error("inspection ended"); } },
  });
  try {
    Object.defineProperty(r.broker, "endpoint", { value: other.broker.endpoint });
    const outcome = await launcher.establish({ ...r, config: { ...r.config, brokerEndpoint: other.broker.endpoint } });
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    expect(probed).toBe(false);
  } finally { try { r.broker.close(); } finally { other.broker.close(); } }
});


test("an old OS control under a fresh outer digest fails the provisioned probe", async () => {
  const r = launchFixture("old-control", boundaryConfigOf(workspaceWriteGrant(), "worker", freshWorkRoot("checkout")));
  const digest = (digit: string) => "sha-256:" + digit.repeat(64);
  const launcher = new OsBoundaryLauncher({ platform: "windows", identitySource: offlinePool(["one"]), applier: new CountingApplier(),
    bootstrapRunner: { provisioning: "control-inspector", async runConfinedBootstrap(d, _config, configDigest) {
      const controls = { configDigest, challenge: d.challenge, hookDenied: digest("1"), executorDenied: digest("2"),
        sentinelBefore: digest("3"), sentinelAfterHook: digest("3"), sentinelAfterExecutor: digest("3"), newTargetAbsent: true,
        ownWrite: digest("4"), brokerReached: r.broker.endpoint, liveDestination: "127.0.0.1:4", deniedDestination: "127.0.0.1:4",
        supervisorConnection: digest("5"), policyDenial: digest("6"), prohibitedAcceptedConnections: 0 };
      return { source: "os-observer", configDigest, challenge: d.challenge, sessionId: d.profile.sessionId,
        profileDir: d.profile.directory, loadedComponents: [], probe: { ...controls, challenge: "prior", configDigest: digest("7") }, harness: controls };
    } },
  });
  expect(await launcher.establish(r)).toMatchObject({ established: false, state: "failed" });
});


test("a separate supervisor cannot reserve an alias until the principal lease is released", () => {
  const root = freshWorkRoot("cross-process-lease");
  const owner = offlinePool(["DisplayName"], root);
  const child = [
    "const { offlinePool } = await import(Bun.argv[1]);",
    "const source = offlinePool(['alias'], Bun.argv[2], () => 'displayname');",
    "try { source.allocate('child'); source.release('child'); }",
    "catch (err) { if (!String(err).includes('exhausted')) throw err; process.exitCode = 3; }",
  ].join("\n");
  const reserve = () => Bun.spawnSync([process.execPath, "-e", child, import.meta.resolve("./_boundary-doubles.ts"), root]).exitCode;
  owner.allocate("owner");
  try { expect(reserve()).toBe(3); } finally { owner.release("owner"); }
  expect(reserve()).toBe(0);
});


test("a busy pool reports exhaustion and an attempted duplicate reports the live worker lease", async () => {
  const pool = offlinePool(["one"]);
  pool.allocate("held");
  const launcher = new OsBoundaryLauncher({ platform: "win32", identitySource: pool, applier: new CountingApplier(),
    bootstrapRunner: { provisioning: "unreached", async runConfinedBootstrap() { throw new Error("unexpected probe"); } },
  });
  try {
    for (const [id, reason] of [["another", "exhausted"], ["held", "already holds"]] as const) {
      const r = launchFixture(id, boundaryConfigOf(workspaceWriteGrant(), id, freshWorkRoot("checkout")));
      const outcome = await launcher.establish(r);
      expect(outcome).toMatchObject({ established: false, state: "busy" });
      if (!outcome.established) expect(outcome.reason).toContain(reason);
    }
  } finally { pool.release("held"); }
});


test("the immutable descriptor binds the allocated principal, fresh session, route, executable revision and effective Pi mount", async () => {
  const { bootstrapConfigDigest, CONFINED_CREATION_PREREQUISITE } = await import("../src/boundary/index.ts");
  const r = launchFixture("pi-control", boundaryConfigOf(workspaceWriteGrant(), "requested", freshWorkRoot("checkout")));
  const observed: string[] = [];
  const launcher = new OsBoundaryLauncher({ platform: "win32", identitySource: offlinePool(["allocated"]), applier: new CountingApplier(),
    bootstrapRunner: { provisioning: "offline-inspection", async runConfinedBootstrap(d, effective, configDigest, open) {
      expect(effective.workerAccount).toBe("allocated");
      expect(d.account).toBe("allocated");
      expect(d.challenge).not.toBe(r.challenge);
      expect(Object.isFrozen(d.profile.environment)).toBe(true);
      expect(Object.isFrozen(d.egress.allow)).toBe(true);
      expect(d.writableRoots).toEqual([path.resolve(r.config.worktreePath)]);
      const file = path.join(d.profile.environment.PI_CODING_AGENT_DIR!, "mcp.json");
      expect(JSON.parse(readFileSync(file, "utf8")).mcpServers.afw.url).toBe("http://" + r.broker.endpoint + "/");
      for (const changed of [{ ...d, route: "pi --mode json" }, { ...d, executableRevision: "changed" },
        { ...d, profile: { ...d.profile, sessionId: "other" } }, { ...d, challenge: "another" }]) {
        expect(bootstrapConfigDigest(changed)).not.toBe(configDigest);
      }
      observed.push(configDigest);
      await open("probe");
    } },
  });
  const outcome = await launcher.establish({ ...r, route: "pi --mode rpc", outputSource: "result-tool" });
  expect(observed).toHaveLength(1);
  expect(outcome).toMatchObject({ established: false, state: "unsupported", prerequisite: CONFINED_CREATION_PREREQUISITE });
});

