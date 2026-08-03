import { z } from "zod";
import { getClient } from "./config.js";
import {
  formatArticles,
  formatEventDetail,
  formatEvents,
  formatPagination,
  formatPressRelease,
  formatSources,
  formatTopics,
  formatUsage,
} from "./format.js";
import type { Sentiment } from "@gridnews/sdk";

const sentimentEnum = z.enum(["positive", "negative", "neutral"]);

/**
 * The API caps `q` at 200 characters and requires at least one word of 3+
 * characters. Encoding both in the schema turns two round-trip 400s into a
 * validation message the agent sees before it spends a request against the
 * caller's daily quota.
 */
const querySchema = z
  .string()
  .max(200, "Search queries are limited to 200 characters.")
  .refine(
    (q) => q.split(/\s+/).some((term) => term.length >= 3),
    "Text search needs at least one word of 3+ characters. To search a short ticker like 'AI', use the `symbols` parameter instead.",
  );

export const searchNewsSchema = {
  query: querySchema.optional().describe("Free-text search over headlines and article bodies."),
  symbols: z
    .array(z.string())
    .optional()
    .describe("Ticker symbols, e.g. ['AAPL','TSLA']. Requires basic tier or above."),
  sources: z
    .array(z.string())
    .optional()
    .describe(
      "Source ids or names to restrict to, e.g. ['reuters']. Partial matches work; each needs 3+ characters. Use list_sources to discover them. Requires basic tier or above.",
    ),
  from: z
    .string()
    .optional()
    .describe("ISO date lower bound, e.g. '2026-08-01'. Capped by the key's tier history window."),
  to: z.string().optional().describe("ISO date upper bound."),
  sentiment: sentimentEnum
    .optional()
    .describe("Only return articles with this sentiment. Requires pro tier or above."),
  minQuality: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Minimum quality score, 0-1. 0.6+ filters out most low-signal wire noise."),
  maxQuality: z.number().min(0).max(1).optional().describe("Maximum quality score, 0-1."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Results per page. Clamped by tier (free 20, pro 50, enterprise 100)."),
  page: z.number().int().min(1).optional().describe("Page number. Default 1."),
  includePressReleases: z
    .boolean()
    .optional()
    .describe("Include press releases alongside articles. Default true."),
};

export async function handleSearchNews(
  args: z.infer<z.ZodObject<typeof searchNewsSchema>>,
): Promise<string> {
  const result = await getClient().news.search({
    query: args.query,
    symbols: args.symbols,
    sources: args.sources,
    from: args.from,
    to: args.to,
    sentiment: args.sentiment as Sentiment | undefined,
    minQuality: args.minQuality,
    maxQuality: args.maxQuality,
    limit: args.limit,
    page: args.page,
    includePressReleases: args.includePressReleases,
  });

  const header = [`# GridNews search`, formatPagination(result.pagination)]
    .filter(Boolean)
    .join("\n");
  const body = formatArticles(result.articles);
  const footer = historyNote(result.historyLimits);
  return [header, "", body, footer].filter(Boolean).join("\n");
}

export const symbolNewsSchema = {
  symbol: z.string().describe("Ticker symbol, e.g. 'AAPL'."),
  limit: z.number().int().min(1).max(100).optional().describe("Results to return. Clamped by tier."),
  sentiment: sentimentEnum
    .optional()
    .describe("Only return articles with this sentiment. Requires pro tier or above."),
  includePressReleases: z.boolean().optional().describe("Include press releases. Default true."),
};

export async function handleSymbolNews(
  args: z.infer<z.ZodObject<typeof symbolNewsSchema>>,
): Promise<string> {
  const result = await getClient().news.bySymbol(args.symbol, {
    limit: args.limit,
    sentiment: args.sentiment as Sentiment | undefined,
    includePressReleases: args.includePressReleases,
  });

  const lines = [`# ${result.symbol} news`];
  const dial = result.sentiment;
  if (dial) {
    // `confidence` saturates at 10 scored items, and unscored items are excluded
    // rather than counted as neutral — so a low confidence here means "thin
    // sample", not "mixed signal". Say so, or the agent will over-read the dial.
    lines.push(
      `Aggregate sentiment: ${dial.overall} (score ${dial.score.toFixed(2)}, confidence ${dial.confidence.toFixed(2)} — ${dial.breakdown.positive} positive / ${dial.breakdown.negative} negative / ${dial.breakdown.neutral} neutral)`,
    );
  }
  lines.push(formatPagination(result.pagination));
  lines.push("");
  lines.push(formatArticles(result.articles));
  const footer = historyNote(result.historyLimits);
  if (footer) lines.push(footer);
  return lines.filter((l) => l !== undefined).join("\n");
}

export const symbolSentimentSchema = {
  symbol: z.string().describe("Ticker symbol, e.g. 'AAPL'."),
  timeframe: z
    .string()
    .optional()
    .describe("Lookback window, e.g. '24h', '7d'. Default '24h'."),
  includeAnalysis: z
    .boolean()
    .optional()
    .describe("Include the longer-form written analysis. Default false."),
};

export async function handleSymbolSentiment(
  args: z.infer<z.ZodObject<typeof symbolSentimentSchema>>,
): Promise<string> {
  const result = await getClient().sentiment.bySymbol(args.symbol, {
    timeframe: args.timeframe,
    includeAnalysis: args.includeAnalysis,
  });

  const lines = [`# ${result.symbol} sentiment`];
  lines.push(`Sentiment: ${stringify(result.sentiment)}`);
  if (result.breakdown) {
    lines.push(
      `Breakdown: ${result.breakdown.positive} positive / ${result.breakdown.negative} negative / ${result.breakdown.neutral} neutral`,
    );
  }
  const meta = result.metadata;
  if (meta) {
    lines.push(
      `Basis: ${meta.articlesAnalyzed ?? "?"} articles analysed, ${meta.relevantArticles ?? "?"} relevant, timeframe ${meta.timeframe ?? args.timeframe ?? "24h"}`,
    );
    // The API sets this when there wasn't enough coverage to say anything. Left
    // implicit, a thin result reads identically to a confident one.
    if (meta.insufficientData) {
      lines.push(
        `Not enough data for a reliable read${meta.message ? `: ${meta.message}` : "."}`,
      );
    }
    if (meta.sources?.length) lines.push(`Sources: ${meta.sources.slice(0, 10).join(", ")}`);
  }
  if (args.includeAnalysis && result.analysis) {
    lines.push("", `Analysis: ${stringify(result.analysis)}`);
  }
  return lines.join("\n");
}

export const pressReleasesSchema = {
  symbols: z.array(z.string()).optional().describe("Ticker symbols to filter by."),
  providers: z
    .array(z.string())
    .optional()
    .describe("Wire providers, e.g. ['prnewswire','globenewswire','businesswire']."),
  companies: z
    .array(z.string())
    .optional()
    .describe("Company-name filters. Each must be at least 3 characters."),
  from: z.string().optional().describe("ISO date lower bound."),
  to: z.string().optional().describe("ISO date upper bound."),
  limit: z.number().int().min(1).max(100).optional().describe("Results per page."),
  page: z.number().int().min(1).optional().describe("Page number. Default 1."),
};

export async function handlePressReleases(
  args: z.infer<z.ZodObject<typeof pressReleasesSchema>>,
): Promise<string> {
  const result = await getClient().pressReleases.list(args);
  const header = ["# Press releases", formatPagination(result.pagination)]
    .filter(Boolean)
    .join("\n");
  const body = result.pressReleases.length
    ? result.pressReleases.map((pr, i) => formatPressRelease(pr, i + 1)).join("\n\n")
    : "No matching press releases.";
  return [header, "", body].join("\n");
}

export const listSourcesSchema = {
  limit: z.number().int().min(1).max(100).optional().describe("Sources per page. Default 10."),
  page: z.number().int().min(1).optional().describe("Page number. Default 1."),
};

export async function handleListSources(
  args: z.infer<z.ZodObject<typeof listSourcesSchema>>,
): Promise<string> {
  const result = await getClient().news.sources(args);
  return [
    "# GridNews sources",
    formatPagination(result.pagination),
    "",
    formatSources(result.sources),
    "",
    "Pass any of these ids to the `sources` parameter of search_news.",
  ]
    .filter(Boolean)
    .join("\n");
}

export const topicsSchema = {
  limit: z.number().int().min(1).max(50).optional().describe("Number of topics. Default server-side."),
};

export async function handleTopics(
  args: z.infer<z.ZodObject<typeof topicsSchema>>,
): Promise<string> {
  const result = await getClient().news.topics(args);
  const lines = ["# Trending topics", ""];
  lines.push(formatTopics(result.topics ?? []));
  if (result.generatedAt) lines.push("", `Generated at ${result.generatedAt}`);
  return lines.join("\n");
}

export async function handleUsage(): Promise<string> {
  const usage = await getClient().usage();
  return ["# API key usage", "", formatUsage(usage)].join("\n");
}

function historyNote(
  limits: { maxHistoryDays?: number | string; appliedDateFilter?: unknown } | undefined,
): string | undefined {
  // The API reports an uncapped tier as the STRING "unlimited", not as a
  // number or Infinity. Checking only for Infinity let that through and
  // produced "limited to unlimited days of history" on every enterprise
  // response — confirmed live against a real key. Anything that is not a
  // finite number means there is no cap worth mentioning.
  const days = limits?.maxHistoryDays;
  if (typeof days !== "number" || !Number.isFinite(days) || days <= 0) return undefined;
  return `\nNote: this key's tier is limited to ${days} days of history; older articles are excluded.`;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

export const topEventsSchema = {
  minVoices: z
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .describe(
      "Minimum independent voices. Pass 2 for corroborated stories only. No default — single-voice clusters are not hidden, they just rank last.",
    ),
  hours: z
    .number()
    .int()
    .min(1)
    .max(720)
    .optional()
    .describe("Only events still active within this many hours. Default: all history the tier allows."),
  symbols: z
    .array(z.string())
    .optional()
    .describe("Ticker symbols, e.g. ['AAPL']. Requires basic tier or above."),
  type: z
    .enum(["all", "article", "press_release"])
    .optional()
    .describe(
      "'article' for journalism, 'press_release' for company announcements off the wires. Default: all.",
    ),
  orderBy: z
    .enum([
      "-impactScore",
      "-lastSeenAt",
      "-independentVoices",
      "-sourcesCount",
      "impactScore",
      "lastSeenAt",
    ])
    .optional()
    .describe("Sort order. Default -impactScore, which ranks corroborated stories first."),
  limit: z.number().int().min(1).max(50).optional().describe("Events to return. Default 10."),
  page: z.number().int().min(1).optional().describe("Page number. Default 1."),
};

export async function handleTopEvents(
  args: z.infer<z.ZodObject<typeof topEventsSchema>>,
): Promise<string> {
  const result = await getClient().events.list({
    minVoices: args.minVoices,
    hours: args.hours,
    symbols: args.symbols,
    type: args.type,
    orderBy: args.orderBy,
    limit: args.limit ?? 10,
    page: args.page,
  });

  const lines = [
    "# Top events",
    formatPagination(result.pagination),
    "",
    // Said once, up front: an agent that sees only "5 outlets" will report
    // five confirmations, which is wrong far more often than right.
    "Corroboration is `independent voices`, not outlet count. Outlets that republish each other count once.",
    "",
    formatEvents(result.events),
  ];
  return lines.filter((l) => l !== undefined).join("\n");
}

export const eventDetailSchema = {
  event_id: z.string().describe("Event id from get_top_events."),
};

export async function handleEventDetail(
  args: z.infer<z.ZodObject<typeof eventDetailSchema>>,
): Promise<string> {
  const detail = await getClient().events.get(args.event_id);
  return formatEventDetail(detail);
}
