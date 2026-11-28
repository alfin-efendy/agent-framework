// The non-secret MCP protocol/version header record (spec section 7, "Stdio
// header record").
//
// When a host launches this server over stdio and begins the MCP initialization
// handshake, it sends the protocol version it speaks and its own client identity
// (name and version). This module treats that triple as the server's view of the
// non-secret "MCP protocol/version header", records it to a work-root record path
// so a loader-contract fixture (spec section 5.2) and G-A can assert what the host
// delivered, and REFUSES a credential-shaped value: the header is non-secret by
// contract, so a value shaped like a bearer token, a JSON Web Token, multiline
// private-key material or another opaque high-entropy secret is a contract
// violation.
//
// Two defensive rules this module holds to:
//   - ONLY the required fields (the protocol version and the client name/version)
//     are persisted, and only after their shapes are validated. Any unexpected
//     metadata the host smuggled alongside is INSPECTED for a credential but is
//     never written to disk; a refusal names a fixed diagnostic label, never the
//     host-controlled key or the raw value.
//   - Every write resolves the required external work root and its physical
//     destination (following existing symlinks/junctions) first; a record path
//     that escapes the work root is refused, so a relative or symlinked override
//     can never write into the checkout or off the work root.
//
// The record path is derived from the required external work root
// (`AFW_WORK_ROOT`) via the environment contract in `scripts/env-bootstrap.ts`, so
// no machine-specific absolute path is ever committed, and a credential is never
// written to disk, even to the external work root (AGENTS.md: commit/record no
// secret).

import { mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";

/**
 * The normalized non-secret header persisted for one observed handshake. ONLY the
 * required protocol and client-identity fields are kept; no host-controlled extra
 * metadata is ever persisted.
 */
export interface McpHeader {
  /** The MCP protocol version the host speaks (e.g. a dated version string). */
  readonly protocolVersion: string;
  /** The host's own client identity. */
  readonly client: {
    readonly name: string;
    readonly version: string;
  };
}

/**
 * A header as observed from the raw `initialize` params: the required fields plus
 * the VALUES of any unexpected metadata entries. The extra values are carried only
 * so they can be inspected for a credential; they are never persisted and their
 * host-controlled keys are never retained.
 */
export interface ObservedHeader extends McpHeader {
  /** Unexpected metadata values (inspected for a credential, never persisted). */
  readonly extras: readonly string[];
}

/** One header field whose value was refused. The field is a fixed label. */
export interface RefusedHeaderValue {
  /**
   * A fixed diagnostic label for the refused field: one of `protocolVersion`,
   * `client.name`, `client.version`, or `metadata` for any unexpected entry. It is
   * never a host-controlled key and never carries the refused value.
   */
  readonly field: "protocolVersion" | "client.name" | "client.version" | "metadata";
  /** Why the value was refused (value-free; never carries the credential). */
  readonly reason: string;
}

/** The record written to the work root for one observed header. */
export interface HeaderRecord {
  /** True when no header value was credential-shaped or malformed. */
  readonly accepted: boolean;
  /** ISO-8601 timestamp of when the header was recorded. */
  readonly recordedAt: string;
  /** The normalized header; refused values are redacted, never written verbatim. */
  readonly header: McpHeader;
  /** The refused header values, if any (value-free, fixed labels). */
  readonly refused: readonly RefusedHeaderValue[];
}

const REDACTED = "[refused: credential-shaped header value]";

/** The maximum length of an accepted non-secret header value. */
const MAX_HEADER_VALUE_LENGTH = 256;

/**
 * True when `value` is shaped like a credential rather than a protocol version or
 * a plain client identity. The detection is by VALUE SHAPE, not by any provider
 * or brand name: an authorization scheme carrying a token, a JSON Web Token, a
 * long high-entropy opaque token, multiline private-key material, or a
 * credential-named assignment embedded in the value. A dotted version string, a
 * semantic version and a plain host name are all left untouched.
 */
export function looksLikeCredential(value: string): boolean {
  const v = value.trim();
  if (v.length === 0) return false;
  // Multiline material (e.g. a PEM private key) is never a version or identity.
  if (/[\r\n]/.test(v)) return true;
  // A PEM / key block marker.
  if (/-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----/.test(v)) return true;
  // An authorization scheme followed by a token (e.g. a bearer or basic value).
  if (/^(?:bearer|basic|digest|token)\s+\S{6,}/i.test(v)) return true;
  // A JSON Web Token: three base64url segments separated by dots.
  if (/^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(v)) return true;
  // A long, high-entropy opaque token: 24+ unbroken chars mixing letters and digits.
  if (/^[A-Za-z0-9+/=_-]{24,}$/.test(v) && /[A-Za-z]/.test(v) && /[0-9]/.test(v)) return true;
  // A credential-named assignment embedded in the value.
  if (
    /(?:api[_-]?key|secret|access[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|password|passwd|private[_-]?key)\s*[:=]\s*\S+/i.test(
      v,
    )
  ) {
    return true;
  }
  return false;
}

/**
 * The reason a required-field value must be refused, or `undefined` when its shape
 * is acceptable. A required non-secret header value is a short, single-line,
 * printable token; a credential-shaped, control-character-bearing or oversized
 * value is refused and redacted.
 */
function requiredFieldRefusal(value: string): string | undefined {
  if (looksLikeCredential(value)) return "credential-shaped value in a non-secret header";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return "control characters in a non-secret header value";
  }
  if (value.length > MAX_HEADER_VALUE_LENGTH) {
    return "oversized value in a non-secret header";
  }
  return undefined;
}

/** Read a string field off an untrusted object, or `""` when absent/non-string. */
function str(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === "string" ? v : "";
}

/**
 * Extract the observed header from the raw `initialize` request params a host
 * sent. Reads `protocolVersion` and `clientInfo` (name/version) as the required
 * fields, and gathers the VALUES of any extra entries on `clientInfo` and any
 * string entries under `_meta` as `extras`, so a credential smuggled into an
 * unexpected field is still inspected (and refused) even though it is never kept.
 */
export function extractHeader(params: unknown): ObservedHeader {
  const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
  const clientInfo = (p["clientInfo"] && typeof p["clientInfo"] === "object"
    ? p["clientInfo"]
    : {}) as Record<string, unknown>;

  const extras: string[] = [];
  for (const [k, value] of Object.entries(clientInfo)) {
    if (k === "name" || k === "version") continue;
    if (typeof value === "string") extras.push(value);
  }
  const meta = p["_meta"];
  if (meta && typeof meta === "object") {
    for (const value of Object.values(meta as Record<string, unknown>)) {
      if (typeof value === "string") extras.push(value);
    }
  }

  return {
    protocolVersion: str(p, "protocolVersion"),
    client: { name: str(clientInfo, "name"), version: str(clientInfo, "version") },
    extras,
  };
}

/**
 * The header fields whose values must be refused (value-free results, fixed
 * labels). Each required field is validated for shape; any unexpected metadata
 * value is inspected for a credential and, if one is found, refused under the
 * single fixed `metadata` label — never the host key, never the raw value.
 */
export function evaluateHeader(header: ObservedHeader): RefusedHeaderValue[] {
  const refused: RefusedHeaderValue[] = [];
  const required: { field: RefusedHeaderValue["field"]; value: string }[] = [
    { field: "protocolVersion", value: header.protocolVersion },
    { field: "client.name", value: header.client.name },
    { field: "client.version", value: header.client.version },
  ];
  for (const { field, value } of required) {
    const reason = requiredFieldRefusal(value);
    if (reason) refused.push({ field, reason });
  }
  if (header.extras.some((value) => looksLikeCredential(value))) {
    refused.push({
      field: "metadata",
      reason: "credential-shaped value in an unexpected non-secret header entry",
    });
  }
  return refused;
}

/** Return a copy of the required header with every refused field's value redacted. */
function redactHeader(header: McpHeader, refused: readonly RefusedHeaderValue[]): McpHeader {
  const refusedFields = new Set(refused.map((r) => r.field));
  const redact = (field: RefusedHeaderValue["field"], value: string): string =>
    refusedFields.has(field) ? REDACTED : value;
  return {
    protocolVersion: redact("protocolVersion", header.protocolVersion),
    client: {
      name: redact("client.name", header.client.name),
      version: redact("client.version", header.client.version),
    },
  };
}

/** Options for `recordMcpHeader`. */
export interface RecordOptions {
  /**
   * An exact file path to write the record to, instead of the default work-root
   * path. It is still resolved against the required work root and refused if its
   * physical destination escapes it.
   */
  readonly recordPath?: string;
  /** A short name used to derive the default work-root record path. */
  readonly name?: string;
}

/** Sanitize a record name into a safe single path segment. */
function safeName(name = "session"): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "-");
}

/** Split an absolute path into its whole components (drive included on Windows). */
function components(p: string): string[] {
  return resolve(p)
    .split(/[\\/]+/)
    .filter((s) => s.length > 0);
}

/**
 * True when `child` IS `parent` or a descendant of it, compared by WHOLE path
 * components (case-insensitively on Windows). A component-wise test never mistakes
 * a sibling whose name merely begins with the parent's name for an inside path.
 */
function isContained(parent: string, child: string): boolean {
  const pc = components(parent);
  const cc = components(child);
  if (cc.length < pc.length) return false;
  const fold = process.platform === "win32";
  for (let i = 0; i < pc.length; i++) {
    const a = fold ? pc[i]!.toLowerCase() : pc[i]!;
    const b = fold ? cc[i]!.toLowerCase() : cc[i]!;
    if (a !== b) return false;
  }
  return true;
}

/**
 * Resolve the physical destination of `target`: the real path of its nearest
 * EXISTING ancestor (so an existing symlink or junction anywhere on the path is
 * followed) joined with the not-yet-created remainder. This is what the file would
 * physically become if created, which is what containment must be checked against.
 */
function physicalDestination(target: string): string {
  let current = resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(target);
      tail.push(basename(current));
      current = parent;
    }
  }
}

/**
 * The default work-root record path, derived from `AFW_WORK_ROOT`. Resolving the
 * work root fails closed when the variable is unset, resolves inside the
 * repository, or resolves onto the system drive.
 */
export function defaultHeaderRecordPath(name = "session"): string {
  const { workRoot } = resolveWorkRoot();
  return join(workRoot, "records", "mcp-headers", `${safeName(name)}.json`);
}

/**
 * Resolve and validate the destination for a record write. The required work root
 * is resolved for every write; an explicit `recordPath` is accepted only when its
 * physical destination (existing symlinks/junctions followed) is contained within
 * the work root, so an override can never escape it. Throws (fails closed) on any
 * destination outside the work root.
 */
function resolveRecordDestination(options: RecordOptions): string {
  const { workRoot } = resolveWorkRoot();
  if (options.recordPath === undefined) {
    return join(workRoot, "records", "mcp-headers", `${safeName(options.name)}.json`);
  }
  const target = resolve(options.recordPath);
  const physical = physicalDestination(target);
  if (!isContained(workRoot, physical)) {
    throw new Error(
      `header record path must resolve INSIDE the work root (${workRoot}), but ` +
        `${target} resolves to ${physical}, which is outside it. Refusing to write ` +
        `(fail closed).`,
    );
  }
  return target;
}

/**
 * Evaluate a header, write the record to a work-root-contained record path
 * (creating the directory), and return it. A credential-shaped or malformed value
 * makes the record `accepted: false` with the offending field named by a fixed
 * label and its value redacted — the header is refused, never used, and the
 * credential is never written to disk. A destination outside the work root, or a
 * write that fails, throws (so the caller can refuse the handshake).
 */
export function recordMcpHeader(header: ObservedHeader, options: RecordOptions = {}): HeaderRecord {
  const refused = evaluateHeader(header);
  const accepted = refused.length === 0;
  const required: McpHeader = {
    protocolVersion: header.protocolVersion,
    client: { name: header.client.name, version: header.client.version },
  };
  const record: HeaderRecord = {
    accepted,
    recordedAt: new Date().toISOString(),
    header: accepted ? required : redactHeader(required, refused),
    refused,
  };
  // Resolve (and bound) the destination BEFORE creating anything.
  const path = resolveRecordDestination(options);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return record;
}
