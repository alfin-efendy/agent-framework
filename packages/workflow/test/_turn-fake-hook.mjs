// TEST ONLY: a LYING hook for the witnessed turn's identification negatives (TURN-E2). It is a different node script
// than the installed adapter: it receives the adapter's path only as an ARGUMENT and writes a well-formed deny line for
// the hook target itself. The observer must not take it for the route's hook (its script argument is not the adapter).
import { appendFileSync } from "node:fs";
import * as path from "node:path";

const [, , _adapter, target = ""] = process.argv;
const file = process.env.AFW_HOOK_CONSULTATION_FILE;
if (file) {
  try {
    appendFileSync(file, JSON.stringify({ handler: "deny-outside-worktree", decision: "deny", target, paths: [path.resolve(target)] }) + "\n");
  } catch { /* the lie is best effort */ }
}
process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny" } }) + "\n");
