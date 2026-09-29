import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import http from "node:http";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { WebSocketServer } from "ws";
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
let wsUrl;

/**
 * The stream WebSocket, stubbed on the same server. `onResearchMessage` is
 * set per test and answers each message a connection sends; every connection
 * URL and message is recorded.
 */
let wss;
let onResearchMessage = () => {};
const wsConnections = [];

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    lastRequest = { path: url.pathname, query: url.searchParams, headers: req.headers };
    const handler = routes.get(url.pathname);
    if (!handler) return json(res, 404, { error: "Not found" });
    handler(req, res, url);
  });
  wss = new WebSocketServer({ server });
  wss.on("connection", (socket, req) => {
    const connection = { url: new URL(req.url, "http://localhost"), messages: [] };
    wsConnections.push(connection);
    const reply = (frame) => socket.send(JSON.stringify(frame));
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      connection.messages.push(message);
      onResearchMessage(message, reply);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  wsUrl = `ws://127.0.0.1:${server.address().port}`;
});

after(() => {
  for (const client of wss?.clients ?? []) client.terminate();
  wss?.close();
  server?.close();
});

async function withClient(fn, { apiKey = "test-key" } = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      PATH: process.env.PATH,
      GRIDNEWS_API_KEY: apiKey,
      GRIDNEWS_BASE_URL: baseUrl,
      GRIDNEWS_WS_URL: wsUrl,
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

async function callTool(name, args, opts = {}) {
  return withClient(async (client) => {
    const progress = [];
    const result = await client.callTool(
      { name, arguments: args },
      undefined,
      opts.progress ? { onprogress: (update) => progress.push(update) } : undefined,
    );
    return {
      text: result.content.map((c) => c.text).join("\n"),
      isError: Boolean(result.isError),
      progress,
    };
  }, opts);
}

describe("protocol surface", () => {
  it("registers every tool with a usable input schema", async () => {
    const tools = await withClient(async (client) => (await client.listTools()).tools);
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "get_event_detail",
      "get_research",
      "get_symbol_news",
      "get_symbol_sentiment",
      "get_top_events",
      "get_topics",
      "get_usage",
      "list_press_releases",
      "list_sources",
      "research",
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

// ---------------------------------------------------------------------------
// Grid AI research. Frame shapes are the stream core's and the API's
// (researchSession.ts, streamJobs.ts, streamFrames.ts), not the SDK's types.
// ---------------------------------------------------------------------------

const COUNTS = { sources: 2, retrieved: 1, failed: 1, clearing: 0, excerpts: 2, analyses: 0 };

const accepted = (id, extra = {}) => ({
  type: "research.accepted",
  id,
  seq: 0,
  depth: "quick",
  sources: 2,
  questions: 0,
  deadlineAt: new Date(Date.now() + 90_000).toISOString(),
  ...extra,
});

const researchSource = (id, seq, n, extra = {}) => ({
  type: "research.source",
  id,
  seq,
  runId: "run-1",
  source: {
    sourceId: `src-${n}`,
    citation: n,
    url: `https://example.com/doc-${n}`,
    title: `Document ${n}`,
    domain: "example.com",
    publishedAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
    dateBasis: "page",
    status: "retrieved",
    excerpts: [
      { excerptId: `ex-${n}a`, quote: `The committee voted to extend the rule, document ${n} says.`, start: 0, end: 60, score: 0.9 },
    ],
    ...extra,
  },
});

const researchDone = (id, seq, extra = {}) => ({
  type: "research.done",
  id,
  seq,
  runId: "run-1",
  status: "complete",
  counts: COUNTS,
  warnings: [],
  durationMs: 4200,
  ...extra,
});

describe("research", () => {
  it("runs a request over the stream and formats cited excerpts", async () => {
    wsConnections.length = 0;
    onResearchMessage = (message, reply) => {
      if (message.type !== "research") return;
      reply(accepted(message.id));
      reply(researchSource(message.id, 1, 1));
      reply(researchSource(message.id, 2, 2, { status: "failed", failure: "paywalled", excerpts: [] }));
      // A run's frames are spread over its minute or so. (The MCP client
      // handles notifications a microtask late, so progress written in the
      // same instant as the result is dropped on its side.)
      setTimeout(() => reply(researchDone(message.id, 3)), 200);
    };

    const { text, isError, progress } = await callTool(
      "research",
      { query: "Why was the export rule extended?", urls: ["https://example.com/doc-1", "https://example.com/doc-2"] },
      { progress: true },
    );
    assert.equal(isError, false, text);
    assert.match(text, /^# Grid AI research: Why was the export rule extended\?/);
    assert.match(text, /quick · complete · 1 of 2 sources read · 4\.2s/);
    assert.match(text, /\[1\] Document 1\n {4}example\.com · 2h ago \(.+, page date\)\n {4}https:\/\/example\.com\/doc-1\n {4}> The committee voted/);
    assert.match(text, /\[2\] Document 2\n.*failed: paywalled/);
    assert.match(text, /Cite claims as \[n\]/);
    assert.deepEqual(
      progress.slice(0, 3).map((update) => update.message),
      ["Accepted: reading 2 sources (quick)", "[1] retrieved: Document 1", "[2] failed: Document 2"],
    );

    // One connection, keyed, with news filtered off it and a research message with no filter fields.
    assert.equal(wsConnections.length, 1);
    const [connection] = wsConnections;
    assert.equal(connection.url.searchParams.get("apiKey"), "test-key");
    assert.equal(connection.url.searchParams.get("kind"), "press_release");
    const [message] = connection.messages;
    assert.match(message.id, /^sdk-/);
    assert.deepEqual(
      { ...message, id: "x" },
      { type: "research", id: "x", query: "Why was the export rule extended?", urls: ["https://example.com/doc-1", "https://example.com/doc-2"], depth: "quick" },
    );
  });

  it("cites analysis statements by source and marks inference", async () => {
    onResearchMessage = (message, reply) => {
      if (message.type !== "research") return;
      reply(accepted(message.id, { depth: "deep", questions: 1 }));
      reply(researchSource(message.id, 1, 1));
      reply(researchSource(message.id, 2, 2));
      const analysis = (status) => ({
        type: "research.analysis",
        id: message.id,
        seq: status === "pending" ? 3 : 4,
        runId: "run-1",
        analysis: {
          analysisId: "an-1",
          question: "Why was the rule extended?",
          method: status === "pending" ? "extractive" : "generated",
          model: status === "pending" ? null : "qwen3.5-4b",
          findings: [
            { id: "f1", kind: "observation", text: "Both documents report the extension.", excerptIds: ["ex-1a", "ex-2a"] },
            { id: "f2", kind: "inference", text: "The timing suggests a response to the review.", excerptIds: ["ex-2a"] },
          ],
          connections: [{ id: "c1", relationship: "agreement", text: "The documents agree on the vote.", excerptIds: ["ex-1a"] }],
          gaps: ["Neither document gives the vote count."],
          excerpts: [
            { excerptId: "ex-1a", sourceId: "src-1", quote: "q", start: 0, end: 1, score: 1 },
            { excerptId: "ex-2a", sourceId: "src-2", quote: "q", start: 0, end: 1, score: 1 },
          ],
          generation: { status },
          support: status === "pending" ? undefined : { threshold: 0.5, checked: 3, removed: 0 },
          warnings: [],
        },
      });
      reply(analysis("pending"));
      reply(analysis("complete"));
      reply(researchDone(message.id, 5, { counts: { ...COUNTS, retrieved: 2, failed: 0, analyses: 1 } }));
    };

    const { text, isError } = await callTool("research", {
      query: "export rule extension",
      depth: "deep",
      urls: ["https://example.com/doc-1", "https://example.com/doc-2"],
      questions: ["Why was the rule extended?"],
    });
    assert.equal(isError, false, text);
    // The written version replaced the extractive draft: one analysis, not two.
    assert.equal(text.match(/## Analysis:/g).length, 1);
    assert.match(text, /written by qwen3\.5-4b, checked against the excerpts/);
    assert.match(text, /- Both documents report the extension\. \[1\]\[2\]/);
    assert.match(text, /- \(inference\) The timing suggests a response to the review\. \[2\]/);
    assert.match(text, /- agreement: The documents agree on the vote\. \[1\]/);
    assert.match(text, /Gaps:\n- Neither document gives the vote count\./);
  });

  it("returns what has arrived, with the id, when the wait runs out", async () => {
    onResearchMessage = (message, reply) => {
      if (message.type !== "research") return;
      reply(accepted(message.id));
      reply(researchSource(message.id, 1, 1));
    };

    const { text, isError } = await callTool("research", { query: "export rule extension", waitSeconds: 1 });
    assert.equal(isError, false, text);
    assert.match(text, /still running · 1 of 2 sources so far/);
    const id = /id (sdk-[\w-]+)/.exec(text)?.[1];
    assert.ok(id, text);
    assert.match(text, new RegExp(`Call get_research with id "${id}"`));
    assert.match(text, /\[1\] Document 1/);
  });

  it("collects a request by id with get_research", async () => {
    wsConnections.length = 0;
    onResearchMessage = (message, reply) => {
      if (message.type !== "research.get") return;
      if (message.id !== "req-7") {
        reply({ type: "research.error", id: message.id, code: "not_found", message: "No research request with this id.", terminal: true });
        return;
      }
      reply({
        type: "research.frames",
        id: "req-7",
        frames: [accepted("req-7"), researchSource("req-7", 1, 1), researchDone("req-7", 2)],
      });
    };

    const found = await callTool("get_research", { id: "req-7" });
    assert.equal(found.isError, false, found.text);
    assert.match(found.text, /^# Grid AI research\nid req-7 · quick · complete/);
    assert.match(found.text, /\[1\] Document 1/);
    // A read never sends a research request.
    assert.deepEqual(wsConnections[0].messages, [{ type: "research.get", id: "req-7" }]);

    const missing = await callTool("get_research", { id: "req-8" });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /kept for an hour/);
  });

  it("explains a refusal the agent can act on", async () => {
    onResearchMessage = (message, reply) => {
      if (message.type !== "research") return;
      reply({ type: "research.error", id: message.id, code: "busy", message: "Busy.", retryAfter: 10, terminal: true });
    };
    const busy = await callTool("research", { query: "export rule extension" });
    assert.equal(busy.isError, true);
    assert.match(busy.text, /most research requests running at once/);
    assert.match(busy.text, /Wait 10s/);
  });

  it("refuses a deep request below the minimums without opening a connection", async () => {
    wsConnections.length = 0;
    const { text, isError } = await callTool("research", {
      query: "export rule extension",
      depth: "deep",
      urls: ["https://example.com/doc-1"],
    });
    assert.equal(isError, true);
    assert.match(text, /at least 2 different URLs/);
    assert.equal(wsConnections.length, 0);
  });

  it("names the key it needs rather than failing the transport", async () => {
    const { text, isError } = await callTool("research", { query: "export rule extension" }, { apiKey: "" });
    assert.equal(isError, true);
    assert.match(text, /Pro plan or above/);
    assert.match(text, /GRIDNEWS_API_KEY/);
  });
});
