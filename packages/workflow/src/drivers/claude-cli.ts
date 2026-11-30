// The `claude-cli` driver (spec sections 9.1, 9.7).
//
// Drives `claude -p --output-format stream-json --verbose` with the native
// `--json-schema` flag and decodes the structured result from the terminal
// message of the stream. The accepted output source is `native`. The exact CLI
// flags are confirmed by the capability probe at implementation (section 9.2);
// the real transport is exercised on the Windows runner (T11), while the unit
// tests drive the parsing and host validation through a scripted transport so
// they stay offline and deterministic.
//
// The host always validates the decoded value against the author's original
// schema (section 9.7), whatever the driver decoded.

import { makeErrorEnvelope } from "@afw/mcp-kit";
import type { CapabilityRecord } from "@afw/schemas";
import { claudeCliTemplate } from "../capability.ts";
import {
  decodeNativeTerminal,
  parseStreamJson,
} from "../structured/native.ts";
import { adaptToPortableDialect, InvalidAuthorSchemaError, validateAgainstAuthorSchema } from "../structured/author-schema.ts";
import type {
  AgentDriver,
  CancelResult,
  DispatchRequest,
  DriverContext,
  Settlement,
} from "./types.ts";

/** The seam through which the driver runs the `claude` CLI. */
export interface ClaudeTransport {
  /**
   * Whether this transport performs a REAL OS process launch (`os-process`) or is a
   * scripted/in-process stand-in (`scripted`). The driver reports `in-process` only
   * for a `scripted` transport; any other transport (including one that omits this)
   * is treated as a real launch, so a real spawner can never be mistaken for a
   * scripted one (review T11 finding B1).
   */
  readonly launch?: "os-process" | "scripted";
  /** Run the CLI with the given argv; return the stream-json stdout and exit code. */
  run(args: readonly string[], req: DispatchRequest): Promise<{ stdout: string; code: number }>;
}

/** Build the argv for one dispatch (`-p` print mode, stream-json, native schema). */
export function buildClaudeArgs(req: DispatchRequest): string[] {
  const args = [
    "-p",
    req.prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    req.model,
  ];
  // A schema is present whenever the author supplied one (an object OR a boolean
  // JSON Schema); `false` is a real schema that admits no value, distinct from an
  // absent schema, so presence is tested with `!== undefined`, never truthiness.
  if (req.schema !== undefined) {
    const portable = adaptToPortableDialect(req.schema);
    if (!portable.ok) throw new InvalidAuthorSchemaError("schema cannot be expressed by the native dialect");
    args.push("--json-schema", JSON.stringify(portable.schema));
  }
  return args;
}

/** The `claude-cli` driver: native structured output over the stream-json stream. */
export class ClaudeCliDriver implements AgentDriver {
  readonly id = "claude-cli";
  readonly version = "0.0.0";
  /**
   * Real OS launch unless the transport is explicitly scripted. The supervisor uses
   * this to refuse a real dispatch when no verified OS confinement is established.
   */
  readonly launch: "os-process" | "in-process";
  private readonly transport: ClaudeTransport;

  constructor(transport: ClaudeTransport) {
    this.transport = transport;
    this.launch = transport.launch === "scripted" ? "in-process" : "os-process";
  }

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return claudeCliTemplate(ctx.hostOS, ctx.model);
  }

  async dispatch(req: DispatchRequest): Promise<Settlement> {
    let args: string[];
    try {
      args = buildClaudeArgs(req);
    } catch (err) {
      if (!(err instanceof InvalidAuthorSchemaError)) throw err;
      return this.failure(req, makeErrorEnvelope({
        code: "unsupported-native-schema", message: err.message,
        remediation: "select a route supporting the authored schema", retriable: false,
      }));
    }
    const { stdout, code } = await this.transport.run(args, req);
    if (code !== 0) {
      return this.failure(
        req,
        makeErrorEnvelope({
          code: "claude-cli-nonzero-exit",
          message: `the claude CLI exited with code ${code}`,
          remediation: "inspect the CLI output and re-run the dispatch",
          retriable: true,
        }),
      );
    }

    const hasSchema = req.schema !== undefined;
    const events = parseStreamJson(stdout);
    // Schema-bearing calls decode the terminal `structured_output`; schema-less
    // calls decode the terminal `result` text. Either way a successful terminal
    // event is required.
    const decode = decodeNativeTerminal(events, { hasSchema });
    if (!decode.ok) {
      return this.failure(
        req,
        makeErrorEnvelope({
          code: "native-decode-failed",
          message: `could not decode a native result: ${decode.reason}`,
          remediation:
            "ensure the schema was accepted and a successful terminal result was emitted",
          retriable: true,
        }),
      );
    }

    // Host-validate the decoded value against the author's original schema.
    if (hasSchema) {
      const validation = validateAgainstAuthorSchema(req.schema, decode.value);
      if (!validation.ok) {
        return this.failure(
          req,
          makeErrorEnvelope({
            code: "native-result-invalid",
            message: `the native structured result failed host validation: ${validation.error}`,
            remediation: "tighten the prompt or schema so the result conforms",
            retriable: true,
          }),
        );
      }
      return this.success(req, validation.value, decode.nativeSessionId);
    }
    return this.success(req, decode.value, decode.nativeSessionId);
  }

  private success(req: DispatchRequest, value: unknown, sessionId?: string): Settlement {
    return {
      opId: req.opId,
      outcome: "value",
      value,
      usage: { driver: "claude-cli" },
      sideEffect: "none",
      outputSource: "native",
      ...(sessionId ? { nativeSessionId: sessionId } : {}),
      raw: { driver: "claude-cli" },
    };
  }

  private failure(req: DispatchRequest, failure: ReturnType<typeof makeErrorEnvelope>): Settlement {
    return {
      opId: req.opId,
      outcome: "failure",
      failure,
      usage: { driver: "claude-cli" },
      sideEffect: "none",
      outputSource: "native",
      raw: { driver: "claude-cli", failure: true },
    };
  }

  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

/** A scripted transport for offline tests: returns a fixed stream-json stdout. */
export class ScriptedClaudeTransport implements ClaudeTransport {
  /** Scripted: no real process is launched, so the driver counts as in-process. */
  readonly launch = "scripted" as const;
  readonly calls: { args: string[]; prompt: string }[] = [];
  private readonly reply: (req: DispatchRequest) => { stdout: string; code: number };

  constructor(reply: (req: DispatchRequest) => { stdout: string; code: number }) {
    this.reply = reply;
  }

  async run(
    args: readonly string[],
    req: DispatchRequest,
  ): Promise<{ stdout: string; code: number }> {
    this.calls.push({ args: [...args], prompt: req.prompt });
    return this.reply(req);
  }
}
