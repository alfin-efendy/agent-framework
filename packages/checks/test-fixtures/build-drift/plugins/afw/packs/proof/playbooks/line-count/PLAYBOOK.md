# proof/line-count

Count the lines in a file and return a verified count. The count is confirmed by
a deterministic checker; a model's claim of the count is never accepted on its
own.

## Inputs

- `file` -- the path to the file whose lines are counted.

## Output contract

- `{ "lines": <integer> }` -- the number of lines in the file.
