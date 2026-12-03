import type { WindowsCreationTokenFacts } from "../src/phase1-gate.ts";

const privilegedGroups = [
  ["Administrators", "S-1-5-32-544"], ["Backup Operators", "S-1-5-32-551"],
  ["Account Operators", "S-1-5-32-548"], ["Server Operators", "S-1-5-32-549"],
  ["Print Operators", "S-1-5-32-550"], ["Network Configuration Operators", "S-1-5-32-556"],
  ["Cryptographic Operators", "S-1-5-32-569"], ["Domain Admins", "S-1-5-21-1-2-3-512"],
] as const;

const privileges = [
  ["SeCreateTokenPrivilege", 2], ["SeAssignPrimaryTokenPrivilege", 3], ["SeTcbPrivilege", 7],
  ["SeSecurityPrivilege", 8], ["SeTakeOwnershipPrivilege", 9], ["SeLoadDriverPrivilege", 10],
  ["SeBackupPrivilege", 17], ["SeRestorePrivilege", 18], ["SeDebugPrivilege", 20],
  ["SeSystemEnvironmentPrivilege", 22], ["SeEnableDelegationPrivilege", 27], ["SeManageVolumePrivilege", 28],
  ["SeImpersonatePrivilege", 29], ["SeTrustedCredManAccessPrivilege", 31], ["SeRelabelPrivilege", 32],
  ["SeCreateSymbolicLinkPrivilege", 35], ["SeDelegateSessionUserImpersonatePrivilege", 36],
] as const;

export const workerTokenPolicyNegatives: readonly (readonly [string, string, Partial<WindowsCreationTokenFacts>])[] = [
  ...privilegedGroups.map(([name, sid]) => [name, name, { groups: [{ sid, attributes: 7 }] }] as const),
  ...privileges.map(([name, luid], index) => [name, name, {
    privileges: [{ luid: luid.toString(16).padStart(16, "0"), attributes: index % 2 ? 0 : 3 }],
  }] as const),
  ["high integrity", "integrity S-1-16-12288", { integritySid: "S-1-16-12288" }],
  ["System integrity", "integrity S-1-16-16384", { integritySid: "S-1-16-16384" }],
  ["another account", "account differs", { accountSid: "S-1-5-21-1-2-3-1393" }],
  ["interactive group", "Interactive", { groups: [{ sid: "S-1-5-4", attributes: 7 }] }],
  ["interactive logon type", "logon type 2", { logonType: 2 }],
  ["medium-plus integrity", "integrity S-1-16-8448", { integritySid: "S-1-16-8448" }],
];
