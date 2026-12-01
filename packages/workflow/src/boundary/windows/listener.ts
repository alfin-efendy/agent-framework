// The supervisor-owned prohibited-destination listener (spec 12.2 "the supervisor
// successfully contacts a controlled prohibited destination ... and leave[s] no accepted
// connection there"; plan W6-OSB deliverable 4; review finding OSB-B2).
//
// The supervisor binds the configured prohibited destination itself, so the facts the
// bootstrap records about it come from the LISTENER side, never from the worker's reply:
//   - the supervisor's own positive control is a connection that announces a fresh
//     nonce; it counts only once the listener has RECORDED an accept carrying it;
//   - every accept is recorded in order, with the first line its peer sent; a worker
//     trial counts every accept recorded during its window that is not the supervisor's
//     own (an untagged accept counts against the trial: fail closed).
// The listener holds no credential and records no path.

import { connect, createServer, type Server, type Socket } from "node:net";

/** One accept the listener recorded (in order). */
export interface ListenerAccept {
  readonly seq: number;
  /** The first line the peer sent (empty when it sent none before closing). */
  readonly line: string;
}

export interface ProhibitedDestinationListener {
  /** Every accept recorded so far, in order (copies). */
  accepts(): readonly ListenerAccept[];
  /**
   * The supervisor's positive control: connect from the supervisor and announce `line`;
   * resolves true only once the listener has recorded an accept carrying exactly `line`.
   */
  supervisorConnect(line: string, timeoutMs: number): Promise<boolean>;
  close(): Promise<void>;
}

/** Bind a listener on the configured destination (throws when the supervisor cannot own that address). */
export type ProhibitedDestinationListenerFactory = (destination: { readonly host: string; readonly port: number }) => Promise<ProhibitedDestinationListener>;

const FIRST_LINE_LIMIT = 256;
const FIRST_LINE_WAIT_MS = 2_000;

/** The production listener: a TCP server the supervisor binds on the destination address itself. */
export const openSupervisorListener: ProhibitedDestinationListenerFactory = async (destination) => {
  const records: { seq: number; line: string; settled: boolean }[] = [];
  const waiters = new Set<() => void>();
  const notify = () => { for (const wake of [...waiters]) wake(); };
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    const record = { seq: records.length + 1, line: "", settled: false };
    records.push(record);
    sockets.add(socket);
    let buffer = "";
    const settle = () => {
      if (record.settled) return;
      record.settled = true;
      clearTimeout(timer);
      socket.destroy();
      notify();
    };
    const timer = setTimeout(settle, FIRST_LINE_WAIT_MS);
    socket.setEncoding("latin1");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline >= 0 || buffer.length >= FIRST_LINE_LIMIT) {
        record.line = buffer.slice(0, newline >= 0 ? newline : FIRST_LINE_LIMIT).replace(/\r$/, "");
        settle();
      }
    });
    socket.on("error", () => settle());
    socket.on("close", () => { sockets.delete(socket); settle(); });
    notify();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", () => reject(new Error("The supervisor could not own the prohibited-destination listener (os.egress-rule-group)")));
    server.listen({ host: destination.host, port: destination.port, exclusive: true }, () => resolve());
  });
  return {
    accepts: () => records.map(({ seq, line }) => ({ seq, line })),
    async supervisorConnect(line, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      const client = connect({ host: destination.host, port: destination.port });
      client.on("error", () => undefined);
      client.once("connect", () => client.end(line + "\n"));
      try {
        for (;;) {
          if (records.some((record) => record.settled && record.line === line)) return true;
          const remaining = deadline - Date.now();
          if (remaining <= 0) return false;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => { waiters.delete(wake); resolve(); }, Math.min(remaining, 50));
            const wake = () => { clearTimeout(timer); waiters.delete(wake); resolve(); };
            waiters.add(wake);
          });
        }
      } finally { client.destroy(); }
    },
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
};
