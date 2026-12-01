// Nonblocking byte I/O shared by the native local endpoint implementations.
export interface LocalPrincipal {
  readonly sameUser: true;
  readonly user: string;
  readonly pid: number;
}

export interface LocalEndpoint {
  connect(address: string): Promise<LocalStream>;
  listen(address: string, accept: (stream: LocalStream) => void): () => void;
}

interface StreamIo {
  /** A zero read means would-block. A negative result means closed. */
  read(buffer: Uint8Array): number;
  write(buffer: Uint8Array): number;
  close(): void;
}

const MAX_QUEUED_BYTES = 16 * 1024 * 1024 + 1024;

export class LocalStream {
  private readonly buffer = new Uint8Array(64 * 1024);
  private readonly queue: Uint8Array[] = [];
  private queued = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private onClose: (() => void) | undefined;
  closed = false;

  constructor(readonly peer: LocalPrincipal, private readonly io: StreamIo) {}

  start(onData: (data: Uint8Array) => void, onClose: () => void): void {
    this.onClose = onClose;
    this.timer = setInterval(() => {
      try {
        this.flush();
        for (let i = 0; i < 16 && !this.closed; i++) {
          const count = this.io.read(this.buffer);
          if (count < 0) this.close();
          if (count <= 0) break;
          onData(this.buffer.subarray(0, count));
        }
      } catch {
        this.close();
      }
    }, 5);
  }

  write(bytes: Uint8Array): void {
    if (this.closed || this.queued + bytes.length > MAX_QUEUED_BYTES) {
      this.close();
      throw new Error("control connection cannot accept writes");
    }
    this.queue.push(bytes);
    this.queued += bytes.length;
    this.flush();
  }

  private flush(): void {
    while (!this.closed && this.queue.length > 0) {
      const bytes = this.queue[0]!;
      const written = this.io.write(bytes);
      if (written < 0) {
        this.close();
        throw new Error("control connection closed during write");
      }
      if (written === 0) return;
      this.queued -= written;
      if (written === bytes.length) this.queue.shift();
      else this.queue[0] = bytes.subarray(written);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.queue.length = 0;
    this.io.close();
    this.onClose?.();
  }
}
