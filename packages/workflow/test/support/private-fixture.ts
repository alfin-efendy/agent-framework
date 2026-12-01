import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import type { Duplex } from "node:stream";

/** Launch a fixture with duplex control on inherited descriptor 3. */
export function spawnPrivateFixture(
  script: string, args: string[], options: SpawnOptions, input?: unknown,
  receive?: (value: unknown) => boolean | void,
): ChildProcess {
  const child = spawn(process.execPath, ["--no-env-file", script, ...args], {
    ...options,
    env: { ...options.env, AFW_CONTROL_FD: "3" },
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const control = child.stdio[3] as Duplex;
  control.on("error", () => {});
  let buffer = "";
  control.setEncoding("utf8");
  control.on("data", (chunk: string) => {
    buffer += chunk;
    for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
      const message = JSON.parse(buffer.slice(0, newline)) as { receipt: string; value: unknown };
      buffer = buffer.slice(newline + 1);
      if (receive?.(message.value) !== false) control.write(JSON.stringify({ receipt: message.receipt }) + "\n");
    }
  });
  if (input !== undefined) control.write(JSON.stringify(input) + "\n");
  return child;
}

export function waitForChild(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
}
