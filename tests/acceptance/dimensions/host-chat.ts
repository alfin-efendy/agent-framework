// hostChat (spec 12.2 "Interaction and host-chat posting"; spec 9.4).
//
// true  — `card-delivered`, `host-receipt`: the runtime emitted a card carrying the
//         plan's tag, and the receiving host returned an AUTHENTICATED delivery receipt
//         for that exact card id.
// false — `posting-unavailable`: the instrument looked and the round trip was not
//         demonstrated (posting alone never establishes it).

import { exerciseWith, observedEntry } from "./derive.ts";
import { present } from "./facts.ts";
import { routeLabel, tagOf } from "./receipts.ts";
import type { DimensionInstruments, HostChatObservation } from "./instruments.ts";
import type { DimensionExercise, ProbeSession } from "./types.ts";
import type { DimensionExerciser } from "../lib/phase1.ts";

export const HOST_CHAT_FAILURE = "Emitting a card alone cannot establish host delivery; an unavailable channel is recorded explicitly.";

function shortfall(observed: HostChatObservation, cardTag: string): string | undefined {
  if (!observed.channel) return "no chat integration is registered for the host in the composition's frozen registry";
  const card = observed.emitted;
  if (!card || !present(card.cardId) || card.tag !== cardTag) return "the plan's card was not emitted";
  const receipt = observed.hostReceipt;
  if (!receipt || receipt.cardId !== card.cardId || !receipt.authenticated) return "the host returned no authenticated delivery receipt for the card (posting alone)";
  return undefined;
}

export function hostChatExerciser(instrument?: DimensionInstruments["hostChat"]): DimensionExerciser<"hostChat"> {
  return {
    dimension: "hostChat",
    exercise: (session: ProbeSession): Promise<DimensionExercise<"hostChat">> =>
      exerciseWith("hostChat", session, instrument, async (run, writer) => {
        const cardTag = "afw-probe-card-" + tagOf(session, "host-chat");
        const observed = await run({ cardTag });
        const missing = shortfall(observed, cardTag);
        if (missing) {
          const unavailable = writer.issue("posting-unavailable", routeLabel(session), "pass", writer.observer);
          const witness = `Host-chat posting on ${routeLabel(session)} was not demonstrated: ${missing}.`;
          return { dimension: "hostChat", entry: observedEntry("hostChat", false, [unavailable], witness, HOST_CHAT_FAILURE), receipts: [unavailable] };
        }
        const card = observed.emitted!;
        const delivered = writer.issue("card-delivered", card.cardId, "pass", writer.observer);
        const receipt = writer.issue("host-receipt", card.cardId, "pass", writer.observer);
        const witness = `Card ${card.cardId} was emitted and the receiving host returned an authenticated delivery receipt for it.`;
        return { dimension: "hostChat", entry: observedEntry("hostChat", true, [delivered, receipt], witness, HOST_CHAT_FAILURE), receipts: [delivered, receipt] };
      }),
  };
}
