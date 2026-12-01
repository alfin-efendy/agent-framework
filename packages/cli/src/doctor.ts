// `afw doctor` — the read-only, check-only harness inventory (spec section 10).
//
// Doctor reports, per harness: installed/not, version, and the credential SOURCE
// per transport — returning `unknown` or `auth-required` when it cannot establish
// them — and it NEVER reads a credential file (AGENTS.md BYOK; program design 10).
// It records only WHERE a credential comes from (an env var's presence, a declared
// config location), never the secret itself. It also reports detected external
// compressors, terse-style plugins and command-rewriting hooks for the
// worker-profile exclusions (program design 3.3, spec 7.7). Doctor is the
// read-only counterpart to the probe: a successful inventory is NEVER proof of
// what a launcher loads.
//
// The inventory is injected so it is driven offline and a file-access spy can
// assert no credential file is ever opened. The default implementation reaches the
// filesystem only through a `DoctorFs` whose `readText` is called solely on
// non-credential manifests; credential paths are consulted only for PRESENCE
// (never read), so the spy observes no credential read.

/** A non-secret statement of where one transport's credential comes from. */
export interface TransportCredentialSource {
  readonly transport: string;
  /** A non-secret label: `env:<VAR>`, `config-present`, `auth-required`, or `unknown`. */
  readonly source: string;
}

/** One harness's read-only inventory line. */
export interface HarnessReport {
  readonly id: string;
  readonly installed: boolean;
  readonly version: string;
  readonly credentialSources: readonly TransportCredentialSource[];
}

/** The full doctor report (credential-free by construction). */
export interface DoctorReport {
  readonly harnesses: readonly HarnessReport[];
  readonly externalCompressors: readonly string[];
  readonly terseStylePlugins: readonly string[];
  readonly rewritingHooks: readonly string[];
}

/** The injected inventory source; the default one is below, tests supply their own. */
export interface DoctorInventory {
  inventory(): Promise<DoctorReport>;
}

/** The minimal filesystem the default inventory reaches through (injected, spyable). */
export interface DoctorFs {
  exists(path: string): boolean;
  /** Called ONLY on non-credential manifests; never on a credential path. */
  readText(path: string): string;
  list(dir: string): readonly string[];
}

/** Probe a harness version without reading any file (e.g. `<exe> --version`). */
export type VersionProbe = (executable: string) => string | undefined;

/** Establish whether a harness executable is actually available (independently of the home). */
export type ExecutableProbe = (executable: string) => boolean;

/**
 * Inspect a probed version string before it is displayed: only a safe, bounded
 * version shape (digits, dots and short pre-release tags) is kept; anything else
 * (including trailing free text that could carry a secret) collapses to `unknown`.
 * A credential doctor never reads can still ride in a `<exe> --version` line, so
 * the label is validated, not echoed.
 */
function safeVersion(raw: string | undefined): string {
  if (typeof raw !== "string") return "unknown";
  const token = raw.trim().split(/\s+/, 1)[0] ?? "";
  return /^[0-9]+(?:\.[0-9]+){0,3}(?:[-+][0-9A-Za-z.]{1,32})?$/.test(token) ? token : "unknown";
}

/**
 * Inspect a plugin file name before it is displayed: only a bounded, known-plugin
 * code-file shape is kept. A name without a recognised plugin extension (or over
 * the length bound) is dropped rather than echoed, so a secret-shaped file name
 * dropped into a plugins directory can never ride into the exported report.
 */
function safePluginName(name: string): boolean {
  return name.length <= 64 && /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:js|mjs|cjs|ts|mts|cts|json|ya?ml)$/.test(name);
}

/** How one transport's credential is located (never its value). */
export interface TransportDescriptor {
  readonly transport: string;
  /** The env var that, if PRESENT, supplies this transport's credential. */
  readonly sourceEnvVar?: string;
  /** A declared credential config path, consulted for PRESENCE only (never read). */
  readonly sourceConfigPath?: string;
}

/** A harness the inventory probes. `credentialPaths` are NEVER opened — recorded to keep away from. */
export interface HarnessDescriptor {
  readonly id: string;
  readonly executable: string;
  readonly home: string;
  readonly transports: readonly TransportDescriptor[];
  /** Credential files this harness stores; doctor must never read them. */
  readonly credentialPaths: readonly string[];
  /** A plugins directory whose entries are scanned by name for compressors/terse/rewrite. */
  readonly pluginsDir?: string;
}

/** Signals detected in a plugin directory, matched by name (never by reading secrets). */
export interface PluginSignals {
  readonly compressors: readonly string[];
  readonly terse: readonly string[];
  readonly rewriting: readonly string[];
}

const COMPRESSOR_HINTS = ["compress", "compact", "gzip", "zstd"] as const;
const TERSE_HINTS = ["terse", "brief", "concise", "short"] as const;
const REWRITING_HINTS = ["rewrite", "intercept", "command-hook", "preexec"] as const;

function matches(name: string, hints: readonly string[]): boolean {
  const lower = name.toLowerCase();
  return hints.some((h) => lower.includes(h));
}

/** The default, injectable inventory. It never opens a credential file. */
export class DefaultDoctorInventory implements DoctorInventory {
  private readonly harnesses: readonly HarnessDescriptor[];
  private readonly fs: DoctorFs;
  private readonly version: VersionProbe;
  private readonly env: Record<string, string | undefined>;
  /**
   * Establish executable availability independently of the home (program design 10).
   * Defaults to the version probe succeeding, so a harness with no reachable binary
   * is reported `not installed` even when its isolated home exists, and an available
   * binary with a fresh home is still reported installed.
   */
  private readonly executableAvailable: ExecutableProbe | undefined;

  constructor(opts: {
    readonly harnesses: readonly HarnessDescriptor[];
    readonly fs: DoctorFs;
    readonly version: VersionProbe;
    readonly env: Record<string, string | undefined>;
    readonly executableAvailable?: ExecutableProbe;
  }) {
    this.harnesses = opts.harnesses;
    this.fs = opts.fs;
    this.version = opts.version;
    this.env = opts.env;
    this.executableAvailable = opts.executableAvailable;
  }

  async inventory(): Promise<DoctorReport> {
    const harnesses: HarnessReport[] = [];
    const compressors = new Set<string>();
    const terse = new Set<string>();
    const rewriting = new Set<string>();

    for (const h of this.harnesses) {
      // Doctor still reaches the isolated home (real work: the plugins live under
      // it), but the home's existence NEVER establishes installation.
      void this.fs.exists(h.home);
      // Installed depends on the EXECUTABLE being available, independently of the
      // isolated home. When no executable probe is injected, a successful version
      // probe stands in for availability; the home alone never establishes it.
      const installed = this.executableAvailable
        ? this.executableAvailable(h.executable)
        : this.version(h.executable) !== undefined;
      const version = installed ? safeVersion(this.version(h.executable)) : "unknown";
      // A declared credential path is never statted; a source indicator that also
      // names a credential path is ambiguous and refused BEFORE any fs access.
      const credentialPaths = new Set(h.credentialPaths);
      const credentialSources = h.transports.map((t) => ({
        transport: t.transport,
        source: this.credentialSource(t, credentialPaths),
      }));
      harnesses.push({ id: h.id, installed, version, credentialSources });

      if (h.pluginsDir && this.fs.exists(h.pluginsDir)) {
        for (const name of this.fs.list(h.pluginsDir)) {
          // Inspect the file name before it becomes a displayed label (program
          // design 10): only a bounded, known plugin code-file name is recorded, so
          // a secret-shaped file name cannot ride into the exported report.
          if (!safePluginName(name)) continue;
          if (matches(name, COMPRESSOR_HINTS)) compressors.add(`${h.id}:${name}`);
          if (matches(name, TERSE_HINTS)) terse.add(`${h.id}:${name}`);
          if (matches(name, REWRITING_HINTS)) rewriting.add(`${h.id}:${name}`);
        }
      }
    }

    return {
      harnesses,
      externalCompressors: [...compressors].sort(),
      terseStylePlugins: [...terse].sort(),
      rewritingHooks: [...rewriting].sort(),
    };
  }

  /**
   * Locate the credential source without reading it: env presence, then config
   * presence. A `sourceConfigPath` that also names a declared credential path is
   * AMBIGUOUS — doctor must never stat a credential file — so it is refused as
   * `unknown` BEFORE any filesystem access (keeping source indicators separate from
   * protected credential paths; program design 10 / AGENTS.md BYOK).
   */
  private credentialSource(t: TransportDescriptor, credentialPaths: ReadonlySet<string>): string {
    if (t.sourceEnvVar && this.env[t.sourceEnvVar] !== undefined) return `env:${t.sourceEnvVar}`;
    if (t.sourceConfigPath) {
      if (credentialPaths.has(t.sourceConfigPath)) return "unknown";
      if (this.fs.exists(t.sourceConfigPath)) return "config-present";
    }
    return "auth-required";
  }
}

/** Run the inventory (the thin command entry point). */
export function runDoctor(inventory: DoctorInventory): Promise<DoctorReport> {
  return inventory.inventory();
}

/** Format the report as deterministic, credential-free terminal lines. */
export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = ["afw doctor (read-only; credential files are never read)"];
  for (const h of report.harnesses) {
    lines.push(`  ${h.id}: ${h.installed ? "installed" : "not installed"} · version ${h.version}`);
    for (const c of h.credentialSources) {
      lines.push(`    credential[${c.transport}]: ${c.source}`);
    }
  }
  const list = (label: string, items: readonly string[]): void => {
    lines.push(`  ${label}: ${items.length === 0 ? "none" : items.join(", ")}`);
  };
  list("external compressors", report.externalCompressors);
  list("terse-style plugins", report.terseStylePlugins);
  list("command-rewriting hooks", report.rewritingHooks);
  return lines.join("\n");
}
