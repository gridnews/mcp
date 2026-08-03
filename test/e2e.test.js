import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import http from "node:http";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.join(here, "..", "dist", "index.js");

/**
 * These tests drive the built server binary over a real stdio MCP session
 * against a stub of the GridNews API. That covers the whole path an agent
 * takes — protocol handshake, argument validation, HTTP, response formatting —
 * without needing a live API key, and lets the failure cases (403 tier gate,
 * 429 quota) be exercised deterministically, which a live key could not do.
 *
 * Payload shapes are taken from apps/api/server/routes/queryApi.ts, not from
 * the SDK's TypeScript types: the types describe what the SDK expects, and a
 * test built on them could not catch the two drifting apart.
 */

const ARTICLE = {
  id: "a1",
  title: "Fed holds rates steady, signals one cut in 2026",
  description:
    "The Federal Open Market Committee left the target range unchanged at 4.25-4.50 percent, with the median dot plot pointing to a single reduction later this year.",
  sourceUrl: "https://example.com/fed-holds",
  sourceId: "reuters",
  sourceName: "Reuters",
  publishedAt: new Date(Date.now() - 3 * 3600 * 1000).toISOString(),
  symbols: ["SPY", "TLT"],
  sectors: ["Financials"],
  industries: [],
  qualityScore: 0.87,
  sentiment: "neutral",
};

/** A row with everything optional missing — the shape that breaks naive formatters. */
const SPARSE_ARTICLE = {
  id: "a2",
  title: "Untitled wire item",
  sourceUrl: "https://example.com/sparse",
  sourceName: "",
  publishedAt: null,
  symbols: [],
};

const routes = new Map();
let lastRequest = null;

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

let server;
let baseUrl;

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    lastRequest = { path: url.pathname, query: url.searchParams, headers: req.headers };
    const handler = routes.get(url.pathname);
    if (!handler) return json(res, 404, { error: "Not found" });
    handler(req, res, url);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server?.close());

async function withClient(fn, { apiKey = "test-key" } = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      PATH: process.env.PATH,
      GRIDNEWS_API_KEY: apiKey,
      GRIDNEWS_BASE_URL: baseUrl,
    },
  });
  const client = new Client({ name: "test", version: "0" }, { capabilities: {} });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

async function callTool(name, args, opts) {
  return withClient(async (client) => {
    const result = await client.callTool({ name, arguments: args });
    return {
      text: result.content.map((c) => c.text).join("\n"),
      isError: Boolean(result.isError),
    };
  }, opts);
}

describe("protocol surface", () => {
  it("registers every tool with a usable input schema", async () => {
    const tools = await withClient(async (client) => (await client.listTools()).tools);
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "get_event_detail",
      "get_symbol_news",
      "get_symbol_sentiment",
      "get_top_events",
      "get_topics",
      "get_usage",
      "list_press_releases",
      "list_sources",
      "search_news",
    ]);
    for (const tool of tools) {
      assert.ok(tool.description, `${tool.name} needs a description`);
      assert.equal(tool.inputSchema.type, "object");
    }
  });
});

describe("search_news", () => {
  it("formats results and forwards filters as the API expects", async () => {
    routes.set("/api/query/search", (req, res) =>
      json(res, 200, {
        status: "success",
        data: {
          articles: [ARTICLE, SPARSE_ARTICLE],
          pagination: { limit: 10, total: 41, page: 2 },
          query: {},
          tier: "pro",
          historyLimits: { maxHistoryDays: 30 },
        },
      }),
    );

    const { text, isError } = await callTool("search_news", {
      query: "Federal Reserve",
      symbols: ["SPY", "TLT"],
      limit: 10,
      page: 2,
    });

    assert.equal(isError, false);
    // Array params must reach the API comma-joined, not as repeated keys.
    assert.equal(lastRequest.query.get("symbols"), "SPY,TLT");
    assert.equal(lastRequest.query.get("q"), "Federal Reserve");
    assert.equal(lastRequest.headers["x-api-key"], "test-key");

    assert.match(text, /Fed holds rates steady/);
    assert.match(text, /Reuters/);
    assert.match(text, /3h ago/);
    assert.match(text, /SPY, TLT/);
    assert.match(text, /quality 0\.87/);
    assert.match(text, /https:\/\/example\.com\/fed-holds/);
    assert.match(text, /Page 2 · 10 per page · ~41 matches/);
    assert.match(text, /limited to 30 days of history/);
    // A row missing every optional field must still render, not crash.
    assert.match(text, /Untitled wire item/);
    assert.match(text, /date unknown/);
  });

  it("says nothing about history when the tier is uncapped", async () => {
    // The API reports an uncapped tier as the string "unlimited"; emitting
    // the note anyway produced "limited to unlimited days of history",
    // which was live on every enterprise response.
    routes.set("/api/query/search", (req, res) =>
      json(res, 200, {
        status: "success",
        data: {
          articles: [ARTICLE],
          pagination: { limit: 10, total: 1, page: 1 },
          query: {},
          historyLimits: { maxHistoryDays: "unlimited", appliedDateFilter: null },
        },
      }),
    );

    const { text, isError } = await callTool("search_news", { query: "markets" });
    assert.equal(isError, false);
    assert.ok(!/history/i.test(text), `unexpected history note: ${text}`);
  });

  it("rejects a too-short query before spending a request", async () => {
    let called = false;
    routes.set("/api/query/search", (req, res) => {
      called = true;
      json(res, 200, { status: "success", data: { articles: [], pagination: {} } });
    });

    const { isError, text } = await callTool("search_news", { query: "AI" });
    assert.equal(isError, true);
    assert.equal(called, false, "no HTTP request should have been made");
    assert.match(text, /3\+ characters/);
  });

  it("reports an empty result set plainly", async () => {
    routes.set("/api/query/search", (req, res) =>
      json(res, 200, {
        status: "success",
        data: { articles: [], pagination: { limit: 10, total: 0, page: 1 }, query: {} },
      }),
    );
    const { text, isError } = await callTool("search_news", { query: "no such story" });
    assert.equal(isError, false);
    assert.match(text, /No matching articles/);
  });
});

describe("get_symbol_news", () => {
  it("surfaces the aggregate sentiment dial with its confidence basis", async () => {
    routes.set("/api/query/symbols/AAPL", (req, res) =>
      json(res, 200, {
        status: "success",
        data: {
          symbol: "AAPL",
          articles: [ARTICLE],
          pagination: { limit: 10, total: 1, page: 1 },
          sentiment: {
            overall: "positive",
            score: 0.68,
            confidence: 0.4,
            breakdown: { positive: 3, negative: 1, neutral: 0 },
          },
        },
      }),
    );

    const { text, isError } = await callTool("get_symbol_news", { symbol: "AAPL" });
    assert.equal(isError, false);
    assert.match(text, /# AAPL news/);
    assert.match(text, /Aggregate sentiment: positive \(score 0\.68, confidence 0\.40/);
    assert.match(text, /3 positive \/ 1 negative \/ 0 neutral/);
  });
});

describe("get_topics", () => {
  it("strips centroid vectors and article id lists", async () => {
    const centroid = Array.from({ length: 384 }, (_, i) => 0.0145244118437 + i);
    routes.set("/api/topics", (req, res) =>
      json(res, 200, {
        status: "success",
        data: {
          topics: [
            {
              id: "7833a753f777",
              keywords: ["stock", "market", "growth"],
              articleCount: 449,
              articleIds: Array.from({ length: 20 }, (_, i) => `id${i}`),
              centroid,
            },
          ],
          generatedAt: "2026-08-03T03:00:00.000Z",
        },
      }),
    );

    const { text, isError } = await callTool("get_topics", { limit: 5 });
    assert.equal(isError, false);
    assert.match(text, /stock, market, growth — 449 articles/);
    // The raw payload is ~10KB of float literals; none of it may reach the model.
    assert.ok(!text.includes("0.0145244118437"), "centroid leaked into output");
    assert.ok(!text.includes("id17"), "articleIds leaked into output");
    assert.ok(text.length < 500, `expected a compact result, got ${text.length} chars`);
  });
});

describe("events", () => {
  const EVENT = {
    id: "evt1",
    summary: "HSBC to Sell Singapore Insurance Business to Allianz",
    description: "HSBC agreed to sell its Singapore insurance arm.",
    type: "article",
    firstSeenAt: new Date(Date.now() - 4 * 3600 * 1000).toISOString(),
    lastSeenAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
    entriesCount: 4,
    sourcesCount: 4,
    independentVoices: 2,
    impactScore: 1.4721,
    sourceReputation: 0.81,
    symbols: ["HSBC"],
    sectors: [],
    industries: [],
    sources: [
      { title: "a", url: "https://wsj.com/a", sourceId: "wall-street-journal",
        sourceName: "Wall Street Journal", publishedAt: new Date().toISOString(),
        voiceKey: "wall-street-journal", joinedVia: "seed" },
      { title: "b", url: "https://morningstar.com/b", sourceId: "dow-jones",
        sourceName: "Dow Jones", publishedAt: new Date().toISOString(),
        voiceKey: "wall-street-journal", joinedVia: "content_hash" },
      { title: "c", url: "https://gurufocus.com/c", sourceId: "gurufocus",
        sourceName: "GuruFocus", publishedAt: new Date().toISOString(),
        voiceKey: "gurufocus", joinedVia: "title_similarity" },
    ],
  };

  it("states corroboration as voices, not as outlet count", async () => {
    routes.set("/api/query/events", (req, res) =>
      json(res, 200, {
        status: "success",
        data: { events: [EVENT], pagination: { limit: 10, total: 1, page: 1 }, query: {} },
      }),
    );

    const { text, isError } = await callTool("get_top_events", { minVoices: 2, limit: 10 });
    assert.equal(isError, false);
    assert.equal(lastRequest.query.get("minVoices"), "2");
    // An agent shown only "4 outlets" would report four confirmations.
    assert.match(text, /2 independent voices across 4 outlets/);
    assert.match(text, /Corroboration is `independent voices`/);
    // The outlet whose copy came from another must be visibly marked.
    assert.match(text, /Dow Jones \[carrying wall-street-journal\]/);
    assert.match(text, /event id: evt1/);
  });

  it("describes a press release as one issuer, not many confirmations", async () => {
    routes.set("/api/query/events", (req, res) =>
      json(res, 200, {
        status: "success",
        data: {
          events: [{ ...EVENT, type: "press_release", independentVoices: 1, sourcesCount: 5 }],
          pagination: { limit: 10, total: 1, page: 1 },
          query: {},
        },
      }),
    );
    const { text } = await callTool("get_top_events", {});
    assert.match(text, /5 distributors, 1 issuer/);
  });

  it("suggests how to widen an empty result instead of just saying none", async () => {
    routes.set("/api/query/events", (req, res) =>
      json(res, 200, {
        status: "success",
        data: { events: [], pagination: { limit: 10, total: 0, page: 1 }, query: {} },
      }),
    );
    const { text } = await callTool("get_top_events", { minVoices: 5 });
    assert.match(text, /Lower `minVoices`/);
  });

  it("names the mastheads that share one voice in the detail view", async () => {
    routes.set("/api/query/events/evt1", (req, res) =>
      json(res, 200, {
        status: "success",
        data: {
          event: EVENT,
          voices: [
            { voiceKey: "wall-street-journal", outlets: ["Wall Street Journal", "Dow Jones"] },
            { voiceKey: "gurufocus", outlets: ["GuruFocus"] },
          ],
          memberCap: 200,
        },
      }),
    );

    const { text, isError } = await callTool("get_event_detail", { event_id: "evt1" });
    assert.equal(isError, false);
    assert.match(text, /one voice, 2 mastheads/);
    assert.match(text, /Wall Street Journal, Dow Jones/);
  });
});

describe("error mapping", () => {
  it("turns a 403 into the tier the caller actually needs", async () => {
    routes.set("/api/query/search", (req, res) =>
      json(res, 403, {
        error: "Feature not available",
        message: "Sentiment analysis requires Pro tier or higher",
        currentTier: "basic",
        upgradeRequired: "pro",
      }),
    );

    const { text, isError } = await callTool("search_news", {
      query: "markets",
      sentiment: "positive",
    });
    assert.equal(isError, true);
    assert.match(text, /Sentiment analysis requires Pro tier or higher/);
    assert.match(text, /requires the pro tier or above/);
    assert.match(text, /this key is on basic/);
  });

  it("turns a 429 into a reset time instead of a retry loop", async () => {
    const reset = Math.floor(Date.now() / 1000) + 3600;
    routes.set("/api/query/sources", (req, res) =>
      json(
        res,
        429,
        { error: "Rate limit exceeded" },
        {
          "X-RateLimit-Limit": "1000",
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(reset),
        },
      ),
    );

    const { text, isError } = await callTool("list_sources", {});
    assert.equal(isError, true);
    assert.match(text, /rate limit exceeded/i);
    assert.match(text, /Requests remaining today: 0/);
    assert.match(text, /Wait before retrying rather than looping/);
  });

  it("explains a missing API key rather than failing the transport", async () => {
    // The API answers an unauthenticated request with 401; the server should
    // name the env var to set rather than echoing the status code.
    routes.set("/api/query/search", (req, res) =>
      req.headers["x-api-key"]
        ? json(res, 200, { status: "success", data: { articles: [], pagination: {} } })
        : json(res, 401, { error: "Unauthorized" }),
    );

    const { text, isError } = await callTool("search_news", { query: "markets" }, { apiKey: "" });
    assert.equal(isError, true);
    assert.match(text, /needs a GridNews API key/);
    assert.match(text, /GRIDNEWS_API_KEY/);
  });
});
