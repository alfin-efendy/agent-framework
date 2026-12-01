// The supervisor's cross-model call site (spec 11; plan phase-1-wave-6-7 section 4,
// W6-WIRE deliverable 5) and the review receipt over the runtime's journal (plan 1.1
// item 8). The family comes from the injected `ModelFamilyResolver` before dispatch and
// from the TRANSPORT-observed model after settlement — never from the reply payload.

import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { evidenceDigest, mintReviewReceipt, parseReviewReceipt, reviewDecision } from "@afw/schemas";
import { fakeTemplate } from "../src/capability.ts";
import { JournalReviewVerifier, observationPath } from "../src/supervisor/review-receipt.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import {
  Supervisor, workspaceWriteGrant, runDir,
  type AgentDriver, type CancelResult, type DispatchRequest, type DriverContext, type Grant, type Settlement,
} from "../src/index.ts";
import type { CapabilityRecord } from "@afw/schemas";
import type { ModelFamily, ModelFamilyResolver } from "../src/contracts/model-family.ts";

const WRITE: Grant = workspaceWriteGrant();
const LABELS: Record<string, ModelFamily> = { producer: "anthropic", reviewer: "openai", sibling: "anthropic" };
const resolver: ModelFamilyResolver = {
  familyOfLabel: (label) => LABELS[label],
  familyOfObservedModel: (model) => model.startsWith("anthropic-") ? "anthropic" : model.startsWith("openai-") ? "openai" : undefined,
};

/** An in-process driver whose transport reports a scripted observed model per prompt. */
class ObservedDriver implements AgentDriver {
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly dispatched: string[] = [];
  constructor(readonly id: string, private readonly script: Record<string, { value: unknown; observedModel?: string }>) {}
  async capability(ctx: DriverContext): Promise<CapabilityRecord> { return fakeTemplate(ctx.hostOS, ctx.model); }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    this.dispatched.push(req.prompt);
    const entry = this.script[req.prompt] ?? { value: null };
    return { opId: req.opId, outcome: "value", value: entry.value, usage: {}, sideEffect: "none",
      outputSource: typeof entry.value === "string" ? "text" : "native", raw: {},
      ...(entry.observedModel ? { observedModel: entry.observedModel } : {}) };
  }
  async cancel(opId: string): Promise<CancelResult> { return { opId, cancelled: "best-effort" }; }
}

function supervisorFor(label: string, driver: AgentDriver) {
  const workRoot = freshWorkRoot(label);
  return { workRoot, supervisor: new Supervisor({ workRoot, drivers: { [driver.id]: driver }, gitRunner: new RecordingGitRunner("c".repeat(40)),
    hostOS: process.platform === "win32" ? "windows" : "linux", modelFamilyResolver: resolver }) };
}

const PROFILES = { producer: { model: "m-producer" }, reviewer: { model: "m-reviewer" }, sibling: { model: "m-sibling" } };
const peerCall = (profile: string, peer: string, prompt = "produce") =>
  `async function run(){ try { return await agent(${JSON.stringify(prompt)}, { profile: ${JSON.stringify(profile)}, peer: ${JSON.stringify(peer)} }); }` +
  ` catch (e) { return { refused: String(e && e.message || e) }; } }`;

describe("pre-dispatch family admission (zero dispatch on refusal)", () => {
  for (const [peer, code] of [["sibling", "same-model-family"], ["nobody", "missing-model-family"]] as const) {
    test(`a ${code} pair is refused before any dispatch`, async () => {
      const driver = new ObservedDriver("fake", { produce: { value: { answer: 1 }, observedModel: "anthropic-a" } });
      const { supervisor } = supervisorFor(`xm-${code}`, driver);
      const result = await supervisor.run({ script: peerCall("producer", peer), scriptId: "xm", args: null, driverId: "fake",
        callerGrant: WRITE, profiles: PROFILES }, WRITE);
      expect(JSON.stringify(result.value ?? result.error)).toContain(`cross-model:${code}`);
      expect(driver.dispatched).toEqual([]);
    });
  }
});

describe("post-settlement observation (the transport-observed family is stamped; a mismatch is refused)", () => {
  test("an agreeing observed model is stamped; worker-authored stamps are scrubbed", async () => {
    const driver = new ObservedDriver("fake", { produce: { value: { answer: 1, __resolvedFamily: "openai", __observedFamily: "openai",
      __observedModel: "forged" }, observedModel: "anthropic-a" } });
    const { supervisor } = supervisorFor("xm-agree", driver);
    const result = await supervisor.run({ script: peerCall("producer", "reviewer"), scriptId: "xm", args: null, driverId: "fake",
      callerGrant: WRITE, profiles: PROFILES }, WRITE);
    expect(result.value).toEqual({ answer: 1, __resolvedFamily: "anthropic", __observedFamily: "anthropic", __observedModel: "anthropic-a" });
    expect(driver.dispatched).toEqual(["produce"]);
  });

  for (const [observedModel, refusal] of [["openai-b", "observed-family-mismatch"], [undefined, "observed-family-unknown"]] as const) {
    test(`a turn whose transport reports ${observedModel ?? "no model"} is refused (${refusal}) and recorded`, async () => {
      const driver = new ObservedDriver("fake", { produce: { value: { answer: 1 }, ...(observedModel ? { observedModel } : {}) } });
      const { supervisor, workRoot } = supervisorFor(`xm-${refusal}`, driver);
      const result = await supervisor.run({ script: "async function run(){ return await agent('produce', { profile: 'producer', peer: 'reviewer' }); }",
        scriptId: "xm", args: null, driverId: "fake", callerGrant: WRITE, profiles: PROFILES }, WRITE);
      expect(result.value ?? null).toBeNull(); // the value is NOT delivered as accepted
      const record = JSON.parse(readFileSync(path.join(runDir(workRoot, result.runId), "cross-model", `${result.runId}-call-0.json`), "utf8"));
      expect(record.refusal).toBe(refusal);
      expect(record.stamp.__resolvedFamily).toBe("anthropic");
    });
  }
});

describe("the review receipt and the journal-backed ReviewVerifier", () => {
  const candidate = { revision: "rev-under-review", evidenceDigest: evidenceDigest({ candidate: "report" }) };
  const reviewScript = `async function run(){ return await agent('review', { review: ${JSON.stringify(candidate)} }); }`;

  async function reviewed(label: string, observedModel = "openai-reviewer") {
    const driver = new ObservedDriver("opencode", { review: { value: { verdict: "pass" }, observedModel } });
    const { supervisor, workRoot } = supervisorFor(label, driver);
    const result = await supervisor.run({ script: reviewScript, scriptId: "review", args: null, driverId: "opencode", callerGrant: WRITE }, WRITE);
    expect(result.status).toBe("completed");
    const opId = `${result.runId}-call-0`;
    return { supervisor, workRoot, result, opId, receipt: supervisor.reviewReceiptOf(result.runId, result.capabilityToken, opId) };
  }

  test("a reviewing turn mints a receipt the verifier confirms from the runtime's record; the decision accepts a third family", async () => {
    const { workRoot, receipt } = await reviewed("xm-review");
    expect(receipt).toBeDefined();
    const parsed = parseReviewReceipt(receipt);
    expect(parsed).toMatchObject({ verdict: "pass", observedModel: "openai-reviewer", observedFamily: "openai", candidate,
      route: { driver: "opencode", route: "in-process" } });
    const verification = await new JournalReviewVerifier(workRoot).verify(parsed);
    expect(verification).toMatchObject({ verified: true, observedModel: "openai-reviewer", verdict: "pass",
      candidateDigest: candidate.evidenceDigest, settleDigest: parsed.settlement.settleDigest });
    const decision = reviewDecision({ receipt: parsed, verification, candidate, producerFamilies: ["anthropic"],
      producerIdentity: "phase-range", familyOfObservedModel: resolver.familyOfObservedModel });
    expect(decision.accepted).toBe(true);
  });

  test("a self-asserted identity is never accepted: a re-minted receipt naming another model is contradicted by the runtime record", async () => {
    const { workRoot, receipt } = await reviewed("xm-review-forged");
    const { format: _f, receiptDigest: _d, ...fields } = parseReviewReceipt(receipt);
    const forged = mintReviewReceipt({ ...fields, observedModel: "openai-self-asserted" });
    const verification = await new JournalReviewVerifier(workRoot).verify(forged);
    expect(verification).toMatchObject({ verified: true, observedModel: "openai-reviewer" }); // what the RUNTIME recorded
    const decision = reviewDecision({ receipt: forged, verification, candidate, producerFamilies: ["anthropic"],
      producerIdentity: "phase-range", familyOfObservedModel: resolver.familyOfObservedModel });
    expect(decision).toMatchObject({ accepted: false, rejection: "review-observation-mismatch" });
  });

  test("an altered runtime observation no longer verifies", async () => {
    const { workRoot, result, opId, receipt } = await reviewed("xm-review-altered");
    const file = observationPath(runDir(workRoot, result.runId), opId);
    const observation = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...observation, settleDigest: evidenceDigest({ other: true }) }));
    expect(await new JournalReviewVerifier(workRoot).verify(parseReviewReceipt(receipt))).toMatchObject({ verified: false });
  });

  test("no receipt is minted when the transport reports no model or an unknown family", async () => {
    expect((await reviewed("xm-review-unknown", "mystery-model")).receipt).toBeUndefined();
  });
});
