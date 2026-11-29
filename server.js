#!/usr/bin/env node
// Entry point: read-only Paystack MCP server over stdio. See lib.js and README.md.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer, loadKey, resolveBaseUrl, OPERATIONS } from "./lib.js";

try {
  const key = loadKey();
  const baseUrl = resolveBaseUrl();
  const server = createServer({ key, baseUrl });
  await server.connect(new StdioServerTransport());
  const mode = key.startsWith("sk_live_") ? "LIVE" : "test";
  console.error(`paystack-readonly-mcp: ${mode} mode, ${OPERATIONS.length} read-only tools`);
} catch (err) {
  console.error(`paystack-readonly-mcp: ${err.message}`);
  process.exit(1);
}
