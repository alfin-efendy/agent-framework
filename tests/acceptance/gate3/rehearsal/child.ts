// One supervisor PROCESS of the rehearsal's interruption race (spec 7.3 F41, cross-process).
//
//   origin   compose the scene with a cut plan, create the run (the run id and its
//            capability are written to the scene's private handoff file at creation),
//            and run until the cut ends this process at its durable boundary;
//   resume   compose the same scene, signal readiness, wait for the parent's start
//            signal (so both resumers race), then run `afw resume <run>` through the
//            CLI against this process's own supervisor, and write the outcome.
//
// The request arrives as JSON on stdin (never in argv); outcomes are written to files
// in the scene's private race directory (never parsed from a stream a hard exit could
// truncate). The capability is a disposable rehearsal capability of a scratch scene.

import { existsSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { composeScene, loadScene, WRITER_GRANT } from "./scene.ts";
import type { CutPlan } from "../cutting.ts";

interface OriginRequest {
  readonly mode: "origin";
  readonly scene: string;
  readonly script: string;
  readonly driverId: string;
  readonly cut?: CutPlan;
}
interface ResumeRequest {
  readonly mode: "resume";
  readonly scene: string;
  readonly index: number;
  readonly runId: string;
  readonly capability: string;
}

const request = JSON.parse(await Bun.stdin.text()) as OriginRequest | ResumeRequest;
const scene = loadScene(request.scene);
const raceDir = path.join(scene.dir, "race");

if (request.mode === "origin") {
  const composed = await composeScene(scene, request.cut ? { cut: request.cut } : {});
  const created = await composed.daemon.supervisor.createDetachedRun(
    { script: request.script, scriptId: `gate3-${scene.label}`, args: null, driverId: request.driverId },
    WRITER_GRANT,
    { ceiling: WRITER_GRANT, deliver: async () => {} },
  );
  writeFileSync(path.join(raceDir, "handoff.json"), JSON.stringify({ runId: created.runId, capability: created.capabilityToken }), "utf8");
  let outcome: { status: string; error?: string };
  try {
    const result = await created.completion;
    outcome = { status: result.status, ...(result.error ? { error: result.error } : {}) };
  } catch (error) {
    outcome = { status: "rejected", error: error instanceof Error ? error.message : String(error) };
  }
  writeFileSync(path.join(raceDir, "origin.json"), JSON.stringify(outcome), "utf8");
  await composed.close();
  process.exit(0);
} else {
  const composed = await composeScene(scene);
  const cli = composed.cli({ [request.runId]: request.capability });
  writeFileSync(path.join(raceDir, `ready-${request.index}`), "ready", "utf8");
  const deadline = Date.now() + 120_000;
  while (!existsSync(path.join(raceDir, "go"))) {
    if (Date.now() > deadline) {
      writeFileSync(path.join(raceDir, `resume-${request.index}.json`), JSON.stringify({ code: -1, out: "", err: "no start signal" }), "utf8");
      process.exit(1);
    }
    await Bun.sleep(5);
  }
  const startedAt = Date.now();
  const result = await cli.exec(["resume", request.runId]);
  writeFileSync(path.join(raceDir, `resume-${request.index}.json`),
    JSON.stringify({ code: result.code, out: result.out, err: result.err, startedAt, endedAt: Date.now(), pid: process.pid }), "utf8");
  await composed.close();
  process.exit(0);
}
