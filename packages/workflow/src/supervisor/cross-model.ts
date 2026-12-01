import { CROSS_MODEL_STAMP_FIELDS } from "../contracts/model-family.ts";

const STAMP_KEYS: readonly string[] = Object.values(CROSS_MODEL_STAMP_FIELDS);

/** Identity evidence comes from the trusted route, independently of the reply payload. */
export function resolveFamilyPair(
  profile: unknown, peer: unknown, resolve: (profile: string) => string | undefined,
): string {
  const family = typeof profile === "string" && profile ? resolve(profile)?.trim() : undefined;
  const peerFamily = typeof peer === "string" && peer ? resolve(peer)?.trim() : undefined;
  if (!family || !peerFamily) throw new Error("cross-model:missing-model-family");
  if (family === peerFamily) throw new Error("cross-model:same-model-family");
  return family;
}

/**
 * Remove every reserved cross-model stamp field from a reply object. Only the
 * supervisor authors these fields, so a worker-supplied one is dropped from EVERY reply
 * the supervisor delivers, stamped or not, cached or live.
 */
export function scrubFamilyStamps(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  if (!STAMP_KEYS.some((key) => Object.hasOwn(value, key))) return value;
  const copy: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const key of STAMP_KEYS) delete copy[key];
  return copy;
}

export function stampFamily(value: unknown, resolved: string, observed: string | undefined): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return { ...(scrubFamilyStamps(value) as Record<string, unknown>), __resolvedFamily: resolved, __observedFamily: observed?.trim() ?? "" };
}
