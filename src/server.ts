import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describeError } from "./errors.js";
import {
  eventDetailSchema,
  getResearchSchema,
  handleEventDetail,
  handleGetResearch,
  handleListSources,
  handlePressReleases,
  handleResearch,
  handleSearchNews,
  handleSymbolNews,
  handleSymbolSentiment,
  handleTopEvents,
  handleTopics,
  handleUsage,
  listSourcesSchema,
  pressReleasesSchema,
  researchSchema,
  searchNewsSchema,
  symbolNewsSchema,
  symbolSentimentSchema,
  topEventsSchema,
  topicsSchema,
  type Progress,
} from "./tools.js";

export const SERVER_VERSION = "0.3.0";

/** The part of a tool call's context the handlers use. */
interface CallContext {
  _meta?: { progressToken?: string | number };
  sendNotification: (notification: any) => Promise<void>;
}

/**
 * Progress for a long call, when the client asked for it (by sending a
 * progress token). Clients that reset their timeout on progress then wait
 * for a deep research request instead of abandoning it.
 */
function progressOf(context: CallContext | undefined): { report?: Progress; flush: () => Promise<void> } {
  const token = context?._meta?.progressToken;
  if (token === undefined) return { flush: async () => {} };
  let step = 0;
  // In order, and all sent before the result: the client drops progress for a call it has answered.
  let sent = Promise.resolve();
  return {
    report: (message) => {
      step += 1;
      const progress = step;
      sent = sent
        .then(() =>
          context!.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress, message } }),
        )
        .catch(() => {});
    },
    flush: () => sent,
  };
}

/**
 * Wraps a handler so a thrown SDK error becomes a readable `isError` result
 * rather than a transport-level failure. An MCP tool that throws gives the
 * agent nothing to work with; one that returns "this needs the pro tier" lets
 * it adapt on the next call.
 */
function guard<A>(handler: (args: A, progress?: Progress) => Promise<string>) {
  return async (args: A, context?: CallContext) => {
    const progress = progressOf(context);
    try {
      const text = await handler(args, progress.report);
      await progress.flush();
      return { content: [{ type: "text" as const, text }] };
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
    "research",
    {
      title: "Research with Grid AI",
      description:
        "Read documents and return verbatim, cited excerpts, with an optional comparison across them. Give `urls` to read specific documents (a filing, a release, the reports on it), or leave them out to search the web or news. depth 'deep' also compares the sources and answers up to 3 questions, separating what the sources state from inference and naming gaps and tensions. Use it when a question needs the documents themselves rather than headlines. Requires pro tier or above. Waits up to `waitSeconds` (default 50); an unfinished request keeps running and get_research collects it by id. Cite excerpts as [n] with the source URL.",
      inputSchema: researchSchema,
    },
    guard(handleResearch),
  );

  server.registerTool(
    "get_research",
    {
      title: "Collect a Grid AI research request",
      description:
        "The sources, excerpts and analysis of a research request by its id, waiting up to `waitSeconds` for it to finish. Use it when the research tool returned before the request finished. Results are kept for an hour and can only be read with the API key that made the request.",
      inputSchema: getResearchSchema,
    },
    guard(handleGetResearch),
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
