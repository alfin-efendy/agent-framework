// The run-registry root of a daemon scope, created only through the launcher-owned creator
// (contract round 21, `createTrustedRegistryRoot`): create-once, the parent verified without
// following links, and the trusted layout verified natively right after creation (Windows: a
// protected descriptor owned by the supervisor whose only allows are SYSTEM, Administrators
// and the supervisor's own account; POSIX: mode 0700 and a deny-all default ACL). No plain
// mkdir ever creates a registry root: an existing root is left exactly as it is, for the
// launcher's own native check at issuance, at both seals and at dispatch.

import { lstatSync, mkdirSync } from "node:fs";
import { createTrustedRegistryRoot } from "../boundary/os-launcher.ts";
import { registryRoot } from "../contracts/run-registry.ts";

/** The creator's refusal of a directory that already exists (a concurrent creation). */
const ALREADY_EXISTS = "The registry root already exists";

/**
 * Return `workRoot`'s run-registry root, creating it through the launcher-owned creator when
 * it is absent. The scope directory itself (the root's parent) may be created plainly; it is
 * not a registry. A root created concurrently by another process is left to the launcher's
 * check; every other creator failure — a parent inside the repository, a redirected parent, a
 * layout the native verification refuses — propagates.
 */
export function ensureTrustedRegistryRoot(workRoot: string): string {
  mkdirSync(workRoot, { recursive: true });
  const root = registryRoot(workRoot);
  if (lstatSync(root, { throwIfNoEntry: false })) return root;
  try {
    createTrustedRegistryRoot(root);
  } catch (error) {
    if (!(error instanceof Error && error.message === ALREADY_EXISTS && lstatSync(root, { throwIfNoEntry: false }))) throw error;
  }
  return root;
}
