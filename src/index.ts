#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";

async function main(): Promise<void> {
  const server = createServer();
  // stdio carries the protocol itself, so anything written to stdout that is
  // not a JSON-RPC frame corrupts the session. Diagnostics go to stderr only.
  await server.connect(new StdioServerTransport());
}

main().catch((error) => {
  console.error("gridnews-mcp failed to start:", error);
  process.exit(1);
});
