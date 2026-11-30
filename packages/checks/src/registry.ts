// The registered Tier 0 checks, in the canonical order `afw-checks all` runs
// them. Each check module exports `ID`, `TITLE`, `run` and `note`.

import type { Check } from "./types.ts";
import * as frontmatter from "./checks/frontmatter.ts";
import * as nameFolder from "./checks/name-folder.ts";
import * as description from "./checks/description.ts";
import * as size from "./checks/size.ts";
import * as links from "./checks/links.ts";
import * as shellLint from "./checks/shell-lint.ts";
import * as secrets from "./checks/secrets.ts";
import * as licences from "./checks/licences.ts";
import * as provenance from "./checks/provenance.ts";
import * as pinnedKnowledge from "./checks/pinned-knowledge.ts";
import * as instructionContract from "./checks/instruction-contract.ts";
import * as forbiddenNames from "./checks/forbidden-names.ts";
import * as lineEndings from "./checks/line-endings.ts";
import * as riskScan from "./checks/risk-scan.ts";
import * as typecheck from "./checks/typecheck.ts";
import * as buildDrift from "./checks/build-drift.ts";

function asCheck(mod: {
  ID: string;
  TITLE: string;
  run: Check["run"];
  note?: Check["note"];
}): Check {
  return { id: mod.ID, title: mod.TITLE, run: mod.run, note: mod.note };
}

/** Every registered check, in canonical order. */
export const CHECKS: Check[] = [
  asCheck(frontmatter),
  asCheck(nameFolder),
  asCheck(description),
  asCheck(size),
  asCheck(links),
  asCheck(shellLint),
  asCheck(secrets),
  asCheck(licences),
  asCheck(provenance),
  asCheck(pinnedKnowledge),
  asCheck(instructionContract),
  asCheck(forbiddenNames),
  asCheck(lineEndings),
  asCheck(riskScan),
  asCheck(buildDrift),
  asCheck(typecheck),
];

/** Canonical check ids, in order. */
export const CHECK_IDS: string[] = CHECKS.map((c) => c.id);

/** Look a check up by id. */
export function checkById(id: string): Check | undefined {
  return CHECKS.find((c) => c.id === id);
}
