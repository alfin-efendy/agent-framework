// Operator entry for the Codex portable-route decision:
//   bun packages/build/src/codex-portable-cli.ts
// Runs the portable-route conformance for the PINNED Codex against the committed
// portable root at HEAD and writes the install-run record, the conformance result
// and the decision under `<AFW_WORK_ROOT>/suites/codex-portable/<revision>/`.
// Exit 0 when a decision was made, 3 when it is honestly withheld (the named
// prerequisite is printed), 1 on a refusal or failure. Paths print relative to the
// work root; no credential is read.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parsePhase1Pins } from "@afw/schemas";
import { repoRoot, resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { PHASE1_DECISION_ROUTES, decisionRouteOf } from "./routes.ts";

async function main(): Promise<number> {
  const repo = repoRoot();
  const { workRoot } = resolveWorkRoot();
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const dirty = execFileSync("git", ["status", "--porcelain", "--", "targets/portable"], { cwd: repo, encoding: "utf8" }).trim();
  if (dirty.length > 0) {
    process.stderr.write("codex-portable: targets/portable differs from HEAD; the decision binds the committed root, so commit or restore it first\n");
    return 1;
  }
  const pins = parsePhase1Pins(JSON.parse(readFileSync(join(repo, "scripts", "pins.json"), "utf8")));
  const run = decisionRouteOf(PHASE1_DECISION_ROUTES, "codex-portable-install");
  const result = await run({ repoRoot: repo, revision, pins, workRoot, targetRoot: join(repo, "targets", "portable", "afw") });
  if (result.status === "unsupported") {
    process.stdout.write(`codex-portable: unsupported (${result.prerequisites.join(", ")}): ${result.reason}\n`);
    return 3;
  }
  if (result.status === "broken") {
    process.stderr.write(`codex-portable: ${result.reason}\n`);
    return 1;
  }
  const rel = result.dir.startsWith(workRoot) ? `<AFW_WORK_ROOT>${result.dir.slice(workRoot.length).replace(/\\/g, "/")}` : result.dir;
  process.stdout.write(
    `codex-portable: ${result.decision.decision} for Codex ${result.decision.codexVersion} at ${revision} ` +
      `(${result.conformance.tests.passed} passed, ${result.conformance.tests.failed} failed); evidence in ${rel}\n`,
  );
  return 0;
}

if (import.meta.main) {
  main().then((code) => process.exit(code), (err: unknown) => {
    process.stderr.write(`codex-portable: ${(err as Error).message}\n`);
    process.exit(1);
  });
}
