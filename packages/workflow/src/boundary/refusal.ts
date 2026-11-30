import { makeErrorEnvelope } from "@afw/mcp-kit";
import type { ErrorEnvelope } from "@afw/schemas";

export class TransportBoundaryError extends Error {
  constructor(readonly envelope: ErrorEnvelope) {
    super(envelope.message);
    this.name = "TransportBoundaryError";
  }
}
export function refuseTransport(code: string, reason: string): never {
  throw new TransportBoundaryError(makeErrorEnvelope({ code, message: reason, remediation: reason, retriable: false }));
}
