import {
  GridNewsAPIError,
  GridNewsAuthenticationError,
  GridNewsConnectionError,
  GridNewsPermissionError,
  GridNewsRateLimitError,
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

  if (error instanceof GridNewsConnectionError) {
    return `Could not reach the GridNews API: ${error.message}`;
  }

  if (error instanceof GridNewsAPIError) {
    const detail = readStringField(error.body, "message") ?? error.message;
    return `GridNews API error ${error.status}: ${detail}`;
  }

  return error instanceof Error ? error.message : String(error);
}

function readStringField(body: unknown, field: string): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const value = (body as Record<string, unknown>)[field];
  return typeof value === "string" ? value : undefined;
}
