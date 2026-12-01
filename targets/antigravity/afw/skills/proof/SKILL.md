---
name: proof
description: >-
  Count the lines in a file and verify the count. Use for the proof/line-count
  playbook; a deterministic checker recomputes the number, so a claimed count is
  never accepted as evidence.
---

# proof

The entrypoint for the `afw` proof plugin. It runs the `proof/line-count`
playbook: count the lines in a file and return a verified count.

## When this applies

Use this entrypoint when the task is to report how many lines a file has and the
count needs to be trusted. The count is confirmed by a deterministic checker, not
by a model's claim.

## Steps

1. Read the target file named in the inputs.
2. Count its lines (a line is a run terminated by a line feed; a final line
   without a trailing line feed still counts; a carriage return is ignored
   wherever it appears, so a standalone carriage return starts no new line and a
   CRLF file counts the same as its LF form).
3. Return the output contract `{ "lines": <integer> }`.
4. Run the playbook's checker to confirm the count before reporting it. The
   checker's location is the `resources.checker` path recorded for this playbook
   in the installed `catalog.json`; resolve it from the installed catalog root:
   `node packs/proof/line-count/check.mjs --input <json> --artifact <file>`.

The checker prints a receipt `{ outcome, evidenceLevel, revision, digest }` and
exits non-zero if the count is wrong. A reported count is evidence only after the
checker confirms it; otherwise the result is unverified.

## Not for

This entrypoint is not for editing the file, for counting words or characters, or
for any work outside the proof. It performs no write and needs no network access.
