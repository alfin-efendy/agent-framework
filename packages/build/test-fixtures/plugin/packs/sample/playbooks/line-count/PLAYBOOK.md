# sample/line-count

Count the lines of the file named by `path` and return `{"lines": <int>}`.

## Steps

1. Read the file at `path`.
2. Count its newline-terminated lines.
3. Return the closed result `{"lines": <int>}`.

## Evidence

The deterministic checker (`scripts/check.mjs`) recounts the artifact and prints
a receipt `{ outcome, evidenceLevel, revision, digest }`, exiting non-zero when
the reported count does not match. A reported count the checker has not verified
is `unverified`, never a success.
