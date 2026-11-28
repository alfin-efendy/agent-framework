# proof/line-count

Count the lines in a file and return a verified count. The count is confirmed by
a deterministic checker; a model's claim of the count is never accepted on its
own.

## Inputs

- `file` — the path to the file whose lines are counted.

## Output contract

- `{ "lines": <integer> }` — the number of lines in the file.

## Steps

1. Read the file given by `file`.
2. Count its lines. A line is a run terminated by a line feed (`\n`); a final
   line without a trailing line feed still counts; a carriage return (`\r`) is
   ignored wherever it appears -- before a line feed (so CRLF counts the same as
   LF) and standing alone (so a lone `\r` starts no new line) -- so the count is
   the same on Windows and Linux. An empty file has zero lines.
3. Record the result as the output contract `{ "lines": <integer> }`.
4. Verify the result before reporting it (final check). The checker's location is
   the `resources.checker` path recorded for this playbook in the installed
   `catalog.json`; resolve it from the installed catalog root:

   ```sh
   node packs/proof/line-count/check.mjs --input <result.json> --artifact <file>
   ```

   where `<result.json>` holds the recorded `{ "lines": <integer> }` and
   `<file>` is the artifact that was counted. The checker recomputes the count
   from the artifact, prints a receipt `{ outcome, evidenceLevel, revision,
   digest }`, and exits non-zero if the recorded count does not match. The result
   is evidence only when the checker exits zero with `outcome: "pass"`; otherwise
   it is unverified.

## Not for

This playbook is not for editing or writing the file, for counting words,
characters or tokens, or for any work beyond the line count. It performs no write
and uses no network.

## Final check

Run the verification command above and confirm `outcome` is `pass` and
`evidenceLevel` is `verified` before reporting the count. Self-test the checker
itself with `node packs/proof/line-count/check.mjs --self-test`, which must exit
zero.
