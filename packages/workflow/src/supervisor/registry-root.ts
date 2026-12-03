// The run-registry root of a daemon scope, created only through the launcher-owned creator
// (contract round 21, `createTrustedRegistryRoot`): create-once, the parent verified without
// following links, and the trusted layout verified natively right after creation (Windows: a
// protected descriptor owned by the supervisor whose only allows are SYSTEM, Administrators
// and the supervisor's own account; POSIX: mode 0700 and a deny-all default ACL). No plain
// mkdir ever creates a registry root: an existing root is left exactly as it is, for the
// launcher's own native check at issuance, at both seals and at dispatch.
//
// A run directory is created NON-recursively inside an EXISTING root (`createRunDirectory`),
// and every directory below a run (`createRunScopedDirectory`) is created one component at a
// time without ever creating a registry root: a root that vanished after it was ensured
// fails with the named `RunRegistryRootMissing` refusal instead of coming back unprotected
// through a recursive creation (review RR18-03).

import { lstatSync, mkdirSync } from "node:fs";
import * as path from "node:path";
import { createTrustedRegistryRoot } from "../boundary/os-launcher.ts";
import { isRunId } from "@afw/schemas";
import { registryRoot, RUN_REGISTRY_DIRNAME } from "../contracts/run-registry.ts";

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

/** The named refusal of a creation whose run-registry root is missing (it is never recreated by a plain mkdir). */
export class RunRegistryRootMissing extends Error {
  readonly code = "run-registry-root-missing";
  constructor(detail: string) {
    super(`The run registry root is missing (${detail}); it is created only through the trusted creator, never by a run or run-scoped directory`);
    this.name = "RunRegistryRootMissing";
  }
}

const errnoOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

/**
 * Create the directory of run `runId` NON-recursively inside `root`, an existing run-registry
 * root (as `ensureTrustedRegistryRoot` returned it). A root that is absent — removed after it
 * was ensured — is the named `RunRegistryRootMissing` refusal, never a recreation. With
 * `exclusive`, an existing run directory is refused (the caller's collision); otherwise an
 * existing plain directory is returned.
 */
export function createRunDirectory(root: string, runId: string, options: { readonly exclusive: boolean }): string {
  if (!isRunId(runId)) throw new Error("invalid run id: expected one portable directory component");
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat) throw new RunRegistryRootMissing("absent when the run directory was to be created");
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("The run registry root is not a plain directory");
  const directory = path.join(root, runId);
  try {
    mkdirSync(directory);
  } catch (error) {
    if (errnoOf(error) === "ENOENT") throw new RunRegistryRootMissing("removed before the run directory was created");
    const existing = lstatSync(directory, { throwIfNoEntry: false });
    if (errnoOf(error) === "EEXIST" && !options.exclusive && existing?.isDirectory() && !existing.isSymbolicLink()) return directory;
    throw error;
  }
  return directory;
}

const isRegistryName = (directory: string): boolean => process.platform === "win32"
  ? path.basename(directory).toLowerCase() === RUN_REGISTRY_DIRNAME.toLowerCase()
  : path.basename(directory) === RUN_REGISTRY_DIRNAME;

/**
 * Create `directory` and its missing parents one component at a time (each NON-recursively),
 * refusing to create any registry root on the way: a run-scoped directory (a run's journal,
 * operation or receipt subdirectory) whose registry root vanished is the named
 * `RunRegistryRootMissing` refusal, never an unprotected root. A parent removed while the
 * components are created stops the creation (the next component's creation fails).
 */
export function createRunScopedDirectory(directory: string): void {
  const missing: string[] = [];
  let current = path.resolve(directory);
  while (!lstatSync(current, { throwIfNoEntry: false })) {
    missing.unshift(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (missing.some(isRegistryName)) throw new RunRegistryRootMissing("absent below a run-scoped directory");
  for (const component of missing) {
    try {
      mkdirSync(component);
    } catch (error) {
      if (errnoOf(error) === "EEXIST") continue;
      if (errnoOf(error) === "ENOENT") throw new RunRegistryRootMissing("a parent was removed while the run-scoped directory was created");
      throw error;
    }
  }
}
