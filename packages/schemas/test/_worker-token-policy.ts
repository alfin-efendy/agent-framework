import type { WindowsCreationTokenFacts } from "../src/phase1-gate.ts";

const privilegedGroups = [
  ["Administrators", "S-1-5-32-544"], ["Backup Operators", "S-1-5-32-551"],
  ["Account Operators", "S-1-5-32-548"], ["Server Operators", "S-1-5-32-549"],
  ["Print Operators", "S-1-5-32-550"], ["Network Configuration Operators", "S-1-5-32-556"],
  ["Cryptographic Operators", "S-1-5-32-569"], ["Domain Admins", "S-1-5-21-1-2-3-512"],
] as const;
const otherGroups = [
  ["disabled Administrators", "S-1-5-32-544", 0],
  ["disabled by default Administrators", "S-1-5-32-544", 2],
  ["installer service", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464", 7],
  ["other service", "S-1-5-80-1-2-3-4-5", 7],
  ["remote management", "S-1-5-32-580", 7],
  ["remote desktop", "S-1-5-32-555", 7],
  ["distributed COM", "S-1-5-32-562", 7],
  ["SSH", "S-1-5-32-585", 7],
  ["event log readers", "S-1-5-32-573", 7],
  ["machine-local group", "S-1-5-21-1-2-3-1394", 7],
] as const;

const privileges = [
  ["SeCreateTokenPrivilege", 2], ["SeAssignPrimaryTokenPrivilege", 3], ["SeTcbPrivilege", 7],
  ["SeSecurityPrivilege", 8], ["SeTakeOwnershipPrivilege", 9], ["SeLoadDriverPrivilege", 10],
  ["SeCreatePermanentPrivilege", 16], ["SeBackupPrivilege", 17], ["SeRestorePrivilege", 18], ["SeDebugPrivilege", 20],
  ["SeSystemEnvironmentPrivilege", 22], ["SeEnableDelegationPrivilege", 27], ["SeManageVolumePrivilege", 28],
  ["SeImpersonatePrivilege", 29], ["SeCreateGlobalPrivilege", 30], ["SeTrustedCredManAccessPrivilege", 31], ["SeRelabelPrivilege", 32],
  ["SeCreateSymbolicLinkPrivilege", 35], ["SeDelegateSessionUserImpersonatePrivilege", 36],
] as const;

export const workerTokenPolicyNegatives: readonly (readonly [string, string, Partial<WindowsCreationTokenFacts>])[] = [
  ...privilegedGroups.map(([name, sid]) => [name, sid, { groups: [{ sid, attributes: 7 }] }] as const),
  ...otherGroups.map(([name, sid, attributes]) => [name, sid, { groups: [{ sid, attributes }] }] as const),
  ...privileges.map(([name, luid], index) => [name, name, {
    privileges: [{ luid: luid.toString(16).padStart(16, "0"), attributes: index % 2 ? 0 : 3 }],
  }] as const),
  ["high integrity", "integrity S-1-16-12288", { integritySid: "S-1-16-12288" }],
  ["System integrity", "integrity S-1-16-16384", { integritySid: "S-1-16-16384" }],
  ["another account", "account differs", { accountSid: "S-1-5-21-1-2-3-1393" }],
  ["interactive group", "S-1-5-4", { groups: [{ sid: "S-1-5-4", attributes: 7 }] }],
  ["interactive logon type", "logon type 2", { logonType: 2 }],
  ["missing logon type", "logon type is missing", { logonType: undefined }],
  ["missing logon-session SID", "logon-session SIDs: none", { groups: [{ sid: "S-1-5-3", attributes: 7 }] }],
  ["multiple logon-session SIDs", "logon-session SIDs: S-1-5-5-1-2, S-1-5-5-1-3", {
    groups: [{ sid: "S-1-5-5-1-2", attributes: 0xc0000007 }, { sid: "S-1-5-5-1-3", attributes: 0xc0000007 }],
  }],
  ["a second deny-only logon-session SID", "logon-session SIDs: S-1-5-5-1-2, S-1-5-5-1-3", {
    groups: [{ sid: "S-1-5-5-1-2", attributes: 0xc0000007 }, { sid: "S-1-5-5-1-3", attributes: 0xc0000010 }],
  }],
  ["medium-plus integrity", "integrity S-1-16-8448", { integritySid: "S-1-16-8448" }],
];
