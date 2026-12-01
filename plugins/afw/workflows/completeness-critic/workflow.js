// Completeness critic (spec section 11).
//
// A critic checks a draft against a required checklist and reports which items are
// covered and which are missing. If anything is missing, a reviser makes one
// bounded pass to close the gaps and the critic re-checks the result. The output
// says whether the draft is complete. The critic's report is a claim; completeness
// is decided from the critic's covered/missing lists, not from a self-assertion of
// "done". Roles are named by capability/tier through `args.roles`.
//
// Output contract (deterministic against the fake driver):
//   {
//     pattern: "completeness-critic",
//     task: string,
//     checklist: string[],
//     covered: string[],
//     missing: string[],
//     revised: boolean,       // whether a revision pass ran
//     complete: boolean       // true iff nothing is missing after the final check
//   }

const meta = { phases: ['Critique', 'Revise'] };

function stringList(value) {
  return Array.isArray(value) ? value.filter((x) => typeof x === 'string') : [];
}

// Keep only the reported items that are genuinely on the checklist, so the critic
// cannot shrink the requirement by renaming or dropping items.
function onlyChecklist(reported, checklist) {
  return reported.filter((item) => checklist.indexOf(item) !== -1);
}

async function run(args) {
  const task = typeof args.task === 'string' ? args.task : '';
  const checklist = stringList(args.checklist);
  const roles = (args && typeof args.roles === 'object' && args.roles !== null) ? args.roles : {};
  const critic = typeof roles.critic === 'string' ? roles.critic : 'tier-deep';
  const reviser = typeof roles.reviser === 'string' ? roles.reviser : 'tier-fast';

  // The critic reports what it COVERED; completeness is computed independently as
  // the checklist minus the covered items, so a critic cannot shrink the
  // requirement by under-reporting what is missing.
  const criticSchema = {
    type: 'object',
    properties: { covered: { type: 'array', items: { type: 'string' } } },
    required: ['covered']
  };
  const missingFrom = (coveredItems) => checklist.filter((item) => coveredItems.indexOf(item) === -1);

  const first = await agent(
    'Critique the draft against the checklist and report the items it covers: ' + task,
    { phase: 'Critique', profile: critic, schema: criticSchema }
  );
  let covered = first === null ? [] : onlyChecklist(stringList(first.covered), checklist);
  let missing = missingFrom(covered);

  let revised = false;
  if (missing.length > 0) {
    const fix = await agent(
      'Revise the draft to cover exactly these missing items: ' + JSON.stringify(missing),
      { phase: 'Revise', profile: reviser,
        schema: { type: 'object', properties: { addressed: { type: 'array', items: { type: 'string' } } }, required: ['addressed'] } }
    );
    revised = fix !== null;

    const second = await agent(
      'Re-critique the revised draft and report the items it covers: ' + task,
      { phase: 'Critique', profile: critic, schema: criticSchema }
    );
    covered = second === null ? covered : onlyChecklist(stringList(second.covered), checklist);
    missing = missingFrom(covered);
  }

  const complete = missing.length === 0;

  return {
    pattern: 'completeness-critic',
    task: task,
    checklist: checklist,
    covered: covered,
    missing: missing,
    revised: revised,
    complete: complete
  };
}
