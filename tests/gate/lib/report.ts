// Gate-report assembly, the deterministic evidence digest, and the section 17.1
// emitter inventory (spec section 16; plan task T12).
//
// This module owns the EXACT output contract of `gate-report.json`: it maps the
// five gate results to the schema's `checks[]`, enumerates the delivered-vs-deferred
// emitters, resolves the revision / host / pins, and assembles the whole object so
// `scripts/gate.ts` can validate it with `validate('gate-report', obj)` BEFORE
// writing (fail closed). The `workRoot` is always a non-machine-specific placeholder
// (AGENTS.md: no committed machine path); the gate runner never writes the real
// absolute work-root path into the report.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { validate, formatErrors, type GateReport, type Phase0GateReport } from "@afw/schemas";
import { GATE_IDS } from "../../acceptance/lib/types.ts";
import type { GateResult } from "../../acceptance/lib/types.ts";

/** One element of the gate-report `checks` tuple. */
export type GateCheck = Phase0GateReport["checks"][number];

/** The independent-verification record carried in the report. */
export type IndependentVerification = GateReport["independentVerification"];

/**
 * The non-machine-specific placeholder written for `workRoot`. The real external
 * `AFW_WORK_ROOT` path is NEVER written into the committed-or-uploaded report
 * (AGENTS.md: no committed machine path).
 */
export const WORK_ROOT_PLACEHOLDER = "<AFW_WORK_ROOT>";

/**
 * The delivered-vs-deferred emitter / validator inventory of spec section 17.1,
 * enumerated so phase closure drops nothing silently. The gate-report schema
 * additionally requires `delivered` to contain `portable`+`opencode` and `deferred`
 * to contain `hermes`, `antigravity`, `pi`, `gemini`, `kimi`, `codex` and `skills`.
 */
export const EMITTERS = {
  delivered: ["portable", "opencode"],
  deferred: ["hermes", "antigravity", "pi", "gemini", "kimi", "codex", "skills"],
} as const;

/** The pinned versions / model ids from `scripts/pins.json`. */
export function readPins(repoRootPath: string): Record<string, unknown> {
  const raw = readFileSync(path.join(repoRootPath, "scripts", "pins.json"), "utf8");
  return JSON.parse(raw) as Record<string, unknown>;
}

/** The host string (os + version), never a filesystem path. */
export function hostString(): string {
  return `${os.type()} ${os.release()} ${os.arch()}`.trim();
}

/**
 * The passing revision (git HEAD sha). Prefers an explicit `AFW_GATE_REVISION`
 * override, then `git rev-parse HEAD`, then a direct read of `.git/HEAD`; it always
 * returns a non-empty string (the schema requires `minLength >= 1`).
 */
export function gitRevision(repoRootPath: string): string {
  const override = process.env.AFW_GATE_REVISION?.trim();
  if (override) return override;
  try {
    const res = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRootPath,
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    });
    const out = (res.stdout ?? "").trim();
    if (res.status === 0 && /^[0-9a-f]{7,64}$/i.test(out)) return out;
  } catch {
    /* fall through to the filesystem fallback */
  }
  try {
    const head = readFileSync(path.join(repoRootPath, ".git", "HEAD"), "utf8").trim();
    const ref = /^ref:\s*(.+)$/.exec(head);
    if (ref) {
      const refPath = path.join(repoRootPath, ".git", ref[1]!.trim());
      if (existsSync(refPath)) {
        const sha = readFileSync(refPath, "utf8").trim();
        if (sha) return sha;
      }
    } else if (/^[0-9a-f]{7,64}$/i.test(head)) {
      return head;
    }
  } catch {
    /* ignore */
  }
  return "unknown-revision";
}

/**
 * Map the five gate results to the schema `checks[]`, ordered G-A..G-E (exactly one
 * per id). A `reason` is REQUIRED when the outcome is `unsupported` (schema), and is
 * also carried for a `fail`; a passing check carries none.
 */
export function checksFromResults(results: readonly GateResult[]): GateCheck[] {
  return GATE_IDS.map((id): GateCheck => {
    const r = results.find((x) => x.id === id);
    if (!r) throw new Error(`gate-report assembly: missing result for ${id}`);
    const base = { id: r.id, outcome: r.outcome, evidenceLevel: "local-verified" as const };
    if (r.outcome === "unsupported") {
      return { ...base, reason: r.reason ?? `${id} unsupported` };
    }
    if (r.outcome === "fail") {
      return { ...base, reason: r.reason ?? `${id} failed` };
    }
    return base;
  });
}

/** A deterministic JSON serialization with recursively sorted object keys. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

/** The ordered evidence the digest is computed over. */
export interface EvidenceInputs {
  readonly boundaryPolicyVerified: boolean;
  readonly revision: string;
  readonly host: string;
  readonly pins: Record<string, unknown>;
  readonly checks: readonly GateCheck[];
}

/**
 * The DETERMINISTIC evidence digest, defined precisely so an independent reviewer
 * can bind to the exact same value. It is:
 *
 *   evidenceDigest = "sha256:" + SHA-256( stableStringify({
 *     revision,                                   // git HEAD sha
 *     host,                                       // os + version
 *     pins,                                       // the full scripts/pins.json object
 *     boundaryPolicyVerified,                     // offline probe, both drivers
 *     emitters: { delivered, deferred },          // the section 17.1 inventory
 *     checks: [ { id, outcome, reason|null } ]    // ordered G-A..G-E
 *   }) )
 *
 * where `stableStringify` sorts object keys recursively. It deliberately EXCLUDES
 * `workRoot` (a placeholder) and `independentVerification` (which binds to this
 * digest), so the digest is stable and non-circular.
 */
export function computeEvidenceDigest(e: EvidenceInputs): string {
  const orderedChecks = GATE_IDS.map((id) => {
    const c = e.checks.find((x) => x.id === id);
    if (!c) throw new Error(`evidence digest: missing check for ${id}`);
    return { id, outcome: c.outcome, reason: c.reason ?? null };
  });
  const canonical = stableStringify({
    revision: e.revision,
    host: e.host,
    pins: e.pins,
    boundaryPolicyVerified: e.boundaryPolicyVerified,
    emitters: { delivered: [...EMITTERS.delivered], deferred: [...EMITTERS.deferred] },
    checks: orderedChecks,
  });
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

/** The inputs needed to assemble the whole gate-report object. */
export interface AssembleParams {
  readonly boundaryPolicyVerified: boolean;
  readonly revision: string;
  readonly host: string;
  readonly pins: Record<string, unknown>;
  readonly checks: readonly GateCheck[];
  readonly independentVerification: IndependentVerification;
  readonly workRoot?: string;
}

/**
 * Assemble the whole gate-report object. The `evidenceDigest` is recomputed here
 * from the same ordered evidence, so it always matches `computeEvidenceDigest` over
 * the identical inputs. `workRoot` defaults to the non-machine-specific placeholder.
 */
export function assembleGateReport(p: AssembleParams): Phase0GateReport {
  if (p.checks.length !== 5) {
    throw new Error(`gate-report requires exactly 5 checks, got ${p.checks.length}`);
  }
  const digest = computeEvidenceDigest({
    revision: p.revision,
    host: p.host,
    pins: p.pins,
    boundaryPolicyVerified: p.boundaryPolicyVerified,
    checks: p.checks,
  });
  const checks = [...p.checks] as [GateCheck, GateCheck, GateCheck, GateCheck, GateCheck];
  return {
    revision: p.revision,
    evidenceDigest: digest,
    host: p.host,
    workRoot: p.workRoot ?? WORK_ROOT_PLACEHOLDER,
    pins: p.pins,
    emitters: { delivered: [...EMITTERS.delivered], deferred: [...EMITTERS.deferred] },
    checks,
    independentVerification: p.independentVerification,
  };
}

/** Validate the assembled report against the gate-report schema (fail closed). */
export function validateGateReport(report: GateReport): { ok: boolean; errors: string } {
  const result = validate("gate-report", report);
  return { ok: result.ok, errors: result.ok ? "" : formatErrors(result.errors) };
}
