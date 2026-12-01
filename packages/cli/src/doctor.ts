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

  constructor(opts: {
    readonly harnesses: readonly HarnessDescriptor[];
    readonly fs: DoctorFs;
    readonly version: VersionProbe;
    readonly env: Record<string, string | undefined>;
  }) {
    this.harnesses = opts.harnesses;
    this.fs = opts.fs;
    this.version = opts.version;
    this.env = opts.env;
  }

  async inventory(): Promise<DoctorReport> {
    const harnesses: HarnessReport[] = [];
    const compressors = new Set<string>();
    const terse = new Set<string>();
    const rewriting = new Set<string>();

    for (const h of this.harnesses) {
      const installed = this.fs.exists(h.home);
      const version = (installed ? this.version(h.executable) : undefined) ?? "unknown";
      const credentialSources = h.transports.map((t) => ({
        transport: t.transport,
        source: this.credentialSource(t),
      }));
      harnesses.push({ id: h.id, installed, version, credentialSources });

      if (h.pluginsDir && this.fs.exists(h.pluginsDir)) {
        for (const name of this.fs.list(h.pluginsDir)) {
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

  /** Locate the credential source without reading it: env presence, then config presence. */
  private credentialSource(t: TransportDescriptor): string {
    if (t.sourceEnvVar && this.env[t.sourceEnvVar] !== undefined) return `env:${t.sourceEnvVar}`;
    if (t.sourceConfigPath && this.fs.exists(t.sourceConfigPath)) return "config-present";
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
