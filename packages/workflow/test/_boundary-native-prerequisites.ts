// TEST ONLY: the boundary suites' NAMED native test prerequisites (TR-G01, decision D17 item 12).
//
// Each native fixture the suites depend on is one capability, probed once at collection under a name. On a host without it
// the dependent tests and groups are skipped, and every skip names the prerequisite in its title. Where the run REQUIRES the
// native coverage — `AFW_TEST_REQUIRE_NATIVE=1`, or `GITHUB_ACTIONS=true` on a Windows host (the hosted image and the
// orchestrator's stagings) — one always-run test per prerequisite FAILS naming it, so that coverage can never be lost
// silently. Tests that need no account, no audit right and no restricted token never depend on any of these.

import { test } from "bun:test";

/** One native prerequisite, probed once: its name, whether it holds here and, when not, why. */
export interface NativePrerequisite {
  readonly name: string;
  readonly ready: boolean;
  readonly reason?: string;
  /** A dependent test's or group's title: unchanged when the prerequisite holds, else naming it. */
  title(name: string): string;
}

/** Probe a native prerequisite once (only a Windows host can hold one). */
export function nativePrerequisite(name: string, probe: () => void, host: string = process.platform): NativePrerequisite {
  let reason: string | undefined = host === "win32" ? undefined : "not a Windows host";
  if (reason === undefined) { try { probe(); } catch (error) { reason = (error as Error).message || String(error); } }
  const ready = reason === undefined;
  return Object.freeze({ name, ready, ...(reason !== undefined ? { reason } : {}),
    title: (title: string) => ready ? title : title + " — skipped: fixture prerequisite absent: " + name });
}

/** A group that depends on several prerequisites: ready when all hold; its skip names every absent one. */
export function allOf(...prerequisites: readonly NativePrerequisite[]): NativePrerequisite {
  const absent = prerequisites.filter((prerequisite) => !prerequisite.ready);
  const name = absent.map((prerequisite) => prerequisite.name).join("; ");
  return Object.freeze({ name: prerequisites.map((prerequisite) => prerequisite.name).join("; "), ready: absent.length === 0,
    ...(absent.length ? { reason: absent.map((prerequisite) => prerequisite.reason).join("; ") } : {}),
    title: (title: string) => absent.length === 0 ? title : title + " — skipped: fixture prerequisite absent: " + name });
}

/** Whether this run requires every native prerequisite (on Windows: the variable, or a hosted job). */
export function nativeCoverageRequired(environment: Readonly<Record<string, string | undefined>> = process.env, host: string = process.platform): boolean {
  return host === "win32" && (environment.AFW_TEST_REQUIRE_NATIVE === "1" || environment.GITHUB_ACTIONS === "true");
}

/** The failure of a prerequisite a run requires and lacks (undefined: it holds, or the run does not require it). */
export function prerequisiteRequirementError(prerequisite: NativePrerequisite, required: boolean): string | undefined {
  if (prerequisite.ready || !required) return undefined;
  return "required native prerequisite absent: " + prerequisite.name + (prerequisite.reason ? " (" + prerequisite.reason + ")" : "");
}

/**
 * Register the ONE always-run test of a prerequisite: it passes where the prerequisite holds or the run does not require it
 * (its dependent tests then skip by name), and fails naming the prerequisite where the run requires it and it is absent.
 */
export function requiredNativePrerequisiteTest(prerequisite: NativePrerequisite, required: boolean = nativeCoverageRequired()): void {
  test("native prerequisite: " + prerequisite.name + (prerequisite.ready ? " — present" : required ? " — REQUIRED and absent" : " — absent here; its dependent tests skip by name"), () => {
    const failure = prerequisiteRequirementError(prerequisite, required);
    if (failure) throw new Error(failure);
  });
}
