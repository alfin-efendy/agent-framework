// The client-facing relay of a run's journaled `log(...)` lines (spec 5 F31).
//
// The sandbox records each `log(...)` call's verbatim (redacted) argument array in
// call order, and the supervisor appends it to the run's OWNED log
// (`runs/<id>/log.jsonl`), tagged with the id of the execution that produced it. A
// run executes once on start and again on each replay, so the relay a client reads
// is exactly the LATEST execution's lines: the supervisor keeps them in memory while
// it holds the run, and a fresh supervisor reads them back from the owned log using
// the durable latest-execution marker. No new transport: the lines travel on the
// existing authenticated `result` surface (IPC, MCP and the library).

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";

const MARKER = "log-execution.json";

/** Durably mark the execution whose log lines are the run's current relay. Best-effort. */
export function markLogExecution(runDirectory: string, execution: string): void {
  try {
    // Only ever the run's own directory inside an EXISTING registry root, never the root.
    if (!existsSync(runDirectory)) {
      if (!existsSync(path.dirname(runDirectory))) return;
      mkdirSync(runDirectory);
    }
    const fd = openSync(path.join(runDirectory, MARKER), "w");
    try {
      writeFileSync(fd, JSON.stringify({ execution }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* the relay marker is best-effort, like the owned-log sink itself */
  }
}

/** The latest execution's journaled log lines, verbatim and in call order, from the owned log. */
export function latestExecutionLogs(runDirectory: string): unknown[][] {
  let execution: unknown;
  try {
    execution = (JSON.parse(readFileSync(path.join(runDirectory, MARKER), "utf8")) as { execution?: unknown }).execution;
  } catch {
    return [];
  }
  const file = path.join(runDirectory, "log.jsonl");
  if (typeof execution !== "string" || !existsSync(file)) return [];
  const lines: unknown[][] = [];
  for (const text of readFileSync(file, "utf8").split("\n")) {
    if (text.trim().length === 0) continue;
    try {
      const row = JSON.parse(text) as { line?: unknown; execution?: unknown };
      if (row.execution === execution && Array.isArray(row.line)) lines.push([...row.line]);
    } catch {
      /* a torn trailing line is not a relayed line */
    }
  }
  return lines;
}
