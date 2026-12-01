#!/usr/bin/env bun
// The fixture MCP server launch entry (spec section 7).
//
// Launched by each harness over stdio from the generated per-target MCP
// declaration, via the single-token command `afw-server` (this package's `bin`).
// It builds the server on the MCP kit, connects it over stdio, and records the
// non-secret MCP protocol/version header the host sends during initialization to a
// work-root record path derived from `AFW_WORK_ROOT` — refusing a credential-shaped
// value. The catalog `proof_catalog` reads and the header record path are taken
// from the environment so no machine-specific path is ever hard-coded.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createAfwServer, type AfwServerOptions, type AfwServer, type ControlChannelContext } from "./app.ts";

/** Resolve the launch options from the environment (no committed absolute path). */
export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): AfwServerOptions {
  const catalogPath = env["AFW_CATALOG_PATH"];
  const headerRecordPath = env["AFW_HEADER_RECORD_PATH"];
  const recordName = env["AFW_HEADER_RECORD_NAME"];
  return {
    ...(catalogPath ? { catalogPath } : {}),
    ...(headerRecordPath ? { headerRecordPath } : {}),
    ...(recordName ? { recordName } : {}),
  };
}

/** Build the server from the environment and connect it over stdio. */
export async function main(): Promise<void> {
  await connectStdio(createAfwServer(optionsFromEnv()));
  // The stdio transport keeps the process alive on stdin; nothing else to do.
}

export async function connectStdio(app: AfwServer, context?: ControlChannelContext): Promise<void> {
  await app.connect(new StdioServerTransport(), context);
}

// Run only when invoked directly as the launch command, not when imported by a test.
if (import.meta.main) {
  main().catch((err: unknown) => {
    process.stderr.write(`afw-server: ${(err as Error).message}\n`);
    process.exit(1);
  });
}
