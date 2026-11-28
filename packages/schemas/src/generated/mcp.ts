// AUTO-GENERATED from packages/schemas/schemas/mcp.afw.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * Validates mcp.afw.yaml: declared MCP servers (stdio, single-token launch) and an optional tool surface. Credentials are never placed in headers.
 */
export interface McpManifest {
/**
 * @minItems 1
 */
servers: [Server, ...(Server)[]]
/**
 * Optional declared tool surface.
 */
tools?: Tool[]
}
export interface Server {
id: string
/**
 * Launch command as a single token (no shell text, no spaces).
 */
command: string
/**
 * Launch arguments (section 4); an explicit empty array when there are none.
 */
args: string[]
/**
 * Environment variables (section 4); an explicit empty object when there are none. Credentials are supplied here out of band, never in headers.
 */
env: {
[k: string]: string
}
/**
 * Working directory the server is launched from (section 4).
 */
cwd: string
}
export interface Tool {
/**
 * Tool name within the portable tool-name charset.
 */
name: string
title?: string
description?: string
}
