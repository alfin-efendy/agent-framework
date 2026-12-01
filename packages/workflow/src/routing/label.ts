// Routing-label and observed-model grammars (spec sections 6.1, 6.5 and 11).
//
// A routing LABEL names one entry of the trusted routing configuration: a project
// profile, a route-table entry or a pinned model id (which may be provider-qualified,
// `provider/model`, or harness-qualified, `harness:model`). The cross-model `peer`
// option carries such a label: the static preflight admits only ONE string literal
// matching this grammar, written in a plain `agent()` options literal (a malformed,
// referenced, assembled, wrapped or conditional one is rejected before the module is
// evaluated), the sandbox re-checks the grammar at the call site, and the trusted
// resolver maps the label to a model family.
//
// An OBSERVED model id is the model a transport itself reported for a turn (its init,
// session or terminal evidence). It is metadata copied from the transport, so its
// grammar is deliberately permissive (any printable run without whitespace), but it
// is bounded and never contains whitespace or control characters.

/** A routing label: a letter or digit, then letters, digits and `._:/@+-`; at most 128 characters. */
export const ROUTING_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/** True only for a well-formed routing label (a string matching `ROUTING_LABEL_PATTERN`). */
export function isRoutingLabel(value: unknown): value is string {
  return typeof value === "string" && ROUTING_LABEL_PATTERN.test(value);
}

/** A transport-observed model id: 1 to 256 characters with no whitespace and no control character. */
export const OBSERVED_MODEL_PATTERN = /^[^\s\u0000-\u001f\u007f]{1,256}$/;

/** True only for a well-formed transport-observed model id. */
export function isObservedModelId(value: unknown): value is string {
  return typeof value === "string" && OBSERVED_MODEL_PATTERN.test(value);
}
