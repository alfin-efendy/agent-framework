// The fail-closed shape of every trusted measurement source behind the GATE-2 dimension
// instruments (plan phase-1-wave-6-7 section 5 "Dimensions", section 1.1 item 1; spec
// 12.2 and 14; Round C W67-INSTR).
//
// A source READING is either the fact the runtime's own component recorded, or an
// ABSENCE that names exactly why the fact cannot be read on this route:
//   - `prerequisite`: a runner or operator item from the closed provisioning vocabulary is
//     missing (for example `operator.live-spend-consent` or `harness.<h>.installed`). The
//     composition reports it as a withheld prerequisite, never as a pass;
//   - `implementation`: the trusted source itself is not provided yet — a component this
//     unit or another owner must still deliver (the owner and the exact seam are named). By
//     spec 14 a missing implementation is a FAILURE, never `unsupported`.
// An instrument that meets an absence throws `InstrumentSourceUnavailable`, which the
// dimension derivation classifies (a failed control for a missing implementation, the
// schema's `unsupported` entry with the named prerequisites for a missing prerequisite).
// A prerequisite outside the vocabulary is never accepted: it is reclassified as a missing
// implementation (plan section 2 rule 2), so an "honest unsupported" can never hide a gap.

import { canonicalPrerequisites, isProvisioningItemId, type ProvisioningItemId } from "@afw/schemas";

/** The fifteen production instrument keys (`DimensionInstruments` of the GATE-2 exercisers). */
export const INSTRUMENT_KEYS = Object.freeze([
  "structuredOutput", "model", "effortLevels", "usageAccounting", "hardCallCap", "hostTurnFeed", "cancellation",
  "sessionResume", "recoveryMapping", "mcpInjectionScope", "enforcement", "interaction", "hostChat", "routeBinding", "tools",
] as const);

/** One production instrument key. */
export type InstrumentKey = typeof INSTRUMENT_KEYS[number];

/** Why a trusted fact cannot be read on this route. */
export type SourceAbsence =
  | {
    readonly kind: "prerequisite";
    /** The missing vocabulary items, canonical order (at least one). */
    readonly prerequisites: readonly ProvisioningItemId[];
    readonly detail: string;
  }
  | {
    readonly kind: "implementation";
    /** The unit that owns the missing source (for example `W6-WIRE-C`, `W6-OSB-B`, `contract`). */
    readonly owner: string;
    /** The exact seam or export that is missing (for example `probeOperationDispatcher(attempt)`). */
    readonly seam: string;
    readonly detail: string;
  };

/** A trusted fact, or the exact reason it is absent. */
export type InstrumentReading<T> =
  | { readonly available: true; readonly fact: T }
  | { readonly available: false; readonly absence: SourceAbsence };

/** A present fact. */
export function sourceFact<T>(fact: T): InstrumentReading<T> {
  return Object.freeze({ available: true as const, fact });
}

/** A missing trusted source (the owner and the exact seam named). */
export function implementationAbsence(owner: string, seam: string, detail: string): SourceAbsence {
  if (![owner, seam, detail].every((part) => typeof part === "string" && part.trim() !== "")) {
    throw new TypeError("a missing implementation names its owner, its seam and a detail");
  }
  return Object.freeze({ kind: "implementation" as const, owner, seam, detail });
}

/**
 * Missing runner or operator prerequisites. Every id must be a vocabulary id; an empty
 * or out-of-vocabulary list is reclassified as a missing implementation (rule 2.2).
 */
export function prerequisiteAbsence(prerequisites: readonly string[], detail: string): SourceAbsence {
  if (prerequisites.length === 0 || !prerequisites.every(isProvisioningItemId)) {
    return implementationAbsence("contract", "the provisioning vocabulary",
      `an absence named no vocabulary prerequisite (${prerequisites.join(", ") || "none"}): ${detail}`);
  }
  return Object.freeze({ kind: "prerequisite" as const, prerequisites: Object.freeze(canonicalPrerequisites(prerequisites)), detail });
}

/** An absent fact. */
export function sourceAbsent<T = never>(absence: SourceAbsence): InstrumentReading<T> {
  return Object.freeze({ available: false as const, absence });
}

/** One line naming an absence (used in failed-control reasons and witnesses). */
export function describeAbsence(absence: SourceAbsence): string {
  return absence.kind === "prerequisite"
    ? `missing prerequisite(s) ${absence.prerequisites.join(", ")}: ${absence.detail}`
    : `missing implementation (${absence.owner}: ${absence.seam}): ${absence.detail}`;
}

const raised = new WeakSet<object>();

/**
 * The typed error an instrument throws when one of its trusted sources is absent. The
 * dimension derivation recognises it (`isInstrumentSourceUnavailable`) and records the
 * absence exactly; any other error is an instrument failure.
 */
export class InstrumentSourceUnavailable extends Error {
  readonly instrument: InstrumentKey;
  readonly absence: SourceAbsence;

  constructor(instrument: InstrumentKey, absence: SourceAbsence) {
    if (!(INSTRUMENT_KEYS as readonly string[]).includes(instrument)) throw new TypeError(`not an instrument key: ${String(instrument)}`);
    // A prerequisite absence is re-validated: only vocabulary ids survive (rule 2.2).
    const checked = absence.kind === "prerequisite" ? prerequisiteAbsence(absence.prerequisites, absence.detail) : absence;
    super(`the ${instrument} instrument cannot read its trusted source: ${describeAbsence(checked)}`);
    this.name = "InstrumentSourceUnavailable";
    this.instrument = instrument;
    this.absence = checked;
    raised.add(this);
  }
}

/** True only for an `InstrumentSourceUnavailable` this module constructed. */
export function isInstrumentSourceUnavailable(value: unknown): value is InstrumentSourceUnavailable {
  return typeof value === "object" && value !== null && raised.has(value) && value instanceof InstrumentSourceUnavailable;
}

/** The fact of a reading, or throw `InstrumentSourceUnavailable` with its exact absence. */
export function requireSource<T>(instrument: InstrumentKey, reading: InstrumentReading<T>): T {
  if (reading.available) return reading.fact;
  throw new InstrumentSourceUnavailable(instrument, reading.absence);
}

/** Throw the absence of an optional seam: `undefined` becomes the named missing implementation. */
export function requireSeam<T>(instrument: InstrumentKey, seam: T | undefined, owner: string, name: string, detail: string): T {
  if (seam !== undefined && seam !== null) return seam;
  throw new InstrumentSourceUnavailable(instrument, implementationAbsence(owner, name, detail));
}
