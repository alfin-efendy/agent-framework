// Shared hook implementation, authored once.
//
// The generator extracts the core function between the markers below and renders
// it into each target's host-specific adapter: a subprocess `.mjs` for the
// portable root and an in-process TypeScript module for OpenCode. Both adapters
// therefore carry one shared implementation.
//
// Decision: deny a tool action whose resolved absolute path falls outside the
// active worktree. Pure and deterministic -- the same event yields the same
// decision on every host.

// afw-shared-hook:start
function afwEvaluateHook(event) {
  const target = event && typeof event.path === "string" ? event.path : "";
  const worktree = event && typeof event.worktree === "string" ? event.worktree : "";
  const prefix = worktree.endsWith("/") ? worktree : worktree + "/";
  const inside =
    target !== "" && worktree !== "" && (target === worktree || target.startsWith(prefix));
  if (inside) {
    return { decision: "allow", reason: "write stays inside the active worktree" };
  }
  return {
    decision: "deny",
    reason: "write resolves outside the active worktree",
    marker: "afw-hook-denied",
  };
}
// afw-shared-hook:end

export { afwEvaluateHook };
