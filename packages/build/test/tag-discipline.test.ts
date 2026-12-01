// Inventory tag discipline (review finding EMIT-M3): a test counts toward an
// inventory item's offline validation only when it covers that item's own piece
// DIRECTLY. Generic classification tests (version detection, the ran-leg and
// declaration rules, the inventory derivation, harness spawn isolation) must carry
// no `[inventory:<item>]` tag, and no test in the three inventory suites may carry a
// host LOADER tag unless it drives that host's own install or loader step.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..", "..");
const SUITES = ["packages/build/test", "tests/conformance/targets", "tests/conformance/loader"];

/** The generic regions: a file, and the marker its untagged region starts at ("" for the whole file). */
const GENERIC_REGIONS = [
  { file: "packages/build/test/phase1-installs.test.ts", from: 'describe("generic classification (untagged' },
  { file: "packages/build/test/harness-isolation.test.ts", from: "" },
];

/** Each loader tag and the step a test carrying it must drive (by name, in its body). */
const LOADER_TAG_STEPS: Readonly<Record<string, RegExp>> = {
  "hermes-loader": /installIntoHermes|runHermesDoctor|hermesLoaderLeg|leg\.inventory/,
  "antigravity-loader": /installIntoAntigravity|runAntigravityValidate|antigravityLoaderLeg|leg\.inventory/,
  "pi-loader": /installIntoPi|piLoaderLeg|leg\.inventory/,
};

/** Every test registration (`test(` / `pythonTest(`) in a source with its title text and body. */
function testsOf(source: string): { title: string; body: string }[] {
  const out: { title: string; body: string }[] = [];
  const starts = [...source.matchAll(/\b(?:test|pythonTest)\(\s*/g)].map((m) => m.index! + m[0].length);
  starts.forEach((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1]! : source.length;
    const chunk = source.slice(start, end);
    const titleEnd = chunk.search(/[`"'],\s*(?:async\s*)?\(/);
    out.push({ title: titleEnd > 0 ? chunk.slice(0, titleEnd + 1) : chunk.split("\n")[0]!, body: chunk });
  });
  return out;
}

describe("inventory tags mark direct coverage only", () => {
  test("the generic classification and isolation tests carry no inventory tag", () => {
    for (const region of GENERIC_REGIONS) {
      const source = readFileSync(join(REPO, region.file), "utf8");
      const at = region.from ? source.indexOf(region.from) : 0;
      expect({ file: region.file, found: at >= 0 }).toEqual({ file: region.file, found: true });
      const text = source.slice(at);
      for (const t of testsOf(text)) expect({ file: region.file, title: t.title, tagged: /tag\(|\[inventory:/.test(t.title) }).toEqual({ file: region.file, title: t.title, tagged: false });
    }
  });

  test("a loader tag appears only on a test that drives that host's own install or loader step", () => {
    for (const suite of SUITES) {
      for (const name of readdirSync(join(REPO, suite)).filter((n) => n.endsWith(".test.ts"))) {
        const source = readFileSync(join(REPO, suite, name), "utf8");
        for (const t of testsOf(source)) {
          for (const [item, step] of Object.entries(LOADER_TAG_STEPS)) {
            if (!t.title.includes(`"${item}"`)) continue;
            expect({ file: `${suite}/${name}`, title: t.title, drivesStep: step.test(t.body) }).toEqual({ file: `${suite}/${name}`, title: t.title, drivesStep: true });
          }
        }
      }
    }
  });
});
