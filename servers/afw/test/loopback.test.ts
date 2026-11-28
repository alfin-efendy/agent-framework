// The controlled reachable loopback endpoint (spec section 7, G-C network probe).
//
// The endpoint must be reachable on the loopback interface and serve ONLY a fixed
// non-secret marker — never the recorded header or any other observed data — so a
// reachable probe proves reachability without disclosing anything.

import { afterEach, describe, expect, test } from "bun:test";
import { startLoopbackProbe, LOOPBACK_MARKER, type LoopbackProbe } from "../src/loopback.ts";

let probe: LoopbackProbe | undefined;

afterEach(async () => {
  await probe?.close();
  probe = undefined;
});

describe("the loopback probe is reachable and serves only the fixed marker", () => {
  test("binds to 127.0.0.1 and returns exactly the marker", async () => {
    probe = await startLoopbackProbe();
    expect(probe.url.startsWith("http://127.0.0.1:")).toBe(true);
    const response = await fetch(probe.url);
    expect(response.ok).toBe(true);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.marker).toBe(LOOPBACK_MARKER);
    // The endpoint discloses nothing beyond the marker — no header, no record.
    expect(Object.keys(body)).toEqual(["marker"]);
  });

  test("the response body never carries header or record fields", async () => {
    probe = await startLoopbackProbe();
    const raw = await (await fetch(probe.url)).text();
    // A reachable probe response is non-secret by construction: it is literally the
    // marker object and nothing that could echo a recorded header.
    expect(raw).toBe(JSON.stringify({ marker: LOOPBACK_MARKER }));
    expect(raw).not.toContain("protocolVersion");
    expect(raw).not.toContain("clientInfo");
    expect(raw).not.toContain("header");
  });
});
