// Offline unit tests for the Phase-1 report assembly (plan phase-1-wave-6-7 section 7,
// W7-GATE deliverable 1): the revision-bound GATE-1 fixture evidence (Windows/Linux
// mismatch, digest, count, platform), the derived driver inventory, the evidence
// digest, the evidence bundle, and a snapshot of the Phase-1 schema's required
// arrays and bounds so that loosening the schema fails a test.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import {
  PHASE1_DRIVER_IDS,
  evidenceDigest,
  formatPrerequisiteReason,
  launchPathLeg,
  type Phase1DriverId,
  type ProvisioningItemId,
} from "@afw/schemas";
import type { Phase1Leg, RouteOutcome } from "../acceptance/lib/phase1.ts";
import {
  EVIDENCE_BUNDLE_FORMAT,
  PHASE1_FIXTURE_IDS,
  StructuralError,
  assembleCandidate,
  candidateDigestOf,
  driverInventoryOf,
  emptyFixtureEvidence,
  fixtureEvidenceProblem,
  fixtureLegOf,
  fixtureResultsPass,
  gate1Of,
  parseEvidenceBundle,
  signedReportOf,
} from "./lib/report-phase1.ts";

type Json = Record<string, any>;
const REV = "3c2b1a0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b";
const OTHER = "a".repeat(40);

function evidence(platform: "windows" | "linux", revision = REV, mutate?: (artifact: Json) => void): Json {
  const artifact: Json = { revision, platform, results: PHASE1_FIXTURE_IDS.map((id) => ({ id, outcome: "pass", selfTest: { acceptedGood: true, rejectedBad: true } })) };
  mutate?.(artifact);
  return { revision: artifact.revision, evidenceDigest: evidenceDigest(artifact), resultCount: artifact.results.length, allPassed: fixtureResultsPass(artifact.results), artifact };
}

describe("GATE-1: revision-bound fixture evidence", () => {
  test("the required set is exactly F1..F49", () => {
    expect(PHASE1_FIXTURE_IDS.length).toBe(49);
    expect(PHASE1_FIXTURE_IDS[0]).toBe("F1");
    expect(PHASE1_FIXTURE_IDS[48]).toBe("F49");
  });

  test("good evidence binds; another platform, another revision, a tampered digest, a wrong count or an asserted allPassed does not", () => {
    expect(fixtureEvidenceProblem(evidence("linux"), "linux", REV)).toBeUndefined();
    expect(fixtureEvidenceProblem(evidence("windows"), "linux", REV)).toMatch(/"windows" evidence, not linux/);
    expect(fixtureEvidenceProblem(evidence("linux", OTHER), "linux", REV)).toMatch(/bound to revision/);
    const artifactOnly = evidence("linux");
    artifactOnly.artifact.revision = OTHER;
    expect(fixtureEvidenceProblem(artifactOnly, "linux", REV)).toMatch(/bound to revision/);
    expect(fixtureEvidenceProblem({ ...evidence("linux"), evidenceDigest: evidenceDigest("x") }, "linux", REV)).toMatch(/does not recompute/);
    expect(fixtureEvidenceProblem({ ...evidence("linux"), resultCount: 48 }, "linux", REV)).toMatch(/result count/);
    const failing = evidence("linux", REV, (a) => { a.results[3].outcome = "fail"; });
    expect(fixtureEvidenceProblem({ ...failing, allPassed: true }, "linux", REV)).toMatch(/allPassed is not derived/);
    expect(fixtureEvidenceProblem({ ...evidence("linux"), extra: 1 }, "linux", REV)).toMatch(/not a fixture-evidence object/);
    const badRow = evidence("linux", REV, (a) => { a.results[0].selfTest = { acceptedGood: "yes", rejectedBad: true }; });
    expect(fixtureEvidenceProblem(badRow, "linux", REV)).toMatch(/result row/);
  });

  test("fixtureResultsPass needs exactly one passing row per id with both self-test controls", () => {
    const rows = evidence("linux").artifact.results;
    expect(fixtureResultsPass(rows)).toBe(true);
    expect(fixtureResultsPass(rows.slice(1))).toBe(false);
    expect(fixtureResultsPass([...rows.slice(1), rows[1]])).toBe(false); // F1 missing, F2 duplicated
    expect(fixtureResultsPass([...rows, { id: "F50", outcome: "pass", selfTest: { acceptedGood: true, rejectedBad: true } }])).toBe(false);
    expect(fixtureResultsPass(rows.map((r: Json, i: number) => (i === 7 ? { ...r, selfTest: { acceptedGood: true, rejectedBad: false } } : r)))).toBe(false);
    expect(fixtureResultsPass(rows.map((r: Json, i: number) => (i === 7 ? { ...r, outcome: "skipped" } : r)))).toBe(false);
  });

  test("missing evidence fails the platform leg (never unsupported) and binds the empty artifact", () => {
    const { leg, evidence: bound } = fixtureLegOf("linux", { found: false, reason: "no CI run for this revision" }, REV);
    expect(leg).toEqual({ name: "fixtures-linux", kind: "real", outcome: "fail", reason: "the linux GATE-1 fixture evidence is missing: no CI run for this revision" });
    expect(bound).toEqual(emptyFixtureEvidence("linux", REV));
    expect(bound.evidenceDigest).toBe(evidenceDigest({ revision: REV, platform: "linux", results: [] }));
    expect(fixtureEvidenceProblem(bound, "linux", REV)).toBeUndefined();
    expect(bound.allPassed).toBe(false);
  });

  test("mismatched evidence fails and is replaced by the empty artifact; failing results fail with the missing ids named", () => {
    const mismatched = fixtureLegOf("linux", { found: true, raw: evidence("linux", OTHER) }, REV);
    expect(mismatched.leg.outcome).toBe("fail");
    expect(mismatched.leg.reason).toMatch(/mismatched/);
    expect(mismatched.evidence.artifact.results).toEqual([]);
    const short = fixtureLegOf("windows", { found: true, raw: evidence("windows", REV, (a) => { a.results.splice(10, 1); a.results.push({ ...a.results[0] }); }) }, REV);
    expect(short.leg.outcome).toBe("fail");
    expect(short.leg.reason).toMatch(/missing F11; duplicate F1/);
    expect(short.evidence.resultCount).toBe(49);
  });

  test("GATE-1 passes only when both platforms bind passing evidence at this revision; a Windows/Linux revision mismatch fails it", () => {
    expect(gate1Of({ found: true, raw: evidence("windows") }, { found: true, raw: evidence("linux") }, REV).result.outcome).toBe("pass");
    const mismatch = gate1Of({ found: true, raw: evidence("windows") }, { found: true, raw: evidence("linux", OTHER) }, REV);
    expect(mismatch.result.outcome).toBe("fail");
    expect(mismatch.result.legs.map((l) => l.outcome)).toEqual(["pass", "fail"]);
    const withheld = gate1Of({ found: true, raw: evidence("windows") }, { found: false, reason: "absent" }, REV);
    expect(withheld.result.outcome).toBe("fail");
    expect(withheld.result.legs.every((l) => l.outcome !== "unsupported")).toBe(true);
  });
});

function route(driver: Phase1DriverId, name: string, outcome: RouteOutcome["outcome"], prerequisites?: ProvisioningItemId[]): RouteOutcome {
  const subject = { driver, harness: "claude", mode: name, adapterVersion: "1.0.0", model: "m", hostOS: "windows", policy: "p", harnessVersion: "v" };
  return {
    driver, route: name, primary: true, subject, requires: { paid: true, routeItems: [] }, probeId: `gate-2/${driver}/${name}`, revision: REV,
    digest: evidenceDigest([driver, name]), outcome, ...(prerequisites ? { prerequisites } : {}), report: {} as never, reportPath: "r.json",
  };
}

function summaryWith(routes: Partial<Record<Phase1DriverId, RouteOutcome[]>>) {
  const unavailable: ProvisioningItemId[] = ["os.worker-accounts", "harness.claude.model-pinned"];
  return {
    drivers: Object.fromEntries(PHASE1_DRIVER_IDS.map((d) => [d, { driver: d, delivered: true, routes: routes[d] ?? [route(d, "primary", "unavailable", unavailable)] }])) as never,
  };
}

const launchLegs = (fail: Phase1DriverId[] = []): Phase1Leg[] =>
  PHASE1_DRIVER_IDS.map((d) => ({ name: launchPathLeg(d), kind: "deliverable", outcome: fail.includes(d) ? "fail" : "pass" }));

describe("the driver inventory is derived from the linked routes", () => {
  test("observed only with an exercised route; failed if any route failed; else the primary route's prerequisite state and exact reason", () => {
    const drivers = driverInventoryOf(summaryWith({
      "claude-cli": [route("claude-cli", "stream", "unavailable", ["os.worker-accounts"]), route("claude-cli", "fallback", "exercised")],
      "codex-exec": [route("codex-exec", "exec", "exercised"), route("codex-exec", "app-server", "failed")],
      hermes: [route("hermes", "acp", "unavailable", ["harness.hermes.auth"]), route("hermes", "oneshot", "unavailable", ["os.worker-accounts"])],
    }), launchLegs());
    expect(drivers["claude-cli"].probe).toEqual({ state: "observed" });
    expect(drivers["codex-exec"].probe).toEqual({ state: "failed", reason: "route(s) failed a control: app-server" });
    expect(drivers.hermes.probe).toEqual({ state: "auth-required", reason: formatPrerequisiteReason(["harness.hermes.auth"]) });
    expect(drivers.copilot.probe.state).toBe("unsupported");
    for (const id of PHASE1_DRIVER_IDS) expect(drivers[id].probe.state).not.toBe("untested");
  });

  test("a driver whose routes are all unavailable is never observed (no route reference, no observed)", () => {
    const drivers = driverInventoryOf(summaryWith({}), launchLegs());
    for (const id of PHASE1_DRIVER_IDS) expect(drivers[id].probe.state).not.toBe("observed");
  });

  test("route entries copy the link and drop prerequisites for an exercised route", () => {
    const drivers = driverInventoryOf(summaryWith({ "claude-cli": [route("claude-cli", "stream", "exercised")] }), launchLegs());
    const entry = drivers["claude-cli"].routes[0]!;
    expect(entry).toMatchObject({ route: "stream", probeId: "gate-2/claude-cli/stream", revision: REV, outcome: "exercised" });
    expect("prerequisites" in entry).toBe(false);
    expect("report" in entry).toBe(false);
  });

  test("delivered is the launch-path leg outcome", () => {
    const drivers = driverInventoryOf(summaryWith({}), launchLegs(["pi-rpc"]));
    expect(drivers["pi-rpc"].delivered).toBe(false);
    expect(drivers.hermes.delivered).toBe(true);
    expect(driverInventoryOf(summaryWith({}), [])["claude-cli"].delivered).toBe(false);
  });

  test("a driver with no linked route is structural", () => {
    const summary = summaryWith({});
    (summary.drivers as Json)["agy-cli"].routes = [];
    expect(() => driverInventoryOf(summary, launchLegs())).toThrow(StructuralError);
  });
});

describe("the candidate digest and the signed report", () => {
  test("candidateDigestOf hashes the report minus evidenceDigest and independentVerification", () => {
    const body = { a: 1, b: [2, 3] };
    expect(candidateDigestOf({ ...body, evidenceDigest: "x", independentVerification: { y: 1 } })).toBe(evidenceDigest(body));
  });

  test("assembleCandidate derives aggregateUnsupported and the digest", () => {
    const gate = (id: string, outcome: string) => ({ id, outcome, evidenceLevel: "local-verified", legs: [{ name: "l", kind: "real", outcome }] }) as never;
    const parts = {
      revision: REV, host: "h", pins: {}, provisioning: { declaration: { items: [], harnesses: [] }, detection: [] }, routeInventoryDigest: "d",
      inventoryConformanceDigest: evidenceDigest({ conformance: "artifact" }),
      drivers: {} as never, inventory: [], gate1Evidence: {} as never,
    };
    const withheld = assembleCandidate({ ...parts, gates: [gate("GATE-1", "pass"), gate("GATE-2", "unsupported"), gate("GATE-3", "pass")] });
    expect(withheld.aggregateUnsupported).toBe(true);
    expect(withheld.workRoot).toBe("<AFW_WORK_ROOT>");
    expect(withheld.inventoryConformanceDigest).toBe(evidenceDigest({ conformance: "artifact" }));
    expect(withheld.evidenceDigest).toBe(candidateDigestOf(withheld));
    const failed = assembleCandidate({ ...parts, gates: [gate("GATE-1", "fail"), gate("GATE-2", "unsupported"), gate("GATE-3", "pass")] });
    expect(failed.aggregateUnsupported).toBe(false);
    expect(failed.evidenceDigest).not.toBe(withheld.evidenceDigest);
  });

  test("signedReportOf copies exactly the accepted record's fields", () => {
    const record = {
      reviewerModelFamily: "google", observedReviewerIdentity: "m", observedReviewerFamily: "google", producerIdentity: "a..b",
      producerFamilies: ["anthropic", "openai"], verdict: "pass", boundRevision: REV, boundEvidenceDigest: "sha-256:" + "1".repeat(64), receiptDigest: "sha-256:" + "2".repeat(64),
    } as const;
    const report = signedReportOf({ revision: REV } as never, record as never);
    expect(report.independentVerification).toEqual(record as never);
  });
});

describe("the evidence bundle", () => {
  const good = () => ({
    format: EVIDENCE_BUNDLE_FORMAT, revision: REV, evidenceDigest: "sha-256:" + "3".repeat(64), probeReports: [], records: [], registry: { rows: [] },
    gate3Artifacts: { [`suites/gate-3/${REV}/detached-client-cli.json`]: { ok: true } }, codex: null,
    inventoryConformance: { format: "afw-inventory-conformance/1", revision: REV, completed: true, tally: Object.fromEntries(["portable", "opencode", "hermes", "hermes-loader", "hermes-validator", "hermes-install-scanner",
      "antigravity", "antigravity-loader", "antigravity-validator", "pi", "pi-loader", "pi-validator", "codex-native-hook", "codex-native", "codex-portable-install",
      "cursor-portable-install", "cursor-generic-acp", "copilot-cli-portable-install", "gemini", "kimi", "skills"].map((i) => [i, { passed: 1, failed: 0 }])) },
  });

  test("a well-formed bundle parses; every defect is structural", () => {
    expect(parseEvidenceBundle(good()).revision).toBe(REV);
    const bad: Json[] = [
      { ...good(), format: "other" },
      { ...good(), extra: true },
      { ...good(), revision: "abc" },
      { ...good(), evidenceDigest: "nope" },
      { ...good(), gate3Artifacts: { "suites/gate-3/other/x.json": {} } },
      { ...good(), gate3Artifacts: { [`suites/gate-3/${REV}/../x.json`]: {} } },
      { ...good(), codex: { decision: {} } },
      { ...good(), inventoryConformance: { format: "afw-inventory-conformance/1", revision: REV, completed: true, tally: { portable: { passed: 1, failed: 0 } } } },
      { ...good(), inventoryConformance: { ok: true } },
      { ...good(), inventoryConformance: { ...good().inventoryConformance, revision: OTHER } },
      { ...good(), inventoryConformance: { format: "afw-inventory-conformance/1", revision: REV, completed: false, error: " " } },
    ];
    for (const raw of bad) expect(() => parseEvidenceBundle(raw)).toThrow(StructuralError);
    const failed = { format: "afw-inventory-conformance/1", revision: REV, completed: false, error: "crashed" };
    expect(parseEvidenceBundle({ ...good(), inventoryConformance: failed }).inventoryConformance).toEqual(failed as never);
  });
});

// ---- The Phase-1 schema snapshot: loosening the schema fails here -----------------------

const SCHEMA = JSON.parse(readFileSync(path.join(import.meta.dir, "..", "..", "packages", "schemas", "schemas", "gate-report.schema.json"), "utf8"));

function at(pointer: string): Json {
  let node: any = SCHEMA;
  for (const part of pointer.split("/").slice(1)) node = node?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  if (node === undefined) throw new Error(`the schema no longer has ${pointer}`);
  return node;
}

/** Every required array of the Phase-1 shape (and the shared root), as committed. */
const REQUIRED_SNAPSHOT: Readonly<Record<string, readonly string[]>> = {
  "": ["revision", "evidenceDigest", "host", "workRoot", "pins", "independentVerification"],
  "/$defs/phase1": ["phase", "gates", "drivers", "inventory", "gate1Evidence", "aggregateUnsupported", "provisioning", "routeInventoryDigest"],
  "/$defs/phase1/properties/drivers": ["claude-cli", "codex-exec", "agy-cli", "opencode", "pi-rpc", "hermes", "copilot", "acp-generic"],
  "/$defs/phase1/properties/gate1Evidence": ["windows", "linux"],
  "/$defs/phase1/allOf/0/then": ["gate1Evidence"],
  "/$defs/phase1Gate": ["id", "outcome", "evidenceLevel", "legs"],
  "/$defs/phase1Gate/allOf/0/then": ["reason"],
  "/$defs/phase1Leg": ["name", "kind", "outcome"],
  "/$defs/phase1Leg/allOf/0/then": ["kind", "prerequisites"],
  "/$defs/driverOutcome": ["delivered", "probe", "routes"],
  "/$defs/driverOutcome/properties/probe": ["state"],
  "/$defs/driverOutcome/properties/probe/allOf/0/then": ["reason"],
  "/$defs/driverRoute": ["route", "subject", "probeId", "revision", "digest", "outcome", "requires"],
  "/$defs/driverRoute/properties/requires": ["paid", "routeItems"],
  "/$defs/driverRoute/allOf/0/then": ["prerequisites"],
  "/$defs/phase1Verification": ["reviewerModelFamily", "observedReviewerIdentity", "observedReviewerFamily", "producerIdentity", "producerFamilies", "verdict", "boundRevision", "boundEvidenceDigest", "receiptDigest"],
  "/$defs/inventoryItem": ["name", "implemented", "offlineValidated", "liveProvisioning"],
  "/$defs/codexDecisionRef": ["digest", "revision", "codexVersion", "decision", "conformanceDigest"],
  "/$defs/provisioningSnapshot": ["declaration", "detection"],
  "/$defs/provisioningSnapshot/properties/declaration": ["items", "harnesses"],
  "/$defs/provisioningSnapshot/properties/detection/items": ["id", "present"],
  "/$defs/legEvidence/oneOf/0": ["kind", "driver", "route", "probeId", "digest"],
  "/$defs/legEvidence/oneOf/1": ["kind", "driver", "route", "probeId", "digest", "principals", "bootstrapDigest"],
  "/$defs/legEvidence/oneOf/2": ["kind", "mechanism", "path", "digest", "source"],
  "/$defs/fixtureEvidence": ["revision", "evidenceDigest", "resultCount", "allPassed", "artifact"],
  "/$defs/fixtureEvidence/properties/artifact": ["revision", "platform", "results"],
  "/$defs/fixtureEvidence/properties/artifact/properties/results/items": ["id", "outcome", "selfTest"],
  "/$defs/fixtureEvidence/properties/artifact/properties/results/items/properties/selfTest": ["acceptedGood", "rejectedBad"],
};

/** Array bounds that may only tighten: [pointer, minItems?, maxItems?]. */
const BOUNDS_SNAPSHOT: readonly (readonly [string, number | undefined, number | undefined])[] = [
  ["/$defs/phase1/properties/gates", 3, 3],
  ["/$defs/phase1/properties/inventory", 21, 21],
  ["/$defs/phase1Gate/properties/legs", 1, undefined],
  ["/$defs/phase1Leg/properties/prerequisites", 1, undefined],
  ["/$defs/phase1Leg/properties/evidence", 1, undefined],
  ["/$defs/driverOutcome/properties/routes", 1, undefined],
  ["/$defs/driverRoute/properties/prerequisites", 1, undefined],
  ["/$defs/phase1Verification/properties/producerFamilies", 1, undefined],
  ["/$defs/provisioningSnapshot/properties/detection", 1, undefined],
  ["/$defs/legEvidence/oneOf/1/properties/principals", 2, 2],
  ["/$defs/phase1/allOf/0/then/properties/gate1Evidence/properties/windows/properties/artifact/properties/results", 49, 49],
  ["/$defs/phase1/allOf/0/then/properties/gate1Evidence/properties/linux/properties/artifact/properties/results", 49, 49],
];

/** Closed enums that may only shrink. */
const ENUM_SNAPSHOT: Readonly<Record<string, readonly string[]>> = {
  "/$defs/phase1Gate/properties/id": ["GATE-1", "GATE-2", "GATE-3"],
  "/$defs/phase1Gate/properties/outcome": ["pass", "fail", "unsupported"],
  "/$defs/phase1Leg/properties/kind": ["real", "rehearsal", "deliverable", "self-test"],
  "/$defs/phase1Leg/properties/outcome": ["pass", "fail", "unsupported"],
  "/$defs/driverRoute/properties/outcome": ["exercised", "unavailable", "failed"],
  "/$defs/driverOutcome/properties/probe/properties/state": ["observed", "unsupported", "auth-required", "untested", "failed"],
  "/$defs/inventoryItem/properties/liveProvisioning": ["provisioned", "unprovisioned", "deferred", "not-applicable"],
  "/$defs/fixtureEvidence/properties/artifact/properties/platform": ["windows", "linux"],
};

/** Objects that must keep refusing unknown properties. */
const CLOSED_SNAPSHOT: readonly string[] = [
  "", "/$defs/phase1Gate", "/$defs/phase1Leg", "/$defs/driverOutcome", "/$defs/driverOutcome/properties/probe", "/$defs/driverRoute",
  "/$defs/phase1Verification", "/$defs/inventoryItem", "/$defs/codexDecisionRef", "/$defs/provisioningSnapshot", "/$defs/fixtureEvidence",
  "/$defs/fixtureEvidence/properties/artifact", "/$defs/legEvidence/oneOf/0", "/$defs/legEvidence/oneOf/1", "/$defs/legEvidence/oneOf/2",
  "/$defs/phase1/properties/drivers", "/$defs/phase1/properties/gate1Evidence",
];

describe("the Phase-1 gate-report schema may only tighten (snapshot)", () => {
  test("every snapshotted required array is still required (a superset is allowed)", () => {
    for (const [pointer, required] of Object.entries(REQUIRED_SNAPSHOT)) {
      const now: unknown = at(pointer).required;
      expect(Array.isArray(now)).toBe(true);
      for (const key of required) expect({ pointer, key, required: (now as string[]).includes(key) }).toEqual({ pointer, key, required: true });
    }
  });

  test("array bounds never loosen", () => {
    for (const [pointer, min, max] of BOUNDS_SNAPSHOT) {
      const node = at(pointer);
      if (min !== undefined) expect({ pointer, ok: typeof node.minItems === "number" && node.minItems >= min }).toEqual({ pointer, ok: true });
      if (max !== undefined) expect({ pointer, ok: typeof node.maxItems === "number" && node.maxItems <= max }).toEqual({ pointer, ok: true });
    }
  });

  test("closed enums never gain a value", () => {
    for (const [pointer, values] of Object.entries(ENUM_SNAPSHOT)) {
      const now: unknown = at(pointer).enum;
      expect(Array.isArray(now)).toBe(true);
      for (const value of now as string[]) expect({ pointer, value, allowed: values.includes(value) }).toEqual({ pointer, value, allowed: true });
    }
  });

  test("closed objects keep refusing unknown properties", () => {
    for (const pointer of CLOSED_SNAPSHOT) expect({ pointer, closed: at(pointer).unevaluatedProperties }).toEqual({ pointer, closed: false });
  });

  test("the snapshot check itself bites: a loosened copy fails it", () => {
    const loosened = structuredClone(SCHEMA);
    loosened.$defs.driverRoute.required = loosened.$defs.driverRoute.required.filter((k: string) => k !== "digest");
    const stillRequired = REQUIRED_SNAPSHOT["/$defs/driverRoute"]!.every((k) => loosened.$defs.driverRoute.required.includes(k));
    expect(stillRequired).toBe(false);
  });
});
