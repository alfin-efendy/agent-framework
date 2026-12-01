import type { ErrorEnvelope } from "@afw/schemas";

/** A typed control-channel error. */
export class ControlError extends Error {
  constructor(readonly envelope: ErrorEnvelope) {
    super(envelope.message);
    this.name = "ControlError";
  }
}
