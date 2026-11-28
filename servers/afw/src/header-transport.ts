// A transport wrapper that gates the MCP initialization handshake on the header.
//
// The server records the exact non-secret header a host sends during
// initialization (spec section 7). The MCP `Server` answers the handshake
// internally and exposes neither the host's requested protocol version nor the
// un-stripped `clientInfo` it sent, so this wrapper taps the transport one level
// below: it forwards every transport operation unchanged, but when the raw
// `initialize` request passes through it hands the request's params to an observer
// FIRST and makes the observer's verdict a prerequisite for forwarding. Tapping the
// RAW message captures exactly what the host sent — including any extra field a
// credential might be smuggled in — which a post-parse getter would have stripped.
//
// The boundary is real: the handshake proceeds only when the header is accepted
// AND its record was persisted. If the header is refused (a credential-shaped
// value) or recording fails (an unwritable or out-of-root destination), the
// `initialize` request is NOT delivered to the server; instead a value-free
// protocol error is returned for it, so the client cannot proceed and no session
// is established without a fresh, accepted record.

import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type {
  JSONRPCMessage,
  JSONRPCRequest,
  MessageExtraInfo,
  RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import { isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";

/** The verdict an initialize observer returns: whether the handshake may proceed. */
export interface InitializeVerdict {
  /** True only when the header was accepted AND its record was persisted. */
  readonly accepted: boolean;
}

/**
 * Called with the raw `initialize` request params as the host sent them. Returns
 * whether initialization may proceed. Throwing is treated as a recording failure
 * (the handshake is refused), so a write error can never leave a working session.
 */
export type InitializeObserver = (params: unknown) => InitializeVerdict;

type MessageHandler = (message: JSONRPCMessage, extra?: MessageExtraInfo) => void;

/**
 * A JSON-RPC implementation-defined server error code for a refused handshake. The
 * accompanying message is fixed and value-free: it names no header field and
 * carries no credential, so the refusal itself discloses nothing.
 */
const HEADER_REFUSED_CODE = -32001;
const HEADER_REFUSED_MESSAGE =
  "initialization refused: the MCP header did not satisfy the server's non-secret header contract";

/**
 * Wrap `inner` so that `observe` runs for every raw `initialize` request before
 * the server sees it. When `observe` accepts, the message is delivered to the
 * server unchanged. When `observe` refuses or throws, the message is NOT delivered;
 * a value-free JSON-RPC error is returned for the request instead, so the client's
 * `initialize` call rejects and the session is never established. Every other
 * transport operation is forwarded verbatim.
 */
export function observeInitialize(inner: Transport, observe: InitializeObserver): Transport {
  let installed: MessageHandler | undefined;

  const tap: MessageHandler = (message, extra) => {
    if (isJSONRPCRequest(message) && (message as JSONRPCRequest).method === "initialize") {
      let accepted = false;
      try {
        accepted = observe((message as JSONRPCRequest).params).accepted;
      } catch {
        // A recording failure refuses the handshake; never proceed on a write error.
        accepted = false;
      }
      if (!accepted) {
        refuse((message as JSONRPCRequest).id);
        return;
      }
    }
    installed?.(message, extra);
  };

  function refuse(id: RequestId): void {
    // Return a value-free protocol error for the initialize request and do not
    // deliver it to the server, so no session is established.
    void inner.send({
      jsonrpc: "2.0",
      id,
      error: { code: HEADER_REFUSED_CODE, message: HEADER_REFUSED_MESSAGE },
    });
  }

  const wrapper: Transport = {
    async start() {
      return inner.start();
    },
    async send(message, options) {
      return inner.send(message, options);
    },
    async close() {
      return inner.close();
    },
    get onclose() {
      return inner.onclose;
    },
    set onclose(handler) {
      inner.onclose = handler;
    },
    get onerror() {
      return inner.onerror;
    },
    set onerror(handler) {
      inner.onerror = handler;
    },
    get onmessage() {
      return installed;
    },
    set onmessage(handler) {
      installed = handler;
      inner.onmessage = handler ? tap : undefined;
    },
    get sessionId() {
      return inner.sessionId;
    },
    set sessionId(id) {
      inner.sessionId = id;
    },
  };

  if (inner.setProtocolVersion) {
    wrapper.setProtocolVersion = (version: string) => inner.setProtocolVersion?.(version);
  }

  return wrapper;
}
