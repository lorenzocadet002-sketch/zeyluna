import { describe, expect, it } from "vitest";
import type { ModelProviderFailure } from "./model-error-classification.js";
import { classifyModelProviderFailure } from "./model-error-classification.js";

describe("model error classification", () => {
  it.each<[string, ModelProviderFailure, string, boolean]>([
    ["invalid request", { status: 400 }, "invalid_request", false],
    ["unknown model", { status: 404 }, "invalid_request", false],
    ["invalid parameters", { status: 422 }, "invalid_request", false],
    ["rejected key", { status: 401 }, "auth", false],
    ["forbidden workspace", { status: 403 }, "permission", false],
    ["empty balance", { provider: "deepseek", status: 402 }, "billing_quota_hard", false],
    ["upload timeout", { provider: "deepseek", status: 408 }, "network", true],
    ["rate limit", { status: 429 }, "rate_limit_temporary", true],
    ["server error", { status: 500 }, "server", true],
    ["bad gateway", { status: 502 }, "server", true],
    ["overloaded", { status: 503 }, "capacity", true],
    ["anthropic overloaded", { provider: "anthropic", status: 529 }, "capacity", true],
    ["gateway timeout", { status: 504 }, "server", true],
    ["connection refused", { code: "ECONNREFUSED" }, "network", true],
    ["dns failure", { networkError: true }, "network", true],
  ])("classifies %s", (_name, failure, errorClass, retryable) => {
    expect(classifyModelProviderFailure(failure)).toMatchObject({ errorClass, retryable });
  });

  it.each<[string, ModelProviderFailure, string]>([
    // OpenAI reuses 429; the code decides whether retrying can help.
    [
      "openai rate limit",
      { provider: "openai", status: 429, code: "rate_limit_exceeded" },
      "rate_limit_temporary",
    ],
    [
      "openai ramp limit",
      { provider: "openai", status: 429, code: "slow_down" },
      "rate_limit_temporary",
    ],
    [
      "openai exhausted credit",
      { provider: "openai", status: 429, code: "insufficient_quota" },
      "billing_quota_hard",
    ],
    [
      "openai spend limit",
      { provider: "openai", status: 429, code: "spend_limit_reached" },
      "billing_quota_hard",
    ],
    // Anthropic spend limits arrive as 429 without Retry-After, or as 400.
    [
      "anthropic spend limit",
      { provider: "anthropic", status: 429, code: "enforced_spend_limit_reached" },
      "billing_quota_hard",
    ],
    [
      "anthropic configured spend limit",
      { provider: "anthropic", status: 400, code: "spend_limit_reached" },
      "billing_quota_hard",
    ],
    [
      "anthropic ramp limit",
      { provider: "anthropic", status: 429, code: "ramp_limit_exceeded" },
      "rate_limit_temporary",
    ],
    [
      "anthropic billing",
      { provider: "anthropic", status: 402, type: "billing_error" },
      "billing_quota_hard",
    ],
    // Mistral numeric codes: billing, rate limit and model capacity.
    ["mistral free mode", { provider: "mistral", status: 402, code: "2314" }, "billing_quota_hard"],
    [
      "mistral rate limit",
      { provider: "mistral", status: 429, code: "1300" },
      "rate_limit_temporary",
    ],
    ["mistral model capacity", { provider: "mistral", status: 429, code: "3505" }, "capacity"],
    // Google separates the daily quota from the temporary rate limit.
    [
      "google daily quota",
      { provider: "google", status: 429, code: "quota_exceeded" },
      "billing_quota_hard",
    ],
    [
      "google rate limit",
      { provider: "google", status: 429, code: "rate_limit_exceeded" },
      "rate_limit_temporary",
    ],
    // Qwen separates token quota from request rate and bursts.
    [
      "qwen token quota",
      { provider: "qwen-token-plan", status: 429, code: "Throttling.AllocationQuota" },
      "billing_quota_hard",
    ],
    [
      "qwen burst",
      { provider: "qwen-token-plan", status: 429, code: "Throttling.BurstRate" },
      "rate_limit_temporary",
    ],
    [
      "openrouter key limit",
      { provider: "openrouter", status: 402, code: "openrouter_key_limit" },
      "billing_quota_hard",
    ],
  ])("applies the provider nuance for %s", (_name, failure, errorClass) => {
    expect(classifyModelProviderFailure(failure).errorClass).toBe(errorClass);
  });

  it("keeps a bounded Retry-After only for retryable classes", () => {
    expect(classifyModelProviderFailure({ status: 429, retryAfterMs: 2_500 }).retryAfterMs).toBe(
      2_500,
    );
    expect(
      classifyModelProviderFailure({ status: 429, retryAfterMs: 86_400_000 }).retryAfterMs,
    ).toBe(300_000);
    expect(classifyModelProviderFailure({ status: 429, retryAfterMs: -1 }).retryAfterMs).toBeNull();
    expect(
      classifyModelProviderFailure({
        status: 429,
        code: "insufficient_quota",
        retryAfterMs: 2_500,
      }).retryAfterMs,
    ).toBeNull();
    expect(
      classifyModelProviderFailure({ status: 401, retryAfterMs: 2_500 }).retryAfterMs,
    ).toBeNull();
  });

  it("never echoes prose, secrets or authorization values", () => {
    const classification = classifyModelProviderFailure({
      status: 401,
      code: "Bearer fake-secret-value",
      type: "Authorization: fake-secret-value",
    });
    expect(classification.providerCode).toBeNull();
    expect(JSON.stringify(classification)).not.toContain("fake-secret-value");
    expect(JSON.stringify(classification)).not.toContain("Bearer");
  });

  it("does not retry a failure it cannot identify", () => {
    expect(classifyModelProviderFailure({})).toEqual({
      errorClass: "invalid_request",
      status: null,
      providerCode: null,
      retryable: false,
      retryAfterMs: null,
    });
  });
});
