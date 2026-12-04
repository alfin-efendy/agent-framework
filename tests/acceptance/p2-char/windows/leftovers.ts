// The leftover lister: every application-container profile whose name carries the probe
// prefix, found in either place the operating system keeps a profile (the per-user
// container mapping in the registry and the per-user package folder). Read only. The
// sources are injected so the offline self-tests can drive it with doubles.

export const PROBE_PROFILE_PREFIX = "afw-char-";

/** The per-user registry key that maps each container SID to its profile (read only). */
export const MAPPINGS_KEY = "Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppContainer\\Mappings";

export interface ProfileSources {
  /** Container SIDs under the mappings key; `undefined` when the key cannot be read. */
  mappingSids(): readonly string[] | undefined;
  /** The `Moniker` (profile name) of one mapping; `undefined` when absent. */
  moniker(sid: string): string | undefined;
  /** Folder names under the per-user package folder; `undefined` when it cannot be read. */
  packageFolders(): readonly string[] | undefined;
}

export interface ProfileListing {
  /** Probe-prefixed profile names, sorted and unique. */
  readonly profiles: readonly string[];
  /** Each name with where it was found. */
  readonly found: readonly { readonly name: string; readonly registry: boolean; readonly folder: boolean }[];
  /** Both sources were readable; an incomplete listing never reads as "nothing left". */
  readonly complete: boolean;
}

export function listProbeProfiles(sources: ProfileSources): ProfileListing {
  const fromRegistry = new Set<string>();
  const fromFolders = new Set<string>();
  const sids = sources.mappingSids();
  for (const sid of sids ?? []) {
    const name = sources.moniker(sid);
    if (name !== undefined && name.toLowerCase().startsWith(PROBE_PROFILE_PREFIX)) fromRegistry.add(name.toLowerCase());
  }
  const folders = sources.packageFolders();
  for (const folder of folders ?? []) if (folder.toLowerCase().startsWith(PROBE_PROFILE_PREFIX)) fromFolders.add(folder.toLowerCase());
  const profiles = [...new Set([...fromRegistry, ...fromFolders])].sort();
  return {
    profiles,
    found: profiles.map((name) => ({ name, registry: fromRegistry.has(name), folder: fromFolders.has(name) })),
    complete: sids !== undefined && folders !== undefined,
  };
}

/** Profiles present after the run that were not present before it (only the run's own may be removed). */
export function newSince(before: ProfileListing, after: ProfileListing): string[] {
  const earlier = new Set(before.profiles);
  return after.profiles.filter((name) => !earlier.has(name));
}
