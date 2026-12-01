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

export function stampFamily(value: unknown, resolved: string, observed: string | undefined): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return { ...value, __resolvedFamily: resolved, __observedFamily: observed?.trim() ?? "" };
}
