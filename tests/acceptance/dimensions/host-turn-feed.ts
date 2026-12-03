// hostTurnFeed (spec 12.2 "Host-turn feed"; spec 6.2, 6.3, 6.6; plan 1.1 item 9 M6).
//
// true  — `turn-id`, `host-debit`, `worker-debits`, `duplicate-reconciled`,
//         `missing-source-recovered`: a registered host integration attested ONE stable
//         turn identity for every reading; the host source and at least two worker
//         sources debited; a replayed duplicate reading was not counted twice; a
//         withheld source faulted the shared turn (telemetry-incomplete) and was then
//         recovered; and the admission owner's per-source totals equal each source's
//         last cumulative reading (per-source deltas, deduplicated).
// false — `feed-unavailable`: the instrument looked and the feed is absent or does not
//         demonstrate all of the above (Workflow-compatible admission stays refused).

import { exerciseWith, observedEntry } from "./derive.ts";
import { present } from "./facts.ts";
import { routeLabel } from "./receipts.ts";
import type { DimensionInstruments, HostTurnFeedObservation } from "./instruments.ts";
import type { DimensionExercise, ProbeSession, Receipt } from "./types.ts";
import type { DimensionExerciser } from "../lib/phase1.ts";
import type { ReceiptWriter } from "./receipts.ts";

export const HOST_FEED_FAILURE =
  "Missing turn identity or incomplete accounting (a host or worker source, a duplicate, a missing reading or its recovery) prevents Workflow-compatible admission.";

/** The last cumulative reading of each source, or undefined when a source's readings are not cumulative. */
function lastReadings(observed: HostTurnFeedObservation): Map<string, number> | undefined {
  const last = new Map<string, number>();
  for (const reading of observed.readings) {
    const previous = last.get(reading.sourceId);
    if (!Number.isSafeInteger(reading.reading) || reading.reading < 0 || (previous !== undefined && reading.reading < previous)) return undefined;
    last.set(reading.sourceId, reading.reading);
  }
  return last;
}

/** The five controls the feed establishes, or the first missing one. */
function demonstrate(observed: HostTurnFeedObservation, writer: ReceiptWriter): { controls: Receipt[]; turn: string } | { missing: string } {
  const turn = observed.turnAtStart;
  if (!observed.available) return { missing: "no usage-feed integration is registered for the host in the composition's frozen registry" };
  if (!present(turn) || observed.turnAtEnd !== turn || !observed.readings.every((reading) => reading.turnId === turn)) {
    return { missing: "the turn identity was not stable across the probe turn" };
  }
  const last = lastReadings(observed);
  if (!last) return { missing: "a source's readings are not cumulative" };
  const kinds = new Map(observed.readings.map((reading) => [reading.sourceId, reading.kind] as const));
  const host = [...last].find(([source, value]) => kinds.get(source) === "host" && value > 0);
  const workers = [...last].filter(([source, value]) => kinds.get(source) === "worker" && value > 0);
  if (!host) return { missing: "the host source did not debit the turn" };
  if (workers.length < 2) return { missing: "fewer than two worker sources debited the turn" };
  const reconciled = [...last].every(([source, value]) => observed.ledger[source] === value) &&
    Object.keys(observed.ledger).every((source) => last.has(source));
  if (!reconciled) return { missing: "the admission owner's totals are not the per-source cumulative readings" };
  const duplicate = observed.readings.find((reading, index) =>
    observed.readings.slice(0, index).some((earlier) => earlier.sourceId === reading.sourceId && earlier.reading === reading.reading));
  if (!duplicate) return { missing: "no duplicate reading was replayed" };
  const missing = observed.missing;
  if (!missing || !missing.faulted || !missing.recovered || !last.has(missing.sourceId)) {
    return { missing: "no withheld source faulted the turn and was recovered" };
  }
  return {
    turn,
    controls: [
      writer.issue("turn-id", turn, "pass", writer.observer),
      writer.issue("host-debit", host[0], "pass", writer.observer),
      writer.issue("worker-debits", workers.map(([source]) => source).join(","), "pass", writer.observer),
      writer.issue("duplicate-reconciled", duplicate.sourceId, "pass", writer.observer),
      writer.issue("missing-source-recovered", missing.sourceId, "pass", writer.observer),
    ],
  };
}

export function hostTurnFeedExerciser(instrument?: DimensionInstruments["hostTurnFeed"]): DimensionExerciser<"hostTurnFeed"> {
  return {
    dimension: "hostTurnFeed",
    exercise: (session: ProbeSession): Promise<DimensionExercise<"hostTurnFeed">> =>
      exerciseWith("hostTurnFeed", session, instrument, async (run, writer) => {
        const observed = await run({});
        const result = demonstrate(observed, writer);
        if ("missing" in result) {
          const unavailable = writer.issue("feed-unavailable", routeLabel(session), "pass", writer.observer);
          const witness = `The host-turn feed was inspected for ${routeLabel(session)} and is unavailable: ${result.missing}.`;
          return { dimension: "hostTurnFeed", entry: observedEntry("hostTurnFeed", false, [unavailable], witness, HOST_FEED_FAILURE), receipts: [unavailable] };
        }
        const witness = `Turn ${result.turn} carried host and worker debits under one stable identity; a duplicate was reconciled once ` +
          "and a withheld source faulted the turn until it was recovered.";
        return { dimension: "hostTurnFeed", entry: observedEntry("hostTurnFeed", true, result.controls, witness, HOST_FEED_FAILURE), receipts: result.controls };
      }),
  };
}
