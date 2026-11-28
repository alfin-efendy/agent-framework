// The type-drift check. Regenerates the TypeScript types from the schemas and
// fails if the committed generated files differ from a fresh generation, so the
// schemas stay the single source of truth. Run with `bun run check:types`.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  GENERATED_DIR,
  generateTypeSources,
} from "./generate-types.ts";

/** One file's drift status. */
export interface DriftEntry {
  file: string;
  status: "ok" | "changed" | "missing";
}

/** The result of the drift check. */
export interface DriftResult {
  ok: boolean;
  entries: DriftEntry[];
}

/** Regenerate and compare against the committed generated files. */
export async function checkDrift(): Promise<DriftResult> {
  const fresh = await generateTypeSources();
  const entries: DriftEntry[] = [];
  for (const [name, expected] of Object.entries(fresh)) {
    const path = join(GENERATED_DIR, name);
    let committed: string | undefined;
    try {
      committed = readFileSync(path, "utf8");
    } catch {
      committed = undefined;
    }
    if (committed === undefined) {
      entries.push({ file: name, status: "missing" });
    } else if (committed !== expected) {
      entries.push({ file: name, status: "changed" });
    } else {
      entries.push({ file: name, status: "ok" });
    }
  }
  const ok = entries.every((e) => e.status === "ok");
  return { ok, entries };
}

if (import.meta.main) {
  const result = await checkDrift();
  for (const entry of result.entries) {
    if (entry.status !== "ok") {
      console.error(`type drift: ${entry.file} is ${entry.status}`);
    }
  }
  if (!result.ok) {
    console.error("Type drift detected. Run `bun run generate` and commit the result.");
    process.exit(1);
  }
  console.log(`No type drift across ${result.entries.length} generated module(s).`);
}
