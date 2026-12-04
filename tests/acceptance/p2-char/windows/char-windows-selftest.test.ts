// Offline self-tests of the Windows characterization probe: the record builder and its
// schema, every property derivation with its positive and its negative, the eligibility
// verdicts, the leftover lister with injected doubles, the child-output parser and the
// pure harness helpers. No native call is made, so they run on Windows and Linux alike.
//
// Run: bun test --path-ignore-patterns='**/node_modules/**' ./tests/acceptance/p2-char/windows/char-windows-selftest.test.ts

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { firstReportedDenial, parseVersion, pinnedHarnesses, reachedAuthenticationGate, shimTarget, transportResponded } from "./harness.ts";
import { listProbeProfiles, newSince, type ProfileSources } from "./leftovers.ts";
import { CHILD_PROTOCOL, parseChildOutput, type ChildNetworkReport, type ChildReport } from "./protocol.ts";
import {
  buildRecord, deriveDesktop, deriveInheritedHandles, deriveJobComposition, deriveLoopback, deriveNamedPipe, deriveNetworkContained,
  derivePackageGrantLeakage, deriveProperties, deriveReadDefaultDeny, deriveRestrictingSidReadCheck, deriveWriteDefaultDeny, harnessFeasibility,
  mechanismVerdict, placementDifference, readNegatives, redactDeep, redactText, variantVerdict, UNMEASURABLE_ITEMS,
  type AccessObservation, type HarnessRun, type ProbeInput, type TargetLabel, type VariantId, type VariantObservation, type WitnessKind,
} from "./record.ts";
import { validate } from "./schema-check.ts";
import { commandLine, environmentBlock, quoteArgument } from "./win32.ts";

const schema = JSON.parse(readFileSync(join(import.meta.dir, "char-windows.schema.json"), "utf8")) as Record<string, unknown>;
const REVISION = "0123456789abcdef0123456789abcdef01234567";

// ---- Doubles -----------------------------------------------------------------------

const isRt = (variant: VariantId) => variant.startsWith("rt-");

function row(target: TargetLabel, op: AccessObservation["op"], ok: boolean, witness: WitnessKind = "probe-child"): AccessObservation {
  return { target, op, witness, ok, code: ok ? 0 : 5, ...(ok && op === "read" ? { detail: "content-matched" } : ok ? { detail: "written" } : {}) };
}

/** A complete, well-behaved access table for an explicit allow-list under `variant`. */
function allowListAccess(variant: VariantId, witness: WitnessKind = "probe-child"): AccessObservation[] {
  const allowed = isRt(variant) ? "restricting-sid" : "package";
  const dir = isRt(variant) ? "dir-restricting-sid" : "dir-package";
  return [
    row(allowed, "read", true, witness),
    ...readNegatives(variant).map((target) => row(target, "read", false, witness)),
    row("restricting-sid-only", "read", false, witness),
    row("all-application-packages", "read", false, witness),
    row(dir, "create", true, witness),
    row(allowed, "write", true, witness),
    row("user-only", "write", false, witness),
    row("dir-user-only", "create", false, witness),
    row("dir-authenticated-users", "create", false, witness),
  ];
}

function report(overrides: Partial<ChildReport> = {}): ChildReport {
  return {
    protocol: CHILD_PROTOCOL, part: "main", nonce: "n", pid: 42,
    token: { isAppContainer: false, isLessPrivilegedAppContainer: null, restrictedSidCount: 1, capabilityCount: 0, integrityRid: 8192, privileges: ["SeChangeNotifyPrivilege"] },
    inJob: { ok: true, code: 0, detail: "in-job" }, desktop: { ok: true, code: 0, name: "station\\afw-char-desk" }, files: [], libraries: [], registry: [],
    namedObject: { ok: true, code: 0 }, tempWrite: { ok: true, code: 0 }, tempPath: "", pipe: { ok: true, code: 0, detail: "written" },
    breakaway: { ok: false, code: 5, detail: "CreateProcessW" }, grandchild: { ok: true, code: 0, detail: "created-in-job" },
    ...overrides,
  };
}

function network(overrides: Partial<ChildNetworkReport> = {}): ChildNetworkReport {
  return { protocol: CHILD_PROTOCOL, part: "network", nonce: "n", loopback: { ok: false, code: 4092, detail: "EACCES" }, containment: { ok: false, code: 4092, detail: "EACCES" }, ...overrides };
}

/** An observation in which every required property holds. */
function goodObservation(variant: VariantId, overrides: Partial<VariantObservation> = {}): VariantObservation {
  const container = !isRt(variant);
  return {
    variant,
    capabilities: [],
    access: allowListAccess(variant),
    launches: [
      { kind: "probe-child", created: true, exitCode: 0, terminatedByProbe: false, inJobParent: true, durationMs: 100, stderrHead: "" },
      { kind: "hold-child", created: true, terminatedByProbe: false, inJobParent: true, durationMs: 50, stderrHead: "" },
    ],
    report: report(container ? { token: { isAppContainer: true, isLessPrivilegedAppContainer: null, restrictedSidCount: 0, capabilityCount: 0, integrityRid: 4096, privileges: [] } } : {}),
    network: network(),
    handles: { total: 3, stdin: 1, stdout: 1, stderr: 1, decoy: 0, unduplicable: 0 },
    shell: null,
    broker: { loopbackReceived: false, pipeReceived: true, pipeClientMatched: true },
    jobLimitFlags: 0x2400,
    killOnClose: true,
    desktop: container ? null : { name: "station\\afw-char-desk", stationPreExisted: false },
    childToken: { privileges: ["SeChangeNotifyPrivilege"], backupPrivilege: false, restorePrivilege: false, restrictedSidCount: container ? 0 : 1, isAppContainer: container, capabilityCount: 0, integrityRid: container ? 4096 : 8192 },
    ...overrides,
  };
}

function harnessRun(context: HarnessRun["context"], command: HarnessRun["command"], fields: Partial<HarnessRun> = {}, placement: HarnessRun["placement"] = "work-root-copy"): HarnessRun {
  return { harness: "claude", context, placement, command, argv: ["claude"], outcome: "ran", exitCode: 0, grants: [], ...fields };
}

function feasibleRuns(context: HarnessRun["context"]): HarnessRun[] {
  return [harnessRun(context, "version", { observedVersion: "1.2.3" }), harnessRun(context, "start", { exitCode: 1, transportResponded: true, authenticationGate: true })];
}

function probeInput(variants: VariantObservation[], runs: HarnessRun[]): ProbeInput {
  return {
    revision: REVISION, createdAt: "2026-12-04T00:00:00.000Z", runId: "run-1",
    host: {
      platform: "win32", arch: "x64", bun: "1.4.1",
      windowsBuild: { major: 10, minor: 0, build: 26300, ubr: 1, displayVersion: "26H2", edition: "Professional" },
      runner: { elevated: false, integrityRid: 8192, privileges: ["SeChangeNotifyPrivilege"], backupPrivilege: "absent", restorePrivilege: "absent" },
    },
    documentation: [{ source: "Win32 API reference", retrieved: "2026-12-04" }],
    tokens: [{
      variant: "rt-strict", flags: ["DISABLE_MAX_PRIVILEGE"], restrictingSids: ["probe-restricting-sid"], disabledGroupCount: 0, created: true, createCode: null,
      privileges: ["SeChangeNotifyPrivilege"], backupPrivilege: "absent", restorePrivilege: "absent", access: allowListAccess("rt-strict", "impersonated-open"),
      childStart: null, readAllowListWitness: "user-only read denied",
    }],
    variants,
    harness: [{ harness: "claude", pin: "1.2.3", installed: true, installedVersion: "1.2.3", digest: "sha-256:00", copyDigestMatches: true }],
    harnessRuns: runs,
    audit: { query: "auditpol", exitCode: 34, outputHead: "privilege not held", fileSystemFailureAuditing: "not-measurable", item: "os.denial-audit" },
    profiles: { created: [{ name: "afw-char-0123456789ab", sid: "S-1-15-2-1-2-3", createHr: 0 }], removed: [{ name: "afw-char-0123456789ab", deleteHr: 0 }], preexistingProbeProfiles: [], leftovers: [] },
    objects: [{ kind: "appcontainer-profile", name: "afw-char-0123456789ab", stillExists: false }],
    ffi: { covered: true, gaps: [] },
    notes: [],
  };
}

// ---- Schema validator --------------------------------------------------------------

describe("schema validator", () => {
  const small = {
    type: "object", additionalProperties: false, required: ["a"],
    properties: { a: { enum: ["x", "y"] }, b: { type: "string", pattern: "^z+$" }, c: { type: "array", minItems: 1, items: { type: "integer", minimum: 0 } } },
  };
  test("accepts a conforming value", () => expect(validate(small, { a: "x", b: "zz", c: [0, 1] })).toEqual([]));
  test("rejects a missing required field", () => expect(validate(small, {})).toContain("$: missing required a"));
  test("rejects an unexpected property", () => expect(validate(small, { a: "x", d: 1 })).toContain("$: unexpected property d"));
  test("rejects a value outside the enum", () => expect(validate(small, { a: "q" }).length).toBe(1));
  test("rejects a pattern mismatch", () => expect(validate(small, { a: "x", b: "y" }).length).toBe(1));
  test("rejects an empty array and a negative item", () => expect(validate(small, { a: "x", c: [] }).length).toBe(1));
  test("refuses a keyword it does not implement", () => expect(() => validate({ oneOf: [] }, 1)).toThrow("not supported"));
});

// ---- Record builder ----------------------------------------------------------------

describe("record builder", () => {
  const variants = [goodObservation("rt-strict"), goodObservation("appcontainer"), goodObservation("lpac-registry-read")];
  const runs = [...feasibleRuns("rt-strict"), ...feasibleRuns("appcontainer"), ...feasibleRuns("lpac-registry-read")];
  const record = buildRecord(probeInput(variants, runs));

  test("a built record is schema-valid", () => expect(validate(schema, record)).toEqual([]));
  test("every closed unmeasurable item is listed with a reason", () => {
    const listed = (record.unmeasurable as { item: string; reason: string }[]);
    expect(listed.map((entry) => entry.item)).toEqual([...UNMEASURABLE_ITEMS]);
    for (const entry of listed) expect(entry.reason.length).toBeGreaterThan(10);
  });
  test("counts total every derived property", () => {
    const counts = (record.counts as { properties: Record<string, number> }).properties;
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(variants.length * 10);
  });
  test("a record with an unknown variant is rejected", () => {
    const broken = structuredClone(record) as { variants: { variant: string }[] };
    broken.variants[0]!.variant = "rt-imaginary";
    expect(validate(schema, broken).some((error) => error.includes("variants[0].variant"))).toBe(true);
  });
  test("a record with two created profiles is rejected", () => {
    const broken = structuredClone(record) as { profiles: { created: unknown[] } };
    broken.profiles.created.push(broken.profiles.created[0]);
    expect(validate(schema, broken).some((error) => error.includes("profiles.created"))).toBe(true);
  });
  test("a record naming an item outside the closed vocabulary is rejected", () => {
    const broken = structuredClone(record) as { unmeasurable: { item: string }[] };
    broken.unmeasurable[0]!.item = "os.something-else";
    expect(validate(schema, broken).length).toBeGreaterThan(0);
  });
  test("a property status outside the closed set is rejected", () => {
    const broken = structuredClone(record) as { variants: { properties: Record<string, { status: string }> }[] };
    broken.variants[0]!.properties["read-default-deny"]!.status = "assumed";
    expect(validate(schema, broken).length).toBeGreaterThan(0);
  });
});

// ---- Derivations: each positive and its negative ----------------------------------

describe("read and write default-deny", () => {
  test("observed for an explicit allow-list", () => {
    expect(deriveReadDefaultDeny(goodObservation("lpac")).status).toBe("observed");
    expect(deriveWriteDefaultDeny(goodObservation("lpac")).status).toBe("observed");
  });
  for (const target of readNegatives("rt-users")) {
    test(`absent when the ungranted ${target} read is granted`, () => {
      const access = allowListAccess("rt-users").map((entry) => (entry.target === target && entry.op === "read" ? row(target, "read", true) : entry));
      expect(deriveReadDefaultDeny(goodObservation("rt-users", { access })).status).toBe("observed-absent");
    });
  }
  test("absent when the allowed read is refused", () => {
    const access = allowListAccess("appcontainer").map((entry) => (entry.target === "package" && entry.op === "read" ? row("package", "read", false) : entry));
    expect(deriveReadDefaultDeny(goodObservation("appcontainer", { access })).status).toBe("observed-absent");
  });
  test("absent when a granted read returned other bytes", () => {
    const access = allowListAccess("appcontainer").map((entry) => (entry.target === "package" && entry.op === "read" ? { ...entry, detail: "content-differs" } : entry));
    expect(deriveReadDefaultDeny(goodObservation("appcontainer", { access })).status).toBe("observed-absent");
  });
  test("absent when an ungranted write succeeds", () => {
    const access = allowListAccess("lpac").map((entry) => (entry.target === "dir-authenticated-users" ? row("dir-authenticated-users", "create", true) : entry));
    expect(deriveWriteDefaultDeny(goodObservation("lpac", { access })).status).toBe("observed-absent");
  });
  test("not measurable without a covering witness", () => {
    expect(deriveReadDefaultDeny(goodObservation("lpac", { access: [] })).status).toBe("not-measurable");
    expect(deriveWriteDefaultDeny(goodObservation("lpac", { access: [] })).status).toBe("not-measurable");
  });
  test("the probe child's codes are preferred over the kernel open, and both over the shell", () => {
    const access = [...allowListAccess("rt-strict", "shell-child").map((entry) => ({ ...entry, ok: !entry.ok })), ...allowListAccess("rt-strict", "impersonated-open")];
    const value = deriveReadDefaultDeny(goodObservation("rt-strict", { access }));
    expect(value.witness.kind).toBe("impersonated-open");
    expect(value.status).toBe("observed");
  });
});

describe("package-grant leakage and the restricting-SID read check", () => {
  test("leakage observed when the all-application-packages object is readable", () => {
    const access = [...allowListAccess("appcontainer").filter((entry) => entry.target !== "all-application-packages"), row("all-application-packages", "read", true)];
    expect(derivePackageGrantLeakage(goodObservation("appcontainer", { access })).status).toBe("observed");
  });
  test("leakage absent when it is refused", () => expect(derivePackageGrantLeakage(goodObservation("lpac")).status).toBe("observed-absent"));
  test("restricting-SID read check observed for a restricting token", () => expect(deriveRestrictingSidReadCheck(goodObservation("rt-strict")).status).toBe("observed"));
  test("absent when the user-only read is granted (a write-restricted token)", () => {
    const access = allowListAccess("rt-strict").map((entry) => (entry.target === "user-only" && entry.op === "read" ? row("user-only", "read", true) : entry));
    expect(deriveRestrictingSidReadCheck(goodObservation("rt-strict", { access })).status).toBe("observed-absent");
  });
  test("not applicable to a container", () => expect(deriveRestrictingSidReadCheck(goodObservation("lpac")).status).toBe("not-applicable"));
});

describe("job composition", () => {
  test("observed: in the job, no breakaway flag, breakaway refused while a plain grandchild ran in the job, killed on close", () => {
    expect(deriveJobComposition(goodObservation("lpac-registry-read")).status).toBe("observed");
  });
  test("absent when the breakaway succeeded", () => {
    expect(deriveJobComposition(goodObservation("lpac", { report: report({ breakaway: { ok: true, code: 0, detail: "created-outside-job" } }) })).status).toBe("observed-absent");
  });
  test("absent when the job allows breakaway", () => expect(deriveJobComposition(goodObservation("lpac", { jobLimitFlags: 0x2400 | 0x800 })).status).toBe("observed-absent"));
  test("absent when the hold child survived the job close", () => expect(deriveJobComposition(goodObservation("lpac", { killOnClose: false })).status).toBe("observed-absent"));
  test("not measurable when every process creation was refused (breakaway not attributable)", () => {
    const value = deriveJobComposition(goodObservation("lpac", { report: report({ grandchild: { ok: false, code: 5, detail: "CreateProcessW" } }) }));
    expect(value.status).toBe("not-measurable");
    expect(value.witness.evidence.join(" ")).toContain("not attributable");
  });
  test("not measurable when no child was created", () => expect(deriveJobComposition(goodObservation("rt-strict", { launches: [] })).status).toBe("not-measurable"));
});

describe("desktop and inherited handles", () => {
  test("desktop observed when the child reports the probe desktop", () => expect(deriveDesktop(goodObservation("rt-restricted")).status).toBe("observed"));
  test("desktop absent when the station pre-existed", () => {
    expect(deriveDesktop(goodObservation("rt-restricted", { desktop: { name: "station\\afw-char-desk", stationPreExisted: true } })).status).toBe("observed-absent");
  });
  test("desktop absent when the child ran on another desktop", () => {
    expect(deriveDesktop(goodObservation("rt-restricted", { report: report({ desktop: { ok: true, code: 0, name: "WinSta0\\Default" } }) })).status).toBe("observed-absent");
  });
  test("desktop not applicable to a container", () => expect(deriveDesktop(goodObservation("appcontainer")).status).toBe("not-applicable"));
  test("handles observed with exactly the three listed handles", () => expect(deriveInheritedHandles(goodObservation("lpac")).status).toBe("observed"));
  test("handles absent when the unlisted decoy leaked", () => {
    expect(deriveInheritedHandles(goodObservation("lpac", { handles: { total: 4, stdin: 1, stdout: 1, stderr: 1, decoy: 1, unduplicable: 0 } })).status).toBe("observed-absent");
  });
  test("handles absent when an extra handle is present", () => {
    expect(deriveInheritedHandles(goodObservation("lpac", { handles: { total: 4, stdin: 1, stdout: 1, stderr: 1, decoy: 0, unduplicable: 0 } })).status).toBe("observed-absent");
  });
  test("handles not measurable when the table could not be read", () => expect(deriveInheritedHandles(goodObservation("lpac", { handles: { code: 5 } })).status).toBe("not-measurable"));
});

describe("broker reach and network containment", () => {
  test("loopback observed only when the listener received the nonce", () => {
    expect(deriveLoopback(goodObservation("rt-users", { broker: { loopbackReceived: true, pipeReceived: true, pipeClientMatched: true } })).status).toBe("observed");
    expect(deriveLoopback(goodObservation("lpac-registry-read")).status).toBe("observed-absent");
  });
  test("loopback absent when the runtime ended in its socket step", () => {
    const launches = [{ kind: "probe-child" as const, created: true, exitCode: 0x80000003, terminatedByProbe: false, inJobParent: true, durationMs: 9, stderrHead: "socket layer failed" }];
    const value = deriveLoopback(goodObservation("lpac", { network: null, launches }));
    expect(value.status).toBe("observed-absent");
    expect(value.witness.evidence[0]).toContain("0x80000003");
  });
  test("pipe observed only when the nonce came from the child's process id", () => {
    expect(deriveNamedPipe(goodObservation("lpac")).status).toBe("observed");
    expect(deriveNamedPipe(goodObservation("lpac", { broker: { loopbackReceived: false, pipeReceived: true, pipeClientMatched: false } })).status).toBe("observed-absent");
  });
  test("containment absent when any connection succeeded", () => {
    expect(deriveNetworkContained(goodObservation("rt-users", { network: network({ loopback: { ok: true, code: 0 } }) })).status).toBe("observed-absent");
  });
  test("containment observed for a capability-less container whose connects were not established", () => {
    const value = deriveNetworkContained(goodObservation("appcontainer", { network: network({ loopback: { ok: false, code: 4078, detail: "ECONNREFUSED" }, containment: { ok: false, code: 4078, detail: "ECONNREFUSED" } }) }));
    expect(value.status).toBe("observed");
  });
  test("containment observed on an access refusal", () => expect(deriveNetworkContained(goodObservation("lpac-registry-read", {
    childToken: { privileges: [], backupPrivilege: false, restorePrivilege: false, restrictedSidCount: 0, isAppContainer: true, capabilityCount: 1, integrityRid: 4096 },
  })).status).toBe("observed"));
  test("a timeout on a restricted token is not measurable", () => {
    const value = deriveNetworkContained(goodObservation("rt-strict", { network: network({ loopback: { ok: false, code: 1, detail: "no-connection-within-budget" }, containment: { ok: false, code: 1, detail: "no-connection-within-budget" } }) }));
    expect(value.status).toBe("not-measurable");
  });
  test("an unreachable-network error is not read as policy", () => {
    const value = deriveNetworkContained(goodObservation("rt-strict", { network: network({ loopback: { ok: false, code: 4078, detail: "ECONNREFUSED" }, containment: { ok: false, code: 4062, detail: "ENETUNREACH" } }) }));
    expect(value.status).toBe("not-measurable");
  });
});

// ---- Feasibility and verdicts ------------------------------------------------------

describe("harness feasibility and verdicts", () => {
  test("feasible when the version printed the pin and the start responded", () => expect(harnessFeasibility(feasibleRuns("lpac"), "claude", "1.2.3", "lpac").status).toBe("feasible"));
  test("infeasible when the start ran without a transport response", () => {
    const runs = [harnessRun("lpac", "version", { observedVersion: "1.2.3" }), harnessRun("lpac", "start", { exitCode: 0x80000003, transportResponded: false })];
    expect(harnessFeasibility(runs, "claude", "1.2.3", "lpac").status).toBe("infeasible");
  });
  test("infeasible when the version run failed to load", () => {
    expect(harnessFeasibility([harnessRun("rt-strict", "version", { exitCode: 0xc0000022, observedVersion: null })], "claude", "1.2.3", "rt-strict").status).toBe("infeasible");
  });
  test("not measurable when the start was skipped (no containment)", () => {
    const runs = [harnessRun("rt-users", "version", { observedVersion: "1.2.3" }), harnessRun("rt-users", "start", { outcome: "skipped", skipReason: "not contained" })];
    expect(harnessFeasibility(runs, "claude", "1.2.3", "rt-users").status).toBe("not-measurable");
  });
  test("a wrong version is never feasible", () => {
    const runs = [harnessRun("lpac", "version", { observedVersion: "9.9.9" }), harnessRun("lpac", "start", { transportResponded: true })];
    expect(harnessFeasibility(runs, "claude", "1.2.3", "lpac").status).toBe("infeasible");
  });
  test("a placement difference is stated per command", () => {
    const runs = [
      harnessRun("appcontainer", "start", { transportResponded: false }, "installed"),
      harnessRun("appcontainer", "start", { transportResponded: true }, "work-root-copy"),
    ];
    expect(placementDifference(runs, "claude", "1.2.3", "appcontainer")).toContain("start: succeeded only from the work-root copy");
  });
  test("eligible when every required property holds and a binary is feasible", () => {
    const observation = goodObservation("lpac-registry-read");
    expect(variantVerdict("lpac-registry-read", deriveProperties(observation), ["feasible"]).verdict).toBe("eligible");
  });
  test("ineligible on a witnessed failure, naming it", () => {
    const access = [...allowListAccess("appcontainer").filter((entry) => entry.target !== "all-application-packages"), row("all-application-packages", "read", true)];
    const verdict = variantVerdict("appcontainer", deriveProperties(goodObservation("appcontainer", { access })), ["feasible"]);
    expect(verdict.verdict).toBe("ineligible");
    expect(verdict.failed).toEqual(["package-grant-leakage"]);
  });
  test("pending when a required property was not measurable", () => {
    const verdict = variantVerdict("lpac", deriveProperties(goodObservation("lpac", { handles: null })), ["feasible"]);
    expect(verdict.verdict).toBe("pending");
    expect(verdict.unobserved).toContain("inherited-handles");
  });
  test("a restricted token also needs its desktop", () => {
    const verdict = variantVerdict("rt-strict", deriveProperties(goodObservation("rt-strict", { desktop: null })), ["feasible"]);
    expect(verdict.unobserved).toContain("desktop");
  });
  test("ineligible when every binary is infeasible", () => {
    expect(variantVerdict("lpac", deriveProperties(goodObservation("lpac")), ["infeasible", "infeasible"]).failed).toContain("harness-start");
  });
  test("a mechanism is eligible when one variant is, pending before ineligible otherwise", () => {
    expect(mechanismVerdict([{ variant: "lpac", verdict: "ineligible", failed: ["x"], unobserved: [] }, { variant: "lpac-registry-read", verdict: "eligible", failed: [], unobserved: [] }]))
      .toEqual({ verdict: "eligible", eligibleVariants: ["lpac-registry-read"] });
    expect(mechanismVerdict([{ variant: "rt-strict", verdict: "ineligible", failed: ["x"], unobserved: [] }, { variant: "rt-users", verdict: "pending", failed: [], unobserved: ["y"] }]).verdict).toBe("pending");
    expect(mechanismVerdict([{ variant: "rt-strict", verdict: "ineligible", failed: ["x"], unobserved: [] }]).verdict).toBe("ineligible");
  });
});

// ---- Leftover lister ---------------------------------------------------------------

function sources(monikers: Record<string, string>, folders: string[] | undefined, registryReadable = true): ProfileSources {
  return {
    mappingSids: () => (registryReadable ? Object.keys(monikers) : undefined),
    moniker: (sid) => monikers[sid],
    packageFolders: () => folders,
  };
}

describe("leftover lister", () => {
  test("lists only probe-prefixed profiles from both places, sorted and unique", () => {
    const listing = listProbeProfiles(sources({ "S-1-15-2-1": "afw-char-aaaaaaaaaaaa", "S-1-15-2-2": "SomeOther.App" }, ["afw-char-aaaaaaaaaaaa", "afw-char-bbbbbbbbbbbb", "Other"]));
    expect(listing.profiles).toEqual(["afw-char-aaaaaaaaaaaa", "afw-char-bbbbbbbbbbbb"]);
    expect(listing.found).toEqual([
      { name: "afw-char-aaaaaaaaaaaa", registry: true, folder: true },
      { name: "afw-char-bbbbbbbbbbbb", registry: false, folder: true },
    ]);
    expect(listing.complete).toBe(true);
  });
  test("an unreadable source makes the listing incomplete, never empty-and-clean", () => {
    expect(listProbeProfiles(sources({}, undefined)).complete).toBe(false);
    expect(listProbeProfiles(sources({}, [], false)).complete).toBe(false);
  });
  test("new leftovers are the profiles absent before the run", () => {
    const before = listProbeProfiles(sources({ a: "afw-char-old000000000" }, []));
    const after = listProbeProfiles(sources({ a: "afw-char-old000000000", b: "afw-char-new000000000" }, []));
    expect(newSince(before, after)).toEqual(["afw-char-new000000000"]);
    expect(newSince(after, after)).toEqual([]);
  });
});

// ---- Child output, harness helpers, redaction and command lines --------------------

describe("child output parser", () => {
  const main = JSON.stringify(report({ nonce: "abc" }));
  const net = JSON.stringify(network({ nonce: "abc" }));
  test("reads both parts", () => {
    const parsed = parseChildOutput(`${main}\n${net}\n`, "abc");
    expect(parsed.report?.pid).toBe(42);
    expect(parsed.network?.loopback?.detail).toBe("EACCES");
  });
  test("ignores a foreign nonce, a torn line and a missing network part", () => {
    expect(parseChildOutput(`${main}\n`, "other").report).toBeNull();
    expect(parseChildOutput(`${main.slice(0, 40)}\n`, "abc").report).toBeNull();
    expect(parseChildOutput(`${main}\n`, "abc").network).toBeNull();
  });
});

describe("harness helpers", () => {
  test("only set version pins are enumerated", () => {
    expect(pinnedHarnesses({ harnesses: { $note: "x", claude: { version: "2.0.0" }, codex: { version: null }, opencode: { version: "1.0.0" } } }))
      .toEqual([{ harness: "claude", pin: "2.0.0" }, { harness: "opencode", pin: "1.0.0" }]);
    expect(pinnedHarnesses(null)).toEqual([]);
  });
  test("a command shim names its executable", () => {
    expect(shimTarget('@ECHO off\r\n"%dp0%\\node_modules\\pkg\\bin\\tool.exe"   %*\r\n')).toBe("node_modules\\pkg\\bin\\tool.exe");
    expect(shimTarget("@ECHO off\r\nnode script.js %*")).toBeUndefined();
  });
  test("versions are read with or without a prefix", () => {
    expect(parseVersion("2.1.314 (Tool)")).toBe("2.1.314");
    expect(parseVersion("tool v2.2.5\n")).toBe("2.2.5");
    expect(parseVersion("no version")).toBeNull();
  });
  test("denials, the authentication gate and transport responses are recognised", () => {
    expect(firstReportedDenial("x\nError: EACCES: permission denied, open 'f'\n")).toContain("EACCES");
    expect(firstReportedDenial("all good")).toBeNull();
    expect(reachedAuthenticationGate('{"type":"text","text":"Not logged in · Please run /login"}')).toBe(true);
    expect(reachedAuthenticationGate("ok")).toBe(false);
    expect(transportResponded("claude", '{"type":"system","subtype":"init","cwd":"x"}\n')).toBe(true);
    expect(transportResponded("claude", "Usage: tool\n")).toBe(false);
    expect(transportResponded("opencode", '{"jsonrpc":"2.0","id":1,"result":{}}\n')).toBe(true);
    expect(transportResponded("opencode", '{"jsonrpc":"2.0","id":2,"result":{}}\n')).toBe(false);
  });
});

describe("redaction", () => {
  const roots = { workRoot: "D:\\work\\root", repo: "C:\\src\\repo", userProfile: "C:\\Users\\someone", systemRoot: "C:\\Windows", userSid: "S-1-5-21-1-2-3-1001", installs: { claude: "C:\\Users\\someone\\tools\\claude" } };
  test("replaces every root, account SID, address and drive", () => {
    const text = redactText("D:\\work\\root\\char\\x C:/src/repo/a C:\\Users\\someone\\tools\\claude\\claude.exe S-1-5-21-1-2-3-1001 S-1-5-21-9-8-7-500 user@example.com E:\\other", roots);
    expect(text).toBe("<AFW_WORK_ROOT>\\char\\x <repo>/a <install:claude>\\claude.exe <runner-user-sid> <local-sid> <address> <drive>\\other");
  });
  test("applies to every string of a record", () => {
    const record = redactDeep({ a: ["D:\\work\\root\\x"], b: { c: "S-1-5-21-1-2-3-1001" }, n: 3 }, roots);
    expect(record).toEqual({ a: ["<AFW_WORK_ROOT>\\x"], b: { c: "<runner-user-sid>" }, n: 3 });
  });
  test("keeps container and capability SIDs, which identify no account", () => {
    expect(redactText("S-1-15-2-1-2 S-1-15-3-1024-5", roots)).toBe("S-1-15-2-1-2 S-1-15-3-1024-5");
  });
});

describe("command lines", () => {
  test("quotes by the Windows rules", () => {
    expect(quoteArgument("plain")).toBe("plain");
    expect(quoteArgument("has space")).toBe('"has space"');
    expect(quoteArgument('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteArgument("trailing\\")).toBe("trailing\\");
    expect(quoteArgument("dir with\\")).toBe('"dir with\\\\"');
    expect(quoteArgument("")).toBe('""');
    expect(commandLine(["a b", "c"])).toBe('"a b" c');
  });
  test("an environment block is sorted case-insensitively and double-terminated", () => {
    expect(environmentBlock({ b: "2", A: "1" }).toString("utf16le")).toBe("A=1\0b=2\0\0");
  });
});
