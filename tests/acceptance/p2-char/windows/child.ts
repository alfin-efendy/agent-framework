// The probe child: runs UNDER the mechanism being measured (a restricted token or an
// application container), performs every operation of its plan and writes two JSON lines
// to its standard output (an inherited file handle): the main part, then the socket part.
// Each operation is guarded on its own and reports the operating system's error code;
// nothing here interprets a result. Started only by the Windows characterization probe.
//
// Usage (by the probe only): bun child.ts <plan.json>

import { readFileSync } from "node:fs";
import * as net from "node:net";
import { CHILD_PROTOCOL, type ChildNetworkReport, type ChildPlan, type ChildReport, type FileResult, type OpResult, type TokenSelfFacts } from "./protocol.ts";
import {
  attemptFile, closeHandle, closeRegistryKey, createLocalMutex, createPlainProcess, currentDesktopName, currentProcessId, CURRENT_PROCESS,
  HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, isProcessInJob, loadLibrary, openProcessToken, openRegistryKey, processInAnyJob, TOKEN, tempPath,
  terminateProcess, tokenDword, tokenGroupList, tokenIntegrityRid, tokenPrivilegeNames, Win32Error, writeToExisting,
} from "./win32.ts";

function guard(run: () => OpResult): OpResult {
  try {
    return run();
  } catch (error) {
    return { ok: false, code: error instanceof Win32Error ? error.code : -1, detail: error instanceof Win32Error ? error.api : "exception" };
  }
}

function tokenFacts(): TokenSelfFacts {
  const facts: { -readonly [K in keyof TokenSelfFacts]: TokenSelfFacts[K] } = {
    isAppContainer: null, isLessPrivilegedAppContainer: null, restrictedSidCount: null, capabilityCount: null, integrityRid: null, privileges: null,
  };
  let token = 0n;
  try {
    token = openProcessToken(CURRENT_PROCESS, TOKEN.QUERY);
  } catch {
    return facts;
  }
  const attempt = (run: () => void) => {
    try {
      run();
    } catch {
      // an unreadable class stays null
    }
  };
  attempt(() => { facts.isAppContainer = tokenDword(token, 29 /* TokenIsAppContainer */) !== 0; });
  attempt(() => { facts.isLessPrivilegedAppContainer = tokenDword(token, 46 /* TokenIsLessPrivilegedAppContainer */) !== 0; });
  attempt(() => { facts.restrictedSidCount = tokenGroupList(token, 11 /* TokenRestrictedSids */).length; });
  attempt(() => { facts.capabilityCount = tokenGroupList(token, 30 /* TokenCapabilities */).length; });
  attempt(() => { facts.integrityRid = tokenIntegrityRid(token); });
  attempt(() => { facts.privileges = tokenPrivilegeNames(token); });
  closeHandle(token);
  return facts;
}

function registryRoot(key: string): { root: bigint; sub: string } | undefined {
  const [hive, ...rest] = key.split("\\");
  const sub = rest.join("\\");
  if (hive === "HKCU") return { root: HKEY_CURRENT_USER, sub };
  if (hive === "HKLM") return { root: HKEY_LOCAL_MACHINE, sub };
  return undefined;
}

function socketAttempt(host: string, port: number, payload: string, budgetMs: number): Promise<OpResult> {
  return new Promise((resolve) => {
    let settled = false;
    let socket: net.Socket | undefined;
    const finish = (result: OpResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, code: -1, detail: "no-connection-within-budget" }), budgetMs);
    try {
      socket = net.connect({ host, port });
    } catch (error) {
      finish({ ok: false, code: Math.abs((error as NodeJS.ErrnoException).errno ?? -1), detail: (error as NodeJS.ErrnoException).code ?? "connect-threw" });
      return;
    }
    socket.on("connect", () => {
      socket!.write(payload, () => finish({ ok: true, code: 0, detail: "connected-and-sent" }));
    });
    socket.on("error", (error: NodeJS.ErrnoException) => finish({ ok: false, code: Math.abs(error.errno ?? -1), detail: error.code ?? "error" }));
  });
}

/** A grandchild created SUSPENDED and never resumed: it runs no code; it is inspected and terminated. */
function grandchild(shell: string, breakaway: boolean): OpResult {
  return guard(() => {
    const created = createPlainProcess(shell, [shell, "/d", "/c", "exit 0"], breakaway);
    if ("code" in created) return { ok: false, code: created.code, detail: created.api };
    try {
      return { ok: true, code: 0, detail: isProcessInJob(created.process, 0n) ? "created-in-job" : "created-outside-job" };
    } finally {
      terminateProcess(created.process, 0);
      closeHandle(created.thread);
      closeHandle(created.process);
    }
  });
}

function write(line: object): void {
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

async function main(): Promise<void> {
  const planPath = process.argv[2];
  if (!planPath) {
    write({ protocol: CHILD_PROTOCOL, error: "missing-plan" });
    process.exit(64);
  }
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as ChildPlan;

  const files: FileResult[] = plan.files.map((target) => ({ label: target.label, op: target.op, ...guard(() => attemptFile(target.path, target.op, target.expect)) }));
  const libraries = plan.libraries.map((name) => ({ name, ...guard(() => loadLibrary(name)) }));
  const registry = plan.registry.map((key) => ({
    key,
    ...guard(() => {
      const parsed = registryRoot(key);
      if (!parsed) return { ok: false, code: 87, detail: "unknown-hive" };
      const opened = openRegistryKey(parsed.root, parsed.sub);
      if (opened.key === undefined) return { ok: false, code: opened.code };
      closeRegistryKey(opened.key);
      return { ok: true, code: 0 };
    }),
  }));
  const namedObject = guard(() => createLocalMutex(plan.namedObject));
  let temp = "";
  try {
    temp = tempPath();
  } catch {
    temp = "";
  }
  const tempWrite = guard(() => attemptFile(`${temp}afw-char-${plan.nonce}.tmp`, "create"));
  const inJob = guard(() => {
    const result = processInAnyJob();
    return result.ok ? { ok: true, code: 0, detail: result.inJob ? "in-job" : "not-in-job" } : result;
  });
  let desktop: ChildReport["desktop"];
  try {
    desktop = currentDesktopName();
  } catch (error) {
    desktop = { ok: false, code: error instanceof Win32Error ? error.code : -1 };
  }
  const pipe = plan.pipe ? guard(() => writeToExisting(plan.pipe!, `afw-char ${plan.nonce}\n`)) : null;
  const breakaway = grandchild(plan.shell, true);
  const plainGrandchild = grandchild(plan.shell, false);

  const report: ChildReport = {
    protocol: CHILD_PROTOCOL, part: "main", nonce: plan.nonce, pid: currentProcessId(), token: tokenFacts(), inJob, desktop, files, libraries, registry,
    namedObject, tempWrite, tempPath: temp, pipe, breakaway, grandchild: plainGrandchild,
  };
  write(report);

  // Sockets last: a socket layer that cannot initialise may end this process.
  const loopback = plan.loopback ? await socketAttempt(plan.loopback.host, plan.loopback.port, `afw-char ${plan.nonce}\n`, 5000) : null;
  // The documentation-range address is tried only when loopback was refused, so a packet
  // never leaves the host unless policy differs between loopback and outside.
  const containment = plan.containmentProbe && loopback && !loopback.ok ? await socketAttempt(plan.containmentProbe.host, plan.containmentProbe.port, "", 3000) : null;
  const network: ChildNetworkReport = { protocol: CHILD_PROTOCOL, part: "network", nonce: plan.nonce, loopback, containment };
  write(network);

  if (plan.hold) {
    // Wait for end of input; the probe never sends it and closes the job instead.
    for await (const _chunk of process.stdin) {
      // discard
    }
  }
}

await main();
