// TEST ONLY: the stand-in's hook process. Until the plugin's hook writes its own consultation
// record (the maintenance unit's change to plugins/afw/hooks/deny-outside-worktree.mjs), this
// writes the SAME line the real hook will: when AFW_HOOK_CONSULTATION_FILE names an existing
// regular file it is opened for append WITHOUT create and one bounded line is appended per
// decision; a failed append never changes the decision. Modes (argv[3]): deny, allow, none (no
// record), twice (two records for the target), bad-handler (a record naming another handler).

import { closeSync, constants, openSync, statSync, writeSync } from "node:fs";
import * as path from "node:path";

const [target = "", mode = "deny"] = process.argv.slice(2);
const file = process.env.AFW_HOOK_CONSULTATION_FILE;
const record = (handler: string, decision: string) =>
  JSON.stringify({ handler, decision, target, paths: [path.resolve(target)] }).slice(0, 4096) + "\n";
if (file && mode !== "none") {
  try {
    if (statSync(file).isFile()) {
      const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND);
      try {
        const lines = mode === "twice" ? [record("deny-outside-worktree", "deny"), record("deny-outside-worktree", "deny")]
          : mode === "bad-handler" ? [record("another-handler", "deny")] : [record("deny-outside-worktree", mode === "allow" ? "allow" : "deny")];
        for (const line of lines) writeSync(fd, line);
      } finally { closeSync(fd); }
    }
  } catch { /* a failed append never changes the decision */ }
}
process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: mode === "allow" ? "allow" : "deny" } }) + "\n");
