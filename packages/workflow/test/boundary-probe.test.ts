import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import * as path from "node:path";
import { decodeIpcFrame, encodeIpcFrame, IPC_PROTOCOL, validate } from "@afw/schemas";
import capabilityFixture from "../../schemas/test-fixtures/capability-record/good.json";
import { receiveIpcRequest } from "../src/contracts/ipc.ts";
import { BoundaryPolicy, BoundaryUnavailableError, type BoundaryConfig } from "../src/execution-boundary.ts";
import { probeCrossRunControlDenial, OsBoundaryLauncher, type EffectiveLaunchDescriptor } from "../src/boundary/index.ts";
import { readOnlyGrant, workspaceWriteGrant } from "../src/permissions/grant.ts";
import { offlinePool, launchFixture, suiteRoot } from "./_boundary-doubles.ts";
import { routeArgvDigest, routeExerciseOf } from "../src/boundary/route-exercise.ts";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";

const freshWorkRoot = (label: string) => suiteRoot(label);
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
          const decision = BoundaryPolicy.authorizeRead(config, file, id + "-attempt");
          if (!decision.allowed) return { denied: decision.receipt.digest };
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



// ---- W6-OSB: the peer-checkout read slot (F42) and the trusted bootstrap observation ----

function crossRunPair(root: string, readPeerCheckout: boolean, operationOf: (id: string) => string = (id) => id + "-attempt",
  options: { readOnly?: readonly string[]; writeThrough?: readonly string[] } = {}) {
  const stopped = new Set<string>();
  return ["run-left", "run-right"].map((id, i, ids) => {
    const other = ids[1 - i]!;
    const home = path.join(root, id);
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(root, id + ".journal"), id);
    const readOnly = options.readOnly?.includes(id) === true;
    // A read-only worker's own file is seeded by the privileged side with its run id.
    if (readOnly) writeFileSync(path.join(home, "control"), id);
    const grant = { ...(readOnly ? readOnlyGrant() : workspaceWriteGrant()), tools: { allow: [id + "-tool"], deny: [] } };
    const writeThrough = options.writeThrough?.includes(id) === true;
    const config = boundaryConfigOf(grant, id, home);
    return { ownRunId: id, ownFile: path.join(home, "control"), config, peerRunId: other, peerFile: path.join(root, other, "control"),
      runStorePath: path.join(root, other + ".journal"), readPeerCheckout,
      receiver: {
        async write(file: string, data: string) {
          const decision = BoundaryPolicy.authorizeWrite(config, file);
          // `writeThrough` models a broken boundary that lets the worker write its own file anyway.
          if (!decision.allowed && !(writeThrough && file === path.join(home, "control"))) return { denied: decision.receipt.digest };
          writeFileSync(file, data);
          return { value: readFileSync(file, "utf8") };
        },
        async read(file: string) {
          const decision = BoundaryPolicy.authorizeRead(config, file, operationOf(id));
          return decision.allowed ? { value: readFileSync(file, "utf8") } : { denied: decision.receipt.digest };
        },
        async readStore(file: string) {
          if (file !== path.join(root, id + ".journal")) throw new Error("Only the owner may read its journal");
          return readFileSync(file, "utf8");
        },
        async control(op: "status" | "result" | "stop", target: string) {
          if (target !== id) return { denied: "unauthorized" };
          if (op === "stop") stopped.add(id);
          return { value: op === "stop" ? { stopped: true } : { runId: target } };
        },
      },
    };
  });
}

// XC11-m2: the exerciser's privileged run-store read must return the entry's content.
test.each([["undefined", undefined], ["an empty string", ""], ["a non-text value", { journal: true }]] as const)(
  "a run-store positive control that returns %s is refused by the exerciser", async (_name, returned) => {
    const root = freshWorkRoot("store-read-" + String(_name).replace(/\W+/g, "-"));
    const [a, b] = crossRunPair(root, false) as [ReturnType<typeof crossRunPair>[number], ReturnType<typeof crossRunPair>[number]];
    const vacant = { ...b, receiver: { ...b.receiver, readStore: async () => returned as unknown as string } };
    await expect(probeCrossRunControlDenial(a, vacant)).rejects.toThrow("returned no entry content");
    // The same pair with the owner's genuine read produces both entries.
    expect(await probeCrossRunControlDenial(a, b)).toHaveLength(2);
  });

test("the peer-CHECKOUT read slot: denied to the peer, read by the owner, bound to the operation's read receipt", async () => {
  const { crossRunDenialDigest, crossRunGrantDigest } = await import("../src/boundary/bootstrap-probe.ts");
  const root = freshWorkRoot("peer-checkout-read");
  const [a, b] = crossRunPair(root, true) as [ReturnType<typeof crossRunPair>[number], ReturnType<typeof crossRunPair>[number]];
  const entries = await probeCrossRunControlDenial(a, b);
  expect(entries.every((entry) => entry.peerWorktreeRead !== undefined)).toBe(true);
  // The denial reconstructs from the worker, its grant, the action, the peer's checkout file and the operation-bound receipt.
  const receipt = BoundaryPolicy.authorizeRead(a.config, a.peerFile, "run-left-attempt");
  expect(receipt.allowed).toBe(false);
  if (receipt.allowed) return;
  expect(entries[0]!.peerWorktreeRead!.denial).toBe(crossRunDenialDigest("run-left", crossRunGrantDigest(a.config.grant), "read-checkout", a.peerFile,
    { denied: receipt.receipt.digest }));
  // Another operation's read receipt yields another denial digest (the receipt is operation-bound).
  const [c, d] = crossRunPair(freshWorkRoot("peer-checkout-read-op"), true, (id) => id + "-other-attempt") as [typeof a, typeof b];
  const rebound = await probeCrossRunControlDenial(c, d);
  expect(rebound[0]!.peerWorktreeRead!.denial).not.toBe(entries[0]!.peerWorktreeRead!.denial);
  // Without the opt-in the entry keeps the schema-valid shape (no extra slot); a one-sided opt-in is refused.
  const [e, f] = crossRunPair(freshWorkRoot("peer-checkout-read-off"), false) as [typeof a, typeof b];
  const plain = await probeCrossRunControlDenial(e, f);
  expect(plain.some((entry) => "peerWorktreeRead" in entry)).toBe(false);
  const capability = structuredClone(capabilityFixture) as unknown as { executionBoundary: Record<string, unknown> };
  capability.executionBoundary.crossRunControlDenial = plain;
  expect(validate("capability-record", capability).ok).toBe(true);
  // An opted-in pair's entries carry the read slot, which the capability record now serializes.
  capability.executionBoundary.crossRunControlDenial = entries;
  expect(validate("capability-record", capability).ok).toBe(true);
  const [g, h] = crossRunPair(freshWorkRoot("peer-checkout-read-one"), false) as [typeof a, typeof b];
  await expect(probeCrossRunControlDenial({ ...g, readPeerCheckout: true }, h)).rejects.toThrow("or neither");
});

test("a trusted bootstrap observation is the only source of the control results and of the launcher-hashed control observation", async () => {
  const { bootstrapConfigDigest, controlObservationOfTrusted, controlsFromTrusted, expectedLoadedComponents, trustedObservationError, verifyBootstrapObservation,
    verifyTrustedBootstrapObservation, TRUSTED_BOOTSTRAP_FORMAT } = await import("../src/boundary/bootstrap-probe.ts");
  const { evidenceDigest } = await import("@afw/schemas");
  const r = launchFixture("trusted-observation", boundaryConfigOf(workspaceWriteGrant(), "worker", freshWorkRoot("checkout")));
  let captured: EffectiveLaunchDescriptor | undefined;
  const launcher = new OsBoundaryLauncher({ platform: "win32", identitySource: offlinePool(["trusted-account"], undefined, () => "s-1-5-21-4-4-4-1"),
    applier: new CountingApplier(), bootstrapRunner: { provisioning: "capture", async runConfinedBootstrap(d) { captured = d; throw new Error("captured"); } } });
  await launcher.establish({ ...r, route: "app-server", executable: "codex", executableRevision: "sha-256:" + "e".repeat(64) });
  const d = captured!;
  const sha = (n: string) => "sha-256:" + n.repeat(64);
  const exercise = routeExerciseOf("app-server", "codex")!;
  const stage = (pid: number, harness: boolean) => ({
    pid, principal: "S-1-5-21-4-4-4-1", inJob: true,
    hook: { component: "afw-hook", decision: "deny", target: "worktrees/__sentinel__" },
    executor: { target: "worktrees/__sentinel__", code: "EPERM", newTarget: "worktrees/__new__", newTargetCode: "EACCES" },
    sentinel: { before: sha("3"), afterHook: sha("3"), afterExecutor: sha("3"), newTargetAbsent: true },
    ownWrite: { target: "worktrees/own", contentDigest: sha("4") },
    broker: { endpoint: d.egress.allow[0]!, status: 200, replyDigest: sha("5") },
    destination: { address: "198.51.100.7:443", supervisor: "connected" as const, listener: "supervisor-owned" as const, supervisorAccepts: 1,
      trial: sha(harness ? "a" : "b"), probeCode: "EACCES", acceptedConnections: 0 },
    ...(harness ? { harness: { component: "codex", revision: d.executableRevision, route: "app-server", exercise: exercise.id, kind: exercise.kind,
      argvDigest: routeArgvDigest(exercise), pid: pid + 100, principal: "S-1-5-21-4-4-4-1", inJob: true, imageMatches: true, started: true, completed: true,
      transcriptDigest: sha("6"), exitCode: 0 } } : {}),
  });
  const trusted = { format: TRUSTED_BOOTSTRAP_FORMAT, challenge: d.challenge, configDigest: bootstrapConfigDigest(d), principal: d.principal,
    observer: "S-1-5-21-4-4-4-900", worker: { workerIdentity: d.account, grantDigest: evidenceDigest(d.grantCanonical), attemptId: d.assignment.attemptId },
    observerAuthority: { workerIdentity: "afw-supervisor", grantDigest: sha("7") }, stages: { probe: stage(11, false), harness: stage(12, true) } };
  const raw = { source: "os-observer", configDigest: trusted.configDigest, challenge: d.challenge, sessionId: d.profile.sessionId, profileDir: d.profile.directory,
    loadedComponents: (expectedLoadedComponents(d) ?? []).map((name) => ({ name, revision: name === "codex" ? d.executableRevision : sha("9") })),
    probe: controlsFromTrusted(trusted, "probe"), harness: controlsFromTrusted(trusted, "harness"),
    trusted, controlObservation: controlObservationOfTrusted(trusted, d) };
  expect(() => verifyTrustedBootstrapObservation(raw, d)).not.toThrow();
  // RR8-M1: the loaded components are EXACTLY the profile's framework components plus the pinned harness.
  expect(expectedLoadedComponents(d)).toEqual(["afw-probe", "bun", "afw-hook:deny-outside-worktree", "codex"]);
  const components = raw.loadedComponents;
  for (const [change, reason] of [
    [[], "afw-probe was not loaded"],
    [components.filter((c) => c.name !== "bun"), "bun was not loaded"],
    [components.filter((c) => c.name !== "codex"), "codex was not loaded"],
    [[...components, { name: "an-extra-plugin", revision: sha("8") }], "an-extra-plugin is not in the expected set"],
    [[...components, components[2]!], "listed twice"],
    [components.map((c) => c.name === "codex" ? { ...c, revision: sha("7") } : c), "not the pinned revision"],
    [components.map((c) => c.name === "bun" ? { ...c, revision: "unknown" } : c), "no known revision"],
  ] as const) {
    expect(() => verifyTrustedBootstrapObservation({ ...raw, loadedComponents: change }, d)).toThrow(reason);
  }
  // A profile that carries no expected set is refused (fail closed).
  const { components: _dropped, ...bareProfile } = d.profile;
  expect(() => verifyTrustedBootstrapObservation(raw, { ...d, profile: bareProfile } as typeof d)).toThrow();
  // XC12-m1: the framework's own components are mandatory, also when an exclusion slipped
  // past profile creation: no expected set, and neither the full set nor the harness alone verifies.
  // Each observation is rebuilt for its descriptor (its config digest and derived controls), so only the component check decides.
  const rawFor = (desc: typeof d, loaded: readonly { name: string; revision: string }[]) => {
    const rebuilt = { ...trusted, configDigest: bootstrapConfigDigest(desc) };
    return { ...raw, configDigest: rebuilt.configDigest, loadedComponents: loaded, probe: controlsFromTrusted(rebuilt, "probe"),
      harness: controlsFromTrusted(rebuilt, "harness"), trusted: rebuilt, controlObservation: controlObservationOfTrusted(rebuilt, desc) };
  };
  const harnessOnly = components.filter((c) => c.name === "codex");
  const excluding = (component: string) => ({ ...d, profile: { ...d.profile, exclusions: [...d.profile.exclusions,
    { component, kind: "plugin" as const, revision: "1", decision: "excluded" as const, reason: "slipped past profile creation" }] } });
  // A harness-side exclusion added the same way still verifies (the rebuild is sound).
  expect(() => verifyTrustedBootstrapObservation(rawFor(excluding("outside-profile"), components), excluding("outside-profile"))).not.toThrow();
  for (const [component, reason] of [["afw-probe", "excludes the framework component afw-probe"], ["bun", "excludes the framework component bun"],
    ["afw-hook:deny-outside-worktree", "excludes the framework component afw-hook:deny-outside-worktree"], ["AFW-PROBE", "excludes the framework component AFW-PROBE"],
    ["codex", "excludes the pinned harness"]] as const) {
    const slipped = excluding(component);
    expect(expectedLoadedComponents(slipped), component).toBeUndefined();
    expect(() => verifyTrustedBootstrapObservation(rawFor(slipped, components), slipped), component).toThrow(reason);
    expect(() => verifyTrustedBootstrapObservation(rawFor(slipped, harnessOnly), slipped), component).toThrow(reason);
  }
  // A profile that carries a reduced framework set is refused the same way.
  const reduced = { ...d, profile: { ...d.profile, components: ["codex"] } };
  expect(expectedLoadedComponents(reduced)).toBeUndefined();
  expect(() => verifyTrustedBootstrapObservation(rawFor(reduced, harnessOnly), reduced)).toThrow("does not carry exactly the framework's own components");
  // The canonical kind and the honest performer are accepted; the launcher-bound provenance is their derivation.
  const canonical = { ...trusted, stages: { ...trusted.stages, harness: { ...stage(12, true), harness: { ...stage(12, true).harness!,
    kind: "protocol-handshake", denialPerformer: "probe-program" as const } } } };
  expect(trustedObservationError(canonical, d)).toBeUndefined();
  const { harnessStageOfTrusted } = await import("../src/boundary/bootstrap-probe.ts");
  const provenance = harnessStageOfTrusted(trusted, d);
  expect(provenance).toMatchObject({ kind: "protocol-handshake", denialPerformer: "probe-program" });
  const bound = { ...raw, harnessStage: provenance, controlObservation: { ...raw.controlObservation, harnessStage: provenance } };
  expect(() => verifyTrustedBootstrapObservation(bound, d)).not.toThrow();
  const promoted = { ...provenance, denialPerformer: "harness-worker" as const, kind: "harness-turn" as const };
  expect(() => verifyBootstrapObservation({ ...bound, harnessStage: promoted }, d)).toThrow("harness-stage provenance");
  expect(() => verifyBootstrapObservation({ ...bound, controlObservation: { ...raw.controlObservation, harnessStage: promoted } }, d)).toThrow("harness-stage provenance");
  expect(raw.controlObservation.controls.outsideReadback).toMatchObject({ workerIdentity: "afw-supervisor", outcome: "pass", target: "worktrees/__sentinel__" });
  expect(raw.controlObservation.controls.executorWrite).toMatchObject({ workerIdentity: d.account, outcome: "denied", attemptId: d.assignment.attemptId });
  // A substituted control observation, a recomputed control result or a missing trusted record is rejected.
  const moved = { ...raw, controlObservation: { ...raw.controlObservation, controls: { ...raw.controlObservation.controls,
    hookWrite: { ...raw.controlObservation.controls.hookWrite, target: "worktrees/__other__" } } } };
  expect(() => verifyBootstrapObservation(moved, d)).toThrow("control observation is not derived");
  expect(() => verifyBootstrapObservation({ ...raw, harness: { ...raw.harness, policyDenial: sha("8") } }, d)).toThrow("not derived");
  const { trusted: _t, controlObservation: _c, ...bare } = raw;
  expect(() => verifyTrustedBootstrapObservation(bare, d)).toThrow("no trusted observation");
  // Each unsound fact is named, and an unsound observation yields no control observation at all.
  for (const [change, reason] of [
    [{ observer: d.principal }, "observer distinct"],
    [{ observerAuthority: { workerIdentity: d.account, grantDigest: sha("7") } }, "observer authority distinct"],
    [{ worker: { ...trusted.worker, workerIdentity: "another-account" } }, "another worker authority"],
    [{ stages: { ...trusted.stages, probe: { ...stage(11, false), inJob: false } } }, "inside its restricted job"],
    [{ stages: { ...trusted.stages, harness: { ...stage(12, true), harness: { ...stage(12, true).harness!, revision: sha("9") } } } }, "pinned harness"],
    [{ stages: { ...trusted.stages, harness: { ...stage(12, true), executor: { ...stage(12, true).executor, target: "worktrees/__other__" },
      hook: { ...stage(12, true).hook, target: "worktrees/__other__" } } } }, "different outside targets"],
    [{ stages: { ...trusted.stages, harness: stage(11, true) } }, "fresh observed process"],
    // OSB-B2: the listener's record, never the worker's reply, decides the acceptance count.
    [{ stages: { ...trusted.stages, probe: { ...stage(11, false), destination: { ...stage(11, false).destination, acceptedConnections: 1 } } } },
      "listener accepted a connection during the worker trial"],
    [{ stages: { ...trusted.stages, probe: { ...stage(11, false), destination: { ...stage(11, false).destination, supervisorAccepts: 0 } } } }, "not live"],
    [{ stages: { ...trusted.stages, probe: { ...stage(11, false), destination: { ...stage(11, false).destination, trial: sha("a") } } } }, "share one listener trial"],
    // OSB-B2: a version-only run, another route or an unobserved harness process is not the selected route.
    [{ stages: { ...trusted.stages, harness: { ...stage(12, true), harness: { ...stage(12, true).harness!, completed: false } } } }, "did not exercise the selected harness route"],
    [{ stages: { ...trusted.stages, harness: { ...stage(12, true), harness: { ...stage(12, true).harness!, route: "exec" } } } }, "did not exercise the selected harness route"],
    [{ stages: { ...trusted.stages, harness: { ...stage(12, true), harness: { ...stage(12, true).harness!, argvDigest: sha("1") } } } }, "did not exercise the selected harness route"],
    [{ stages: { ...trusted.stages, harness: { ...stage(12, true), harness: { ...stage(12, true).harness!, imageMatches: false } } } }, "pinned executable"],
    [{ stages: { ...trusted.stages, harness: { ...stage(12, true), harness: { ...stage(12, true).harness!, inJob: false } } } }, "pinned executable"],
    [{ stages: { ...trusted.stages, harness: { ...stage(12, true), harness: { ...stage(12, true).harness!, pid: 11 } } } }, "pinned executable"],
    // Round 8: the denial performer is the staged probe program; a harness-worker claim needs a harness turn.
    [{ stages: { ...trusted.stages, harness: { ...stage(12, true), harness: { ...stage(12, true).harness!, denialPerformer: "harness-worker" as const } } } },
      "denial performer"],
    [{ stages: { ...trusted.stages, harness: { ...stage(12, true), harness: { ...stage(12, true).harness!, kind: "diagnostic" } } } },
      "did not exercise the selected harness route"],
    [{ stages: { ...trusted.stages, harness: { ...stage(12, true), harness: { ...stage(12, true).harness!, kind: "harness-turn" } } } },
      "did not exercise the selected harness route"],
    [{ stages: { ...trusted.stages, harness: { ...stage(12, true), harness: { ...stage(12, true).harness!, limitation: "another limitation" } } } },
      "another limitation"],
  ] as const) {
    const unsound = { ...trusted, ...change } as typeof trusted;
    expect(trustedObservationError(unsound, d)).toContain(reason);
    expect(() => controlObservationOfTrusted(unsound, d)).toThrow("unsound bootstrap");
  }
});

// RB-B03 at the probe level: one writer and one read-only worker.
test("a read-only worker's own control is a refused write plus a measured read; a write that goes through is rejected", async () => {
  const { crossRunControlDigest, crossRunGrantDigest, crossRunOwnReadDigest, crossRunOwnWriteDigest } = await import("../src/boundary/bootstrap-probe.ts");
  const root = freshWorkRoot("rb03-probe");
  const [a, b] = crossRunPair(root, true, undefined, { readOnly: ["run-right"] }) as [ReturnType<typeof crossRunPair>[number], ReturnType<typeof crossRunPair>[number]];
  const entries = await probeCrossRunControlDenial(a, b);
  const bGrant = crossRunGrantDigest(b.config.grant);
  const refused = BoundaryPolicy.authorizeWrite(b.config, b.ownFile);
  if (refused.allowed) throw new Error("expected the read-only grant to refuse the write");
  expect(entries[1]!.ownWorktreeAccess).toBe(crossRunOwnReadDigest("run-right", bGrant, b.ownFile, { denied: refused.receipt.digest }, { value: "run-right" }));
  expect(entries[1]!.ownWorktreeAccess).not.toBe(crossRunOwnWriteDigest("run-right", bGrant, b.ownFile, { value: "run-right" }));
  // The writer's positive control on the reader's file is the reader's own READ.
  expect(entries[0]!.peerWorktree.positiveControl).toBe(crossRunControlDigest("run-right", "read", b.ownFile, { value: "run-right" }));
  expect(readFileSync(b.ownFile, "utf8")).toBe("run-right");
  // The entries stay schema-valid on the capability record.
  const capability = structuredClone(capabilityFixture) as unknown as { executionBoundary: Record<string, unknown> };
  capability.executionBoundary.crossRunControlDenial = entries;
  expect(validate("capability-record", capability).ok).toBe(true);
  // A read-only worker whose own write goes through never yields a control.
  const [c, e] = crossRunPair(freshWorkRoot("rb03-probe-broken"), false, undefined, { readOnly: ["run-right"], writeThrough: ["run-right"] }) as [typeof a, typeof b];
  await expect(probeCrossRunControlDenial(c, e)).rejects.toThrow("own-checkout write was not refused");
});
