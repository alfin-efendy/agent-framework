// licences / provenance — the repository is original work under Apache-2.0.
//
//   - repo-level: the root `LICENSE` carries the Apache-2.0 text;
//   - content: no file declares a non-Apache SPDX licence, and no file embeds a
//     foreign OSS licence header block (a sign of vendored third-party text).
//
// The foreign-licence needles are assembled from fragments at runtime so this
// file's own rule definitions never match themselves.

import type { Finding, ScanContext } from "../types.ts";
import { textFiles } from "../walk.ts";

export const ID = "licences";
export const TITLE = "Apache-2.0 only; no vendored third-party text";

const APACHE_MARKERS = ["Apache License", "Version 2.0", "Licensed under the Apache License"];

// Assembled needles (kept out of this file as contiguous literals).
const SPDX_NEEDLE = ["SPDX", "License", "Identifier"].join("-") + ":";
const APACHE_ID = ["Apache", "2.0"].join("-");
const FOREIGN_BLOCKS: { name: string; needle: string }[] = [
  { name: "GPL licence header", needle: ["GNU", "GENERAL PUBLIC LICENSE"].join(" ") },
  { name: "MIT licence header", needle: ["Permission is hereby", "granted, free of charge"].join(" ") },
  { name: "BSD licence header", needle: ["Redistribution and use in", "source and binary forms"].join(" ") },
];

function spdxIdentifier(line: string): string | undefined {
  const at = line.indexOf(SPDX_NEEDLE);
  if (at < 0) return undefined;
  const rest = line.slice(at + SPDX_NEEDLE.length).trim();
  const m = /^[A-Za-z0-9.+-]+/.exec(rest);
  return m ? m[0] : undefined;
}

export function run(ctx: ScanContext): Finding[] {
  const findings: Finding[] = [];

  if (ctx.isRepoRoot) {
    const license = ctx.files.find((f) => f.rel === "LICENSE");
    if (!license || license.text === null) {
      findings.push({ check: ID, file: "LICENSE", message: "root LICENSE is missing" });
    } else {
      for (const marker of APACHE_MARKERS) {
        if (!license.text.includes(marker)) {
          findings.push({
            check: ID,
            file: "LICENSE",
            message: `root LICENSE is not Apache-2.0 (missing marker "${marker}")`,
          });
        }
      }
    }
  }

  for (const file of textFiles(ctx)) {
    if (file.rel === "LICENSE") continue;
    const lines = file.text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const id = spdxIdentifier(lines[i]!);
      if (id !== undefined && id !== APACHE_ID) {
        findings.push({
          check: ID,
          file: file.rel,
          line: i + 1,
          message: `declares a non-Apache SPDX licence (${id}); the tree is Apache-2.0 only`,
        });
      }
    }
    for (const block of FOREIGN_BLOCKS) {
      const at = file.text.indexOf(block.needle);
      if (at >= 0) {
        const line = file.text.slice(0, at).split("\n").length;
        findings.push({
          check: ID,
          file: file.rel,
          line,
          message: `embeds a ${block.name}; vendored third-party licence text is not allowed`,
        });
      }
    }
  }
  return findings;
}

export function note(ctx: ScanContext): string {
  return ctx.isRepoRoot
    ? "root LICENSE is Apache-2.0; no foreign licence text"
    : "no foreign licence text";
}
