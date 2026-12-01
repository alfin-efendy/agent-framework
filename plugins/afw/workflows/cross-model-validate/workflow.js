// Cross-model validate (spec section 11).
//
// A producer makes a result; a reviewer of a DIFFERENT model family validates it.
// The requirement is binding: if the producer and reviewer resolve to the same
// family (or either family is unknown), the workflow refuses BEFORE any dispatch,
// so the two roles are never the same model wearing two hats. Roles are named by
// capability/tier/family through `args.producer` and `args.reviewer`; no model
// version is named.
//
// The reviewer receives the producer's result through the ordinary delivery path,
// which passes the credential-redaction boundary (spec 13.1) — the reviewer only
// ever sees the credential-free, independently checked projection.
//
// Offline (Tier 1) this script proves its output contract AND the family-
// distinctness refusal (same family => refused, zero dispatch). The LIVE check of
// the ACTUAL observed producer/reviewer identities, and its same-family negative
// control, run in GATE-3 (wave 6); that is the honestly deferred part, and its
// prerequisite is a provisioned runner with two distinct real model families.
//
// Output contract (deterministic against the fake driver):
//   {
//     pattern: "cross-model-validate",
//     task: string,
//     producerFamily: string,
//     reviewerFamily: string,
//     refused: boolean,
//     reason?: "same-model-family" | "missing-model-family",   // only when refused
//     verdict?: <verdict>,                                     // only when not refused
//     accepted: boolean
//   }

const meta = { phases: ['Produce', 'Validate'] };

const VERDICTS = ['accept', 'revise', 'reject', 'escalate', 'abstain'];

function normalizeVerdict(reply) {
  if (reply === null || typeof reply !== 'object') return 'escalate';
  const v = reply.verdict;
  return VERDICTS.indexOf(v) === -1 ? 'escalate' : v;
}

function role(value) {
  const obj = (value && typeof value === 'object') ? value : {};
  const family = typeof obj.family === 'string' ? obj.family : '';
  const profile = typeof obj.profile === 'string' ? obj.profile : family;
  return { family: family, profile: profile };
}

async function run(args) {
  const task = typeof args.task === 'string' ? args.task : '';
  const producer = role(args.producer);
  const reviewer = role(args.reviewer);

  // Family-distinctness, enforced BEFORE any dispatch (the refusal issues zero
  // agent calls). An unknown family is treated as indistinct and also refused.
  if (producer.family === '' || reviewer.family === '') {
    return {
      pattern: 'cross-model-validate',
      task: task,
      producerFamily: producer.family,
      reviewerFamily: reviewer.family,
      refused: true,
      reason: 'missing-model-family',
      accepted: false
    };
  }
  if (producer.family === reviewer.family) {
    return {
      pattern: 'cross-model-validate',
      task: task,
      producerFamily: producer.family,
      reviewerFamily: reviewer.family,
      refused: true,
      reason: 'same-model-family',
      accepted: false
    };
  }

  const produced = await agent(
    'Produce a result for the task: ' + task,
    { phase: 'Produce', profile: producer.profile,
      schema: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'] } }
  );

  // Hand the reviewer only the produced result (delivered through the redaction
  // boundary), and ask for an independent verdict from the other family.
  const review = await agent(
    'Independently validate this produced result and return a verdict: ' + JSON.stringify(produced),
    { phase: 'Validate', profile: reviewer.profile,
      schema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] } }
  );
  const verdict = normalizeVerdict(review);

  return {
    pattern: 'cross-model-validate',
    task: task,
    producerFamily: producer.family,
    reviewerFamily: reviewer.family,
    refused: false,
    verdict: verdict,
    accepted: verdict === 'accept'
  };
}
