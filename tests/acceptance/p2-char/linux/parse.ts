// Pure parsers of the Linux characterization probe (plan task P2-CHAR-LNX): kernel and
// distribution text formats read by the native port. No I/O, so the offline self-tests
// cover them on every platform.

import type { MountRow, SubidRange } from "./types.ts";

/** The kernel build options the record keeps (a selection, never the whole file). */
export const KERNEL_CONFIG_KEYS = [
  "CONFIG_SECURITY_LANDLOCK",
  "CONFIG_LSM",
  "CONFIG_AUDIT",
  "CONFIG_AUDITSYSCALL",
  "CONFIG_SECCOMP",
  "CONFIG_SECCOMP_FILTER",
  "CONFIG_IA32_EMULATION",
  "CONFIG_IA32_EMULATION_DEFAULT_DISABLED",
  "CONFIG_X86_X32_ABI",
  "CONFIG_USER_NS",
  "CONFIG_PID_NS",
  "CONFIG_NET_NS",
  "CONFIG_IPC_NS",
  "CONFIG_UTS_NS",
  "CONFIG_CGROUPS",
  "CONFIG_MEMCG",
  "CONFIG_CGROUP_PIDS",
  "CONFIG_SECURITY_SELINUX",
  "CONFIG_SECURITY_APPARMOR",
  "CONFIG_BPF_LSM",
] as const;

/** Parse kernel build configuration text into the selected keys (null = unset or absent). */
export function parseKernelConfig(text: string): Record<string, string | null> {
  const out: Record<string, string | null> = Object.fromEntries(KERNEL_CONFIG_KEYS.map((k) => [k, null]));
  for (const line of text.split("\n")) {
    const m = /^(CONFIG_[A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (!m || !(m[1]! in out)) continue;
    out[m[1]!] = m[2]!.replace(/^"(.*)"$/, "$1");
  }
  return out;
}

/** Decode the octal escapes the kernel uses for spaces and other bytes in mount paths. */
export function unescapeMountPath(s: string): string {
  return s.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

export interface MountInfoRow extends MountRow {
  options: string;
  superOptions: string;
  optional: string[];
}

/** Parse /proc/<pid>/mountinfo. */
export function parseMountInfo(text: string): MountInfoRow[] {
  const rows: MountInfoRow[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    const sep = line.indexOf(" - ");
    if (sep < 0) continue;
    const left = line.slice(0, sep).split(" ");
    const right = line.slice(sep + 3).split(" ");
    if (left.length < 6 || right.length < 3) continue;
    rows.push({
      mountPoint: unescapeMountPath(left[4]!),
      options: left[5]!,
      optional: left.slice(6),
      fsType: right[0]!,
      source: unescapeMountPath(right[1]!),
      superOptions: right[2]!,
    });
  }
  return rows;
}

/** True when a mount row is backed by a Windows share (drive mounts and driver shares). */
export function isWindowsBacked(row: MountInfoRow): boolean {
  if (row.fsType === "drvfs" || row.fsType === "virtiofs") return true;
  return row.fsType === "9p";
}

/** True when a 9p/drvfs row is a Windows drive automount (as opposed to another share). */
export function isDriveMount(row: MountInfoRow, automountRoot: string): boolean {
  if (!isWindowsBacked(row)) return false;
  const root = automountRoot.endsWith("/") ? automountRoot : `${automountRoot}/`;
  const drvfs = row.fsType === "drvfs" || /(^|[;,])aname=drvfs([;,]|$)/.test(row.superOptions);
  return drvfs && row.mountPoint.startsWith(root);
}

/** Whether `p` lies at or beneath `dir` (whole path components). */
export function beneath(dir: string, p: string): boolean {
  if (dir === "/") return p.startsWith("/");
  return p === dir || p.startsWith(`${dir}/`);
}

/** Subordinate id ranges of one account, matched by name or numeric id. */
export function parseSubid(text: string, user: string | null, uid: number): { ranges: SubidRange[]; matchedBy: string[] } {
  const ranges: SubidRange[] = [];
  const matchedBy = new Set<string>();
  for (const line of text.split("\n")) {
    const parts = line.trim().split(":");
    if (parts.length !== 3) continue;
    const [owner, start, count] = parts as [string, string, string];
    const byName = user !== null && owner === user;
    const byId = owner === String(uid);
    if (!byName && !byId) continue;
    const s = Number(start);
    const c = Number(count);
    if (!Number.isInteger(s) || !Number.isInteger(c) || c <= 0) continue;
    ranges.push({ start: s, count: c });
    matchedBy.add(byName ? "name" : "id");
  }
  return { ranges, matchedBy: [...matchedBy] };
}

/** One key of an INI-style section (the distribution's WSL configuration file). */
export function iniValue(text: string, section: string, key: string): string | null {
  let current = "";
  for (const raw of text.split("\n")) {
    const line = raw.replace(/[#;].*$/, "").trim();
    if (line.length === 0) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      current = sec[1]!.trim().toLowerCase();
      continue;
    }
    const kv = /^([^=]+)=(.*)$/.exec(line);
    if (kv && current === section.toLowerCase() && kv[1]!.trim().toLowerCase() === key.toLowerCase()) {
      return kv[2]!.trim();
    }
  }
  return null;
}

/** The fields of an os-release file. */
export function parseOsRelease(text: string): { id: string | null; versionId: string | null; prettyName: string | null } {
  const get = (k: string) => {
    const m = new RegExp(`^${k}=(.*)$`, "m").exec(text);
    return m ? m[1]!.trim().replace(/^"(.*)"$/, "$1") : null;
  };
  return { id: get("ID"), versionId: get("VERSION_ID"), prettyName: get("PRETTY_NAME") };
}

/** Split probe-child stdout into its JSON lines (in order) and the remaining text lines. */
export function splitChildOutput(stdout: string): { json: unknown[]; text: string[] } {
  const json: unknown[] = [];
  const text: string[] = [];
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (t.length === 0) continue;
    if (t.startsWith("{")) {
      try {
        json.push(JSON.parse(t));
        continue;
      } catch {
        /* not a JSON line */
      }
    }
    text.push(t);
  }
  return { json, text };
}

/** Parse the output of the program a Landlock probe child executes after restricting itself. */
export function parseLandlockExec(lines: string[]): { deniedExit: number | null; allowedBytes: number | null; raw: string } | null {
  if (lines.length === 0) return null;
  const pick = (k: string) => {
    const line = lines.find((l) => l.startsWith(`${k}=`));
    if (!line) return null;
    const n = Number(line.slice(k.length + 1).trim());
    return Number.isFinite(n) ? n : null;
  };
  return { deniedExit: pick("denied-exit"), allowedBytes: pick("allowed-bytes"), raw: lines.join("\n").slice(0, 400) };
}

/** Whether a path is this run's own scratch directory (the only tree the probe removes). */
export function isOwnScratch(candidate: string, base: string, created: ReadonlySet<string>): boolean {
  const name = candidate.slice(base.length + 1);
  return candidate.startsWith(`${base}/`) && /^scratch-[A-Za-z0-9]+$/.test(name) && created.has(candidate);
}
