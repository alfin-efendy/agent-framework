// W6-WIRE-B item 4 (spec 6.2, 6.3, 12.2; F27): the supervisor admits a host-usage feed
// for a Workflow-compatible turn ONLY with the probe attestation the contract defines (a
// verified capability record + probe report observing `hostTurnFeed` true) and only for
// the turn the live feed attests. An unattested, unobserved, tampered or mismatched feed
// is refused `host-feed-unattested` with ZERO effect (no turn, no observation). The live
// host-feed proof stays GATE-2 (W6-PROBE / W6-DIM).

import { describe, expect, test } from "bun:test";
import { evidenceDigest, loadFixture, type CapabilityRecord, type ProbeReport } from "@afw/schemas";
import { fakeTemplate } from "../src/capability.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import {
  Supervisor, workspaceWriteGrant,
  type AgentDriver, type CancelResult, type DispatchRequest, type DriverContext, type Grant, type Settlement,
} from "../src/index.ts";
import type { HostTurnFeedAttestation } from "../src/supervisor/host-turn-feed.ts";

const WRITE: Grant = workspaceWriteGrant();
const HOST = process.platform === "win32" ? "windows" : "linux";

/** The host integration's attestation: `hostTurnFeed` observed true with its five controls. */
function attested(observe = true): HostTurnFeedAttestation {
  const report = loadFixture("probe-report", "good") as Extract<ProbeReport, { outcome: "exercised" }>;
  const record = loadFixture("capability-record", "good") as CapabilityRecord;
  if (observe) {
    const witness = { witness: "Stable turn and source ids reconciled every debit.", failureOutcome: "A missing reading keeps the turn closed." };
    const controls: [string, ...string[]] = ["turn-id", "host-debit", "worker-debits", "duplicate-reconciled", "missing-source-recovered"];
    for (const action of controls) report.receipts.push({ ...report.receipts[0]!, id: action, action, outcome: "pass" });
    report.dimensions.hostTurnFeed = { state: "observed", value: true, controls, ...witness };
    record.hostTurnFeed = true;
    record.states.hostTurnFeed = "observed";
    record.witnesses = { ...record.witnesses, hostTurnFeed: witness };
  }
  const { evidenceDigest: _old, ...payload } = report;
  report.evidenceDigest = evidenceDigest(payload);
  record.probeReportRef!.digest = report.evidenceDigest;
  return { record, report, expected: { subject: report.subject, revision: report.revision } };
}

/** The host's turn feed: it attests one turn and authenticates its own cumulative readings. */
function hostFeed(identity: string) {
  return {
    observeTurn: () => ({ identity, observationRef: "host-turn-observation-1" }),
    authenticate: (evidence: unknown, turn: string) => {
      const reading = evidence as { host?: boolean; counter?: number };
      if (!reading?.host || typeof reading.counter !== "number") throw new Error("not a host reading");
      return { source: "host", counter: reading.counter, evidenceRef: `host:${reading.counter}`, turnIdentity: turn };
    },
  };
}

class Metered implements AgentDriver {
  readonly id = "meter";
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly metered = true;
  async capability(ctx: DriverContext): Promise<CapabilityRecord> { return fakeTemplate(ctx.hostOS, ctx.model); }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    return { opId: req.opId, outcome: "value", value: "ok", usage: { outputTokens: 7 }, sideEffect: "none", outputSource: "text", raw: {} };
  }
  async cancel(opId: string): Promise<CancelResult> { return { opId, cancelled: "best-effort" }; }
}

const make = (label: string) => new Supervisor({ workRoot: freshWorkRoot(label), drivers: { meter: new Metered() },
  gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: HOST });

describe("item 4: the Workflow-compatible admission path for a probed host-usage feed", () => {
  test("an attested feed opens ONE turn authority: host 5 + worker 7 -> spent 12, remaining 8 (F27's numbers)", async () => {
    const supervisor = make("wb-host-feed-ok");
    const opened = supervisor.openHostTurn({ identity: "turn-ok", total: 20, feed: hostFeed("turn-ok"), attestation: attested() });
    expect(opened).toMatchObject({ identity: "turn-ok", mode: "workflow-compatible" });
    supervisor.recordHostUsage("turn-ok", { host: true, counter: 5 });
    const result = await supervisor.run({ script: "async function run(){ await agent('w'); return [budget.spent(), budget.remaining()]; }",
      scriptId: "hf", args: null, driverId: "meter", callerGrant: WRITE, turnIdentity: "turn-ok", budgetTotal: 20 }, WRITE);
    expect(result.value).toEqual([12, 8]);
  });

  const refusals: Array<[string, (identity: string) => Parameters<Supervisor["openHostTurn"]>[0]]> = [
    ["an unattested feed", (identity) => ({ identity, total: 20, feed: hostFeed(identity) })],
    ["a feed whose probe did not observe the host turn feed", (identity) => ({ identity, total: 20, feed: hostFeed(identity), attestation: attested(false) })],
    ["a tampered attestation", (identity) => {
      const attestation = attested();
      (attestation.report as { revision: string }).revision = "rev-tampered";
      return { identity, total: 20, feed: hostFeed(identity), attestation };
    }],
    ["a live feed attesting another turn", (identity) => ({ identity, total: 20, feed: hostFeed("another-turn"), attestation: attested() })],
  ];
  for (const [name, admission] of refusals) {
    test(`${name} is refused host-feed-unattested with zero effect on the ledger`, () => {
      const supervisor = make("wb-host-feed-refused");
      const identity = "turn-refused";
      expect(() => supervisor.openHostTurn(admission(identity))).toThrow(expect.objectContaining({
        envelope: expect.objectContaining({ code: "host-feed-unattested" }) }));
      expect(supervisor.admissionOwnership().has(identity)).toBe(false);
      expect(() => supervisor.recordHostUsage(identity, { host: true, counter: 5 })).toThrow(expect.objectContaining({
        envelope: expect.objectContaining({ code: "host-feed-unattested" }) }));
    });
  }
});
