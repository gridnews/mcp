import {
  GridNewsAPIError,
  GridNewsAuthenticationError,
  GridNewsConnectionError,
  GridNewsPermissionError,
  GridNewsRateLimitError,
  GridNewsResearchError,
} from "@gridnews/sdk";
import { hasApiKey } from "./config.js";

/**
 * Turns an SDK error into something an agent can act on.
 *
 * GridNews is tier-gated, so the interesting failures are not "something went
 * wrong" — they are "this key's tier can't do that" and "today's quota is
 * gone". Both are recoverable by the agent (drop the filter, use a different
 * tool, tell the user to upgrade), but only if the message says so. A raw
 * `Error: Feature not available` does not.
 */
export function describeError(error: unknown): string {
  if (error instanceof GridNewsAuthenticationError) {
    return hasApiKey()
      ? "GridNews rejected the API key in GRIDNEWS_API_KEY (401). It may be revoked or mistyped. Keys are managed at https://gridnews.io."
      : "This tool needs a GridNews API key. Set GRIDNEWS_API_KEY in the MCP server config. Only get_topics works without one.";
  }

  if (error instanceof GridNewsPermissionError) {
    const upgrade = readStringField(error.body, "upgradeRequired");
    const current = readStringField(error.body, "currentTier");
    const detail = readStringField(error.body, "message") ?? error.message;
    const tierNote = upgrade
      ? ` This requires the ${upgrade} tier or above${current ? `; this key is on ${current}` : ""}.`
      : "";
    return `${detail}${tierNote} Retry without the tier-gated parameters, or use a tool that your tier allows.`;
  }

  if (error instanceof GridNewsRateLimitError) {
    const { remaining, reset } = error.rateLimit;
    const resetNote =
      typeof reset === "number"
        ? ` The quota resets at ${new Date(reset * 1000).toISOString()}.`
        : "";
    const remainingNote =
      typeof remaining === "number" ? ` Requests remaining today: ${remaining}.` : "";
    return `GridNews rate limit exceeded (429).${remainingNote}${resetNote} Wait before retrying rather than looping.`;
  }

  if (error instanceof GridNewsResearchError) return describeResearchError(error);

  if (error instanceof GridNewsConnectionError) {
    return `Could not reach the GridNews API: ${error.message}`;
  }

  if (error instanceof GridNewsAPIError) {
    const detail = readStringField(error.body, "message") ?? error.message;
    return `GridNews API error ${error.status}: ${detail}`;
  }

  return error instanceof Error ? error.message : String(error);
}

function describeResearchError(error: GridNewsResearchError): string {
  const wait = error.retryAfter ? ` Wait ${error.retryAfter}s before sending another.` : "";
  switch (error.code) {
    case "plan_required":
      return "Grid AI research needs an API key on the Pro plan or above.";
    case "busy":
      return `This API key already has the most research requests running at once (2 on Pro, 4 on Business). Wait for one to finish, or collect it with get_research.${wait}`;
    case "rate_limited":
      return `Too many research requests on this API key.${wait || " Wait a minute before sending another."}`;
    case "not_found":
      return "No research request with this id on this API key, or its results have expired. Results are kept for an hour.";
    case "duplicate_id":
      return "This request id was used for another request in the last hour. Leave `id` out to have one generated.";
    case "invalid_request":
      return `The research request was refused: ${error.message}`;
    case "connection_closed":
      return hasApiKey()
        ? `Could not hold a GridNews stream connection: ${error.message} Research needs a Pro or Business key, and uses one of the key's stream connections while it runs.`
        : "Grid AI research needs a GridNews API key on the Pro plan or above. Set GRIDNEWS_API_KEY in the MCP server config.";
    default:
      return `Grid AI research ended without a result (${error.code}): ${error.message}${wait}`;
  }
}

function readStringField(body: unknown, field: string): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const value = (body as Record<string, unknown>)[field];
  return typeof value === "string" ? value : undefined;
}
