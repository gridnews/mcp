import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describeError } from "./errors.js";
import {
  eventDetailSchema,
  handleEventDetail,
  handleListSources,
  handlePressReleases,
  handleSearchNews,
  handleSymbolNews,
  handleSymbolSentiment,
  handleTopEvents,
  handleTopics,
  handleUsage,
  listSourcesSchema,
  pressReleasesSchema,
  searchNewsSchema,
  symbolNewsSchema,
  symbolSentimentSchema,
  topEventsSchema,
  topicsSchema,
} from "./tools.js";

export const SERVER_VERSION = "0.1.0";

/**
 * Wraps a handler so a thrown SDK error becomes a readable `isError` result
 * rather than a transport-level failure. An MCP tool that throws gives the
 * agent nothing to work with; one that returns "this needs the pro tier" lets
 * it adapt on the next call.
 */
function guard<A>(handler: (args: A) => Promise<string>) {
  return async (args: A) => {
    try {
      return { content: [{ type: "text" as const, text: await handler(args) }] };
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: describeError(error) }],
        isError: true,
      };
    }
  };
}

export function createServer(): McpServer {
  const server = new McpServer({ name: "gridnews", version: SERVER_VERSION });

  server.registerTool(
    "search_news",
    {
      title: "Search market news",
      description:
        "Search GridNews for market news articles and press releases. The primary tool — use it for any question about what has happened in the markets, at a company, or in a sector. Filter by free text, ticker symbols, source, date range, sentiment, and quality score. Results are newest-first and reranked against the query. Cite the source URL for any claim you repeat.",
      inputSchema: searchNewsSchema,
    },
    guard(handleSearchNews),
  );

  server.registerTool(
    "get_top_events",
    {
      title: "Get top story clusters",
      description:
        "The biggest stories right now, as clusters of coverage rather than individual articles. Prefer this over search_news for open-ended questions like 'what is happening in the markets' — it ranks by how many INDEPENDENT outlets corroborated a story, so it surfaces what matters rather than whatever was published most recently. Report the independent-voice count, not the outlet count: outlets that republish each other count once, and a press release is a single issuer however many wires carried it.",
      inputSchema: topEventsSchema,
    },
    guard(handleTopEvents),
  );

  server.registerTool(
    "get_event_detail",
    {
      title: "Get one story cluster",
      description:
        "Every outlet that carried one story, grouped by independent voice, with the signal that matched each into the cluster. Use it to check how well-corroborated a story actually is before repeating it, and to cite the original reporting. Event ids are not permanent — clusters are rebuilt as the rules change, so re-resolve from get_top_events rather than storing ids.",
      inputSchema: eventDetailSchema,
    },
    guard(handleEventDetail),
  );

  server.registerTool(
    "get_symbol_news",
    {
      title: "Get news for a ticker",
      description:
        "Recent news and press releases for a single ticker symbol, plus an aggregate sentiment reading across the recent coverage. Use this when the question is about one company; use search_news when it spans several or needs free-text matching.",
      inputSchema: symbolNewsSchema,
    },
    guard(handleSymbolNews),
  );

  server.registerTool(
    "get_symbol_sentiment",
    {
      title: "Analyse sentiment for a ticker",
      description:
        "Deeper sentiment analysis for one ticker over a timeframe, with a positive/negative/neutral breakdown and the basis it was computed from. Requires pro tier or above. Slower than the other tools because it analyses articles on demand. Check the 'not enough data' note before reporting a reading as meaningful.",
      inputSchema: symbolSentimentSchema,
    },
    guard(handleSymbolSentiment),
  );

  server.registerTool(
    "list_press_releases",
    {
      title: "List press releases",
      description:
        "Company press releases straight off the wires (PR Newswire, GlobeNewswire, Business Wire and others), filterable by symbol, provider, company name, and date. Use this when the user specifically wants primary-source company announcements rather than journalism about them.",
      inputSchema: pressReleasesSchema,
    },
    guard(handlePressReleases),
  );

  server.registerTool(
    "list_sources",
    {
      title: "List available news sources",
      description:
        "List the news sources GridNews indexes, with their ids. Call this before using the `sources` filter on search_news so you filter on ids that actually exist.",
      inputSchema: listSourcesSchema,
    },
    guard(handleListSources),
  );

  server.registerTool(
    "get_topics",
    {
      title: "Get trending topics",
      description:
        "Trending topic clusters across recent coverage, as keyword groups with article counts. Useful for answering 'what is the market talking about right now' without a specific query. Works without an API key.",
      inputSchema: topicsSchema,
    },
    guard(handleTopics),
  );

  server.registerTool(
    "get_usage",
    {
      title: "Check API key tier and quota",
      description:
        "Report the configured API key's tier, feature entitlements, and remaining daily quota. Call this to explain a permission or rate-limit failure from another tool rather than guessing at the cause.",
      inputSchema: {},
    },
    guard(handleUsage),
  );

  return server;
}
