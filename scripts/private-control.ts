// The caller designates inherited pipe 3 for private control. A bounded
// acknowledgement on that same pipe confirms receipt before dispatch.
import { randomUUID } from "node:crypto";
import { fstatSync, read, writeSync } from "node:fs";

const FD = 3;
const LIMIT = 8192;
const TIMEOUT_MS = 2500;

export interface PrivateControlInput {
  readonly hostProof?: string;
  readonly runId?: string;
  readonly runCapability?: string;
  readonly childCredential?: string;
}

function isPipe(): boolean {
  try {
    const status = fstatSync(FD);
    return status.isFIFO() || status.isSocket();
  } catch {
    return false;
  }
}

export function inheritedPrivateControl(): PrivateControl | undefined {
  return process.env.AFW_CONTROL_FD === String(FD) && isPipe() ? new PrivateControl() : undefined;
}

export class PrivateControl {
  private buffered = Buffer.alloc(0);
  private closed = false;
  private active = false;

  available(): boolean {
    return !this.closed && isPipe();
  }

  async input(): Promise<PrivateControlInput> {
    const data = await this.readFrame();
    const input: Record<string, string> = {};
    for (const key of ["hostProof", "runId", "runCapability", "childCredential"]) {
      if (typeof data[key] === "string" && data[key].length > 0) input[key] = data[key];
    }
    return input;
  }

  async deliver(value: unknown): Promise<void> {
    if (!this.available() || this.active) throw new Error("private recipient unavailable");
    this.active = true;
    try {
      const receipt = randomUUID();
      const bytes = Buffer.from(JSON.stringify({ receipt, value }) + "\n");
      if (bytes.length > LIMIT || writeSync(FD, bytes) !== bytes.length ||
          (await this.readFrame()).receipt !== receipt) {
        this.closed = true;
        throw new Error("private delivery was not acknowledged");
      }
    } finally {
      this.active = false;
    }
  }

  private async readFrame(): Promise<Record<string, unknown>> {
    const expired = Promise.withResolvers<never>();
    const timer = setTimeout(() => expired.reject(new Error("private input timed out")), TIMEOUT_MS);
    try {
      while (this.buffered.indexOf(10) === -1) {
        if (this.buffered.length >= LIMIT) throw new Error("private input exceeded its limit");
        const input = Buffer.alloc(LIMIT - this.buffered.length);
        const chunk = new Promise<Buffer>((resolve, reject) => {
          read(FD, input, 0, input.length, null, (error, count) => {
            if (error || !count) reject(new Error("private input closed"));
            else resolve(input.subarray(0, count));
          });
        });
        this.buffered = Buffer.concat([this.buffered, await Promise.race([chunk, expired.promise])]);
      }
      const end = this.buffered.indexOf(10);
      const data: unknown = JSON.parse(this.buffered.subarray(0, end).toString("utf8"));
      this.buffered = this.buffered.subarray(end + 1);
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("invalid private input");
      return data as Record<string, unknown>;
    } catch {
      this.closed = true;
      throw new Error("private control input unavailable");
    } finally {
      clearTimeout(timer);
    }
  }
}
