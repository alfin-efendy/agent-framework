import type { SourceReading } from "../contracts/admission.ts";

/** Only the host integration can attest to its active turn and authenticate its meter readings. */
export interface ObservedTurnFeed {
  observeTurn(): { readonly identity: string; readonly observationRef: string };
  authenticate(evidence: unknown, identity: string): SourceReading & { readonly turnIdentity: string };
}
