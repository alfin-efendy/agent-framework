#!/usr/bin/env bun
// afw-checks — the always-on Tier 0 static checks.
//
// Usage:
//   afw-checks all [path]            run every check over the repository (default
//                                    path = the repo root) and exit non-zero on
//                                    any failure.
//   afw-checks <check-id> [path]     run one check.
//   afw-checks list                  list the registered checks.
//   afw-checks forbidden-generate [--from <plaintext>] [--out <file>]
//                                    (re)write the one-way fingerprints file from
//                                    a plaintext list kept OUTSIDE the repository.

import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CHECKS, CHECK_IDS } from "./registry.ts";
import { formatResults, runChecks } from "./run.ts";
import { parsePlaintextList, renderFingerprintsFile } from "./fingerprint.ts";
import { repoRoot, canonical, isRepositoryDescendant } from "./repo.ts";

function optionValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  return undefined;
}

function runAndReport(only: string[] | undefined, pathArg: string | undefined): number {
  const root = pathArg ? resolve(process.cwd(), pathArg) : repoRoot();
  const isRepoRoot = root === repoRoot();
  const results = runChecks(root, { only, isRepoRoot });
  const { text, ok } = formatResults(results);
  process.stdout.write(text);
  return ok ? 0 : 1;
}

function forbiddenGenerate(args: string[]): number {
  const from = optionValue(args, "--from") ?? process.env.AFW_FORBIDDEN_NAMES_FILE?.trim();
  const out = optionValue(args, "--out") ?? join(repoRoot(), "scripts", "forbidden-names.sha256");
  if (!from) {
    process.stderr.write(
      "forbidden-generate: no plaintext list. Pass --from <path> or set " +
        "AFW_FORBIDDEN_NAMES_FILE (the list is kept OUTSIDE the repository).\n",
    );
    return 1;
  }
  if (isRepositoryDescendant(from)) {
    process.stderr.write(
      `forbidden-generate: the plaintext list must be kept OUTSIDE the repository, ` +
        `but ${canonical(from)} resolves inside it. Refusing to read it.\n`,
    );
    return 1;
  }
  let text: string;
  try {
    text = readFileSync(from, "utf8");
  } catch (e) {
    process.stderr.write(`forbidden-generate: cannot read ${from}: ${(e as Error).message}\n`);
    return 1;
  }
  const { tokens, invalid } = parsePlaintextList(text);
  if (invalid.length > 0) {
    const where = invalid.map((v) => `line ${v.line}`).join(", ");
    process.stderr.write(
      `forbidden-generate: ${invalid.length} unsupported entr${invalid.length === 1 ? "y" : "ies"} ` +
        `(${where}); a token is lower-case alphanumerics joined by -, _ or . — nothing written.\n`,
    );
    return 1;
  }
  writeFileSync(out, renderFingerprintsFile(tokens));
  process.stdout.write(
    `forbidden-generate: wrote ${tokens.length} fingerprints to ${out} (no plaintext committed).\n`,
  );
  return 0;
}

function listChecks(): number {
  process.stdout.write("afw-checks — registered Tier 0 checks:\n");
  for (const c of CHECKS) process.stdout.write(`  ${c.id.padEnd(22)} ${c.title}\n`);
  return 0;
}

function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    process.stdout.write(
      "Usage: afw-checks <all|list|forbidden-generate|" + CHECK_IDS.join("|") + "> [path]\n",
    );
    return cmd ? 0 : 1;
  }
  if (cmd === "list") return listChecks();
  if (cmd === "forbidden-generate") return forbiddenGenerate(rest);
  if (cmd === "all") {
    const pathArg = rest.find((a) => !a.startsWith("-"));
    return runAndReport(undefined, pathArg);
  }
  if (CHECK_IDS.includes(cmd)) {
    const pathArg = rest.find((a) => !a.startsWith("-"));
    return runAndReport([cmd], pathArg);
  }
  process.stderr.write(`afw-checks: unknown command "${cmd}". Try: all, list, ${CHECK_IDS.join(", ")}.\n`);
  return 1;
}

process.exit(main(process.argv.slice(2)));
