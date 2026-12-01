// Detection of the runner-level `os.*` provisioning items (plan section 2.2/2.3; spec
// 1.3, 7.2, 14, Decision 5). Detection inspects OS state independently of the code
// under test: local accounts, their security identifiers and logon rights, the
// credential store, the runner token's privileges, file ACLs and the firewall rule
// group. It never reads a credential value. Every check fails CLOSED: a check that
// cannot confirm its item reports it missing. Remediation text names what to provision
// and never carries a secret or a machine path.

import * as os from "node:os";
import { isIP } from "node:net";
import { RUNNER_PROVISIONING_ITEMS, type ProvisioningCheck, type ProvisioningReport } from "@afw/schemas";
import { BATCH_LOGON_RIGHT, CREATION_PRIVILEGES, FILE_ACCESS, type FileAce, type FirewallRule, type WindowsApi } from "./win-api.ts";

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
export const RUNNER_ITEM_REMEDIATION: Readonly<Record<RunnerProvisioningItem, string>> = Object.freeze({
  "os.windows-host": "run the confined backend on a Windows host (Windows 8 or later, for nested Job Objects)",
  "os.worker-accounts": "create at least two distinct, enabled, non-administrator local worker accounts, grant each the batch logon right, " +
    "list them in " + WORKER_ACCOUNTS_ENV + ", and give the work root no access entry for them or for Everyone, Authenticated Users, Users or BATCH",
  "os.worker-sids": "make every listed worker account resolve to its own local user security identifier, distinct from the runner account",
  "os.worker-credential-refs": "store each worker account's logon secret in the Windows Credential Manager as a generic credential named " +
    WORKER_CREDENTIAL_PREFIX + "<account>, with that account as its user name",
  "os.process-creation-right": "grant the runner account the 'Replace a process level token' and 'Adjust memory quotas for a process' rights, " +
    "and install the pinned Bun runtime where the local worker accounts can read and execute it",
  "os.egress-rule-group": "provision the Windows Firewall rule group " + EGRESS_RULE_GROUP + " with an enabled outbound block rule for any remote " +
    "address scoped to each worker's security identifier, and set " + EGRESS_PROBE_ENV + " to a live non-loopback host:port the runner can reach",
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
export function detectWindowsProvisioning(probe: WindowsProvisioningProbe): ProvisioningReport {
  const present = new Set<RunnerProvisioningItem>();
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

function detectOnWindows(api: WindowsApi, probe: WindowsProvisioningProbe, present: Set<RunnerProvisioningItem>): void {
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
    workRootClosed = !aces.some((ace) => ace.allow && (WORKER_GROUP_SIDS.some((g) => same(g, ace.sid)) || workerSids.some((w) => same(w, ace.sid))));
  } catch { workRootClosed = false; }
  if (enough && workRootClosed && facts.every((f) => f.user && f.lowPrivilege && f.batchRight)) present.add("os.worker-accounts");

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
    const destination = egressProbeDestination(probe.env);
    const rules = enough && destination ? api.firewallRules(EGRESS_RULE_GROUP) : [];
    if (enough && destination && sids.every((sid) => !!sid && egressRulesCover(rules, sid))) present.add("os.egress-rule-group");
  } catch { /* fail closed */ }
}

/** Whether a worker principal is covered by an enabled outbound block-any rule scoped to its SID. */
export function egressRulesCover(rules: readonly FirewallRule[], sid: string): boolean {
  return rules.some((rule) => rule.enabled && rule.direction === "outbound" && rule.action === "block" &&
    rule.localUser.toUpperCase().includes(";" + sid.toUpperCase() + ")") &&
    rule.remoteAddresses.length > 0 && rule.remoteAddresses.every((address) => address.toLowerCase() === "any"));
}

/** The default probe for this process (the real Windows API, loaded lazily). */
export function defaultProvisioningProbe(workRoot: string, api: () => WindowsApi,
  env: Readonly<Record<string, string | undefined>> = process.env): WindowsProvisioningProbe {
  return { platform: process.platform, release: os.release(), env, api, workRoot, probeRuntime: process.execPath };
}

/** The missing runner items of a report, in canonical order. */
export function missingRunnerItems(report: ProvisioningReport): RunnerProvisioningItem[] {
  return report.checks.filter((check) => !check.present && (RUNNER_PROVISIONING_ITEMS as readonly string[]).includes(check.id))
    .map((check) => check.id as RunnerProvisioningItem);
}
