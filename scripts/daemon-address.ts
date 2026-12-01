import { readFileSync } from "node:fs";
import { join } from "node:path";

export function daemonAddressPath(workRoot: string): string {
  return join(workRoot, "control", "daemon.addr");
}

/** Discovery metadata carries only the bound endpoint address. */
export function readDaemonAddress(workRoot: string): string {
  const address = readFileSync(daemonAddressPath(workRoot), "utf8").trim();
  if (!address) throw new Error("empty daemon discovery address");
  return address;
}
