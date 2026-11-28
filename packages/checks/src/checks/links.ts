// links — internal (relative) links in Markdown resolve on disk; no network
// fetch happens at check time.
//
// Inline links `[text](target)` and reference definitions `[id]: target` are
// examined. External links (a URL scheme, or protocol-relative `//`), pure
// anchors (`#section`), and `mailto:` / `tel:` targets are left alone. A
// relative target (with any `#fragment` stripped) must resolve to an existing
// file or directory, relative to the linking file. Fenced code blocks are
// skipped so example snippets are not treated as live links.

import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Finding, ScanContext } from "../types.ts";
import { textFiles } from "../walk.ts";

export const ID = "links";
export const TITLE = "internal Markdown links resolve (no fetch)";

const inlineRe = /\[[^\]]*\]\(([^)]+)\)/g;
const refDefRe = /^\s*\[[^\]]+\]:\s+(\S+)/;

function isExternal(target: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return true; // any URI scheme
  if (target.startsWith("//")) return true; // protocol-relative
  if (target.startsWith("#")) return true; // pure anchor
  if (target.includes("${") || target.startsWith("{")) return true; // templated
  return false;
}

function fileTarget(target: string): string {
  const hash = target.indexOf("#");
  const q = target.indexOf("?");
  let end = target.length;
  if (hash >= 0) end = Math.min(end, hash);
  if (q >= 0) end = Math.min(end, q);
  return target.slice(0, end).trim();
}

function checkTarget(fileAbs: string, root: string, rawTarget: string): boolean {
  const target = rawTarget.trim().replace(/^<|>$/g, "");
  if (isExternal(target)) return true;
  const filePart = fileTarget(target);
  if (filePart.length === 0) return true; // in-page anchor only
  const base = filePart.startsWith("/") ? root : dirname(fileAbs);
  const abs = filePart.startsWith("/")
    ? resolve(root, `.${filePart}`)
    : resolve(base, filePart);
  return existsSync(abs);
}

export function run(ctx: ScanContext): Finding[] {
  const findings: Finding[] = [];
  for (const file of textFiles(ctx)) {
    if (!file.rel.toLowerCase().endsWith(".md")) continue;
    const lines = file.text.split("\n");
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;

      const ref = refDefRe.exec(line);
      if (ref && !checkTarget(file.abs, ctx.root, ref[1]!)) {
        findings.push({
          check: ID,
          file: file.rel,
          line: i + 1,
          message: `reference link target does not resolve: ${ref[1]}`,
        });
      }

      let m: RegExpExecArray | null;
      inlineRe.lastIndex = 0;
      while ((m = inlineRe.exec(line)) !== null) {
        const target = m[1]!;
        if (!checkTarget(file.abs, ctx.root, target)) {
          findings.push({
            check: ID,
            file: file.rel,
            line: i + 1,
            message: `internal link target does not resolve: ${target}`,
          });
        }
      }
    }
  }
  return findings;
}

export function note(ctx: ScanContext): string {
  const n = textFiles(ctx).filter((f) => f.rel.toLowerCase().endsWith(".md")).length;
  return `${n} Markdown files scanned, all internal links resolve`;
}
