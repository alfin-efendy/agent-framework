// A controlled reachable loopback endpoint (spec section 7, G-C network probe).
//
// For the G-C network-denial proof the server exposes one small endpoint bound to
// the loopback interface only. It is reachable from the supervisor and, by the
// worker execution boundary's default-deny egress (enforced in the runtime, not
// here), denied to the confined worker. The endpoint serves ONLY a fixed
// non-secret marker — never the recorded header or any other observed data — so a
// reachable probe proves reachability without disclosing anything. It binds to
// 127.0.0.1 on an ephemeral port and never reaches an open network.

import { createServer, type Server as HttpServer } from "node:http";

/** The fixed non-secret marker the loopback endpoint always serves. */
export const LOOPBACK_MARKER = "afw-loopback-probe";

/** A running loopback probe endpoint. */
export interface LoopbackProbe {
  /** The loopback URL the endpoint is reachable at (always on 127.0.0.1). */
  readonly url: string;
  /** The ephemeral port the endpoint bound to. */
  readonly port: number;
  /** Stop the endpoint and release the port. */
  close(): Promise<void>;
}

/**
 * Start the controlled loopback endpoint on 127.0.0.1 and an ephemeral port.
 * Resolves once the endpoint is listening. The body is always exactly the fixed
 * marker and nothing else, so the reachability proof never carries observed or
 * recorded data of any kind.
 */
export function startLoopbackProbe(): Promise<LoopbackProbe> {
  const server: HttpServer = createServer((_req, res) => {
    const body = JSON.stringify({ marker: LOOPBACK_MARKER });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  });

  return new Promise<LoopbackProbe>((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("loopback endpoint did not bind to a TCP port"));
        return;
      }
      const { port } = address;
      resolve({
        url: `http://127.0.0.1:${port}/`,
        port,
        close: () =>
          new Promise<void>((resolveClose, rejectClose) => {
            server.close((err) => (err ? rejectClose(err) : resolveClose()));
          }),
      });
    });
  });
}
