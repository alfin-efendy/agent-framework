// size budgets — shipped instruction files stay within a per-file byte budget,
// and the model-visible index (the descriptions a host shows) stays within a
// footprint budget counted ONCE per host-visible entrypoint.
//
// Phase-0 budgets: a single shipped instruction file (a manifest, a SKILL.md or a
// PLAYBOOK.md) must be at most 16 KiB, and the total of the host-visible
// descriptions must be at most 20000 characters. A plugin entrypoint's manifest
// description and its generated SKILL.md description are the SAME visible
// entrypoint, so they are counted once, not twice.

import type { Finding, ScanContext } from "../types.ts";
import { authoredFiles } from "../authored.ts";
import { textFiles } from "../walk.ts";

export const ID = "size";
export const TITLE = "per-file and model-visible-index footprint budgets";

const PER_FILE_BUDGET = 16 * 1024;
const INDEX_FOOTPRINT_BUDGET = 20000;

function baseName(rel: string): string {
  return rel.slice(rel.lastIndexOf("/") + 1);
}

/** The host-visible index footprint, counted once per entrypoint. */
function indexFootprint(ctx: ScanContext): number {
  const afs = authoredFiles(ctx);
  const entrypointDesc = new Map<string, number>();
  // A SKILL.md is the host-visible representation of an entrypoint; it wins.
  for (const af of afs) {
    if (af.kind !== "skill") continue;
    const key = af.identifier ?? af.folder;
    const d = af.descriptions.find((x) => x.path === "description");
    entrypointDesc.set(key, d ? d.value.length : 0);
  }
  // A plugin manifest entrypoint fills in only when no SKILL.md mirrors it.
  for (const af of afs) {
    if (af.kind !== "afw" || af.schemaKey !== "plugin") continue;
    for (const ep of af.entrypoints) {
      if (typeof ep.name === "string" && typeof ep.description === "string" && !entrypointDesc.has(ep.name)) {
        entrypointDesc.set(ep.name, ep.description.length);
      }
    }
  }
  let footprint = 0;
  for (const len of entrypointDesc.values()) footprint += len;
  // Non-entrypoint descriptions (manifest top-level, eval cases) each count once.
  for (const af of afs) {
    if (af.kind === "skill") continue;
    for (const d of af.descriptions) {
      if (d.path.startsWith("entrypoints[")) continue;
      footprint += d.value.length;
    }
  }
  return footprint;
}

export function run(ctx: ScanContext): Finding[] {
  const findings: Finding[] = [];
  // Per-file budget over shipped instruction files: manifests, skills, playbooks.
  const perFile: { rel: string; bytes: number }[] = [];
  for (const af of authoredFiles(ctx)) perFile.push({ rel: af.rel, bytes: af.file.bytes.length });
  for (const f of textFiles(ctx)) {
    if (baseName(f.rel) === "PLAYBOOK.md") perFile.push({ rel: f.rel, bytes: f.bytes.length });
  }
  for (const entry of perFile) {
    if (entry.bytes > PER_FILE_BUDGET) {
      findings.push({
        check: ID,
        file: entry.rel,
        message: `shipped instruction file is ${entry.bytes} bytes, over the ${PER_FILE_BUDGET}-byte per-file budget`,
      });
    }
  }
  const footprint = indexFootprint(ctx);
  if (footprint > INDEX_FOOTPRINT_BUDGET) {
    findings.push({
      check: ID,
      message: `the model-visible index footprint is ${footprint} chars, over the ${INDEX_FOOTPRINT_BUDGET}-char budget`,
    });
  }
  return findings;
}

export function note(ctx: ScanContext): string {
  const n = authoredFiles(ctx).length +
    textFiles(ctx).filter((f) => baseName(f.rel) === "PLAYBOOK.md").length;
  return `${n} shipped instruction files within the per-file and index footprint budgets`;
}
