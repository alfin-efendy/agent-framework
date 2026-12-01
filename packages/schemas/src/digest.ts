// The canonical evidence digest: ordered JSON arrays and recursively sorted object
// keys define the signed bytes. Shared by the evidence verifiers and the Phase-1 gate
// vocabulary so neither re-implements the canonical form.

import { createHash } from "node:crypto";

/** Ordered JSON arrays and recursively sorted object keys define the signed bytes. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map(key =>
    JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}

/** `sha-256:<hex>` over the canonical form. */
export function evidenceDigest(value: unknown): string {
  return "sha-256:" + createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** True for a `sha-256:<64 hex>` digest string. */
export function isEvidenceDigest(value: unknown): value is string {
  return typeof value === "string" && /^sha-256:[a-f0-9]{64}$/.test(value);
}
