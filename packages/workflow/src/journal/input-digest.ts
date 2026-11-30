import { createHash } from "node:crypto";
import type { JournalRecord } from "@afw/schemas";
import { canonicalGrant, type Grant } from "../permissions/grant.ts";

type Dispatch = Extract<JournalRecord, { kind: "dispatch"; format: string }>;
type Inputs = Pick<Dispatch, "driver" | "driverVersion" | "route" | "model" | "effort" | "prompt" | "options" | "outputSource"> & {
  readonly attachments: readonly string[];
  readonly worktree: { readonly baseCommit: string };
  readonly resolvedGrant: Grant;
  readonly assignment?: Pick<NonNullable<Dispatch["assignment"]>, "branch" | "permitted" | "checker">;
  readonly recovery?: Dispatch["recovery"];
};

function canonical(_key: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const item = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
}

/** Compute the reusable input identity separately from dispatch generation and logical position. */
export function dispatchInputDigest(argsIdentity: string, d: Inputs): string {
  const a = d.assignment;
  const inputs = {
    argsIdentity, prompt: d.prompt, attachments: d.attachments, options: d.options, outputSource: d.outputSource,
    driver: d.driver, driverVersion: d.driverVersion, route: d.route, model: d.model, effort: d.effort,
    worktreeBase: d.worktree.baseCommit, grant: canonicalGrant(d.resolvedGrant),
    assignment: a ? { branch: a.branch, checker: a.checker, permitted: a.permitted } : null,
    routeEvidence: d.recovery ? { probeId: d.recovery.probeId, reportDigest: d.recovery.reportDigest, mapping: d.recovery.mapping } : null,
  };
  return "sha-256:" + createHash("sha256").update(JSON.stringify(inputs, canonical), "utf8").digest("hex");
}
