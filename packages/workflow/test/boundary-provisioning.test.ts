// Runner-level provisioning detection (plan phase-1-wave-6-7 sections 2.2/2.3 and 4,
// W6-OSB deliverable 7; spec 14). Detection inspects OS state only — accounts, SIDs,
// logon rights, the credential store (never a secret), privileges, file ACLs and the
// firewall rule group — and fails closed. `scripts/provision-check.ts` exits 0 when
// every `os.*` item is present, 3 when items are missing (each with remediation text and
// no secret or path), 1 when a DECLARED item is missing, 2 when it cannot run.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { RUNNER_PROVISIONING_ITEMS, type ProvisioningReport } from "@afw/schemas";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { renderProvisionCheck, renderTurnItems, runProvisionCheck } from "../../../scripts/provision-check.ts";
import { classifyProvisioning, EMPTY_PROVISIONING_DECLARATION, parseProvisioningDeclaration } from "@afw/schemas";
import {
  detectWindowsProvisioning, egressProbeDestination, missingRunnerItems, RUNNER_ITEM_REMEDIATION, workerAccountsOf, workerCredentialRef,
  WORKER_GROUP_SIDS, type WindowsProvisioningProbe, RUN_REGISTRY_ITEM, runRegistryLayoutError, ISSUANCE_STORE_ITEM, issuanceStoreLayoutError,
} from "../src/boundary/windows/provisioning.ts";
import { windowsApi } from "../src/boundary/windows/ffi.ts";
import { WindowsWorkerIdentitySource } from "../src/boundary/windows/identity.ts";
import { FILE_ACCESS, WindowsApiError } from "../src/boundary/windows/win-api.ts";
import { FakeWindowsApi, firewallPolicyOf, suiteRoot } from "./_boundary-doubles.ts";

// A real work root: the run registry and issuance store detectors inspect the directories themselves.
// Every root this suite creates is tracked: no link it plants may outlive the suite.
const SUITE_ROOTS: string[] = [];
function trackedRoot(label: string): string {
  const root = suiteRoot(label);
  SUITE_ROOTS.push(root);
  return root;
}
/** Every link (a symbolic link or a junction) under a directory, found WITHOUT following any link. */
function linksUnder(directory: string): string[] {
  const found: string[] = [];
  const visit = (current: string) => {
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) found.push(full);
      else if (entry.isDirectory()) visit(full);
    }
  };
  visit(directory);
  return found;
}
/** Remove a planted link itself (never its target). */
const removeLink = (link: string) => { if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link); };
afterAll(() => {
  // Teardown: any link still under a root of this suite is removed as a link, and none remains.
  for (const link of SUITE_ROOTS.flatMap(linksUnder)) removeLink(link);
  expect(SUITE_ROOTS.flatMap(linksUnder)).toEqual([]);
});

const WORK_ROOT = trackedRoot("provisioned-work-root-");
const RUNTIME = "pinned-runtime";

/** A fully provisioned runner, as the shim reports it; each test breaks exactly one fact. */
function provisioned() {
  const api = new FakeWindowsApi();
  const accounts = ["afw-worker-1", "afw-worker-2"];
  accounts.forEach((account, i) => {
    api.accounts.set(account, `S-1-5-21-7-7-7-${3001 + i}`);
    api.credentials.set(workerCredentialRef(account), account);
  });
  api.firewall = firewallPolicyOf(accounts.map((account) => api.accounts.get(account)!));
  api.aces.set(path.resolve(WORK_ROOT), [{ sid: api.runnerSid, allow: true, mask: FILE_ACCESS.ALL, flags: 3, inherited: false }]);
  // The run registry root and the issuance store, provisioned like the runner's (os.run-registry-protected, os.issuance-store-protected).
  api.provisionRegistryRoot(path.join(WORK_ROOT, "runs"));
  api.provisionRegistryRoot(path.join(WORK_ROOT, "worker-leases"));
  api.aces.set(path.resolve(RUNTIME), [{ sid: "S-1-5-32-545", allow: true, mask: FILE_ACCESS.READ_EXECUTE, flags: 0, inherited: true }]);
  const probe = (overrides: Partial<WindowsProvisioningProbe> = {}): WindowsProvisioningProbe => ({
    platform: "win32", release: "10.0.26100", workRoot: WORK_ROOT, probeRuntime: RUNTIME, api: () => api, localAddresses: () => ["198.51.100.7"],
    env: { AFW_WORKER_ACCOUNTS: accounts.join(", "), AFW_EGRESS_PROBE_DESTINATION: "198.51.100.7:443" }, ...overrides,
  });
  return { api, accounts, probe };
}
const present = (report: ProvisioningReport) => report.checks.filter((c) => c.present).map((c) => c.id);
const missing = (report: ProvisioningReport) => missingRunnerItems(report);

describe("runner-level os.* detection", () => {
  test("a fully provisioned runner reports all six items present, in canonical order", () => {
    const { probe } = provisioned();
    const report = detectWindowsProvisioning(probe());
    expect(report.checks.map((c) => c.id)).toEqual([...RUNNER_PROVISIONING_ITEMS]);
    expect(missing(report)).toEqual([]);
  });

  test("a non-Windows host reports every item missing and never loads the Windows API", () => {
    const { probe } = provisioned();
    let loaded = false;
    const report = detectWindowsProvisioning(probe({ platform: "linux", release: "6.8.0", api: () => { loaded = true; throw new Error("unreachable"); } }));
    expect(missing(report)).toEqual([...RUNNER_PROVISIONING_ITEMS]);
    expect(loaded).toBe(false);
    expect(missing(detectWindowsProvisioning(probe({ release: "6.1.7601" })))).toContain("os.windows-host"); // no nested jobs before Windows 8
  });

  test.each([
    ["one listed account", (p: ReturnType<typeof provisioned>) => p.probe({ env: { AFW_WORKER_ACCOUNTS: p.accounts[0]!, AFW_EGRESS_PROBE_DESTINATION: "198.51.100.7:443" } }),
      ["os.worker-accounts", "os.worker-sids", "os.worker-credential-refs", "os.egress-rule-group"]],
    ["an administrator worker", (p: ReturnType<typeof provisioned>) => {
      const local = p.api.localUser.bind(p.api);
      p.api.localUser = (account: string) => account === p.accounts[1] ? { enabled: true, privilege: "admin" as const } : local(account);
      return p.probe();
    }, ["os.worker-accounts"]],
    ["a disabled worker", (p: ReturnType<typeof provisioned>) => {
      p.api.localUser = () => ({ enabled: false, privilege: "user" as const });
      return p.probe();
    }, ["os.worker-accounts"]],
    ["no batch logon right", (p: ReturnType<typeof provisioned>) => { p.api.accountRights = () => []; return p.probe(); }, ["os.worker-accounts"]],
    ["the work root open to Authenticated Users", (p: ReturnType<typeof provisioned>) => {
      p.api.aces.set(path.resolve(WORK_ROOT), [{ sid: "S-1-5-11", allow: true, mask: FILE_ACCESS.MODIFY, flags: 3, inherited: true }]);
      return p.probe();
    }, ["os.worker-accounts"]],
    // XC18-m2: a callback (non-plain) entry on the work root is never skipped by the closure check.
    ["a callback entry on the work root", (p: ReturnType<typeof provisioned>) => {
      p.api.aces.set(path.resolve(WORK_ROOT), [{ sid: "", allow: false, mask: FILE_ACCESS.MODIFY, flags: 3, inherited: false, aceType: 9 }]);
      return p.probe();
    }, ["os.worker-accounts"]],
    ["two accounts on one SID", (p: ReturnType<typeof provisioned>) => { p.api.accounts.set(p.accounts[1]!, p.api.accounts.get(p.accounts[0]!)!); return p.probe(); },
      ["os.worker-sids"]],
    // The runner's own SID holds the work root, so the "no worker access to the work root" fact fails too.
    ["a worker on the runner's own SID", (p: ReturnType<typeof provisioned>) => { p.api.accounts.set(p.accounts[1]!, p.api.runnerSid); return p.probe(); },
      ["os.worker-accounts", "os.worker-sids", "os.egress-rule-group"]],
    ["a missing credential reference", (p: ReturnType<typeof provisioned>) => { p.api.credentials.delete(workerCredentialRef(p.accounts[1]!)); return p.probe(); },
      ["os.worker-credential-refs"]],
    ["a credential stored for another user", (p: ReturnType<typeof provisioned>) => { p.api.credentials.set(workerCredentialRef(p.accounts[1]!), "someone-else"); return p.probe(); },
      ["os.worker-credential-refs"]],
    ["the creation privileges not held", (p: ReturnType<typeof provisioned>) => { p.api.privileges = ["SeChangeNotifyPrivilege"]; return p.probe(); },
      ["os.process-creation-right"]],
    ["a runtime the workers cannot execute", (p: ReturnType<typeof provisioned>) => { p.api.aces.set(path.resolve(RUNTIME), []); return p.probe(); },
      ["os.process-creation-right"]],
    ["a runtime denied to the workers", (p: ReturnType<typeof provisioned>) => {
      p.api.aces.set(path.resolve(RUNTIME), [{ sid: "S-1-5-32-545", allow: true, mask: FILE_ACCESS.READ_EXECUTE, flags: 0, inherited: true },
        { sid: "S-1-5-11", allow: false, mask: FILE_ACCESS.ALL, flags: 0, inherited: false }]);
      return p.probe();
    }, ["os.process-creation-right"]],
    ["an egress rule missing for one worker", (p: ReturnType<typeof provisioned>) => { p.api.firewall = { ...p.api.firewall, rules: p.api.firewall.rules.slice(0, 1) }; return p.probe(); },
      ["os.egress-rule-group"]],
    ["an allow rule instead of a block", (p: ReturnType<typeof provisioned>) => {
      p.api.firewall = { ...p.api.firewall, rules: p.api.firewall.rules.map((r) => ({ ...r, action: "allow" })) };
      return p.probe();
    }, ["os.egress-rule-group"]],
    ["a block rule scoped to some addresses only", (p: ReturnType<typeof provisioned>) => {
      p.api.firewall = { ...p.api.firewall, rules: p.api.firewall.rules.map((r) => ({ ...r, remoteAddresses: ["10.0.0.0/8"] })) };
      return p.probe();
    }, ["os.egress-rule-group"]],
    // OSB-B3: a rule narrowed to one application or one port is not default-deny.
    ["a block rule limited to one application", (p: ReturnType<typeof provisioned>) => {
      p.api.firewall = { ...p.api.firewall, rules: p.api.firewall.rules.map((r) => ({ ...r, programs: ["worker-tool.exe"] })) };
      return p.probe();
    }, ["os.egress-rule-group"]],
    ["a block rule limited to one remote port", (p: ReturnType<typeof provisioned>) => {
      p.api.firewall = { ...p.api.firewall, rules: p.api.firewall.rules.map((r) => ({ ...r, remotePorts: ["443"] })) };
      return p.probe();
    }, ["os.egress-rule-group"]],
    ["the firewall off on the public profile", (p: ReturnType<typeof provisioned>) => {
      p.api.firewall = { ...p.api.firewall, profiles: p.api.firewall.profiles.map((profile) => profile.name === "public" ? { ...profile, enabled: false } : profile) };
      return p.probe();
    }, ["os.egress-rule-group"]],
    ["a policy read outside the active store", (p: ReturnType<typeof provisioned>) => { p.api.firewall = { ...p.api.firewall, store: "persistent" }; return p.probe(); },
      ["os.egress-rule-group"]],
    ["a prohibited destination the supervisor cannot own (not an address of this host)", (p: ReturnType<typeof provisioned>) =>
      p.probe({ localAddresses: () => ["192.0.2.55"] }), ["os.egress-rule-group"]],
    ["no prohibited destination", (p: ReturnType<typeof provisioned>) => p.probe({ env: { AFW_WORKER_ACCOUNTS: p.accounts.join(",") } }), ["os.egress-rule-group"]],
    ["a loopback prohibited destination", (p: ReturnType<typeof provisioned>) =>
      p.probe({ env: { AFW_WORKER_ACCOUNTS: p.accounts.join(","), AFW_EGRESS_PROBE_DESTINATION: "127.0.0.1:443" } }), ["os.egress-rule-group"]],
  ])("%s is detected missing (and nothing else)", (_name, arrange, expected) => {
    const report = detectWindowsProvisioning(arrange(provisioned()));
    expect(missing(report)).toEqual(expected as never);
    expect(present(report)).toContain("os.windows-host");
  });

  test("a check whose OS query fails reports its item missing (fail closed)", () => {
    const { api, probe } = provisioned();
    api.failOn.set("firewallPolicy", 5);
    api.failOn.set("heldPrivileges", 5);
    api.failOn.set("credentialUser", 1168);
    expect(missing(detectWindowsProvisioning(probe()))).toEqual(["os.worker-credential-refs", "os.process-creation-right", "os.egress-rule-group"]);
    const broken = detectWindowsProvisioning(probe({ api: () => { throw new WindowsApiError("platform", 50); } }));
    expect(present(broken)).toEqual(["os.windows-host"]);
  });

  test("remediation names what to provision and never carries a path, a drive or a secret", () => {
    for (const id of RUNNER_PROVISIONING_ITEMS) {
      const text = RUNNER_ITEM_REMEDIATION[id];
      expect(text.length).toBeGreaterThan(20);
      expect(text).not.toMatch(/[A-Za-z]:[\\/]|\\\\|\/home\/|\/Users\/|password=|secret=/);
    }
    const { probe } = provisioned();
    const report = detectWindowsProvisioning(probe({ env: {} }));
    expect(JSON.stringify(report)).not.toContain(FakeWindowsApi.secretMarker);
  });

  test("the worker roster, credential references and prohibited destination parse strictly", () => {
    expect(workerAccountsOf({ AFW_WORKER_ACCOUNTS: " a, b ,A,,c " })).toEqual(["a", "b", "c"]);
    expect(workerCredentialRef("afw-w1")).toBe("afw-worker/afw-w1");
    expect(egressProbeDestination({ AFW_EGRESS_PROBE_DESTINATION: "198.51.100.7:443" })).toEqual({ host: "198.51.100.7", port: 443 });
    expect(egressProbeDestination({ AFW_EGRESS_PROBE_DESTINATION: "[2001:db8::1]:8443" })).toEqual({ host: "2001:db8::1", port: 8443 });
    for (const bad of ["127.0.0.1:443", "[::1]:443", "example.test:443", "198.51.100.7", "198.51.100.7:70000", "0.0.0.0:1"]) {
      expect(egressProbeDestination({ AFW_EGRESS_PROBE_DESTINATION: bad })).toBeUndefined();
    }
    expect(WORKER_GROUP_SIDS).toContain("S-1-5-11");
  });
});

// Contract rounds 17–18: the launcher admits a run registry only when its root is protected and
// carries only the administrative entries, the runner account's own allow and the workers'
// deny-alls. The detector reads that natively and fails closed; its item id is RUN_REGISTRY_ITEM.
describe("the run registry root's descriptor (os.run-registry-protected)", () => {
  const runner = new FakeWindowsApi().runnerSid;
  const nativeRunner = () => windowsApi().currentUserSid();
  const provisioned = () => {
    const api = new FakeWindowsApi();
    const root = path.join(trackedRoot("registry-layout-"), "runs");
    api.provisionRegistryRoot(root);
    return { api, root };
  };

  test("the item id and its remediation name the operator step without a machine path", () => {
    expect(RUN_REGISTRY_ITEM).toBe("os.run-registry-protected");
    expect(RUNNER_ITEM_REMEDIATION[RUN_REGISTRY_ITEM]).toMatch(/disable its inheritance/);
    expect(RUNNER_ITEM_REMEDIATION[RUN_REGISTRY_ITEM]).not.toMatch(/[A-Za-z]:\\|\/home\//);
  });

  test("a protected root with only the administrative entries, the runner's allow and the workers' deny-alls is sound", () => {
    const { api, root } = provisioned();
    expect(runRegistryLayoutError(api, root, runner)).toBeUndefined();
    api.setFileAce(root, "S-1-5-21-100-200-300-7001", false, FILE_ACCESS.ALL);
    api.setFileAce(root, "S-1-5-21-100-200-300-7002", false, FILE_ACCESS.ALL);
    expect(runRegistryLayoutError(api, root, runner)).toBeUndefined();
  });

  test.each([
    ["an unprotected root", (api: FakeWindowsApi, root: string) => { api.protectedPaths.delete(path.resolve(root)); }, "not protected"],
    ["a Users allow", (api: FakeWindowsApi, root: string) => { api.aces.get(path.resolve(root))!.push({ sid: "S-1-5-32-545", allow: true, mask: FILE_ACCESS.READ_EXECUTE, flags: 3, inherited: false }); },
      "non-administrative principal"],
    ["an Authenticated Users allow", (api: FakeWindowsApi, root: string) => { api.aces.get(path.resolve(root))!.push({ sid: "S-1-5-11", allow: true, mask: FILE_ACCESS.MODIFY, flags: 3, inherited: false }); },
      "non-administrative principal"],
    ["a worker's own allow", (api: FakeWindowsApi, root: string) => { api.aces.get(path.resolve(root))!.push({ sid: "S-1-5-21-100-200-300-7001", allow: true, mask: FILE_ACCESS.READ_EXECUTE, flags: 3, inherited: false }); },
      "non-administrative principal"],
    // The shim keeps a protected descriptor free of inherited entries and in canonical order, so these
    // two answers are given by the emulated OS directly (a descriptor a real protected DACL cannot hold).
    ["an inherited entry", (api: FakeWindowsApi, root: string) => { const security = api.fileSecurity(root);
      api.fileSecurity = () => ({ ...security, protected: true, aces: [...security.aces, { sid: "S-1-5-18", allow: true, mask: FILE_ACCESS.ALL, flags: 3, inherited: true }] }); },
      "inherited entry"],
    ["a partial deny", (api: FakeWindowsApi, root: string) => { api.aces.get(path.resolve(root))!.unshift({ sid: "S-1-5-21-100-200-300-7001", allow: false, mask: FILE_ACCESS.WRITE_BITS, flags: 3, inherited: false }); },
      "not a worker's inheritable deny-all"],
    ["a non-inheritable deny", (api: FakeWindowsApi, root: string) => { api.aces.get(path.resolve(root))!.unshift({ sid: "S-1-5-21-100-200-300-7001", allow: false, mask: FILE_ACCESS.ALL, flags: 0, inherited: false }); },
      "not a worker's inheritable deny-all"],
    ["a deny after an allow", (api: FakeWindowsApi, root: string) => { const security = api.fileSecurity(root);
      api.fileSecurity = () => ({ ...security, protected: true, aces: [...security.aces, { sid: "S-1-5-21-100-200-300-7001", allow: false, mask: FILE_ACCESS.ALL, flags: 3, inherited: false }] }); },
      "canonical order"],
    ["a missing root", (_api: FakeWindowsApi, root: string) => { rmSync(root, { recursive: true, force: true }); }, "not a local directory"],
    // Round 20: the launcher checks the owner natively; another account's (or an unreadable) owner is refused.
    ["a root owned by a worker account", (api: FakeWindowsApi, root: string) => { api.owners.set(path.resolve(root), "S-1-5-21-100-200-300-7001"); },
      "owned by an account other than"],
    ["a root owned by Users", (api: FakeWindowsApi, root: string) => { api.owners.set(path.resolve(root), "S-1-5-32-545"); }, "owned by an account other than"],
    ["a root whose owner cannot be read", (api: FakeWindowsApi, root: string) => { const security = api.fileSecurity(root);
      api.fileSecurity = () => ({ protected: true, aces: security.aces }); }, "owner could not be read"],
    ["a callback allow", (api: FakeWindowsApi, root: string) => { api.aces.get(path.resolve(root))!.push({ sid: "", allow: false, mask: FILE_ACCESS.MODIFY, flags: 3, inherited: false, aceType: 9 }); },
      "non-plain"],
  ] as const)("%s is refused", (_name, damage, reason) => {
    const { api, root } = provisioned();
    damage(api, root);
    expect(runRegistryLayoutError(api, root, runner)).toContain(reason);
  });

  // On a Windows host the same check runs over the REAL descriptor.
  test.skipIf(process.platform !== "win32")("natively: an icacls-protected root is sound, an inheriting directory is refused", () => {
    const { root } = provisioned();
    expect(runRegistryLayoutError(windowsApi(), root, nativeRunner())).toBeUndefined();
    // The native reader reports the descriptor's owner: the scratch root's creator, the running account.
    expect(windowsApi().fileSecurity(root).ownerSid).toBe(nativeRunner().toUpperCase());
    expect(runRegistryLayoutError(windowsApi(), root, "S-1-5-21-100-200-300-7001")).toContain("owned by an account other than");
    const inheriting = path.join(trackedRoot("registry-inheriting-"), "runs");
    mkdirSync(inheriting);
    expect(runRegistryLayoutError(windowsApi(), inheriting, nativeRunner())).toContain("not protected");
  });
});

// XC18-m2: the launcher's issuance store (worker-leases and every directory beneath it) must
// satisfy the same allow-list as the run registry root; contract round 20 verifies it natively.
describe("the issuance store's descriptors (os.issuance-store-protected)", () => {
  const runner = new FakeWindowsApi().runnerSid;
  const nativeRunner = () => windowsApi().currentUserSid();
  const provisioned = () => {
    const api = new FakeWindowsApi();
    const workRoot = trackedRoot("store-layout-");
    const store = path.join(workRoot, "worker-leases");
    for (const directory of [store, path.join(store, "issuances"), path.join(store, "issuances", "cross-run")]) api.provisionRegistryRoot(directory);
    writeFileSync(path.join(store, "issuances", "record.json"), "{}");
    return { api, workRoot, store };
  };

  test("the item id and its remediation name the operator step without a machine path", () => {
    expect(ISSUANCE_STORE_ITEM).toBe("os.issuance-store-protected");
    expect(RUNNER_ITEM_REMEDIATION[ISSUANCE_STORE_ITEM]).toMatch(/worker-leases directory under the work root/);
    expect(RUNNER_ITEM_REMEDIATION[ISSUANCE_STORE_ITEM]).not.toMatch(/[A-Za-z]:\\|\/home\//);
  });

  test("a store whose every directory is protected with only the administrative entries and the workers' deny-alls is sound", () => {
    const { api, workRoot, store } = provisioned();
    expect(issuanceStoreLayoutError(api, workRoot, runner)).toBeUndefined();
    for (const directory of [store, path.join(store, "issuances")]) api.setFileAce(directory, "S-1-5-21-100-200-300-7001", false, FILE_ACCESS.ALL);
    expect(issuanceStoreLayoutError(api, workRoot, runner)).toBeUndefined();
  });

  const damages: readonly [string, (api: FakeWindowsApi, directory: string) => void, string][] = [
    ["an unprotected descriptor", (api, directory) => { api.protectedPaths.delete(path.resolve(directory)); }, "not protected"],
    ["a Users allow", (api, directory) => { api.aces.get(path.resolve(directory))!.push({ sid: "S-1-5-32-545", allow: true, mask: FILE_ACCESS.READ_EXECUTE, flags: 3, inherited: false }); },
      "non-administrative principal"],
    ["a Local account allow", (api, directory) => { api.aces.get(path.resolve(directory))!.push({ sid: "S-1-5-113", allow: true, mask: FILE_ACCESS.MODIFY, flags: 3, inherited: false }); },
      "non-administrative principal"],
    ["a This Organization allow", (api, directory) => { api.aces.get(path.resolve(directory))!.push({ sid: "S-1-5-15", allow: true, mask: FILE_ACCESS.MODIFY, flags: 3, inherited: false }); },
      "non-administrative principal"],
    ["an Everyone allow", (api, directory) => { api.aces.get(path.resolve(directory))!.push({ sid: "S-1-1-0", allow: true, mask: FILE_ACCESS.ALL, flags: 3, inherited: false }); },
      "non-administrative principal"],
    ["a worker's own allow", (api, directory) => { api.aces.get(path.resolve(directory))!.push({ sid: "S-1-5-21-100-200-300-7001", allow: true, mask: FILE_ACCESS.READ_EXECUTE, flags: 3, inherited: false }); },
      "non-administrative principal"],
    ["a callback entry", (api, directory) => { api.aces.get(path.resolve(directory))!.push({ sid: "", allow: false, mask: FILE_ACCESS.MODIFY, flags: 3, inherited: false, aceType: 9 }); },
      "non-plain"],
    ["an inherited entry", (api, directory) => { const read = api.fileSecurity.bind(api), key = path.resolve(directory);
      api.fileSecurity = (target) => path.resolve(target) === key ? { ...read(target), protected: true, aces: [...read(target).aces, { sid: "S-1-5-18", allow: true, mask: FILE_ACCESS.ALL, flags: 3, inherited: true }] } : read(target); },
      "inherited entry"],
    ["a deny after an allow", (api, directory) => { const read = api.fileSecurity.bind(api), key = path.resolve(directory);
      api.fileSecurity = (target) => path.resolve(target) === key ? { ...read(target), protected: true, aces: [...read(target).aces, { sid: "S-1-5-21-100-200-300-7001", allow: false, mask: FILE_ACCESS.ALL, flags: 3, inherited: false }] } : read(target); },
      "canonical order"],
    ["a directory owned by a worker account", (api, directory) => { api.owners.set(path.resolve(directory), "S-1-5-21-100-200-300-7001"); },
      "owned by an account other than"],
    ["a partial deny", (api, directory) => { api.aces.get(path.resolve(directory))!.unshift({ sid: "S-1-5-21-100-200-300-7001", allow: false, mask: FILE_ACCESS.WRITE_BITS, flags: 3, inherited: false }); },
      "not a worker's inheritable deny-all"],
    ["a non-inheritable deny", (api, directory) => { api.aces.get(path.resolve(directory))!.unshift({ sid: "S-1-5-21-100-200-300-7001", allow: false, mask: FILE_ACCESS.ALL, flags: 0, inherited: false }); },
      "not a worker's inheritable deny-all"],
  ];
  test.each(damages.map(([name]) => name))("%s on the store root, or on a directory beneath it, is refused", (name) => {
    const [, damage, reason] = damages.find(([candidate]) => candidate === name)!;
    for (const below of ["", "issuances/cross-run"]) {
      const { api, workRoot, store } = provisioned();
      damage(api, path.join(store, ...below.split("/").filter(Boolean)));
      expect(issuanceStoreLayoutError(api, workRoot, runner), below || "root").toContain(reason);
    }
  });

  test("a missing store, a directory created later without protection, or a link in the store is refused", () => {
    const missing = provisioned();
    rmSync(missing.store, { recursive: true, force: true });
    expect(issuanceStoreLayoutError(missing.api, missing.workRoot, runner)).toContain("not a local directory");
    const later = provisioned();
    mkdirSync(path.join(later.store, "observations"));
    expect(issuanceStoreLayoutError(later.api, later.workRoot, runner)).toContain("not protected");
    const linked = provisioned();
    const redirect = path.join(linked.store, "redirect");
    symlinkSync(linked.workRoot, redirect, process.platform === "win32" ? "junction" : "dir");
    try { expect(issuanceStoreLayoutError(linked.api, linked.workRoot, runner)).toContain("holds a link"); }
    finally { removeLink(redirect); }
    // The link itself is gone; its target (the work root) was never followed or touched.
    expect(lstatSync(redirect, { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(linked.store)).toBe(true);
    expect(linksUnder(linked.workRoot)).toEqual([]);
  });

  // A real callback (conditional) allow, written through its SDDL form, is reported by the native
  // reader (never skipped) and refused. It needs PowerShell 7 to write the conditional entry.
  const pwsh = process.platform === "win32" && spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], { encoding: "utf8" }).status === 0;
  test.skipIf(!pwsh)("natively: a real callback allow on the store is reported by the reader and refused", () => {
    const { workRoot, store } = provisioned();
    const sddl = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;" + nativeRunner() + ")(XA;OICI;0x1301bf;;;WD;(Exists TestAttribute))";
    // Only the access section is written (a full descriptor write would need the audit privilege).
    const script = "$acl = [System.Security.AccessControl.DirectorySecurity]::new(); $acl.SetSecurityDescriptorSddlForm('" + sddl + "', 'Access'); " +
      "[System.IO.FileSystemAclExtensions]::SetAccessControl([System.IO.DirectoryInfo]::new('" + store + "'), $acl)";
    expect(spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" }).status).toBe(0);
    expect(windowsApi().fileSecurity(store).aces).toContainEqual(expect.objectContaining({ aceType: 9, sid: "" }));
    expect(issuanceStoreLayoutError(windowsApi(), workRoot, nativeRunner())).toContain("non-plain");
    expect(runRegistryLayoutError(windowsApi(), store, nativeRunner())).toContain("non-plain");
  }, 60_000);

  // On a Windows host the same check runs over the REAL descriptors.
  test.skipIf(process.platform !== "win32")("natively: an icacls-protected store is sound, an inheriting directory beneath it is refused", () => {
    const { workRoot, store } = provisioned();
    expect(issuanceStoreLayoutError(windowsApi(), workRoot, nativeRunner())).toBeUndefined();
    mkdirSync(path.join(store, "issuances", "inheriting"));
    expect(issuanceStoreLayoutError(windowsApi(), workRoot, nativeRunner())).toContain("not protected");
  });
});

describe("the Windows worker identity pool names only provisioning item ids", () => {
  test("its prerequisite is exactly the missing ids; it is provisioned only when every item is present", () => {
    const { api, accounts, probe } = provisioned();
    const root = trackedRoot("win-identity-");
    let report = detectWindowsProvisioning(probe({ env: {} }));
    const source = new (class extends WindowsWorkerIdentitySource { protected override leaseRoot() { return root; } })(accounts,
      { detect: () => report, api: () => api, ttlMs: 0 });
    expect(source.provisioned).toBe(false);
    // The creation right does not depend on the roster; every roster item is missing.
    expect(source.prerequisite()).toBe("os.worker-accounts, os.worker-sids, os.worker-credential-refs, os.egress-rule-group");
    report = detectWindowsProvisioning(probe());
    expect(source.provisioned).toBe(true);
    const a = source.allocate("worker-a"), b = source.allocate("worker-b");
    expect(a.principal).not.toBe(b.principal);
    expect(a.principal).toBe(api.accounts.get(accounts[0]!)!.toLowerCase());
    source.release("worker-a");
    source.release("worker-b");
    // Two account names on ONE principal can never be leased as two workers.
    api.accounts.set(accounts[1]!, api.accounts.get(accounts[0]!)!);
    source.allocate("worker-c");
    try { expect(() => source.allocate("worker-d")).toThrow(/exhausted/); } finally { source.release("worker-c"); }
  });
});

describe("scripts/provision-check.ts", () => {
  const report = (presentIds: readonly string[]): ProvisioningReport => ({
    checks: RUNNER_PROVISIONING_ITEMS.map((id) => presentIds.includes(id) ? { id, present: true } : { id, present: false, remediation: RUNNER_ITEM_REMEDIATION[id] }),
  });
  const run = (r: ProvisioningReport, declaration = EMPTY_PROVISIONING_DECLARATION) =>
    runProvisionCheck({ workRoot: () => WORK_ROOT, detect: () => r, declaration: () => declaration });

  test("exit 0 when every item is present, 3 when undeclared items are missing, 1 when a declared item is missing, 2 when it cannot run", () => {
    expect(run(report(RUNNER_PROVISIONING_ITEMS)).exit).toBe(0);
    const unsupported = run(report(["os.windows-host"]));
    expect(unsupported.exit).toBe(3);
    expect(unsupported.lines.filter((line) => line.startsWith("  missing"))).toHaveLength(RUNNER_PROVISIONING_ITEMS.length - 1);
    const declared = run(report(["os.windows-host"]), parseProvisioningDeclaration(JSON.stringify({ items: ["os.worker-accounts"] })));
    expect(declared.exit).toBe(1);
    expect(declared.lines.join("\n")).toContain("DECLARED-MISSING os.worker-accounts");
    expect(runProvisionCheck({ workRoot: () => { throw new Error("unset"); }, detect: () => report([]), declaration: () => EMPTY_PROVISIONING_DECLARATION }).exit).toBe(2);
    expect(runProvisionCheck({ workRoot: () => WORK_ROOT, detect: () => report([]), declaration: () => { throw new Error("malformed"); } }).exit).toBe(2);
    const rendered = renderProvisionCheck(report([]), classifyProvisioning(report([]), EMPTY_PROVISIONING_DECLARATION)).join("\n");
    expect(rendered).not.toMatch(/[A-Za-z]:[\\/]|\/home\//);
  });

  test("on this runner the script exits 3 and lists the missing os.* items without printing the work root", () => {
    const root = trackedRoot("provision-check-");
    mkdirSync(path.join(root, "runner"));
    writeFileSync(path.join(root, "runner", "provisioning.json"), JSON.stringify({ items: [] }));
    const env = { ...process.env, AFW_WORK_ROOT: root };
    delete (env as Record<string, string | undefined>).AFW_WORKER_ACCOUNTS;
    const result = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "..", "..", "..", "scripts", "provision-check.ts")], { env, stdout: "pipe", stderr: "pipe" });
    const output = result.stdout.toString();
    expect(result.exitCode).toBe(3);
    for (const id of ["os.worker-accounts", "os.worker-sids", "os.worker-credential-refs", "os.process-creation-right", "os.egress-rule-group"]) {
      expect(output).toContain("missing   " + id);
    }
    if (process.platform !== "win32") expect(output).toContain("missing   os.windows-host");
    expect(output).not.toContain(root);
    expect(output).not.toContain(resolveWorkRoot().workRoot);
    const json = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "..", "..", "..", "scripts", "provision-check.ts"), "--json"], { env, stdout: "pipe" });
    expect(json.exitCode).toBe(3);
    expect(JSON.parse(json.stdout.toString()).classification.exit).toBe(3);
    // Round D: the harness-turn item is reported in its own section, detected read-only on this host.
    expect(output).toMatch(/(present|missing) {3}os\.denial-audit/);
    expect(JSON.parse(json.stdout.toString()).turn.id).toBe("os.denial-audit");
  }, 60_000);

  // Round D (decision D4): os.denial-audit is a separate, turn-only item; a missing one turns an
  // otherwise complete runner into exit 3, never into a failure, and prints its remediation.
  test("the harness-turn item: its own section, exit 3 when it alone is missing, and no machine path", () => {
    const all = report(RUNNER_PROVISIONING_ITEMS);
    const present = runProvisionCheck({ workRoot: () => WORK_ROOT, detect: () => all, declaration: () => EMPTY_PROVISIONING_DECLARATION,
      detectTurn: () => ({ id: "os.denial-audit", present: true }) });
    expect(present.exit).toBe(0);
    expect(present.lines).toContain("  present   os.denial-audit");
    const missing = runProvisionCheck({ workRoot: () => WORK_ROOT, detect: () => all, declaration: () => EMPTY_PROVISIONING_DECLARATION,
      detectTurn: () => ({ id: "os.denial-audit", present: false, reason: "the effective audit policy cannot be read", remediation: "enable the audit subcategories" }) });
    expect(missing.exit).toBe(3);
    expect(missing.lines.join("\n")).toContain("missing   os.denial-audit -- the effective audit policy cannot be read; enable the audit subcategories");
    // A regression or an unusable check keeps its own exit.
    const declared = runProvisionCheck({ workRoot: () => WORK_ROOT, detect: () => report(["os.windows-host"]),
      declaration: () => parseProvisioningDeclaration(JSON.stringify({ items: ["os.worker-accounts"] })), detectTurn: () => ({ id: "os.denial-audit", present: false }) });
    expect(declared.exit).toBe(1);
    expect(renderTurnItems({ id: "os.denial-audit", present: false, reason: "r" }).join("\n")).not.toMatch(/[A-Za-z]:[\\/]|\/home\//);
  });
});
