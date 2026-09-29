import type {
  Article,
  EventDetailResult,
  NewsEvent,
  Pagination,
  PressRelease,
  ResearchAnalysis,
  ResearchFrame,
  ResearchSource,
  SourceInfo,
  UsageResult,
} from "@gridnews/sdk";

/**
 * Everything here optimises for the same thing: an LLM reading the result in a
 * context window it is paying for. That means prose-shaped markdown rather than
 * JSON, one line per fact, no key repeated on every row, and hard caps on any
 * field the API does not bound itself.
 */

const DESCRIPTION_CHARS = 240;

/** Longest a formatted list is allowed to get before it is truncated wholesale. */
export function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Recency is the whole point of a news feed, and an ISO timestamp makes an LLM
 * do date arithmetic to recover it. Emit both: the relative age it will
 * actually reason with, and the absolute stamp it needs to cite or filter on.
 */
export function formatAge(iso: string | undefined): string {
  if (!iso) return "date unknown";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "date unknown";

  const minutes = Math.round((Date.now() - then) / 60000);
  if (minutes < 0) return iso;
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function metaLine(parts: Array<string | undefined>): string {
  return parts.filter((p): p is string => Boolean(p)).join(" · ");
}

function qualityNote(score: number | undefined): string | undefined {
  return typeof score === "number" ? `quality ${score.toFixed(2)}` : undefined;
}

function symbolNote(symbols: string[] | undefined): string | undefined {
  if (!symbols?.length) return undefined;
  // Wire copy occasionally carries a long tail of tickers; the first few carry
  // the signal and the rest is noise an agent will not use.
  const shown = symbols.slice(0, 8).join(", ");
  return symbols.length > 8 ? `${shown} +${symbols.length - 8} more` : shown;
}

export function formatArticle(article: Article, index: number): string {
  const lines = [`${index}. ${article.title}`];
  lines.push(
    `   ${metaLine([
      article.sourceName || article.sourceId,
      `${formatAge(article.publishedAt)} (${article.publishedAt})`,
      symbolNote(article.symbols),
      qualityNote(article.qualityScore),
      article.sentiment,
    ])}`,
  );
  if (article.description) {
    lines.push(`   ${truncate(article.description, DESCRIPTION_CHARS)}`);
  }
  lines.push(`   ${article.sourceUrl}`);
  return lines.join("\n");
}

export function formatArticles(articles: Article[]): string {
  if (!articles.length) return "No matching articles.";
  return articles.map((a, i) => formatArticle(a, i + 1)).join("\n\n");
}

export function formatPressRelease(pr: PressRelease, index: number): string {
  const source = typeof pr.source === "string" ? pr.source : pr.source?.name;
  const published = pr.publishedAt ?? pr.date;
  const lines = [`${index}. ${pr.title}`];
  lines.push(
    `   ${metaLine([
      source,
      pr.provider,
      pr.company_name,
      `${formatAge(published)}${published ? ` (${published})` : ""}`,
      symbolNote(pr.symbols),
      qualityNote(pr.qualityScore),
    ])}`,
  );
  if (pr.content) {
    lines.push(`   ${truncate(pr.content, DESCRIPTION_CHARS)}`);
  }
  if (pr.link) lines.push(`   ${pr.link}`);
  return lines.join("\n");
}

export function formatPagination(pagination: Pagination | undefined): string {
  if (!pagination) return "";
  const { page, limit, total } = pagination;
  // /search estimates `total` rather than counting (see the API's comment on
  // why an exact count is unaffordable there), so don't present it as exact.
  return `Page ${page} · ${limit} per page · ~${total} matches`;
}

export function formatSources(sources: SourceInfo[]): string {
  if (!sources.length) return "No sources returned.";
  return sources
    .map((s) => `- ${s.id} — ${s.name}${metaSuffix([s.category, s.type])}`)
    .join("\n");
}

function metaSuffix(parts: Array<string | undefined>): string {
  const kept = parts.filter(Boolean);
  return kept.length ? ` (${kept.join(", ")})` : "";
}

/**
 * The shape `/api/topics` actually returns. The SDK types this as `unknown[]`
 * because the endpoint is a clustering dump rather than a stable contract.
 */
interface TopicLike {
  id?: string;
  keywords?: string[];
  articleCount?: number;
}

/**
 * Every topic row carries a `centroid` (a dense embedding vector) and an
 * `articleIds` list. Both are useless to an agent and enormous — a single
 * response is tens of thousands of tokens of float literals. Project down to
 * the three fields that mean something and drop the rest on the floor.
 */
export function formatTopics(topics: unknown[]): string {
  if (!topics.length) return "No trending topics available.";
  return topics
    .map((raw, i) => {
      const topic = (raw ?? {}) as TopicLike;
      const keywords = Array.isArray(topic.keywords)
        ? topic.keywords.slice(0, 10).join(", ")
        : "(no keywords)";
      const count =
        typeof topic.articleCount === "number" ? ` — ${topic.articleCount} articles` : "";
      return `${i + 1}. ${keywords}${count}`;
    })
    .join("\n");
}

export function formatUsage(usage: UsageResult): string {
  const lines = [`Tier: ${usage.tier}`];
  if (usage.limits) {
    lines.push(
      `Limits: ${usage.limits.dailyRequests} requests/day, ${usage.limits.requestsPerSecond}/second`,
    );
    if (usage.limits.features?.length) {
      lines.push(`Features: ${usage.limits.features.join(", ")}`);
    }
  }
  if (usage.usage) {
    lines.push(
      `Today: ${usage.usage.requestsToday} used, ${usage.usage.remainingToday} remaining`,
    );
    if (usage.usage.resetTime) lines.push(`Resets: ${usage.usage.resetTime}`);
  }
  return lines.join("\n");
}

/**
 * An event, with corroboration stated rather than implied.
 *
 * The two counts are printed side by side on purpose. `sourcesCount` is how
 * many outlets carried the story; `independentVoices` is how many of those
 * were not redistributing each other, and only the second is evidence. An
 * agent shown a single number will treat it as confirmation, so the line
 * spells out which is which.
 */
export function formatEvent(event: NewsEvent, index: number): string {
  const lines = [`${index}. ${event.summary}`];

  const corroboration =
    event.type === "press_release"
      ? `${event.sourcesCount} distributors, 1 issuer (a release is not corroboration)`
      : `${event.independentVoices} independent ${
          event.independentVoices === 1 ? "voice" : "voices"
        } across ${event.sourcesCount} ${event.sourcesCount === 1 ? "outlet" : "outlets"}`;

  lines.push(
    `   ${metaLine([
      corroboration,
      `${event.entriesCount} filings`,
      `impact ${event.impactScore.toFixed(2)}`,
      `${formatAge(event.lastSeenAt)} (${event.lastSeenAt})`,
      symbolNote(event.symbols),
    ])}`,
  );

  if (event.description) {
    lines.push(`   ${truncate(event.description, DESCRIPTION_CHARS)}`);
  }

  for (const source of event.sources.slice(0, 5)) {
    // Show the voice an outlet resolved to when it differs from the outlet
    // itself — that is the visible evidence for a count lower than the
    // number of mastheads.
    const carried =
      source.voiceKey && source.voiceKey !== source.sourceId
        ? ` [carrying ${source.voiceKey}]`
        : "";
    lines.push(`   - ${source.sourceName}${carried}: ${source.url}`);
  }
  if (event.sources.length > 5) {
    lines.push(`   ... and ${event.sources.length - 5} more`);
  }

  lines.push(`   event id: ${event.id}`);
  return lines.join("\n");
}

export function formatEvents(events: NewsEvent[]): string {
  if (!events.length) {
    return "No events matched. Lower `minVoices`, widen `hours`, or drop the symbol filter.";
  }
  return events.map((e, i) => formatEvent(e, i + 1)).join("\n\n");
}

export function formatEventDetail(detail: EventDetailResult): string {
  const { event, voices } = detail;
  const lines = [formatEvent(event, 1), ""];

  lines.push("Independent voices:");
  for (const voice of voices) {
    const outlets = voice.outlets.join(", ");
    // Several mastheads under one voice is the interesting case; naming
    // them makes the collapse auditable instead of mysterious.
    lines.push(
      voice.outlets.length > 1
        ? `  ${voice.voiceKey}: ${outlets}  (one voice, ${voice.outlets.length} mastheads)`
        : `  ${voice.voiceKey}: ${outlets}`,
    );
  }

  if (event.sources.length > 5) {
    lines.push("", "All coverage:");
    for (const s of event.sources) {
      lines.push(`  - ${s.sourceName} (${formatAge(s.publishedAt)}, matched by ${s.joinedVia}): ${s.url}`);
    }
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Grid AI research
// ---------------------------------------------------------------------------

const EXCERPTS_PER_SOURCE = 4;
const QUOTE_CHARS = 480;

/**
 * A research request as its frames stand: finished, ended early, or still
 * running. The frames are the one record of a request (the research tool
 * collects them as they arrive, get_research reads them back), so one view
 * serves both.
 */
export function formatResearch(view: { id: string; query?: string; frames: ResearchFrame[] }): string {
  let accepted: Extract<ResearchFrame, { type: "research.accepted" }> | undefined;
  let done: Extract<ResearchFrame, { type: "research.done" }> | undefined;
  let ended: Extract<ResearchFrame, { type: "research.error" }> | undefined;
  const sources = new Map<string, ResearchSource>();
  const analyses = new Map<string, ResearchAnalysis>();
  for (const frame of [...view.frames].sort((a, b) => a.seq - b.seq)) {
    if (frame.type === "research.accepted") accepted = frame;
    else if (frame.type === "research.source") sources.set(frame.source.sourceId, frame.source);
    // A pending generation is followed by the same analysis again; the last one stands.
    else if (frame.type === "research.analysis") analyses.set(frame.analysis.analysisId, frame.analysis);
    else if (frame.type === "research.done") done = frame;
    else if (frame.type === "research.error" && frame.terminal) ended = frame;
  }
  const ordered = [...sources.values()].sort((a, b) => a.citation - b.citation);

  const lines = [`# Grid AI research${view.query ? `: ${truncate(view.query, 160)}` : ""}`];
  const state = done
    ? done.status === "complete"
      ? "complete"
      : "partial (the deadline or a failure ended it early)"
    : ended
      ? `ended early (${ended.code})`
      : "still running";
  lines.push(
    metaLine([
      `id ${view.id}`,
      accepted ? `${accepted.depth}` : undefined,
      state,
      done
        ? `${done.counts.retrieved} of ${done.counts.sources} sources read`
        : `${ordered.length}${accepted ? ` of ${accepted.sources}` : ""} sources so far`,
      done ? `${(done.durationMs / 1000).toFixed(1)}s` : undefined,
    ]),
  );
  if (!done && !ended) {
    lines.push(`Not finished yet. Call get_research with id "${view.id}" to collect the rest; results are kept for an hour.`);
  }
  if (ended) lines.push(`Ended early: ${ended.message}`);
  if (done?.analysis?.status === "skipped") {
    lines.push("No analysis: the sources read did not reach the minimum evidence for a deep comparison.");
  }
  for (const warning of done?.warnings ?? []) lines.push(`Note: ${warning}`);

  lines.push("", "## Sources");
  if (!ordered.length) lines.push("None yet.");
  for (const source of ordered) {
    lines.push(`[${source.citation}] ${source.title || source.url}`);
    lines.push(
      `    ${metaLine([
        source.domain,
        source.publishedAt
          ? `${formatAge(source.publishedAt)} (${source.publishedAt}, ${source.dateBasis} date)`
          : "date unknown",
        source.kind === "release" ? "press release" : undefined,
        source.status === "retrieved" ? undefined : `${source.status}${source.failure ? `: ${source.failure}` : ""}`,
        source.duplicateOf ? `same document as ${source.duplicateOf}` : undefined,
        source.truncated ? "long document, read in part" : undefined,
      ])}`,
    );
    lines.push(`    ${source.url}`);
    for (const excerpt of source.excerpts.slice(0, EXCERPTS_PER_SOURCE)) {
      lines.push(`    > ${truncate(excerpt.quote, QUOTE_CHARS)}`);
    }
  }

  const citationOf = new Map(ordered.map((source) => [source.sourceId, source.citation]));
  for (const analysis of analyses.values()) {
    const sourceOfExcerpt = new Map(analysis.excerpts.map((excerpt) => [excerpt.excerptId, excerpt.sourceId]));
    const cite = (excerptIds: string[]) => {
      const citations = [
        ...new Set(
          excerptIds
            .map((id) => citationOf.get(sourceOfExcerpt.get(id) ?? ""))
            .filter((n): n is number => typeof n === "number"),
        ),
      ].sort((a, b) => a - b);
      return citations.length ? ` ${citations.map((n) => `[${n}]`).join("")}` : "";
    };
    lines.push("", `## Analysis: ${truncate(analysis.question, 200)}`);
    const generation = analysis.generation?.status;
    lines.push(
      metaLine([
        analysis.method === "generated"
          ? `written by ${analysis.model ?? "a local model"}${analysis.support ? ", checked against the excerpts" : ""}`
          : "extractive: sentences taken from the sources",
        generation === "pending" ? "a written version is still being prepared" : undefined,
        analysis.support?.removed ? `${analysis.support.removed} unsupported statement(s) removed` : undefined,
      ]),
    );
    if (analysis.findings.length) {
      lines.push("Findings:");
      for (const finding of analysis.findings) {
        lines.push(`- ${finding.kind === "inference" ? "(inference) " : ""}${finding.text}${cite(finding.excerptIds)}`);
      }
    }
    if (analysis.connections.length) {
      lines.push("Connections:");
      for (const connection of analysis.connections) {
        lines.push(`- ${connection.relationship}: ${connection.text}${cite(connection.excerptIds)}`);
      }
    }
    if (analysis.gaps.length) {
      lines.push("Gaps:");
      for (const gap of analysis.gaps) lines.push(`- ${gap}`);
    }
    for (const warning of analysis.warnings) lines.push(`Note: ${warning}`);
  }

  if (ordered.some((source) => source.excerpts.length)) {
    lines.push(
      "",
      "Cite claims as [n] with the source URL. Excerpts are verbatim; findings marked (inference) go beyond what the sources state.",
    );
  }
  return lines.join("\n");
}
