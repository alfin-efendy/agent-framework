// Cross-model validate (spec section 11).
//
// A producer makes a result; a reviewer of a DIFFERENT model family validates it.
// The cross-family claim rests on the TRUSTED side (the supervisor/transport), never
// on caller args or a family a worker asserts for itself:
//
//   1. Trusted RESOLUTION (pre-dispatch). The two roles are the fixed routing labels
//      `producer` and `reviewer`, written as literals: a cross-model `peer` must be one
//      string-literal label the static preflight proves before the script is evaluated
//      (spec 4.2, 11), so the pair is fixed in this source and cannot come from `args`.
//      The workflow DECLARES the cross-model partner to the runtime (the `peer` option
//      on each call); the trusted side resolves BOTH labels to model families through
//      its own trusted routing (the run's project profiles, the route table or a pinned
//      model) — not a registry or a label the caller passes in `args`, and not a family
//      a worker claims. If a label does not resolve, or the two labels resolve to the
//      same family, the runtime refuses BEFORE any dispatch, so the `agent()` call
//      throws at the call site and the workflow returns `refused: true` with ZERO agent
//      calls.
//
//   2. OBSERVED identity (post-dispatch). On each settlement the transport itself
//      reports the model that ACTUALLY answered; the runtime resolves its family and
//      stamps the delivered reply with three trusted fields it overwrites on every
//      reply (a worker cannot author them): `__resolvedFamily` (the family resolved
//      for the call's own label before dispatch), `__observedFamily` (the family of
//      the transport-observed model, or "" when the transport reported none or it
//      does not resolve) and `__observedModel` (the observed model id, when the
//      transport reported one). The workflow requires each observed family to match
//      its resolved family; because resolution already guaranteed the two families
//      differ, matching each observed identity to its resolution entails that two
//      distinct real models answered. A substituted model (observed != resolved), an
//      absent or empty stamp is not accepted.
//
// The reviewer receives ONLY the producer's checked, credential-free evidence
// projection: the producer's result returns through the credential-redaction boundary
// (spec 13.1) before the workflow ever holds it, so the raw producer output — and any
// credential in it — can never be forwarded to the reviewer.
//
// Offline (Tier 1) this script proves the declaration, the same-/missing-family
// refusal (zero dispatch), the observed-identity checks against the trusted stamps,
// and the credential-free projection on direct delivery and on a deterministic
// reproduction. The LIVE run with ACTUAL distinct real model families (the real
// observed-identity check and its same-family negative control) runs in GATE-3
// (wave 6); its prerequisite is a provisioned runner with two authenticated real
// families. That part is honestly deferred, not faked.
//
// Output contract (deterministic against the fake driver):
//   {
//     pattern: "cross-model-validate",
//     task: string,
//     producerLabel: "producer",          // the fixed label the producing call declared
//     reviewerLabel: "reviewer",          // the fixed label the reviewing call declared
//     refused: boolean,                   // true only for a PRE-dispatch resolution refusal
//     reason?: string,                    // present only when NOT accepted
//     resolvedProducerFamily?: string,    // the trusted resolution (reported post-dispatch)
//     resolvedReviewerFamily?: string,    // the trusted resolution (reported post-dispatch)
//     observedProducerFamily?: string,    // the transport-observed identity (post-dispatch)
//     observedReviewerFamily?: string,    // the transport-observed identity (post-dispatch)
//     observedProducerModel?: string,     // the transport-observed model id, when reported
//     observedReviewerModel?: string,     // the transport-observed model id, when reported
//     verdict?: <verdict>,                // present when the reviewer ran
//     accepted: boolean
//   }

const meta = { phases: ['Produce', 'Validate'] };

const VERDICTS = ['accept', 'revise', 'reject', 'escalate', 'abstain'];

function normalizeVerdict(reply) {
  if (reply === null || typeof reply !== 'object') return 'escalate';
  const v = reply.verdict;
  return VERDICTS.indexOf(v) === -1 ? 'escalate' : v;
}

// The two role labels. They must equal the literal `profile` / `peer` labels written in
// the two `agent()` calls below (a `peer` cannot be a reference, so the calls spell
// them out); the trusted routing decides which model answers to each.
const PRODUCER_LABEL = 'producer';
const REVIEWER_LABEL = 'reviewer';

// The trusted stamp fields the runtime writes on each delivered cross-model reply
// (`__resolvedFamily`, `__observedFamily`, `__observedModel`). They come from the
// trusted side, never from a family or model the worker asserts; an absent or
// non-string stamp reads as '' and so can never satisfy a check.
function isReply(reply) {
  return reply !== null && typeof reply === 'object';
}
function resolvedFamilyOf(reply) {
  return (isReply(reply) && typeof reply.__resolvedFamily === 'string') ? reply.__resolvedFamily : '';
}
function observedFamilyOf(reply) {
  return (isReply(reply) && typeof reply.__observedFamily === 'string') ? reply.__observedFamily : '';
}
function observedModelOf(reply) {
  return (isReply(reply) && typeof reply.__observedModel === 'string') ? reply.__observedModel : '';
}

// Record the transport-observed model ids (the actual producer/reviewer identities)
// on a result object, only when the transport reported one.
function withObservedModels(result, producerModel, reviewerModel) {
  if (producerModel.trim()) result.observedProducerModel = producerModel;
  if (reviewerModel.trim()) result.observedReviewerModel = reviewerModel;
  return result;
}

// The trusted side refuses a same-/missing-family pair by throwing at the call site
// with a `cross-model:<reason>` message. Any other error is a real failure and is
// not swallowed.
function refusalReason(err) {
  const message = (err !== null && typeof err === 'object' && typeof err.message === 'string') ? err.message : String(err);
  return message.indexOf('cross-model:') === 0 ? message.slice('cross-model:'.length) : '';
}

async function run(args) {
  const task = typeof args.task === 'string' ? args.task : '';
  const producerLabel = PRODUCER_LABEL;
  const reviewerLabel = REVIEWER_LABEL;

  // Gate 1 — trusted resolution, declared to the runtime via `peer`. A same-/missing-
  // family pair is refused BEFORE dispatch: the call throws, and we report the refusal
  // with zero agent calls. The families are resolved by the trusted side alone.
  let produced;
  try {
    produced = await agent(
      'Produce a result for the task: ' + task,
      {
        phase: 'Produce', profile: 'producer', peer: 'reviewer',
        schema: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'] }
      }
    );
  } catch (err) {
    const reason = refusalReason(err);
    if (reason === '') throw err;
    return {
      pattern: 'cross-model-validate', task: task,
      producerLabel: producerLabel, reviewerLabel: reviewerLabel,
      refused: true, reason: reason, accepted: false
    };
  }

  const resolvedProducerFamily = resolvedFamilyOf(produced);
  const observedProducerFamily = observedFamilyOf(produced);
  const observedProducerModel = observedModelOf(produced);

  // A substituted producer (the family that answered is not the resolved one) is
  // rejected before the reviewer is even dispatched.
  if (!resolvedProducerFamily.trim() || !observedProducerFamily.trim() || observedProducerFamily !== resolvedProducerFamily) {
    return withObservedModels({
      pattern: 'cross-model-validate', task: task,
      producerLabel: producerLabel, reviewerLabel: reviewerLabel,
      refused: false, reason: 'producer-identity-mismatch',
      resolvedProducerFamily: resolvedProducerFamily,
      observedProducerFamily: observedProducerFamily,
      accepted: false
    }, observedProducerModel, '');
  }

  // Hand the reviewer ONLY the producer's checked projection. `produced.result`
  // already returned through the credential-redaction boundary, so the workflow
  // cannot forward raw producer output or any credential in it.
  const evidence = (produced !== null && typeof produced === 'object' && typeof produced.result === 'string')
    ? produced.result : '';
  const review = await agent(
    'Independently validate this checked evidence and return a verdict: ' + evidence,
    {
      phase: 'Validate', profile: 'reviewer', peer: 'producer',
      schema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] }
    }
  );
  const resolvedReviewerFamily = resolvedFamilyOf(review);
  const observedReviewerFamily = observedFamilyOf(review);
  const observedReviewerModel = observedModelOf(review);
  const verdict = normalizeVerdict(review);

  // Gate 2 — the reviewer that actually answered must be the resolved family.
  const reason = (!resolvedReviewerFamily.trim() || !observedReviewerFamily.trim() ||
    observedReviewerFamily !== resolvedReviewerFamily || resolvedReviewerFamily === resolvedProducerFamily)
    ? 'reviewer-identity-mismatch' : '';
  const accepted = reason === '' && verdict === 'accept';

  const result = {
    pattern: 'cross-model-validate', task: task,
    producerLabel: producerLabel, reviewerLabel: reviewerLabel,
    refused: false,
    resolvedProducerFamily: resolvedProducerFamily,
    resolvedReviewerFamily: resolvedReviewerFamily,
    observedProducerFamily: observedProducerFamily,
    observedReviewerFamily: observedReviewerFamily,
    verdict: verdict,
    accepted: accepted
  };
  if (reason !== '') result.reason = reason;
  return withObservedModels(result, observedProducerModel, observedReviewerModel);
}
