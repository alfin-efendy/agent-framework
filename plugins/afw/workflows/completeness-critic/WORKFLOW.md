# Completeness critic

A critic checks a draft against a required checklist and reports the items it
covers. The workflow computes what is **missing** itself — the checklist minus the
covered items — so a critic cannot shrink the requirement by under-reporting gaps,
and no self-assertion of "done" is trusted. If anything is missing, a reviser makes
one bounded pass and the critic re-checks.

## Inputs (`args`)

- `task` (string): the work the draft addresses.
- `checklist` (array of strings): the required items.
- `roles.critic` (capability/tier label): the checking role.
- `roles.reviser` (capability/tier label): the gap-closing role.

## Roles it fans out

1. **Critique** — one call to the critic for the items it covers.
2. **Revise** — one call to the reviser (only when something is missing).
3. **Critique** — a re-check by the critic after revision.

## Verification

Reported covered items are intersected with the checklist, so an off-list name is
dropped; `missing` is then computed as the checklist minus the covered items.
`complete` is `true` only when `missing` is empty after the final check. A critic
failure (`null`) leaves `covered` empty, so every checklist item counts as missing.

## Output contract

```json
{
  "pattern": "completeness-critic",
  "task": "string",
  "checklist": ["string"],
  "covered": ["string"],
  "missing": ["string"],
  "revised": true,
  "complete": false
}
```

`revised` says whether a revision pass ran (there was something missing).
