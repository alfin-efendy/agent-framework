// Catalog byte-parity (spec 5.1, 15.7). Over the temporary fixture output, three
// resolution paths return byte-identical catalog data:
//   1. the runtime path   -- resolveCatalog() (the library reader the runtime uses),
//   2. a bundled script   -- the emitted resolve-catalog.mjs run with node,
//   3. a direct file read  -- catalog.json's bytes.
// The MCP-served reader and the real runtime reader are exercised on the committed
// targets by the integration task (T13); T4 owns neither the runtime nor the server.

import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import {
  RESOLVER_SCRIPT_FILENAME,
  generate,
  resolveCatalog,
  serializeCatalog,
} from "../src/index.ts";
import { FIXTURE_PLUGIN_DIR, makeTempDir } from "./helpers.ts";

const temp = makeTempDir("parity-");
afterAll(() => temp.dispose());

describe("catalog resolution is byte-identical across resolution paths", () => {
  const result = generate({ sourceDir: FIXTURE_PLUGIN_DIR, outDir: temp.dir });

  for (const target of result.targets) {
    test(`${target.id}: runtime path, bundled script and direct read agree byte for byte`, () => {
      const catalogPath = join(target.root, "catalog.json");

      // 3. Direct file read: the raw bytes on disk.
      const directBytes = readFileSync(catalogPath);

      // 2. Bundled script: run the emitted resolver with node; capture stdout bytes.
      const scriptBytes = execFileSync("node", [join(target.root, RESOLVER_SCRIPT_FILENAME)]);

      // 1. Runtime path: the library reader, re-serialized in the one canonical form.
      const runtimeBytes = Buffer.from(serializeCatalog(resolveCatalog(target.root)), "utf8");

      expect(scriptBytes.equals(directBytes)).toBe(true);
      expect(runtimeBytes.equals(directBytes)).toBe(true);

      // And the resolved object round-trips to the build catalog.
      expect(resolveCatalog(target.root)).toEqual(result.catalog);
    });
  }
});
