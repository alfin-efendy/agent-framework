// Fixture hook module (stub). The real generator preserves this module verbatim
// in each target and both adapters import its single shared export. The body is a
// stub: the build-drift check regenerates and byte-compares, it does not run it.
export function denyOutsideWorktree({ path, worktree }) {
  if (worktree && path && !path.startsWith(worktree)) {
    return { decision: "deny", marker: "afw-deny", reason: "path is outside the worktree" };
  }
  return { decision: "allow", reason: "" };
}
