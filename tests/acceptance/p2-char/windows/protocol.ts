// The protocol between the Windows characterization probe (the parent, running as the
// runner's own token) and its probe child (running under the mechanism being measured).
//
// The parent writes one `ChildPlan` as JSON into a file the child may read and passes
// its path as the only argument. The child performs every operation in the plan, each
// guarded on its own, and writes its results to its standard output (an inherited file
// handle the parent created, so the child needs no grant on it) as two JSON lines: the
// `main` part first, then the `network` part. Socket use comes last because a runtime
// whose socket layer cannot initialise under a mechanism may end the process; the main
// part is then already recorded. Every result carries the operating system's own error
// code (or the runtime's socket error name), never an interpretation.
//
// This module is pure data (no FFI, no file system) so the offline self-tests can build
// reports with doubles on every platform.

/** One file-system target the child opens. */
export interface FileTarget {
  /** A stable label (for example `user-only`), never a path. */
  readonly label: string;
  /** The absolute path the child opens. */
  readonly path: string;
  /** `read` reads data; `write` opens an existing file for writing; `create` creates a new file; `list` opens a directory for listing. */
  readonly op: "read" | "write" | "create" | "list";
  /** For `read`: the text the parent wrote first, so a granted read proves it returned the real bytes. */
  readonly expect?: string;
}

/** The whole plan one probe child executes. */
export interface ChildPlan {
  readonly nonce: string;
  readonly files: readonly FileTarget[];
  /** Libraries the child loads explicitly (system loader needs). */
  readonly libraries: readonly string[];
  /** Registry keys the child opens for reading (`HKCU\...` or `HKLM\...`). */
  readonly registry: readonly string[];
  /** A named object the child creates in its local namespace. */
  readonly namedObject: string;
  /** The named pipe to write the nonce to, if the parent opened one. */
  readonly pipe?: string;
  /** The loopback listener to connect to, if the parent opened one. */
  readonly loopback?: { readonly host: string; readonly port: number };
  /** The documentation-range address, tried only when loopback was refused, to tell a policy refusal from a timeout. */
  readonly containmentProbe?: { readonly host: string; readonly port: number };
  /** The system shell used for the breakaway and grandchild tests. */
  readonly shell: string;
  /** Wait for end of input on standard input after reporting (the kill-on-close test). */
  readonly hold: boolean;
}

/** The outcome of one operation: `ok`, or the OS error code. */
export interface OpResult {
  readonly ok: boolean;
  /** The Win32 error code (0 when `ok`), or the runtime's socket errno magnitude. */
  readonly code: number;
  /** A short machine-readable detail (for example `content-matched` or a socket error name); never a path. */
  readonly detail?: string;
}

export interface FileResult extends OpResult {
  readonly label: string;
  readonly op: FileTarget["op"];
}

export interface TokenSelfFacts {
  readonly isAppContainer: boolean | null;
  readonly isLessPrivilegedAppContainer: boolean | null;
  readonly restrictedSidCount: number | null;
  readonly capabilityCount: number | null;
  readonly integrityRid: number | null;
  readonly privileges: readonly string[] | null;
}

export const CHILD_PROTOCOL = "afw-char-windows-child/1" as const;

/** The first JSON line: everything except sockets. */
export interface ChildReport {
  readonly protocol: typeof CHILD_PROTOCOL;
  readonly part: "main";
  readonly nonce: string;
  readonly pid: number;
  readonly token: TokenSelfFacts;
  readonly inJob: OpResult;
  readonly desktop: OpResult & { readonly name?: string };
  readonly files: readonly FileResult[];
  readonly libraries: readonly (OpResult & { readonly name: string })[];
  readonly registry: readonly (OpResult & { readonly key: string })[];
  readonly namedObject: OpResult;
  readonly tempWrite: OpResult;
  /** The temporary directory the OS reports to the child (redacted before it is recorded). */
  readonly tempPath: string;
  readonly pipe: OpResult | null;
  readonly breakaway: OpResult;
  readonly grandchild: OpResult;
}

/** The second JSON line: the socket attempts. */
export interface ChildNetworkReport {
  readonly protocol: typeof CHILD_PROTOCOL;
  readonly part: "network";
  readonly nonce: string;
  readonly loopback: OpResult | null;
  readonly containment: OpResult | null;
}

function parseLines(text: string, nonce: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("{") || !line.includes(CHILD_PROTOCOL)) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === "object" && parsed !== null && (parsed as { protocol?: unknown }).protocol === CHILD_PROTOCOL && (parsed as { nonce?: unknown }).nonce === nonce) {
        out.push(parsed as Record<string, unknown>);
      }
    } catch {
      // a torn line is not a result
    }
  }
  return out;
}

/** Parse the child's output strictly enough that a malformed or foreign line is never read as a result. */
export function parseChildOutput(text: string, nonce: string): { report: ChildReport | null; network: ChildNetworkReport | null } {
  const lines = parseLines(text, nonce);
  const main = lines.find((line) => line.part === "main");
  const network = lines.find((line) => line.part === "network");
  const validMain = main !== undefined && Array.isArray(main.files) && Array.isArray(main.libraries) && Array.isArray(main.registry) &&
    typeof main.pid === "number" && typeof main.token === "object" && main.token !== null && typeof main.breakaway === "object";
  return {
    report: validMain ? (main as unknown as ChildReport) : null,
    network: network !== undefined && "loopback" in network ? (network as unknown as ChildNetworkReport) : null,
  };
}
