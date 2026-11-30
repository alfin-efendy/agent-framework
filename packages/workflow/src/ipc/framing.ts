// One framing for the authenticated control channel (spec section 8.1).
//
// The canonical codec lives in `@afw/schemas`: `encodeIpcFrame` prefixes a
// big-endian payload length to exactly one UTF-8 JSON envelope, and
// `decodeIpcFrame` validates that envelope. A stream transport delivers bytes in
// arbitrary chunks, so `FrameDecoder` reassembles those chunks back into whole
// frames before handing each to the one codec — no second framing is introduced.

import { decodeIpcFrame, encodeIpcFrame, MAX_IPC_PAYLOAD_BYTES } from "@afw/schemas";
import type { IpcFrame } from "@afw/schemas";

export { decodeIpcFrame, encodeIpcFrame };
export type { IpcFrame };

/** The fixed length-prefix width that `encodeIpcFrame` writes ahead of each payload. */
const LENGTH_PREFIX_BYTES = 4;

/**
 * Reassemble length-prefixed IPC frames from an arbitrarily chunked byte stream.
 * `push` appends the next chunk and returns every frame now fully buffered, in
 * order; a partial trailing frame is retained until its remaining bytes arrive.
 * Each completed frame is handed to the canonical `decodeIpcFrame`, so a
 * malformed envelope throws exactly as it would off a single buffer.
 */
export class FrameDecoder {
  #buffer = new Uint8Array(LENGTH_PREFIX_BYTES);
  #offset = 0;
  #readingBody = false;

  push(chunk: Uint8Array): IpcFrame[] {
    const frames: IpcFrame[] = [];
    let cursor = 0;
    while (cursor < chunk.length) {
      const count = Math.min(chunk.length - cursor, this.#buffer.length - this.#offset);
      this.#buffer.set(chunk.subarray(cursor, cursor + count), this.#offset);
      this.#offset += count;
      cursor += count;
      if (this.#offset !== this.#buffer.length) continue;
      if (this.#readingBody) {
        frames.push(decodeIpcFrame(this.#buffer));
        this.#buffer = new Uint8Array(LENGTH_PREFIX_BYTES);
        this.#offset = 0;
        this.#readingBody = false;
      } else {
        const length = new DataView(this.#buffer.buffer).getUint32(0);
        if (!length || length > MAX_IPC_PAYLOAD_BYTES) throw new Error("invalid IPC frame length");
        const frame = new Uint8Array(LENGTH_PREFIX_BYTES + length);
        frame.set(this.#buffer);
        this.#buffer = frame;
        this.#readingBody = true;
      }
    }
    return frames;
  }

  finish(): void {
    if (this.#offset) throw new Error("truncated IPC frame");
  }

  get pending(): number { return this.#offset; }
}
