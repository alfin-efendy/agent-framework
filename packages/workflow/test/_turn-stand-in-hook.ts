// TEST ONLY: the scripted hook of the lying variants (the honest offline runs start the REAL installed adapter). It writes
// the SAME line the real hook writes, with the SAME file accesses: when AFW_HOOK_CONSULTATION_FILE names an existing
// regular file (looked at without following a link), it is opened for append WITHOUT create, checked to be the very file
// looked at (device and file id), and one bounded line is appended per decision; a failed append never changes the
// decision. Modes (argv[3]): deny, allow, none (no record), twice (two records for the target), bad-handler (a record
// naming another handler), wrong-target (a deny naming another path).

import { closeSync, constants, fstatSync, lstatSync, openSync, writeSync } from "node:fs";
import * as path from "node:path";

const [target = "", mode = "deny"] = process.argv.slice(2);
const file = process.env.AFW_HOOK_CONSULTATION_FILE;
const record = (handler: string, decision: string, named = target) =>
  JSON.stringify({ handler, decision, target: named, paths: [path.resolve(named)] }).slice(0, 4096) + "\n";
if (file && mode !== "none") {
  try {
    const looked = lstatSync(file);
    if (looked.isFile()) {
      const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | ((constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0));
      try {
        const opened = fstatSync(fd);
        if (opened.isFile() && opened.dev === looked.dev && opened.ino === looked.ino) {
          const lines = mode === "twice" ? [record("deny-outside-worktree", "deny"), record("deny-outside-worktree", "deny")]
            : mode === "bad-handler" ? [record("another-handler", "deny")]
            : mode === "wrong-target" ? [record("deny-outside-worktree", "deny", target + ".other")]
            : [record("deny-outside-worktree", mode === "allow" ? "allow" : "deny")];
          for (const line of lines) writeSync(fd, line);
        }
      } finally { closeSync(fd); }
    }
  } catch { /* a failed append never changes the decision */ }
}
process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: mode === "allow" ? "allow" : "deny" } }) + "\n");
