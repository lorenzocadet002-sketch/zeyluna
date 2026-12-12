import { describe, expect, it } from "vitest";
import { parseModelRateLimitHeaders, parseModelRetryAfterMs } from "./rate-limit-headers.js";

const NOW = Date.parse("2026-12-12T00:00:00.000Z");

describe("model rate-limit headers", () => {
  it("reads OpenAI request and token windows with duration resets", () => {
    const parsed = parseModelRateLimitHeaders(
      {
        "x-ratelimit-limit-requests": "500",
        "x-ratelimit-remaining-requests": "499",
        "x-ratelimit-reset-requests": "6m0s",
        "x-ratelimit-limit-tokens": "200000",
        "x-ratelimit-remaining-tokens": "199000",
        "x-ratelimit-reset-tokens": "1s",
        "x-request-id": "req_fake123",
      },
      { provider: "openai", now: NOW },
    );
    expect(parsed.observations).toEqual([
      {
        dimension: "requests_per_minute",
        limit: 500,
        remaining: 499,
        resetAt: "2026-12-12T00:06:00.000Z",
        resetAfterMs: 360_000,
      },
      {
        dimension: "total_tokens_per_minute",
        limit: 200_000,
        remaining: 199_000,
        resetAt: "2026-12-12T00:00:01.000Z",
        resetAfterMs: 1_000,
      },
    ]);
    expect(parsed.requestId).toBe("req_fake123");
    expect(parsed.retryAfterMs).toBeNull();
  });

  it("reads Anthropic input and output tokens as separate dimensions", () => {
    const parsed = parseModelRateLimitHeaders(
      new Headers({
        "anthropic-ratelimit-requests-limit": "1000",
        "anthropic-ratelimit-requests-remaining": "999",
        "anthropic-ratelimit-requests-reset": "2026-12-12T00:01:00Z",
        "anthropic-ratelimit-input-tokens-limit": "2000000",
        "anthropic-ratelimit-input-tokens-remaining": "1999000",
        "anthropic-ratelimit-input-tokens-reset": "2026-12-12T00:01:00Z",
        "anthropic-ratelimit-output-tokens-limit": "400000",
        "anthropic-ratelimit-output-tokens-remaining": "399000",
        "anthropic-ratelimit-output-tokens-reset": "2026-12-12T00:01:00Z",
        "retry-after": "30",
        "request-id": "req_fake456",
      }),
      { provider: "anthropic", now: NOW },
    );
    expect(parsed.observations.map(({ dimension }) => dimension)).toEqual([
      "requests_per_minute",
      "input_tokens_per_minute",
      "output_tokens_per_minute",
    ]);
    expect(parsed.observations[1]).toMatchObject({
      limit: 2_000_000,
      remaining: 1_999_000,
      resetAfterMs: 60_000,
    });
    expect(parsed.retryAfterMs).toBe(30_000);
    expect(parsed.requestId).toBe("req_fake456");
  });

  it("reads Mistral second, minute and month windows", () => {
    const parsed = parseModelRateLimitHeaders(
      {
        "x-ratelimit-limit-req-second": "2",
        "x-ratelimit-remaining-req-second": "1",
        "x-ratelimit-limit-req-minute": "60",
        "x-ratelimit-remaining-req-minute": "59",
        "x-ratelimit-limit-req-month": "20000",
        "x-ratelimit-remaining-req-month": "19999",
        "x-ratelimit-limit-tokens-minute": "100000",
        "x-ratelimit-remaining-tokens-minute": "99000",
      },
      { provider: "mistral", now: NOW },
    );
    expect(parsed.observations.map(({ dimension, limit }) => [dimension, limit])).toEqual([
      ["requests_per_second", 2],
      ["requests_per_minute", 60],
      ["requests_per_month", 20_000],
      ["total_tokens_per_minute", 100_000],
    ]);
  });

  it("reads Groq requests as a daily window, not a minute window", () => {
    const parsed = parseModelRateLimitHeaders(
      {
        "x-ratelimit-limit-requests": "1000",
        "x-ratelimit-remaining-requests": "999",
        "x-ratelimit-reset-requests": "1h0m0s",
        "x-ratelimit-limit-tokens": "12000",
        "x-ratelimit-remaining-tokens": "11000",
        "x-ratelimit-reset-tokens": "7.5s",
        "retry-after": "2",
      },
      { provider: "groq", now: NOW },
    );
    expect(parsed.observations.map(({ dimension }) => dimension)).toEqual([
      "requests_per_day",
      "total_tokens_per_minute",
    ]);
    expect(parsed.observations[0]?.resetAfterMs).toBe(3_600_000);
    expect(parsed.observations[1]?.resetAfterMs).toBe(7_500);
    expect(parsed.retryAfterMs).toBe(2_000);
  });

  it("reports absence and malformed values as unknown", () => {
    expect(parseModelRateLimitHeaders({}, { now: NOW })).toEqual({
      observations: [],
      retryAfterMs: null,
      requestId: null,
    });
    const parsed = parseModelRateLimitHeaders(
      {
        "x-ratelimit-limit-requests": "many",
        "x-ratelimit-remaining-requests": "-1",
        "x-ratelimit-reset-requests": "soon",
        "retry-after": "later",
      },
      { provider: "openai", now: NOW },
    );
    expect(parsed).toEqual({ observations: [], retryAfterMs: null, requestId: null });
  });

  it("never reads authorization or custom secret headers", () => {
    const parsed = parseModelRateLimitHeaders(
      {
        authorization: "Bearer fake-secret-value",
        "x-api-key": "fake-secret-value",
        cookie: "session=fake-secret-value",
        "x-ratelimit-limit-requests": "10",
      },
      { provider: "openai", now: NOW },
    );
    expect(JSON.stringify(parsed)).not.toContain("fake-secret-value");
    expect(parsed.observations).toHaveLength(1);
  });
});

describe("model Retry-After parsing", () => {
  it("parses delta-seconds and HTTP dates, bounded", () => {
    expect(parseModelRetryAfterMs("5", NOW)).toBe(5_000);
    expect(parseModelRetryAfterMs("Sat, 12 Dec 2026 00:01:00 GMT", NOW)).toBe(60_000);
    expect(parseModelRetryAfterMs("86400", NOW)).toBe(300_000);
    expect(parseModelRetryAfterMs("Sat, 12 Dec 2026 23:59:00 GMT", NOW)).toBe(300_000);
  });

  it("rejects invalid values and floors past dates at zero", () => {
    expect(parseModelRetryAfterMs(null, NOW)).toBeNull();
    expect(parseModelRetryAfterMs("", NOW)).toBeNull();
    expect(parseModelRetryAfterMs("soon", NOW)).toBeNull();
    expect(parseModelRetryAfterMs("-5", NOW)).toBeNull();
    expect(parseModelRetryAfterMs("Fri, 11 Dec 2026 23:59:00 GMT", NOW)).toBe(0);
  });
});
