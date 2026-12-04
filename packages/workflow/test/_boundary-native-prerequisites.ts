// TEST ONLY: the boundary suites' NAMED native test prerequisites (TR-G01, decision D17 item 12 as corrected).
//
// Each native fixture the suites depend on is one capability, probed once at collection under a name, and each states the
// condition under which a host MUST hold it (`requiredWhere`; by default every Windows host). On a host without it the
// dependent tests and groups are skipped, and every skip names the prerequisite in its title. Where the run REQUIRES the
// native coverage — `AFW_TEST_REQUIRE_NATIVE=1`, or `GITHUB_ACTIONS=true` on a Windows host (the hosted image and the
// orchestrator's stagings) — one always-run test per prerequisite FAILS naming it, so that coverage can never be lost
// silently. The one exception is a prerequisite whose condition is narrower than every Windows host (one an elevated account
// cannot hold, for example): where its probe WITNESSED from the operating system that this host is outside the condition, the
// always-run test passes stating that witnessed reason in its name, and the dependents still skip by name. Without such a
// witness — or for a prerequisite every Windows host must hold — an absent prerequisite fails by name as before. Tests that
// need no account, no audit right and no restricted token never depend on any of these.

import { test } from "bun:test";

/** The condition of a prerequisite that every Windows host must hold. */
export const EVERY_WINDOWS_HOST = "on every Windows host";

/** One native prerequisite, probed once: its name, where a host must hold it, whether it holds here and, when not, why. */
export interface NativePrerequisite {
  readonly name: string;
  readonly ready: boolean;
  readonly reason?: string;
  /** The condition under which a host MUST hold it. */
  readonly requiredWhere: string;
  /** Set only when it is absent and its probe witnessed, from the operating system, that this host is outside `requiredWhere`. */
  readonly witnessedExemption?: string;
  /** A dependent test's or group's title: unchanged when the prerequisite holds, else naming it. */
  title(name: string): string;
}

/**
 * A probe's absence that carries what the operating system showed about it: the facts it read and whether they place this
 * host outside the prerequisite's condition. Only a probe that READ those facts throws it; any other error is a plain absence.
 */
export class WitnessedAbsence extends Error {
  constructor(message: string, readonly outsideCondition: boolean, readonly witnessed: string) { super(message); }
}

/**
 * Probe a native prerequisite once (only a Windows host can hold one). A prerequisite every Windows host must hold is never
 * exempted; one with a narrower condition is exempted only by a `WitnessedAbsence` its probe threw with `outsideCondition`.
 */
export function nativePrerequisite(name: string, probe: () => void, host: string = process.platform,
  requiredWhere: string = EVERY_WINDOWS_HOST): NativePrerequisite {
  let reason: string | undefined = host === "win32" ? undefined : "not a Windows host";
  let witnessedExemption: string | undefined;
  if (reason === undefined) {
    try { probe(); } catch (error) {
      reason = (error as Error).message || String(error);
      if (error instanceof WitnessedAbsence) {
        reason += "; witnessed: " + error.witnessed;
        if (error.outsideCondition && requiredWhere !== EVERY_WINDOWS_HOST) witnessedExemption = error.witnessed;
      }
    }
  }
  const ready = reason === undefined;
  return Object.freeze({ name, ready, ...(reason !== undefined ? { reason } : {}), requiredWhere,
    ...(witnessedExemption !== undefined ? { witnessedExemption } : {}),
    title: (title: string) => ready ? title : title + " — skipped: fixture prerequisite absent: " + name });
}

/** A group that depends on several prerequisites: ready when all hold; its skip names every absent one. */
export function allOf(...prerequisites: readonly NativePrerequisite[]): NativePrerequisite {
  const absent = prerequisites.filter((prerequisite) => !prerequisite.ready);
  const name = absent.map((prerequisite) => prerequisite.name).join("; ");
  return Object.freeze({ name: prerequisites.map((prerequisite) => prerequisite.name).join("; "), ready: absent.length === 0,
    ...(absent.length ? { reason: absent.map((prerequisite) => prerequisite.reason).join("; ") } : {}),
    requiredWhere: [...new Set(prerequisites.map((prerequisite) => prerequisite.requiredWhere))].join("; "),
    title: (title: string) => absent.length === 0 ? title : title + " — skipped: fixture prerequisite absent: " + name });
}

/** Whether this run requires every native prerequisite (on Windows: the variable, or a hosted job). */
export function nativeCoverageRequired(environment: Readonly<Record<string, string | undefined>> = process.env, host: string = process.platform): boolean {
  return host === "win32" && (environment.AFW_TEST_REQUIRE_NATIVE === "1" || environment.GITHUB_ACTIONS === "true");
}

/**
 * The failure of a prerequisite a run requires and lacks (undefined: it holds, the run does not require it, or its probe
 * witnessed that this host is outside the prerequisite's condition).
 */
export function prerequisiteRequirementError(prerequisite: NativePrerequisite, required: boolean): string | undefined {
  if (prerequisite.ready || !required || prerequisite.witnessedExemption !== undefined) return undefined;
  return "required native prerequisite absent: " + prerequisite.name + (prerequisite.reason ? " (" + prerequisite.reason + ")" : "") +
    (prerequisite.requiredWhere !== EVERY_WINDOWS_HOST ? " — required " + prerequisite.requiredWhere : "");
}

/** The always-run test's name: present, absent for a witnessed reason (stated), required and absent, or absent here. */
export function prerequisiteTestTitle(prerequisite: NativePrerequisite, required: boolean): string {
  return "native prerequisite: " + prerequisite.name + (prerequisite.ready ? " — present"
    : prerequisite.witnessedExemption !== undefined ? " — absent and not required on this host (required only " + prerequisite.requiredWhere +
      "), witnessed: " + prerequisite.witnessedExemption + "; its dependent tests skip by name"
    : required ? " — REQUIRED and absent" : " — absent here; its dependent tests skip by name");
}

/** The always-run test's body: it throws the requirement failure, if any. */
export function prerequisiteTestBody(prerequisite: NativePrerequisite, required: boolean): () => void {
  return () => {
    const failure = prerequisiteRequirementError(prerequisite, required);
    if (failure) throw new Error(failure);
  };
}

/**
 * Register the ONE always-run test of a prerequisite: it passes where the prerequisite holds, where the run does not require
 * it, or where its probe witnessed that this host is outside its condition (its dependent tests then skip by name), and fails
 * naming the prerequisite where the run requires it and it is absent without such a witness.
 */
export function requiredNativePrerequisiteTest(prerequisite: NativePrerequisite, required: boolean = nativeCoverageRequired()): void {
  test(prerequisiteTestTitle(prerequisite, required), prerequisiteTestBody(prerequisite, required));
}
