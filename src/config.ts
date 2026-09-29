import { GridNews, type WebSocketConstructor } from "@gridnews/sdk";
import { WebSocket } from "ws";

/**
 * The GridNews client, built once from the environment.
 *
 * The API key is optional on purpose. `get_topics` and the health endpoints
 * work without one, so a keyless install is still useful — and a server that
 * refused to start without `GRIDNEWS_API_KEY` would fail during the MCP
 * handshake, where the client surfaces nothing more than "server exited".
 * Missing-key failures are reported per tool call instead, where the agent can
 * actually read them (see errors.ts).
 */
let client: GridNews | undefined;

export function getClient(): GridNews {
  if (!client) {
    client = new GridNews({
      apiKey: process.env.GRIDNEWS_API_KEY,
      baseUrl: process.env.GRIDNEWS_BASE_URL,
      // The on-demand sentiment endpoint analyses articles at request time and
      // is routinely slower than the SDK's 15s default.
      timeoutMs: Number(process.env.GRIDNEWS_TIMEOUT_MS ?? 30000),
      // Grid AI research runs over the stream WebSocket. `ws` on every Node
      // version rather than the global one Node 22 has, so there is one
      // transport to reason about.
      wsUrl: process.env.GRIDNEWS_WS_URL,
      webSocketImpl: WebSocket as unknown as WebSocketConstructor,
      // A refused key closes without a retry; a full connection cap is worth
      // a few tries, not the SDK's ten while a tool call waits.
      maxStreamReconnects: 3,
    });
  }
  return client;
}

export function hasApiKey(): boolean {
  return Boolean(process.env.GRIDNEWS_API_KEY);
}

/** Test seam: drop the memoised client so a new env can take effect. */
export function resetClient(): void {
  client = undefined;
}
