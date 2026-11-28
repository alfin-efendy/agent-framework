// Declared effects and the annotations computed from them (spec section 6,
// "Contract registry").
//
// A tool declares what it does to the world as a set of effects. The MCP tool
// annotations a client sees are **computed** from those effects by a single,
// documented function here — never hand-set on the contract. One declaration is
// therefore the single source of truth, and the annotations cannot drift from
// what the tool actually does.

import { EFFECTS } from "./dialect.ts";

/** A single declared effect of a tool. */
export type Effect = (typeof EFFECTS)[number];

/**
 * The MCP tool annotations the kit emits. These mirror the standard MCP
 * `ToolAnnotations` hints, all derived from the declared effects.
 */
export interface ToolAnnotations {
  /** Human-readable title, carried on the annotations for client display. */
  readonly title: string;
  /** The tool makes no change to the world (its effects are at most `read`). */
  readonly readOnlyHint: boolean;
  /** The tool may perform a destructive update (it `write`s). */
  readonly destructiveHint: boolean;
  /** Repeating the call with the same arguments adds no further effect. */
  readonly idempotentHint: boolean;
  /** The tool reaches an open world of external entities (`network` or `spend`). */
  readonly openWorldHint: boolean;
}

/** True when `value` is one of the four known effect names. */
export function isEffect(value: string): value is Effect {
  return (EFFECTS as readonly string[]).includes(value);
}

/**
 * Normalize a declared effect list into a stable set: every entry must be a
 * known effect name, and duplicates collapse. Throws on an unknown effect so a
 * typo cannot silently produce the wrong annotations.
 */
export function normalizeEffects(effects: readonly string[]): Set<Effect> {
  const set = new Set<Effect>();
  for (const effect of effects) {
    if (!isEffect(effect)) {
      throw new Error(
        `Unknown effect "${effect}". Known effects: ${EFFECTS.join(", ")}.`,
      );
    }
    set.add(effect);
  }
  return set;
}

/**
 * Compute the MCP annotations for a tool from its title and declared effects.
 *
 * The mapping, stated once:
 *   - `readOnlyHint`  — the tool changes nothing: its effects are a subset of
 *                       `{read}` (no `write`, `network` or `spend`).
 *   - `destructiveHint` — the tool may destroy data: it declares `write`.
 *   - `idempotentHint` — repeating the call adds nothing: it neither `write`s
 *                       nor `spend`s (a repeated read or network read is free of
 *                       additional effect; a repeated write or spend is not).
 *   - `openWorldHint`  — the tool touches an open world: it `network`s or
 *                       `spend`s.
 */
export function computeAnnotations(
  title: string,
  effects: readonly string[],
): ToolAnnotations {
  const set = normalizeEffects(effects);
  const write = set.has("write");
  const network = set.has("network");
  const spend = set.has("spend");

  return {
    title,
    readOnlyHint: !write && !network && !spend,
    destructiveHint: write,
    idempotentHint: !write && !spend,
    openWorldHint: network || spend,
  };
}
