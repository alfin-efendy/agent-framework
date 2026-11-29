// Offline unit tests for the CI-wiring assertion (spec sections 13, 16; plan task
// T12): it passes on the real ci.yml and FAILS on a synthetic regressed config.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import {
  CiConfigError,
  assertAcceptanceGatedToNightly,
  assertCiConfig,
  assertWorkflows,
  inspectCiConfig,
} from "./lib/ci-config.ts";
import { repoRoot } from "../../scripts/env-bootstrap.ts";

const ROOT = repoRoot();

/** A clean, offline-only CI config (both platforms, tier0 + tier1, no acceptance). */
const CLEAN = `
name: CI
jobs:
  gate:
    strategy:
      matrix:
        os: [windows-latest, ubuntu-latest]
    steps:
      - run: bun run ci:tier0
      - run: bun test packages/schemas
      - run: bun test packages/workflow
      - run: bun test tests/conformance/runtime   # conformance-runtime
`;

describe("the CI-config assertion passes on the real workflows", () => {
  test("the real ci.yml wires tier0 + offline tier1 on both platforms", () => {
    const ci = readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
    const facts = inspectCiConfig(ci);
    expect(facts.matrixOs).toContain("windows-latest");
    expect(facts.matrixOs).toContain("ubuntu-latest");
    expect(facts.tier0).toBe(true);
    expect(facts.tier1Offline).toBe(true);
    expect(facts.noHostedAcceptance).toBe(true);
    expect(() => assertCiConfig(ci)).not.toThrow();
  });

  test("the real nightly.yml gates the authenticated gate to a self-hosted Windows runner", () => {
    const nightly = readFileSync(path.join(ROOT, ".github", "workflows", "nightly.yml"), "utf8");
    expect(() => assertAcceptanceGatedToNightly(nightly)).not.toThrow();
  });

  test("assertWorkflows passes over the real repository", () => {
    expect(() => assertWorkflows(ROOT)).not.toThrow();
  });

  test("the clean synthetic config passes", () => {
    expect(() => assertCiConfig(CLEAN)).not.toThrow();
  });
});

describe("the CI-config assertion FAILS on a synthetic regression", () => {
  test("hosted acceptance added (bun run gate in the hosted job) is rejected", () => {
    const regressed = CLEAN + "      - run: bun run gate\n";
    expect(() => assertCiConfig(regressed)).toThrow(CiConfigError);
  });

  test("hosted acceptance added (bun run acceptance) is rejected", () => {
    const regressed = CLEAN + "      - run: bun run acceptance\n";
    expect(() => assertCiConfig(regressed)).toThrow(CiConfigError);
  });

  test("a dropped platform (windows-only matrix) is rejected", () => {
    const dropped = `
name: CI
jobs:
  gate:
    strategy:
      matrix:
        os: [windows-latest]
    steps:
      - run: bun run ci:tier0
      - run: bun test packages/schemas
      - run: bun test packages/workflow
      - run: bun test tests/conformance/runtime   # conformance-runtime
`;
    expect(() => assertCiConfig(dropped)).toThrow(CiConfigError);
  });

  test("a job made non-offline (gate:install) is rejected", () => {
    const regressed = CLEAN + "      - run: bun run gate:install\n";
    expect(() => assertCiConfig(regressed)).toThrow(CiConfigError);
  });

  test("a missing tier0 wiring is rejected", () => {
    const noTier0 = `
name: CI
jobs:
  gate:
    strategy:
      matrix:
        os: [windows-latest, ubuntu-latest]
    steps:
      - run: bun test packages/schemas
      - run: bun test packages/workflow
      - run: bun test tests/conformance/runtime   # conformance-runtime
`;
    expect(() => assertCiConfig(noTier0)).toThrow(CiConfigError);
  });
});
