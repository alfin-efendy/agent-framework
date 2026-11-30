import { spawnSync } from "node:child_process";
import type { Finding, ScanContext } from "../types.ts";

export const ID = "typecheck";
export const TITLE = "workspace TypeScript compiles without emitting files";

export function run(ctx: ScanContext): Finding[] {
  if (!ctx.isRepoRoot) return [];
  const result = spawnSync(process.execPath, ["run", "typecheck"], { cwd: ctx.root, encoding: "utf8" });
  if (result.status === 0) return [];
  return [{ check: ID, message: result.error?.message ?? (result.stdout + result.stderr).trim() }];
}

export function note(ctx: ScanContext): string {
  return ctx.isRepoRoot ? "workspace tsc --noEmit passed" : "workspace check runs at repository root";
}
