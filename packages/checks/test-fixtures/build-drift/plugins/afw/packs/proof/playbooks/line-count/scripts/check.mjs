// Fixture checker (stub). The real generator copies this verbatim into each
// target; the build-drift check regenerates and byte-compares, it does not run it.
export function count(text) {
  let lines = 0;
  for (const ch of text) if (ch === "\n") lines++;
  if (text.length > 0 && !text.endsWith("\n")) lines++;
  return lines;
}
