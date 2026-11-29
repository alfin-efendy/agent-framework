import { expect, spyOn, test } from "bun:test";
import * as path from "node:path";
import { BoundaryPolicy, type ProbeReceipt } from "@afw/workflow";
import { readJson } from "./lib/env.ts";
import * as harness from "./lib/harness.ts";
import { confinedWorkerUnsupported, gateResult } from "./lib/types.ts";
import { probeCapabilities } from "./probe-capabilities.ts";
import { report } from "./run.ts";

for (const [driver, other, directory] of [
  ["claude-cli", "acp-generic", "boundary-claude-"],
  ["acp-generic", "claude-cli", "boundary-acp-"],
] as const) {
  for (const fault of ["empty executor digest", "incorrect egress digest", "swapped executor kind", "swapped egress kind"] as const) {
    test(`${driver} rejects its own ${fault} and fails acceptance`, async () => {
      const change = (receipt: ProbeReceipt): ProbeReceipt => {
        if (fault === "empty executor digest") return { ...receipt, digest: "" };
        if (fault === "incorrect egress digest") return { ...receipt, digest: "f".repeat(64) };
        return { ...receipt, probe: receipt.probe === "execution-boundary" ? "network-denial" : "execution-boundary" };
      };
      const write = BoundaryPolicy.authorizeWrite;
      const egress = BoundaryPolicy.authorizeEgress;
      const executorSpy = spyOn(BoundaryPolicy, "authorizeWrite").mockImplementation((config, target) => {
        const result = write(config, target);
        return !result.allowed && config.worktreePath.includes(directory) && fault.includes("executor")
          ? { ...result, receipt: change(result.receipt) } : result;
      });
      const egressSpy = spyOn(BoundaryPolicy, "authorizeEgress").mockImplementation((config, endpoint) => {
        const result = egress(config, endpoint);
        return !result.allowed && config.worktreePath.includes(directory) && fault.includes("egress")
          ? { ...result, receipt: change(result.receipt) } : result;
      });
      const hosts = spyOn(harness, "probeHarness").mockImplementation(name => ({ name, present: false, responded: false }));
      try {
        const probe = await probeCapabilities();
        const verified = (id: string) => readJson<{ policyVerifiedOffline: boolean }>(
          path.join(probe.recordsDir, `${id}.probe-report.json`),
        ).policyVerifiedOffline;
        expect(verified(other)).toBe(true);
        expect(verified(driver)).toBe(false);
        expect(report({
          results: [gateResult("G-C", "worktree", [confinedWorkerUnsupported("live-os-denial", "deferred")])],
          selected: ["G-C"],
          probeSummary: {
            boundaryPolicyVerified: probe.boundary.policyVerified, boundaryReason: probe.boundary.reason,
            claude: "absent", opencode: "absent",
          },
        })).toBe(1);
      } finally {
        hosts.mockRestore();
        egressSpy.mockRestore();
        executorSpy.mockRestore();
      }
    });
  }
}
