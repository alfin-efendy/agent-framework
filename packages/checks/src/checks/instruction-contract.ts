// instruction-contract lint — when a tool contract changes, every instruction
// surface that mentions it must change in the same change.
//
// The authoritative inputs are:
//   - the tool registry, `mcp.afw.yaml` (`tools[].name`), which names the real
//     tool surface a host exposes;
//   - a `*.contract.json` registry recording, per tool,
//     `{ tool, contractHash, surfaces: [relPath] }`, where `contractHash` is the
//     digest the generator computed for that tool's contract.
//
// Each listed surface must embed the marker `contract:<tool>@<contractHash>`, and
// — beyond the trusted list — every DISCOVERED instruction surface (a `.md`,
// `.mjs` or `.js` file) that MENTIONS the tool must embed the current marker too,
// so a source-contract change that bumps the hash forces every mentioning surface
// (listed or not, including committed generated modules) to be updated. A contract
// that names a tool no registry declares is itself a finding.
//
// Phase 0 ships no `*.contract.json` registry (the hashes come from the generator
// at integration), so over the real tree there is nothing to enforce yet; the
// discovery and source-change behaviour is proven by the fixtures.

import { parseYaml } from "@afw/schemas";
import type { Finding, ScanContext, ScanFile } from "../types.ts";
import { textFiles } from "../walk.ts";

export const ID = "instruction-contract";
export const TITLE = "instruction surfaces track their tool contract's hash";

const SURFACE_EXT = new Set([".md", ".mjs", ".js"]);

interface ContractEntry {
  tool?: unknown;
  contractHash?: unknown;
  surfaces?: unknown;
}

function dirOf(rel: string): string {
  const slash = rel.lastIndexOf("/");
  return slash < 0 ? "" : rel.slice(0, slash);
}

function baseName(rel: string): string {
  return rel.slice(rel.lastIndexOf("/") + 1);
}

function ext(rel: string): string {
  const dot = rel.lastIndexOf(".");
  return dot < 0 ? "" : rel.slice(dot).toLowerCase();
}

function joinRel(dir: string, rel: string): string {
  const parts = (dir ? `${dir}/${rel}` : rel).split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "" || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return out.join("/");
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isMcpRegistry(rel: string): boolean {
  const base = baseName(rel).toLowerCase();
  return base === "mcp.afw.yaml" || base.endsWith(".mcp.afw.yaml");
}

/** Tool names declared across the mcp registries. */
function declaredTools(ctx: ScanContext): Set<string> {
  const tools = new Set<string>();
  for (const f of textFiles(ctx)) {
    if (!isMcpRegistry(f.rel)) continue;
    let data: unknown;
    try {
      data = parseYaml(f.text);
    } catch {
      continue;
    }
    const list = (data as { tools?: unknown })?.tools;
    if (!Array.isArray(list)) continue;
    for (const t of list) {
      const name = (t as { name?: unknown })?.name;
      if (typeof name === "string" && name.length > 0) tools.add(name);
    }
  }
  return tools;
}

export function run(ctx: ScanContext): Finding[] {
  const findings: Finding[] = [];
  const byRel = new Map<string, ScanFile>();
  for (const f of ctx.files) byRel.set(f.rel, f);
  const tools = declaredTools(ctx);

  // Collect contract entries (tool -> current marker) and verify listed surfaces.
  const activeMarkers: { tool: string; marker: string }[] = [];
  const reportedSurfaces = new Set<string>();

  for (const file of textFiles(ctx)) {
    if (!file.rel.endsWith(".contract.json")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(file.text);
    } catch (e) {
      findings.push({ check: ID, file: file.rel, message: `registry does not parse: ${(e as Error).message}` });
      continue;
    }
    const entries: ContractEntry[] = Array.isArray(parsed)
      ? (parsed as ContractEntry[])
      : Array.isArray((parsed as { contracts?: unknown }).contracts)
        ? ((parsed as { contracts: ContractEntry[] }).contracts)
        : [parsed as ContractEntry];
    const dir = dirOf(file.rel);
    for (const entry of entries) {
      if (typeof entry.tool !== "string" || typeof entry.contractHash !== "string") {
        findings.push({ check: ID, file: file.rel, message: "contract entry missing tool or contractHash" });
        continue;
      }
      const marker = `contract:${entry.tool}@${entry.contractHash}`;
      activeMarkers.push({ tool: entry.tool, marker });
      if (tools.size > 0 && !tools.has(entry.tool)) {
        findings.push({
          check: ID,
          file: file.rel,
          message: `contract names tool "${entry.tool}", which no mcp registry declares`,
        });
      }
      const surfaces = Array.isArray(entry.surfaces) ? entry.surfaces : [];
      if (surfaces.length === 0) {
        findings.push({ check: ID, file: file.rel, message: `contract "${entry.tool}" lists no instruction surfaces` });
        continue;
      }
      for (const s of surfaces) {
        if (typeof s !== "string") continue;
        const surfaceRel = joinRel(dir, s);
        const surface = byRel.get(surfaceRel);
        if (!surface || surface.text === null) {
          findings.push({ check: ID, file: file.rel, message: `surface not found for "${entry.tool}": ${s}` });
          continue;
        }
        if (!surface.text.includes(marker)) {
          reportedSurfaces.add(surfaceRel);
          findings.push({
            check: ID,
            file: surfaceRel,
            message: `instruction surface is out of date with the "${entry.tool}" contract (missing marker ${marker})`,
          });
        }
      }
    }
  }

  // Discovery: any instruction surface mentioning a contracted tool must carry
  // the current marker, even if the registry's surface list omits it.
  for (const { tool, marker } of activeMarkers) {
    const mentionRe = new RegExp(`\\b${escapeRe(tool)}\\b`);
    for (const file of textFiles(ctx)) {
      if (file.rel.endsWith(".contract.json") || isMcpRegistry(file.rel)) continue;
      if (!SURFACE_EXT.has(ext(file.rel))) continue;
      if (reportedSurfaces.has(file.rel)) continue;
      if (!mentionRe.test(file.text)) continue;
      if (!file.text.includes(marker)) {
        reportedSurfaces.add(file.rel);
        findings.push({
          check: ID,
          file: file.rel,
          message: `instruction surface mentions "${tool}" but is out of date with its contract (missing marker ${marker})`,
        });
      }
    }
  }

  return findings;
}

export function note(ctx: ScanContext): string {
  const contracts = textFiles(ctx).filter((f) => f.rel.endsWith(".contract.json")).length;
  if (contracts > 0) return `${contracts} tool-contract registries in sync with their surfaces`;
  const tools = declaredTools(ctx).size;
  return tools === 0
    ? "no tool contracts"
    : `${tools} declared tools; contract-hash tracking activates with the generated contract registry`;
}
