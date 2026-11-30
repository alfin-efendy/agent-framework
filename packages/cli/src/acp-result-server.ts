import { isDeepStrictEqual } from "node:util";
import type { AcpResultMount } from "@afw/workflow";

/** Encode only the worker endpoint and public server name in session/new. */
export function resultServerMount(descriptor: AcpResultMount) {
  const address = descriptor.endpoint;
  const url = new URL(address.includes("://") ? address : "http://" + address + "/");
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password || url.search || url.hash)
    throw new Error("Expected the worker's loopback result endpoint.");
  return { type: "http", name: "afw", url: url.href, headers: [] };
}

export function confirmsResultReceipt(text: string, accepted: NonNullable<ReturnType<AcpResultMount["accepted"]>>) {
  try {
    const result = JSON.parse(text);
    return isDeepStrictEqual(result, accepted.receipt) || (result?.accepted === true &&
      isDeepStrictEqual(result.receipt, accepted.receipt) && isDeepStrictEqual(result.result, accepted.envelope.result));
  } catch { return false; }
}
