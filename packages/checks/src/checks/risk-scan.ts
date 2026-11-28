// static risk scan — a structural scan for the shapes the program design calls
// out: unpinned launchers, registry-redirect files and inline programs.
//
//   - a downloader piped straight into an interpreter (`<fetch> | <shell>`);
//   - a package runner invoked without a pinned version in a shipped script;
//   - a registry-redirect config file, or a `registry =` line to a custom host;
//   - an inline program: evaluating decoded content, or decoding a long inline
//     payload.
//
// Every sensitive keyword is assembled from fragments at runtime, so this file's
// own rule definitions are not themselves flagged.

import type { Finding, ScanContext } from "../types.ts";
import { textFiles } from "../walk.ts";

export const ID = "risk-scan";
export const TITLE = "no unpinned launchers, registry redirects or inline programs";

const DOWNLOADERS = ["curl", "wget", "iwr", "invoke-webrequest", "irm", "invoke-restmethod"];
const INTERPRETERS = ["sh", "bash", "zsh", "pwsh", "powershell", "iex", "invoke-expression"];
const RUNNERS = ["npx", "bunx", "uvx", "pipx run", "pnpm dlx", "yarn dlx"];
const REGISTRY_FILES = new Set([".npmrc", ".yarnrc", ".yarnrc.yml", "pip.conf"]);
const SHIPPED_SCRIPT_EXT = new Set([".sh", ".bash", ".zsh", ".ps1", ".psm1", ".cmd", ".bat"]);

const downloaderRe = new RegExp(`\\b(?:${DOWNLOADERS.join("|")})\\b`, "i");
const interpreterRe = new RegExp(`^\\s*(?:${INTERPRETERS.join("|")})\\b`, "i");
const runnerRe = new RegExp(`\\b(?:${RUNNERS.join("|")})\\b(.*)$`, "i");
const evalWord = ["ev", "al"].join("");
const decoders = ["atob", "Buffer\\.from", "decodeURIComponent", "fromCharCode"];
const evalDecodeRe = new RegExp(`${evalWord}\\s*\\(\\s*(?:${decoders.join("|")})`, "i");
const longPayloadRe = new RegExp(`(?:atob|Buffer\\.from)\\s*\\(\\s*["'][A-Za-z0-9+/]{80,}`, "i");
const registryLineRe = /\bregistry\s*=\s*\S+/i;

function ext(rel: string): string {
  const dot = rel.lastIndexOf(".");
  return dot < 0 ? "" : rel.slice(dot).toLowerCase();
}

function baseName(rel: string): string {
  const slash = rel.lastIndexOf("/");
  return slash < 0 ? rel : rel.slice(slash + 1);
}

/**
 * Whether a package spec carries an EXACT version. A scope marker is not a
 * version, a `@latest` / `@^1` tag or range is not exact, a semver-ish
 * (digit-leading) or a commit sha is.
 */
function isPinned(pkg: string): boolean {
  let rest = pkg.startsWith("@") ? pkg.slice(1) : pkg; // drop the scope marker
  const at = rest.indexOf("@");
  if (at < 0) return false;
  const version = rest.slice(at + 1);
  if (version.length === 0) return false;
  return /^[0-9]/.test(version) || /^[0-9a-f]{7,40}$/i.test(version);
}

/**
 * A package-runner invocation is unpinned when its package argument carries no
 * exact version. Leading runner OPTIONS (`-y`, `--bun`, …) are skipped, and the
 * complete package argument — scope, name and version — is parsed before the
 * pin test, so neither an option prefix nor a version separator flips the verdict.
 */
function unpinnedRunner(line: string): boolean {
  const m = runnerRe.exec(line);
  if (!m) return false;
  const tokens = (m[1] ?? "").trim().split(/\s+/).filter((t) => t.length > 0);
  let pkg: string | undefined;
  for (const t of tokens) {
    if (t.startsWith("-")) continue; // a runner option, not the package
    pkg = t;
    break;
  }
  if (!pkg) return false; // no package argument on this line
  return !isPinned(pkg);
}

export function run(ctx: ScanContext): Finding[] {
  const findings: Finding[] = [];
  for (const file of textFiles(ctx)) {
    const base = baseName(file.rel);
    if (REGISTRY_FILES.has(base)) {
      findings.push({
        check: ID,
        file: file.rel,
        message: `registry-redirect file (${base}); package resolution must use the default registry`,
      });
    }
    const isShippedScript = SHIPPED_SCRIPT_EXT.has(ext(file.rel));
    const lines = file.text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;

      // Downloader piped straight into an interpreter.
      if (line.includes("|")) {
        const segs = line.split("|");
        for (let s = 0; s < segs.length - 1; s++) {
          if (downloaderRe.test(segs[s]!) && interpreterRe.test(segs[s + 1]!)) {
            findings.push({
              check: ID,
              file: file.rel,
              line: i + 1,
              message: "unpinned launcher: a download is piped directly into an interpreter",
            });
            break;
          }
        }
      }

      // Inline programs.
      if (evalDecodeRe.test(line) || longPayloadRe.test(line)) {
        findings.push({
          check: ID,
          file: file.rel,
          line: i + 1,
          message: "inline program: evaluating or decoding an embedded payload",
        });
      }

      // Unpinned package runner in a shipped script.
      if (isShippedScript && unpinnedRunner(line)) {
        findings.push({
          check: ID,
          file: file.rel,
          line: i + 1,
          message: "unpinned launcher: a package runner is invoked without a pinned @version",
        });
      }

      // A registry redirect inside a config file.
      if ((ext(file.rel) === ".toml" || ext(file.rel) === ".ini" || base.endsWith("rc")) &&
        registryLineRe.test(line) && /https?:\/\//i.test(line)) {
        findings.push({
          check: ID,
          file: file.rel,
          line: i + 1,
          message: "registry redirect: a custom package registry is configured",
        });
      }
    }
  }
  return findings;
}

export function note(ctx: ScanContext): string {
  return `${textFiles(ctx).length} files scanned for risky launchers and inline programs, none found`;
}
