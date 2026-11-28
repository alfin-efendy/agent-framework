# sample/line-count (Windows note)

On Windows the artifact may use CRLF line endings. Count a line for every
newline and one more for a final line without a trailing newline, so the total
matches the deterministic checker regardless of the line-ending style.
