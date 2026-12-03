import { makeErrorEnvelope, type ErrorEnvelope } from "@afw/mcp-kit";
import { verifyCapabilityEvidence } from "@afw/schemas";
import { establishedWorkerFor } from "../boundary/os-launcher.ts";
import { verifiesProbeConfirmation } from "../contracts/probe-handoff.ts";
import { grantCanonicalString } from "../permissions/grant.ts";
import { isObservedModelId } from "../routing/label.ts";
import type { RungSelection } from "../structured/native.ts";
import type { AgentDriver, DispatchRequest, DriverContext, OutputSource } from "./types.ts";

/** The structured-output rung a trusted writer route attests before dispatch (spec 7.3, 7.4). */
export type WriterOutputSource = Exclude<OutputSource, "text">;

/**
 * A transport-reported model id admitted as the settlement's `observedModel`: a
 * well-formed observed model id that the dispatch's credential inspector admits.
 * Anything else counts as "the transport reported nothing" (absent), which every
 * cross-model acceptance refuses.
 */
export function admittedObservedModel(value: unknown, ctx?: DriverContext): string | undefined {
  if (!isObservedModelId(value)) return undefined;
  try {
    return ctx?.redactor?.admitArgs(value).kind === "admitted" ? value : undefined;
  } catch { return undefined; }
}

/**
 * The writer rung a trusted adapter attests for one request: `undefined` for a
 * schema-less request or a route with no structured rung; otherwise the route's
 * structural rung, checked against the route's probe evidence when a dispatch context
 * is supplied (a missing or different observation attests nothing). The dispatch
 * itself re-verifies the rung against the evidence before any prompt.
 */
export function attestWriterRung(driver: DriverVersion, mode: string, structural: WriterOutputSource | undefined,
  req: DispatchRequest, ctx?: DriverContext, observed?: RungSelection): WriterOutputSource | undefined {
  if (req.schema === undefined || structural === undefined) return undefined;
  if (!ctx) return structural;
  try { return dispatchRung(driver, mode, req, ctx, observed) === structural ? structural : undefined; }
  catch { return undefined; }
}

type DriverVersion = Pick<AgentDriver, "id" | "version">;

function observedReport(driver: DriverVersion, mode: string, req: DispatchRequest, ctx?: DriverContext,
  observed = ctx?.observed) {
  if (!observed || !ctx?.harness || !ctx.harnessVersion || !ctx.probeRevision || ctx.model !== req.model) {
    throw new Error("Missing route evidence");
  }
  const subject = {
    driver: driver.id, adapterVersion: driver.version, mode, model: req.model,
    hostOS: ctx.hostOS, policy: ctx.policy, harness: ctx.harness, harnessVersion: ctx.harnessVersion
  };
  const report = verifyCapabilityEvidence(observed.record, observed.report, { subject, revision: ctx.probeRevision });
  if (report.outcome !== "exercised") throw new Error("The selected route is unobserved");
  return report;
}

/**
 * The contract's probe confirmation (`DriverContext.probeConfirmation`, contracts/probe-handoff.ts):
 * the supervisor's probe dispatcher attaches it to the ONE dispatch that measures this route,
 * and `verifiesProbeConfirmation` accepts it only for that live launcher issuance, route,
 * exact setting (model, effort, schema, options, cap) and output source. A copied or
 * self-asserted value conveys nothing. A verified confirmation admits a never-probed route's
 * setting and its structural rung for exactly that dispatch; nothing else is admitted.
 */
function confirmedProbe(driver: DriverVersion, mode: string, req: DispatchRequest, ctx?: DriverContext): boolean {
  if (!ctx?.probeConfirmation) return false;
  try { return verifiesProbeConfirmation(driver, mode, req, ctx); } catch { return false; }
}

export function dispatchRung(driver: DriverVersion, mode: string, req: DispatchRequest, ctx?: DriverContext,
  observed?: RungSelection): OutputSource {
  if (req.schema === undefined) return "text";
  if (confirmedProbe(driver, mode, req, ctx)) return ctx!.probeConfirmation!.outputSource;
  const dim = observedReport(driver, mode, req, ctx, observed).dimensions.structuredOutput;
  if (dim.state !== "observed") throw new Error("Missing output observation");
  return dim.value === "tool" ? "result-tool" : dim.value;
}

export function verifiedSettings(driver: DriverVersion, mode: string, req: DispatchRequest, ctx?: DriverContext,
  observed?: RungSelection): boolean {
  if (confirmedProbe(driver, mode, req, ctx)) return true;
  try {
    const { model, effortLevels } = observedReport(driver, mode, req, ctx, observed).dimensions;
    return model.state === "observed" && model.value === req.model &&
      effortLevels.state === "observed" && effortLevels.value.includes(req.effort);
  } catch { return false; }
}

/** Inspect the literal delivered request, including options incorporated after initial admission. */
export function deliveryFailure(req: DispatchRequest, ctx?: DriverContext, payload?: unknown): ErrorEnvelope | undefined {
  const body = [req.prompt, req.model, req.effort, req.options, req.attachments, req.schema ?? null, payload ?? null];
  if (ctx?.redactor?.admitArgs(body).kind === "admitted") return undefined;
  return makeErrorEnvelope({
    code: "credential-bearing-input", message: "Worker delivery could not be admitted verbatim.",
    remediation: "Provide the credential inspector and credential-free prompt, schema, and settings.", retriable: false
  });
}

function knownCategory(value: string): boolean {
  return !!value.trim() && !/^(unknown|unverified|untested|unavailable|unspecified)$/i.test(value.trim());
}

/** The supervisor's authorization binds one fallback peer to the admitted operation and grant. */
export function authorizedFallback(owner: Pick<AgentDriver, "launch" | "routeIdentity">,
  expectedPeer: string, req: DispatchRequest, ctx?: DriverContext): boolean {
  const auth = ctx?.fallbackAuthorization;
  const route = owner.routeIdentity;
  return !!auth && !!route && route.peer === expectedPeer && auth.peer === expectedPeer &&
    knownCategory(route.credentialSource) && route.credentialSource === auth.credentialSource &&
    knownCategory(route.billingPrincipal) && route.billingPrincipal === auth.billingPrincipal &&
    auth.launch === owner.launch && (auth.launch === "in-process" || establishedWorkerFor(req, expectedPeer)) &&
    req.runId === auth.runId && req.opId === auth.opId && req.stepId === auth.stepId && req.attemptId === auth.attemptId &&
    grantCanonicalString(req.grant) === grantCanonicalString(auth.grant);
}
