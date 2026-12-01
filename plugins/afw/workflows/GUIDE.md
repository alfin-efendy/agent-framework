# The pattern library — saved workflows and authoring guidance

This directory ships the seven saved pattern-library workflows (spec section 11).
Each pattern is a real `workflow()` script written against the Phase 1 script API
(spec section 4), with a documented output contract. Every script is deterministic
against a scripted in-process driver (the `fake` driver): given the same inputs and
the same worker replies it returns the same value, so the patterns are reproducible,
reviewable and safe to replay.

A saved workflow is plain data: a `workflow.js` script plus a `WORKFLOW.md` note. It
is not installed on its own in Phase 1 (routing and entrypoints arrive in Phase 3);
it is the composable, verified building block the later phases load and the runtime
runs in the QuickJS-NG sandbox behind the OS execution boundary.

## The seven patterns

| Pattern | Directory | What it does |
|---------|-----------|--------------|
| Adversarial verify | `adversarial-verify/` | A producer makes a candidate; an independent adversary tries to break it; acceptance never rests on the producer's own claim. |
| Perspective-diverse verify | `perspective-diverse-verify/` | Several reviewers examine the same work through distinct lenses in parallel; the work is accepted only when every lens accepts. |
| Judge panel | `judge-panel/` | A panel of judges votes on a candidate; the decision is the panel's quorum, not any single judge. |
| Loop until dry | `loop-until-dry/` | A worker finds-and-fixes in bounded rounds until it reports nothing left, the round cap is hit, or the budget would run out. |
| Completeness critic | `completeness-critic/` | A critic checks a draft against a required checklist; one bounded revision closes the gaps; the result reports whether the draft is complete. |
| Cross-model validate | `cross-model-validate/` | A producer and a reviewer of **different model families** validate a result; same-family selections are refused before any dispatch. |
| Advisor-executor | `advisor-executor/` | An advisor (read-only) proposes a plan; a separate executor carries it out; advice and effect are kept apart. |

## The two binding discipline rules (spec section 11)

These are not optional conveniences; they are what makes the patterns trustworthy.

1. **Acceptance of a produced effect rests on a trusted, supervisor-run checker over
   the committed result — never on a worker's claim.** A worker (producer, adversary,
   judge, critic or executor) may *report* a verdict, but a reported verdict is
   evidence of an opinion, not of a fact. Adversarial verify and advisor-executor
   therefore separate the worker's self-claim from the decision: the decision is driven
   by an independent check. When a pattern accepts a committed change, the real
   acceptance is the runtime's pinned checker over the committed diff (spec section 7.4)
   — bind it by selecting a playbook whose evidence level is `verified`, so the
   supervisor runs the checker and the worker never certifies its own effect. The
   checker's receipt must be bound to the **exact** commit under review: acceptance
   requires a passing receipt *for that candidate*, so a pass receipt for a different or
   stale commit is not accepted. These scripts encode the "never trust the self-claim"
   shape; the trusted checker is the runtime's, and it is exercised end-to-end on real
   writers in GATE-3.

2. **Cross-model validate requires the producer and reviewer to be different model
   families, and the reviewer receives only the independently checked evidence
   projection.** Families are resolved by the **trusted runtime**, never from a registry
   the caller passes in `args` or a family a worker asserts for itself. The producing
   call declares its reviewer as a cross-model `peer`, so the trusted side refuses a
   same-/missing-family pair *before any dispatch* (zero agent calls). The `peer` is one
   string-literal routing label (a profile, route or pinned-model name) written in the
   call's plain options literal; every other form is refused before the script runs (see
   "Writing `agent()` options" below). After dispatch the runtime stamps each delivered
   reply with `__resolvedFamily`, `__observedFamily` and `__observedModel` — the family
   and model the transport itself reported for that turn (spec sections 3.1 and 11); the
   script requires each observed family to match its resolution and fails closed on an
   absent or empty stamp, so a substituted model is not accepted. The live run with two real model
   families and its same-family negative control run in GATE-3 (wave 6). The reviewer is
   handed the producer's result through the ordinary delivery path, which passes the
   credential-redaction boundary (spec section 13.1), so the reviewer only ever sees the
   credential-free, checked projection — on direct delivery and on replay.

## Naming: capabilities and tiers, never model versions

Every role is named by a **capability or tier** supplied in the workflow's `args` —
for example a reviewing lens, a "deep" or "fast" tier, or a model family — and passed
to `agent()` through the `profile` option. No script names a concrete model version,
a vendor product or a reference project. This keeps a saved workflow portable across
harnesses and stable as the underlying models change (program design D16).

A cross-model pair is the one exception to selecting roles from `args`. Its `peer` must
be a literal the preflight can prove (below), so a call that declares a `peer` names
both of its roles with fixed literal labels: cross-model validate uses `producer` and
`reviewer`. The trusted routing configuration (the project profiles, the route table or
a pinned model) decides which models answer to those labels, so neither the caller's
`args` nor a worker can redirect the pair.

## Writing `agent()` options — the supported forms

Before the script is evaluated, the static preflight (spec section 4.2) proves what
each `agent()` call can declare as its cross-model `peer` (spec section 11). It accepts
only these forms for the options (the second argument):

- **No options:** `agent(prompt)`.
- **A plain options literal written directly as the second argument:**
  `agent(prompt, { phase: 'Scan', profile: role, schema: SCHEMA })`. Every member is a
  data property `key: value` or a shorthand `key` whose key is written plainly (a name,
  a quoted string or a number), or a spread of an inline plain options literal
  (`{ ...{ timeoutMs: 120 }, phase: 'Scan' }`). Option values other than `peer` may be
  any permitted expression.
- **A conditional or parenthesised choice between plain options literals:**
  `agent(prompt, last ? { phase: 'Check' } : {})`.

A `peer` is declared at most once, as one string literal holding a routing label,
directly in the plain options literal written as the second argument — never inside a
spread, a conditional choice or parentheses, so it is never merged or chosen at
runtime: `{ profile: 'producer', peer: 'reviewer' }`.

The preflight refuses an `agent()` call before evaluation, so with zero dispatch, when:

- its options take any other form: a variable, a call, a member read or any other
  computed value (`agent(prompt, opts)`), or arguments passed through a spread
  (`agent(...call)`);
- its options literal spreads anything but an inline plain options literal
  (`{ ...base }`), or contains a computed key (`{ [key]: value }`), an accessor or a
  method, or a `__proto__` key;
- it declares `peer` more than once, as a shorthand, inside a spread, a conditional
  choice or a parenthesised options expression, or with any value other than one string
  literal: a binding or `args` reference, a call result, a concatenation or template (a
  label assembled at runtime), a parenthesised (wrapped) literal or a conditional
  choice;
- its `peer` literal is not a routing label.

The diagnostic names the restriction and never repeats the literal. The runtime still
validates the label at the call site, as defence in depth.

## The closed decision vocabulary

Every verdict a role returns, and every decision a pattern makes, is drawn from one
closed set:

```
accept · revise · reject · escalate · abstain
```

Any value outside the set is normalised to `escalate`, so an unrecognised or missing
verdict fails *towards* human review rather than silently passing. Patterns never
invent free-form decision strings.

This **decision** vocabulary is distinct from the house-style **action** vocabulary
(`read file`, `edit file`, `search content`, `run command`, `delegate`, `ask the
user`) in `docs/house-style.md`, which governs how the runtime renders portable
status actions on the progress card. Patterns respect both: they draw decisions from
the closed decision set here, and they never invent free-form action strings for
status rendering.

## Authoring a new pattern

- Define `meta` as a pure object literal (declare the `phases` you use). The static
  preflight (spec section 4.2) rejects a computed or getter `meta` before evaluation.
- Keep the script deterministic: no clock, no randomness, no host I/O. Use only the
  script API (`agent`, `parallel`, `pipeline`, `workflow`, `budget`, `log`, `meta`,
  `args`) and the allow-listed deterministic intrinsics (`JSON`, `Math` without
  `random`, `Object.keys/values/entries`, `Array`, `Number`, `String`, `Map`, `Set`).
- Select roles by capability/tier from `args`; never hard-code a model version. A
  cross-model pair uses fixed literal role labels instead (see above).
- Write every `agent()` options argument in one of the supported forms above.
- Treat every worker reply as a claim. Drive acceptance from an independent check,
  and normalise every verdict through the closed vocabulary.
- Return a single data object — the output contract — documented in the pattern's
  `WORKFLOW.md`. `agent()` returns `null` on a worker failure (it never throws for a
  worker), so handle `null` explicitly and fold it to `escalate`.
- A child `workflow()` call is allowed at one nesting level only; a pattern that needs
  to compose another pattern does so once, not recursively.
