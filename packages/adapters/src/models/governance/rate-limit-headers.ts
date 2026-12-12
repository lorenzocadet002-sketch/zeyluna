import type { ModelLimitDimension } from "@rakazo/contracts";
import { MAX_RETRY_AFTER_MS, parseRetryAfter } from "@rakazo/core";
import { sanitizeProviderErrorCode } from "./model-error-classification.js";

/**
 * Reads provider rate-limit headers into normalized observations.
 *
 * Only an allowlist of header names is ever read; authorization, cookies and
 * custom headers are ignored by construction and cannot appear in the
 * output. Missing or malformed values stay `null` — an unknown limit is
 * reported as unknown, never invented.
 *
 * Header dialects, from the official documentation surveyed for the
 * governance plan:
 * - OpenAI: `x-ratelimit-{limit,remaining,reset}-{requests,tokens}`, reset
 *   as a duration (`6m0s`); requests are per minute, tokens per minute.
 * - Anthropic: `anthropic-ratelimit-{requests,input-tokens,output-tokens,
 *   tokens}-{limit,remaining,reset}`, reset as an RFC 3339 instant; input
 *   and output tokens are separate dimensions.
 * - Mistral: `x-ratelimit-limit-req-{second,minute,month}` style names —
 *   limits are RPS and TPM, with second/minute/month windows possible.
 * - Groq: the same `x-ratelimit-*-{requests,tokens}` names as OpenAI, but
 *   requests are per day and tokens per minute. The provider id is what
 *   tells the two apart, so callers pass it when known.
 */
export interface ModelRateLimitObservation {
  dimension: ModelLimitDimension;
  limit: number | null;
  remaining: number | null;
  /** ISO instant the window resets, when reported or derivable. */
  resetAt: string | null;
  /** Milliseconds until reset, bounded, when reported or derivable. */
  resetAfterMs: number | null;
}

export interface ModelRateLimitHeaders {
  observations: ModelRateLimitObservation[];
  /** Bounded `Retry-After` in ms, or `null` when absent or invalid. */
  retryAfterMs: number | null;
  /** Sanitized provider request id, when reported. */
  requestId: string | null;
}

export type ModelResponseHeaders =
  | Headers
  | Readonly<Record<string, string | string[] | undefined>>;

function headerValue(headers: ModelResponseHeaders, name: string): string | null {
  if (typeof Headers !== "undefined" && headers instanceof Headers) return headers.get(name);
  const record = headers as Readonly<Record<string, string | string[] | undefined>>;
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() !== name) continue;
    const first = Array.isArray(value) ? value[0] : value;
    return typeof first === "string" ? first : null;
  }
  return null;
}

/**
 * `Retry-After` as delta-seconds or an HTTP date, bounded like every other
 * client loop in the codebase. Invalid values yield `null`.
 */
export function parseModelRetryAfterMs(
  value: string | null | undefined,
  now: number = Date.now(),
): number | null {
  const trimmed = value?.trim();
  // Delta-seconds, or an HTTP date (which ends in GMT). Anything else —
  // including a negative delta Date.parse would misread — is invalid.
  if (!trimmed || (!/^\d+$/.test(trimmed) && !/GMT$/i.test(trimmed))) return null;
  return parseRetryAfter(trimmed, now) ?? null;
}

function parseCount(value: string | null): number | null {
  const trimmed = value?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed <= 2_147_483_647 ? parsed : null;
}

const DURATION_PART = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/g;
const DURATION_UNIT_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** A reset reported as a duration (`6m0s`, `1h2m`, `500ms`), in bounded ms. */
function parseResetDurationMs(value: string): number | null {
  let total = 0;
  let consumed = 0;
  for (const match of value.matchAll(DURATION_PART)) {
    if (match.index !== consumed) return null;
    consumed += match[0].length;
    total += Number(match[1]) * DURATION_UNIT_MS[match[2] as keyof typeof DURATION_UNIT_MS];
  }
  if (consumed === 0 || consumed !== value.length || !Number.isFinite(total)) return null;
  // A daily or monthly window can legitimately reset far out; the bound only
  // guards against absurd values, it does not park a retry loop.
  return Math.min(Math.round(total), 366 * 86_400_000);
}

function parseReset(
  value: string | null,
  now: number,
): { resetAt: string | null; resetAfterMs: number | null } {
  const trimmed = value?.trim();
  if (!trimmed) return { resetAt: null, resetAfterMs: null };
  const durationMs = parseResetDurationMs(trimmed);
  if (durationMs !== null) {
    return { resetAt: new Date(now + durationMs).toISOString(), resetAfterMs: durationMs };
  }
  const instant = Date.parse(trimmed);
  if (Number.isFinite(instant)) {
    return {
      resetAt: new Date(instant).toISOString(),
      resetAfterMs: Math.max(0, instant - now),
    };
  }
  return { resetAt: null, resetAfterMs: null };
}

interface HeaderGroup {
  dimension: ModelLimitDimension;
  limit: string;
  remaining: string;
  reset: string;
}

function anthropicGroups(): HeaderGroup[] {
  const group = (dimension: ModelLimitDimension, name: string): HeaderGroup => ({
    dimension,
    limit: `anthropic-ratelimit-${name}-limit`,
    remaining: `anthropic-ratelimit-${name}-remaining`,
    reset: `anthropic-ratelimit-${name}-reset`,
  });
  return [
    group("requests_per_minute", "requests"),
    group("input_tokens_per_minute", "input-tokens"),
    group("output_tokens_per_minute", "output-tokens"),
    group("total_tokens_per_minute", "tokens"),
  ];
}

function genericGroups(provider: string | null | undefined): HeaderGroup[] {
  // Groq reuses the OpenAI names with different windows: requests per day.
  const requests: ModelLimitDimension =
    provider === "groq" ? "requests_per_day" : "requests_per_minute";
  const group = (dimension: ModelLimitDimension, name: string): HeaderGroup => ({
    dimension,
    limit: `x-ratelimit-limit-${name}`,
    remaining: `x-ratelimit-remaining-${name}`,
    reset: `x-ratelimit-reset-${name}`,
  });
  return [
    group(requests, "requests"),
    group("total_tokens_per_minute", "tokens"),
    // Mistral names the window: req-second / req-minute / req-month, and
    // tokens per minute. Absent names simply produce no observation.
    group("requests_per_second", "req-second"),
    group("requests_per_minute", "req-minute"),
    group("requests_per_day", "req-day"),
    group("requests_per_month", "req-month"),
    group("total_tokens_per_minute", "tokens-minute"),
    group("input_tokens_per_minute", "input-tokens"),
    group("output_tokens_per_minute", "output-tokens"),
  ];
}

export function parseModelRateLimitHeaders(
  headers: ModelResponseHeaders,
  options: { provider?: string | null; now?: number } = {},
): ModelRateLimitHeaders {
  const now = options.now ?? Date.now();
  const observations: ModelRateLimitObservation[] = [];
  const seen = new Set<ModelLimitDimension>();
  for (const group of [...anthropicGroups(), ...genericGroups(options.provider)]) {
    if (seen.has(group.dimension)) continue;
    const limit = parseCount(headerValue(headers, group.limit));
    const remaining = parseCount(headerValue(headers, group.remaining));
    const { resetAt, resetAfterMs } = parseReset(headerValue(headers, group.reset), now);
    if (limit === null && remaining === null && resetAt === null) continue;
    seen.add(group.dimension);
    observations.push({ dimension: group.dimension, limit, remaining, resetAt, resetAfterMs });
  }
  const retryAfterMs = parseModelRetryAfterMs(headerValue(headers, "retry-after"), now);
  return {
    observations,
    retryAfterMs: retryAfterMs === null ? null : Math.min(retryAfterMs, MAX_RETRY_AFTER_MS),
    requestId:
      sanitizeProviderErrorCode(headerValue(headers, "x-request-id")) ??
      sanitizeProviderErrorCode(headerValue(headers, "request-id")),
  };
}
