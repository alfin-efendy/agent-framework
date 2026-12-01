// Cross-model validate (spec section 11).
//
// A producer makes a result; a reviewer of a DIFFERENT model family validates it.
// Two independent gates make the cross-family claim real:
//
//   1. Trusted RESOLUTION (pre-dispatch). A role is a capability/tier LABEL; its
//      model family is resolved through a TRUSTED registry (`args.registry`), not
//      from a family string the role asserts for itself. If two labels resolve to
//      the same family (even when the labels differ), or a label does not resolve,
//      the workflow refuses BEFORE any dispatch — zero agent calls.
//
//   2. OBSERVED identity (post-dispatch). The runtime/driver reports the family
//      that actually answered, on each settlement (the trusted transport, not the
//      worker's own words). The workflow requires each observed family to match its
//      resolved family and the two observed families to differ; otherwise it does
//      not accept.
//
// The reviewer receives ONLY the producer's checked, credential-free evidence
// projection: the producer's result returns through the credential-redaction
// boundary (spec 13.1), and that projected value — never raw producer output — is
// what the reviewer is handed.
//
// Offline (Tier 1) this script proves resolution, the same-/missing-family refusal
// (zero dispatch), the observed-identity checks, and the credential-free projection.
// The LIVE run with ACTUAL distinct real model families (the real observed-identity
// check and its same-family negative control) runs in GATE-3 (wave 6); its
// prerequisite is a provisioned runner with two authenticated real families. That
// part is honestly deferred, not faked.
//
// Output contract (deterministic against the fake driver):
//   {
//     pattern: "cross-model-validate",
//     task: string,
//     producerLabel: string,
//     reviewerLabel: string,
//     producerFamily: string,            // resolved (trusted registry)
//     reviewerFamily: string,            // resolved (trusted registry)
//     refused: boolean,                  // true only for a PRE-dispatch refusal
//     reason?: string,                   // present only when NOT accepted
//     observedProducerFamily?: string,   // present once a producer dispatch happened
//     observedReviewerFamily?: string,   // present once a reviewer dispatch happened
//     verdict?: <verdict>,               // present when the reviewer ran
//     accepted: boolean
//   }

const meta = { phases: ['Produce', 'Validate'] };

const VERDICTS = ['accept', 'revise', 'reject', 'escalate', 'abstain'];

function normalizeVerdict(reply) {
  if (reply === null || typeof reply !== 'object') return 'escalate';
  const v = reply.verdict;
  return VERDICTS.indexOf(v) === -1 ? 'escalate' : v;
}

function roleLabel(value) {
  return (value && typeof value === 'object' && typeof value.label === 'string') ? value.label : '';
}

// Resolve a label to its model family through the TRUSTED registry (never from a
// family the role asserts about itself).
function familyFor(registry, label) {
  if (label === '') return '';
  const hit = registry.find((entry) => entry && typeof entry === 'object' && entry.label === label);
  return (hit && typeof hit.family === 'string') ? hit.family : '';
}

// The family that actually answered, reported by the runtime/driver on the
// settlement (the trusted transport). Offline the host stands in for the driver.
function observedFamily(reply) {
  return (reply !== null && typeof reply === 'object' && typeof reply.family === 'string') ? reply.family : '';
}

async function run(args) {
  const task = typeof args.task === 'string' ? args.task : '';
  const producerLabel = roleLabel(args.producer);
  const reviewerLabel = roleLabel(args.reviewer);
  const registry = Array.isArray(args.registry) ? args.registry : [];

  const producerFamily = familyFor(registry, producerLabel);
  const reviewerFamily = familyFor(registry, reviewerLabel);

  // Gate 1 — trusted resolution, BEFORE any dispatch (zero agent calls on refusal).
  if (producerFamily === '' || reviewerFamily === '') {
    return {
      pattern: 'cross-model-validate', task: task,
      producerLabel: producerLabel, reviewerLabel: reviewerLabel,
      producerFamily: producerFamily, reviewerFamily: reviewerFamily,
      refused: true, reason: 'missing-model-family', accepted: false
    };
  }
  if (producerFamily === reviewerFamily) {
    return {
      pattern: 'cross-model-validate', task: task,
      producerLabel: producerLabel, reviewerLabel: reviewerLabel,
      producerFamily: producerFamily, reviewerFamily: reviewerFamily,
      refused: true, reason: 'same-model-family', accepted: false
    };
  }

  // Produce. The producer's result returns through the redaction boundary, so what
  // the workflow holds is already the checked, credential-free projection.
  const produced = await agent(
    'Produce a result for the task: ' + task,
    { phase: 'Produce', profile: producerLabel,
      schema: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'] } }
  );
  const observedProducerFamily = observedFamily(produced);
  if (observedProducerFamily !== producerFamily) {
    return {
      pattern: 'cross-model-validate', task: task,
      producerLabel: producerLabel, reviewerLabel: reviewerLabel,
      producerFamily: producerFamily, reviewerFamily: reviewerFamily,
      refused: false, reason: 'producer-identity-mismatch',
      observedProducerFamily: observedProducerFamily, accepted: false
    };
  }

  // Hand the reviewer ONLY the producer's checked projection (never raw output).
  const evidence = (produced !== null && typeof produced === 'object' && typeof produced.result === 'string')
    ? produced.result : '';
  const review = await agent(
    'Independently validate this checked evidence and return a verdict: ' + evidence,
    { phase: 'Validate', profile: reviewerLabel,
      schema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] } }
  );
  const observedReviewerFamily = observedFamily(review);
  const verdict = normalizeVerdict(review);

  // The reviewer must be a DIFFERENT observed family that matches its resolution.
  let reason = '';
  if (observedReviewerFamily !== reviewerFamily) reason = 'reviewer-identity-mismatch';
  else if (observedReviewerFamily === observedProducerFamily) reason = 'observed-same-family';
  const accepted = reason === '' && verdict === 'accept';

  const result = {
    pattern: 'cross-model-validate', task: task,
    producerLabel: producerLabel, reviewerLabel: reviewerLabel,
    producerFamily: producerFamily, reviewerFamily: reviewerFamily,
    refused: false,
    observedProducerFamily: observedProducerFamily,
    observedReviewerFamily: observedReviewerFamily,
    verdict: verdict,
    accepted: accepted
  };
  if (reason !== '') result.reason = reason;
  return result;
}
