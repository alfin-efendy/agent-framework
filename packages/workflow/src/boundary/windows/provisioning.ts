// Detection of the runner-level `os.*` provisioning items (plan section 2.2/2.3; spec
// 1.3, 7.2, 14, Decision 5). Detection inspects OS state independently of the code
// under test: local accounts, their security identifiers and logon rights, the
// credential store, the runner token's privileges, file ACLs and the firewall rule
// group. It never reads a credential value. Every check fails CLOSED: a check that
// cannot confirm its item reports it missing. Remediation text names what to provision
// and never carries a secret or a machine path.

import { lstatSync, readdirSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isIP } from "node:net";
import { RUNNER_PROVISIONING_ITEMS, type ProvisioningCheck, type ProvisioningReport } from "@afw/schemas";
import { ACE_INHERIT, BATCH_LOGON_RIGHT, CREATION_PRIVILEGES, FILE_ACCESS, type FileAce, type FileSecurity, type FirewallPolicy, type FirewallRule, type WindowsApi } from "./win-api.ts";

export type RunnerProvisioningItem = typeof RUNNER_PROVISIONING_ITEMS[number];

/** The runner environment variable listing the worker accounts (names only, comma separated). */
export const WORKER_ACCOUNTS_ENV = "AFW_WORKER_ACCOUNTS";
/** The runner environment variable naming the live controlled prohibited destination (`host:port`). */
export const EGRESS_PROBE_ENV = "AFW_EGRESS_PROBE_DESTINATION";
/** The provisioned Windows Firewall rule group holding the per-worker egress rules. */
export const EGRESS_RULE_GROUP = "afw-worker-egress";
/** The credential-store name prefix of a worker's logon secret. */
export const WORKER_CREDENTIAL_PREFIX = "afw-worker/";

/** The credential-store reference (generic credential target name) of a worker account. */
export function workerCredentialRef(account: string): string {
  return WORKER_CREDENTIAL_PREFIX + account;
}

/** The distinct worker account names the runner lists (case-insensitively de-duplicated). */
export function workerAccountsOf(env: Readonly<Record<string, string | undefined>>): string[] {
  const seen = new Set<string>();
  const accounts: string[] = [];
  for (const raw of (env[WORKER_ACCOUNTS_ENV] ?? "").split(",")) {
    const account = raw.trim();
    if (!account || seen.has(account.toLowerCase())) continue;
    seen.add(account.toLowerCase());
    accounts.push(account);
  }
  return accounts;
}

/** The controlled prohibited destination the runner lists (a non-loopback literal address and port). */
export function egressProbeDestination(env: Readonly<Record<string, string | undefined>>): { host: string; port: number } | undefined {
  const raw = (env[EGRESS_PROBE_ENV] ?? "").trim();
  const match = /^\[?([0-9a-fA-F:.]+)\]?:([1-9][0-9]{0,4})$/.exec(raw);
  if (!match) return undefined;
  const host = match[1]!, port = Number(match[2]);
  if (port > 65535 || !isIP(host)) return undefined;
  if (/^127\./.test(host) || host === "::1" || host === "0.0.0.0" || host === "::" || /^::ffff:127\./i.test(host)) return undefined;
  return { host, port };
}

/** What the operator must do for each runner item. No secret, no machine path. */
/**
 * The runner item for the run registry root's descriptor (contract rounds 17–18): the launcher
 * admits a registry only when its root is protected and carries only the administrative
 * entries, the runner account's own allow and the workers' deny-alls. It is detected natively
 * below and joins the report as soon as the shared vocabulary (`RUNNER_PROVISIONING_ITEMS`)
 * lists it.
 */
export const RUN_REGISTRY_ITEM = "os.run-registry-protected";
/**
 * The runner item for the launcher's issuance store (`worker-leases` and every directory under
 * it): the same allow-list as the run registry root (XC18-m2; contract round 20 makes the
 * launcher verify the store natively too). It joins the report as soon as the shared
 * vocabulary lists it.
 */
export const ISSUANCE_STORE_ITEM = "os.issuance-store-protected";

export const RUNNER_ITEM_REMEDIATION: Readonly<Record<RunnerProvisioningItem | typeof RUN_REGISTRY_ITEM | typeof ISSUANCE_STORE_ITEM, string>> = Object.freeze({
  [ISSUANCE_STORE_ITEM]: "protect the issuance store (the worker-leases directory under the work root) and every directory under it: " +
    "disable inheritance so that each one's only allow entries are SYSTEM, Administrators and the runner account itself (no Users, " +
    "Authenticated Users, Local account, This Organization or other allow, and no callback or object entry), and make each one owned " +
    "by SYSTEM, Administrators or the runner account; the applier adds each worker's explicit inheritable deny-all",
  [RUN_REGISTRY_ITEM]: "protect the run registry root (the runs directory under the work root): disable its inheritance so that its only " +
    "allow entries are SYSTEM, Administrators and the runner account itself (no Users, Authenticated Users or other allow), and make " +
    "it owned by SYSTEM, Administrators or the runner account; the applier adds each worker's explicit inheritable deny-all",
  "os.windows-host": "run the confined backend on a Windows host (Windows 8 or later, for nested Job Objects)",
  "os.worker-accounts": "create at least two distinct, enabled, non-administrator local worker accounts, grant each the batch logon right, " +
    "list them in " + WORKER_ACCOUNTS_ENV + ", and give the work root no access entry for them or for Everyone, Authenticated Users, Users or BATCH",
  "os.worker-sids": "make every listed worker account resolve to its own local user security identifier, distinct from the runner account",
  "os.worker-credential-refs": "store each worker account's logon secret in the Windows Credential Manager as a generic credential named " +
    WORKER_CREDENTIAL_PREFIX + "<account>, with that account as its user name",
  "os.process-creation-right": "grant the runner account the 'Replace a process level token' and 'Adjust memory quotas for a process' rights, " +
    "and install the pinned Bun runtime where the local worker accounts can read and execute it",
  "os.egress-rule-group": "enable the Windows Firewall on every profile and provision the rule group " + EGRESS_RULE_GROUP + " in the effective " +
    "policy with, for each worker, an enabled outbound block rule on every profile scoped to exactly that worker's security identifier and " +
    "narrowed by no address, program, package, service, interface, protocol or port filter (no rule may override block rules for a worker); " +
    "and set " + EGRESS_PROBE_ENV + " to a non-loopback address:port of this runner where the supervisor binds its prohibited-destination listener",
});

/** The well-known groups every local worker account belongs to (Everyone, Authenticated Users, Users, BATCH, INTERACTIVE). */
export const WORKER_GROUP_SIDS: readonly string[] = Object.freeze(["S-1-1-0", "S-1-5-11", "S-1-5-32-545", "S-1-5-3", "S-1-5-4"]);

/** What detection consults. Everything is injectable so the logic is testable offline. */
export interface WindowsProvisioningProbe {
  readonly platform: string;
  /** The OS release string (`major.minor.build`). */
  readonly release: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The Windows API, loaded only when the platform is Windows. */
  readonly api: () => WindowsApi;
  /** The work root whose DACL must give the worker accounts no access. */
  readonly workRoot: string;
  /** The pinned runtime the in-boundary probe runs under. */
  readonly probeRuntime: string;
  /** This host's non-loopback interface addresses (where the supervisor can own a listener). */
  readonly localAddresses: () => readonly string[];
}

const same = (a: string, b: string) => a.toUpperCase() === b.toUpperCase();
const readsAndExecutes = (ace: FileAce) => (ace.mask & FILE_ACCESS.READ_EXECUTE) === FILE_ACCESS.READ_EXECUTE || (ace.mask & 0xa0000000) !== 0;

/** The per-account facts the identity items rest on (each check fails closed). */
interface AccountFacts {
  readonly account: string;
  readonly sid?: string;
  readonly user: boolean;
  readonly lowPrivilege: boolean;
  readonly batchRight: boolean;
  readonly credentialUser?: string;
}

function accountFacts(api: WindowsApi, account: string): AccountFacts {
  const attempt = <T>(read: () => T): T | undefined => { try { return read(); } catch { return undefined; } };
  const lookup = attempt(() => api.lookupAccount(account));
  const local = attempt(() => api.localUser(account));
  const rights = lookup ? attempt(() => api.accountRights(lookup.sid)) : undefined;
  const credentialUser = attempt(() => api.credentialUser(workerCredentialRef(account)));
  return {
    account, ...(lookup ? { sid: lookup.sid } : {}), user: lookup?.user === true,
    lowPrivilege: !!local && local.enabled && local.privilege !== "admin",
    batchRight: !!rights && rights.includes(BATCH_LOGON_RIGHT),
    ...(credentialUser !== undefined ? { credentialUser } : {}),
  };
}

function credentialMatches(stored: string | undefined, account: string): boolean {
  if (!stored) return false;
  const name = stored.includes("\\") ? stored.slice(stored.lastIndexOf("\\") + 1) : stored;
  return same(name, account);
}

/**
 * Detect every runner-level `os.*` item. The report lists all six items in canonical
 * order, each `present` or missing with its remediation.
 */
/** The administrative principals a run registry root may allow (with the runner account itself). */
const ADMINISTRATIVE_SIDS: readonly string[] = Object.freeze(["S-1-5-18", "S-1-5-32-544"]);
const WORKER_ACCOUNT_SID = /^S-1-5-21-(?:\d+-){3}\d+$/i;

/**
 * The first defect of a run registry root against the descriptor the launcher admits
 * (undefined when sound), read natively and failing closed: a local, non-link directory whose
 * DACL is PROTECTED (no inherited entry), whose allow entries name only SYSTEM,
 * Administrators or the runner account, whose deny entries are explicit inheritable deny-alls
 * for worker account SIDs, and whose explicit denies precede its explicit allows.
 */
export function runRegistryLayoutError(api: WindowsApi, registryRoot: string, runner: string): string | undefined {
  return protectedDirectoryError(api, registryRoot, runner, "the run registry root");
}

/**
 * The shared allow-list of a directory in the trusted root (the run registry root, the
 * issuance store): a local, non-link directory OWNED by SYSTEM, Administrators or the runner
 * account (contract round 20 checks the owner natively), whose DACL is PROTECTED (no inherited entry),
 * carries no non-plain entry (callback, object, ...), allows only SYSTEM, Administrators or
 * the runner account, denies only through workers' explicit inheritable deny-alls, and lists
 * its explicit denies before its explicit allows. The first defect, or undefined.
 */
function protectedDirectoryError(api: WindowsApi, directory: string, runner: string, name: string): string | undefined {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return name + " is not a local directory";
  let security: FileSecurity;
  try { security = api.fileSecurity(directory); } catch { return name + "'s descriptor could not be read"; }
  if (!security.protected) return name + " inherits entries (its descriptor is not protected)";
  const administrative = [...ADMINISTRATIVE_SIDS, runner];
  const owner = security.ownerSid;
  if (!owner) return name + "'s owner could not be read";
  if (!administrative.some((sid) => same(sid, owner))) return name + " is owned by an account other than SYSTEM, Administrators or the runner";
  let allowSeen = false;
  for (const ace of security.aces) {
    if (ace.aceType !== undefined) return name + " carries a non-plain (callback, object or other) entry";
    if (ace.inherited) return name + " carries an inherited entry";
    if (ace.allow) {
      if (!administrative.some((sid) => same(sid, ace.sid))) return name + " allows a non-administrative principal";
      allowSeen = true;
      continue;
    }
    if (allowSeen) return name + "'s entries are not in canonical order";
    if (administrative.some((sid) => same(sid, ace.sid))) continue;
    if (!WORKER_ACCOUNT_SID.test(ace.sid) || ace.flags !== ACE_INHERIT || ace.mask !== FILE_ACCESS.ALL) {
      return name + " carries a deny entry that is not a worker's inheritable deny-all";
    }
  }
  return undefined;
}

/**
 * The first defect of the launcher's issuance store (undefined when sound): `worker-leases`
 * under the work root and EVERY directory beneath it each satisfy the trusted-root allow-list
 * (`protectedDirectoryError`); a link anywhere in the store is refused rather than followed.
 */
export function issuanceStoreLayoutError(api: WindowsApi, workRoot: string, runner: string): string | undefined {
  const store = path.join(workRoot, "worker-leases");
  const visit = (directory: string, name: string): string | undefined => {
    const defect = protectedDirectoryError(api, directory, runner, name);
    if (defect) return defect;
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return name + " could not be listed"; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return "the issuance store holds a link";
      if (entry.isDirectory()) {
        const found = visit(path.join(directory, entry.name), "an issuance store directory");
        if (found) return found;
      }
    }
    return undefined;
  };
  return visit(store, "the issuance store");
}

export function detectWindowsProvisioning(probe: WindowsProvisioningProbe): ProvisioningReport {
  const present = new Set<string>();
  const [major, minor] = probe.release.split(".").map((part) => Number(part));
  const windows = probe.platform === "win32" && Number.isFinite(major) && (major! > 6 || (major === 6 && (minor ?? 0) >= 2));
  if (windows) {
    present.add("os.windows-host");
    let api: WindowsApi | undefined;
    try { api = probe.api(); } catch { api = undefined; }
    if (api) detectOnWindows(api, probe, present);
  }
  const checks: ProvisioningCheck[] = RUNNER_PROVISIONING_ITEMS.map((id) =>
    present.has(id) ? { id, present: true } : { id, present: false, remediation: RUNNER_ITEM_REMEDIATION[id] });
  return { checks };
}

function detectOnWindows(api: WindowsApi, probe: WindowsProvisioningProbe, present: Set<string>): void {
  const accounts = workerAccountsOf(probe.env);
  const facts = accounts.map((account) => accountFacts(api, account));
  let runner: string | undefined;
  try { runner = api.currentUserSid(); } catch { runner = undefined; }
  const sids = facts.map((f) => f.sid);
  const enough = accounts.length >= 2;

  // The work root must give the worker accounts (and the groups they belong to) no access.
  let workRootClosed = false;
  try {
    const aces = api.fileAces(probe.workRoot);
    const workerSids = sids.filter((sid): sid is string => !!sid);
    workRootClosed = !aces.some((ace) => ace.aceType !== undefined ||
      (ace.allow && (WORKER_GROUP_SIDS.some((g) => same(g, ace.sid)) || workerSids.some((w) => same(w, ace.sid)))));
  } catch { workRootClosed = false; }
  if (enough && workRootClosed && facts.every((f) => f.user && f.lowPrivilege && f.batchRight)) present.add("os.worker-accounts");

  // The run registry root and the issuance store the launcher admits (each reported once the shared vocabulary lists it).
  if (runner && runRegistryLayoutError(api, path.join(probe.workRoot, "runs"), runner) === undefined) present.add(RUN_REGISTRY_ITEM);
  if (runner && issuanceStoreLayoutError(api, probe.workRoot, runner) === undefined) present.add(ISSUANCE_STORE_ITEM);

  const distinct = new Set(sids.map((sid) => sid?.toUpperCase()));
  if (enough && runner && facts.every((f) => f.sid && f.user && !same(f.sid, runner!)) && distinct.size === facts.length) {
    present.add("os.worker-sids");
  }

  if (enough && facts.every((f) => credentialMatches(f.credentialUser, f.account))) present.add("os.worker-credential-refs");

  try {
    const held = api.heldPrivileges();
    const privileged = CREATION_PRIVILEGES.every((name) => held.includes(name));
    const aces = api.fileAces(probe.probeRuntime);
    const readers = [...WORKER_GROUP_SIDS, ...sids.filter((sid): sid is string => !!sid)];
    const workerDenied = aces.some((ace) => !ace.allow && readers.some((sid) => same(sid, ace.sid)));
    const readable = aces.some((ace) => ace.allow && readsAndExecutes(ace) && readers.some((sid) => same(sid, ace.sid)));
    if (privileged && readable && !workerDenied) present.add("os.process-creation-right");
  } catch { /* fail closed: the item stays missing */ }

  try {
    // The prohibited destination is one the supervisor OWNS: a non-loopback address of
    // this host where it binds the listener that records every accepted connection.
    const destination = egressProbeDestination(probe.env);
    const owned = !!destination && supervisorOwnsAddress(destination.host, probe.localAddresses());
    if (enough && destination && owned) {
      const policy = api.firewallPolicy(EGRESS_RULE_GROUP);
      if (sids.every((sid) => !!sid && egressRulesCover(policy, sid))) present.add("os.egress-rule-group");
    }
  } catch { /* fail closed */ }
}

/** Whether an address is one of this host's own non-loopback interface addresses. */
export function supervisorOwnsAddress(host: string, local: readonly string[]): boolean {
  const normal = (address: string) => address.toLowerCase().replace(/^::ffff:/, "").replace(/%.*$/, "");
  return local.some((address) => normal(address) === normal(host));
}

/** This host's non-loopback interface addresses. */
export function localInterfaceAddresses(): string[] {
  return Object.values(os.networkInterfaces()).flatMap((entries) => entries ?? []).filter((entry) => !entry.internal).map((entry) => entry.address);
}

/** The firewall profiles a block rule must cover (every profile the host can be on). */
export const FIREWALL_PROFILES: readonly string[] = Object.freeze(["domain", "private", "public"]);

/** The ACEs of a firewall local-user SDDL (`O:LSD:(A;;CC;;;S-1-...)...`): kind and SID per entry. */
export function localUserAces(sddl: string): { readonly allow: boolean; readonly sid: string }[] | undefined {
  const trimmed = sddl.trim();
  if (!trimmed || trimmed.toLowerCase() === "any") return undefined;
  const dacl = /D:[A-Z]*((?:\([^)]*\))*)\s*$/i.exec(trimmed);
  if (!dacl) return [];
  const aces: { allow: boolean; sid: string }[] = [];
  for (const match of dacl[1]!.matchAll(/\(([^)]*)\)/g)) {
    const fields = match[1]!.split(";");
    if (fields.length < 6) return [];
    aces.push({ allow: fields[0]!.toUpperCase() === "A", sid: fields[5]!.trim().toUpperCase() });
  }
  return aces;
}

const anyFilter = (values: readonly string[]) => values.length === 1 && values[0] === "any";
/** Principals a low-privilege worker token never holds (SYSTEM, Administrators, the service accounts), as SIDs and SDDL aliases. */
const NON_WORKER_PRINCIPALS: ReadonlySet<string> = new Set(["SY", "S-1-5-18", "BA", "S-1-5-32-544", "LS", "S-1-5-19", "NS", "S-1-5-20"]);
const LOOPBACK_REMOTE = /^(?:127\.0\.0\.1|127\.0\.0\.0\/8|127\.0\.0\.0\/255\.0\.0\.0|::1|::1\/128)$/i;

/** Why a block rule does not cover the worker principal everywhere (undefined when it does). */
function blockRuleGap(rule: FirewallRule, sid: string): string | undefined {
  if (!rule.enabled || rule.direction !== "outbound" || rule.action !== "block") return "not an enabled outbound block rule";
  if (rule.status === "error") return "the OS reports the rule in error";
  if (!anyFilter(rule.profiles) && !FIREWALL_PROFILES.every((profile) => rule.profiles.includes(profile))) return "it does not cover every profile";
  const aces = localUserAces(rule.localUser);
  if (!aces || aces.some((ace) => !ace.allow) || !aces.some((ace) => ace.sid === sid)) return "it is not scoped to exactly the worker principal";
  const scope: readonly [string, readonly string[]][] = [
    ["remote address", rule.remoteAddresses], ["local address", rule.localAddresses], ["program", rule.programs], ["service", rule.services],
    ["interface", rule.interfaces], ["interface type", rule.interfaceTypes], ["protocol", rule.protocols], ["local port", rule.localPorts],
    ["remote port", rule.remotePorts],
  ];
  for (const [name, values] of scope) if (!anyFilter(values)) return `its ${name} filter narrows it`;
  if (!rule.icmpTypes.every((value) => value === "any")) return "its ICMP filter narrows it";
  if (!rule.packages.every((value) => value === "" || value === "any")) return "it is limited to an application package";
  return undefined;
}

/**
 * The first reason the EFFECTIVE (active-store) firewall policy does not establish
 * default-deny egress for a worker principal, or undefined when it does:
 *   - the policy is the active store and the firewall is enabled on every profile;
 *   - an enabled outbound BLOCK rule covers every profile, is scoped to exactly the
 *     worker SID (allow entries only, no exclusion) and is narrowed by NO filter (any
 *     remote and local address, program, package, service, interface, interface type,
 *     protocol and port);
 *   - the only exception is the broker on loopback: no active rule anywhere overrides
 *     block rules for the worker (or for every user), and an allow rule of the group
 *     that names the worker reaches loopback only.
 */
export function egressPolicyError(policy: FirewallPolicy, sid: string): string | undefined {
  const worker = sid.toUpperCase();
  if (policy.store !== "active") return "the firewall policy was not read from the active store";
  for (const profile of FIREWALL_PROFILES) {
    if (policy.profiles.find((entry) => entry.name === profile)?.enabled !== true) return `the firewall is not enabled on the ${profile} profile`;
  }
  const blocks = policy.rules.filter((rule) => rule.direction === "outbound" && rule.action === "block");
  if (!blocks.some((rule) => blockRuleGap(rule, worker) === undefined)) {
    const named = blocks.find((rule) => localUserAces(rule.localUser)?.some((ace) => ace.sid === worker));
    return "no enabled outbound block rule covers the worker principal everywhere" + (named ? ` (${blockRuleGap(named, worker)})` : "");
  }
  // Fail closed: a rule applies to the worker unless every principal it names is one a
  // worker can never hold (an alias, a group or another user may include the worker).
  const appliesToWorker = (rule: FirewallRule) => {
    const aces = localUserAces(rule.localUser);
    return aces === undefined || aces.length === 0 || aces.some((ace) => ace.allow && !NON_WORKER_PRINCIPALS.has(ace.sid));
  };
  if (policy.overrides.some((rule) => rule.enabled && rule.action === "allow" && rule.overrideBlockRules && appliesToWorker(rule))) {
    return "an active rule overrides block rules for the worker principal";
  }
  for (const rule of policy.rules) {
    if (!rule.enabled || rule.action !== "allow" || rule.direction !== "outbound" || !appliesToWorker(rule)) continue;
    if (rule.overrideBlockRules || !rule.remoteAddresses.every((address) => LOOPBACK_REMOTE.test(address))) {
      return "an allow rule of the group reaches beyond the loopback broker";
    }
  }
  return undefined;
}

/** Whether a worker principal is covered by the effective default-deny egress policy. */
export function egressRulesCover(policy: FirewallPolicy, sid: string): boolean {
  return egressPolicyError(policy, sid) === undefined;
}

/** The default probe for this process (the real Windows API, loaded lazily). */
export function defaultProvisioningProbe(workRoot: string, api: () => WindowsApi,
  env: Readonly<Record<string, string | undefined>> = process.env): WindowsProvisioningProbe {
  return { platform: process.platform, release: os.release(), env, api, workRoot, probeRuntime: process.execPath, localAddresses: localInterfaceAddresses };
}

/** The missing runner items of a report, in canonical order. */
export function missingRunnerItems(report: ProvisioningReport): RunnerProvisioningItem[] {
  return report.checks.filter((check) => !check.present && (RUNNER_PROVISIONING_ITEMS as readonly string[]).includes(check.id))
    .map((check) => check.id as RunnerProvisioningItem);
}
