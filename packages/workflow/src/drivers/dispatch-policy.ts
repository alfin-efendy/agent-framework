import { makeErrorEnvelope, type ErrorEnvelope } from "@afw/mcp-kit";
import { verifyCapabilityEvidence } from "@afw/schemas";
import { establishedWorkerFor } from "../boundary/os-launcher.ts";
import { grantCanonicalString } from "../permissions/grant.ts";
import type { RungSelection } from "../structured/native.ts";
import type { AgentDriver, DispatchRequest, DriverContext, OutputSource } from "./types.ts";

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

export function dispatchRung(driver: DriverVersion, mode: string, req: DispatchRequest, ctx?: DriverContext,
  observed?: RungSelection): OutputSource {
  if (req.schema === undefined) return "text";
  const dim = observedReport(driver, mode, req, ctx, observed).dimensions.structuredOutput;
  if (dim.state !== "observed") throw new Error("Missing output observation");
  return dim.value === "tool" ? "result-tool" : dim.value;
}

export function verifiedSettings(driver: DriverVersion, mode: string, req: DispatchRequest, ctx?: DriverContext,
  observed?: RungSelection): boolean {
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
