// Raw authenticated same-user control requests for the detached-client proof (spec 8.1,
// 8.4). Each request dials a FRESH OS-local connection (the transport authenticates the
// same OS user) and presents authority only out of band — a run capability in the
// private presentation, never in the frame body. Used by the proof's raw negative
// controls and by the library-embedded control clients.

import { randomUUID } from "node:crypto";
import { IPC_PROTOCOL, type ProgressCard } from "@afw/schemas";
import type { IpcClientTransport, IpcReply, IpcRequest } from "@afw/workflow";
import type { ControlOp, DetachedNegative, NegativeRoute } from "./artifact.ts";

/** Opens a fresh authenticated control connection (by published address or by run discovery). */
export type Dial = () => Promise<IpcClientTransport>;

export function controlRequest(op: string, params: Record<string, unknown>): IpcRequest {
  return { protocol: IPC_PROTOCOL, id: randomUUID(), op, params } as IpcRequest;
}

/** Send one request on a fresh connection and close it. */
export async function once(
  dial: Dial, op: string, params: Record<string, unknown>, runCapability?: string,
  onProgress?: (card: ProgressCard) => void,
): Promise<IpcReply> {
  const client = await dial();
  try {
    await client.connect();
    return await client.request(controlRequest(op, params), runCapability ? { runCapability } : {},
      onProgress ? (note) => onProgress(note.card) : undefined);
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** The refusal code of a reply ("" when it succeeded). */
export function refusalCode(reply: IpcReply): string {
  return reply.ok ? "" : reply.error.code;
}

/**
 * The id-alone and other-run-capability controls against `target` on `ops`: the run id
 * with no capability, then (when held) another run's valid capability. Each must be
 * refused; a non-refusal is recorded as `denied: false`.
 */
export async function probeNegatives(
  dial: Dial, route: NegativeRoute, target: string, ops: readonly ControlOp[], otherCapability: string | undefined,
): Promise<DetachedNegative[]> {
  const out: DetachedNegative[] = [];
  for (const op of ops) {
    const params = op === "result" ? { runId: target, wait: false } : { runId: target };
    const alone = await once(dial, op, params);
    out.push({ control: "id-alone", route, op, denied: !alone.ok, code: refusalCode(alone) });
    if (otherCapability) {
      const crossed = await once(dial, op, params, otherCapability);
      out.push({ control: "other-run-capability", route, op, denied: !crossed.ok, code: refusalCode(crossed) });
    }
  }
  return out;
}

/** The task states on a card (`running` while a dispatch is held). */
export function taskStates(card: unknown): string[] {
  const tasks = (card as { tasks?: Array<{ state?: unknown }> } | null)?.tasks;
  return Array.isArray(tasks) ? tasks.map((task) => String(task?.state)) : [];
}
