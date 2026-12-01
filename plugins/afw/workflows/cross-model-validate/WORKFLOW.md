# Cross-model validate

A producer makes a result and a reviewer of a **different model family** validates
it. The cross-family claim rests on the **trusted side** (the supervisor/transport),
never on caller args or a family a worker asserts for itself, and is enforced by two
independent gates.

## Inputs (`args`)

- `task` (string): the work to produce and validate.

The two roles are the fixed routing labels `producer` and `reviewer`, written as
literals in the script. A cross-model `peer` must be one string-literal label the static
preflight proves before the script is evaluated (spec sections 4.2 and 11; see "Writing
`agent()` options" in `../GUIDE.md`), so the pair cannot come from `args`. The
**trusted** routing configuration (the run's project profiles, the route table or a
pinned model) decides which model answers to each label, so neither the caller nor a
worker can redirect the pair or assert a family to fake cross-model independence. The
workflow carries **no** family registry and reads no role from its args; any other
`args` field is ignored. No concrete model version appears.

## Roles it fans out

1. **Produce**: one call with `profile: 'producer'`. It declares `reviewer` as its
   cross-model `peer`, so the trusted side can resolve both families and refuse a same-/
   missing-family pair **before** this call dispatches.
2. **Validate**: one call with `profile: 'reviewer'` (declaring `producer` as its
   `peer`) and the producer's checked evidence, only when resolution and the observed
   producer identity pass.

## Verification — two gates

1. **Trusted resolution (pre-dispatch).** The producing call declares its `peer`; the
   trusted side resolves both labels to model families through its own routing. If a
   label does not resolve, or both resolve to the **same** family (even with different
   labels), the call is refused at the call site and the workflow returns
   `refused: true` with a `reason`, issuing **zero** agent calls.
2. **Observed identity (post-dispatch).** On each settlement the transport itself
   reports the model that actually answered (never the worker's own words); the runtime
   resolves its family and stamps the delivered reply with three trusted fields it
   overwrites on every reply: `__resolvedFamily` (the family resolved for the call's own
   label before dispatch), `__observedFamily` (the family of the transport-observed
   model, or an empty string when the transport reported none or it does not resolve)
   and `__observedModel` (the observed model id, when the transport reported one). The
   workflow requires each observed family to match its resolved family; because
   resolution already guaranteed the two families differ, matching each observed
   identity to its resolution entails that two distinct real models answered. A
   substituted model (observed != resolved), or an absent or empty stamp, is not
   accepted (`producer-identity-mismatch` or `reviewer-identity-mismatch`).

The reviewer is handed **only** the producer's checked, credential-free evidence
projection: the producer's result returns through the redaction boundary (spec 13.1)
before the workflow ever holds it, so raw producer output — and any credential in it —
can never be forwarded to the reviewer.

### What is deferred, and its prerequisite

Offline (Tier 1) this proves the trusted resolution, the same-/missing-family refusal
(zero dispatch), the observed-identity checks against the trusted transport stamps, and
the credential-free projection on direct delivery and on a deterministic reproduction.
The **live** run with ACTUAL distinct real model families — the real observed-identity
check and its same-family negative control that must be rejected — runs in **GATE-3
(wave 6)**. Prerequisite: a provisioned runner with two authenticated real model
families (bring-your-own credentials). It is required there and is not faked here.

## Output contract

```json
{
  "pattern": "cross-model-validate",
  "task": "string",
  "producerLabel": "string",
  "reviewerLabel": "string",
  "refused": false,
  "reason": "missing-model-family | same-model-family | producer-identity-mismatch | reviewer-identity-mismatch",
  "resolvedProducerFamily": "string",
  "resolvedReviewerFamily": "string",
  "observedProducerFamily": "string",
  "observedReviewerFamily": "string",
  "observedProducerModel": "string",
  "observedReviewerModel": "string",
  "verdict": "accept|revise|reject|escalate|abstain",
  "accepted": false
}
```

`producerLabel` and `reviewerLabel` are always `producer` and `reviewer`, the labels
the two calls declared. `refused` is true only for a pre-dispatch resolution refusal
(its result carries only the labels, the reason and `accepted: false` — the trusted
side refused before telling the workflow anything else). `reason` is present only when
the result is not accepted;
the `resolved*`/`observed*` families and `verdict` are present once their dispatch has
happened. `observedProducerModel` / `observedReviewerModel` record the actual model ids
the transport reported (from `__observedModel`), and are present only when it reported
one; they are evidence, never a substitute for the family checks.
