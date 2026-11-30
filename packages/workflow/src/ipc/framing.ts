// One framing for the authenticated control channel (spec section 8.1).
//
// The canonical codec lives in `@afw/schemas`: `encodeIpcFrame` prefixes a
// big-endian payload length to exactly one UTF-8 JSON envelope, and
// `decodeIpcFrame` validates that envelope. A stream transport delivers bytes in
// arbitrary chunks, so `FrameDecoder` reassembles those chunks back into whole
// frames before handing each to the one codec — no second framing is introduced.

import { decodeIpcFrame, encodeIpcFrame } from "@afw/schemas";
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
  #buffer = new Uint8Array(0);

  push(chunk: Uint8Array): IpcFrame[] {
    if (chunk.length > 0) {
      const merged = new Uint8Array(this.#buffer.length + chunk.length);
      merged.set(this.#buffer);
      merged.set(chunk, this.#buffer.length);
      this.#buffer = merged;
    }
    const frames: IpcFrame[] = [];
    while (this.#buffer.length >= LENGTH_PREFIX_BYTES) {
      const length = new DataView(this.#buffer.buffer, this.#buffer.byteOffset, LENGTH_PREFIX_BYTES).getUint32(0);
      const total = LENGTH_PREFIX_BYTES + length;
      if (this.#buffer.length < total) break;
      frames.push(decodeIpcFrame(this.#buffer.slice(0, total)));
      this.#buffer = this.#buffer.slice(total);
    }
    return frames;
  }

  /** Bytes of an incomplete trailing frame still awaiting their remainder. */
  get pending(): number {
    return this.#buffer.length;
  }
}
