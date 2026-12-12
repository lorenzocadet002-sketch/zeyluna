import type { ModelErrorClass, ModelErrorClassification } from "@rakazo/contracts";
import { MAX_RETRY_AFTER_MS } from "@rakazo/core";

/**
 * Classifies a provider failure into the shared taxonomy
 * (`ModelErrorClassSchema`) without changing any user-facing message.
 *
 * The input is deliberately narrow — status, provider code/type and a
 * network flag. Free-text messages are never read and never echoed, so a
 * secret quoted by a provider cannot leak through a classification. A
 * provider code is kept only when it is a short machine token.
 *
 * Provider nuances encoded here come from the official documentation
 * surveyed for the governance plan:
 * - OpenAI answers 429 for rate limits, `slow_down` ramp limits, exhausted
 *   credit and spend/usage limits; only the code tells them apart.
 * - Anthropic answers a spend-limit 429 (`enforced_spend_limit_reached`)
 *   without `Retry-After`, and a self-configured spend limit as 400.
 * - DeepSeek and Cohere answer 402 for an empty balance / billing limit.
 * - Mistral answers 402 with numeric billing codes (2303, 2308–2314),
 *   429 code 1300 for rate limits and 3505/3801 for model capacity.
 * - Google answers `quota_exceeded` for the daily quota and
 *   `rate_limit_exceeded` for the temporary rate limit.
 * - Qwen answers `Throttling.AllocationQuota` / `insufficient_quota` for
 *   token quota and `Throttling.RateQuota` / `Throttling.BurstRate` for
 *   request rate and bursts.
 */
export interface ModelProviderFailure {
  /** Catalog provider id, when known. Only used for documented code sets. */
  provider?: string | null;
  /** HTTP status, when the provider answered at all. */
  status?: number | null;
  /** Provider error code (`error.code`), when present. */
  code?: string | null;
  /** Provider error type (`error.type`), when present. */
  type?: string | null;
  /** The request never reached the provider (DNS, refused, reset, timeout). */
  networkError?: boolean;
  /** Bounded `Retry-After` already parsed from the response, in ms. */
  retryAfterMs?: number | null;
}

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/** Codes that mean money, credit or a hard quota — retrying cannot help. */
const BILLING_CODES = new Set([
  "insufficient_quota",
  "insufficient_balance",
  "insufficient_credits",
  "billing_error",
  "payment_required",
  "enforced_spend_limit_reached",
  "quota_exceeded",
  "openrouter_key_limit",
  "Throttling.AllocationQuota",
  // Mistral billing codes: budget, credits, spend limits, free mode.
  "2303",
  "2308",
  "2309",
  "2310",
  "2311",
  "2312",
  "2313",
  "2314",
]);

const BILLING_CODE_PATTERN =
  /(?:spend|usage|credit|billing|balance|quota)[_-]?(?:limit|exceeded|exhausted|reached|insufficient)|insufficient[_-]?(?:quota|balance|credits?|funds)/i;

/** Codes that mean the provider is overloaded, not that this account is limited. */
const CAPACITY_CODES = new Set([
  "server_is_overloaded",
  "overloaded_error",
  "model_overloaded",
  // Mistral: model out of capacity, not the organization's limit.
  "3505",
  "3801",
]);

const RATE_LIMIT_CODES = new Set([
  "rate_limit_exceeded",
  "rate_limit_error",
  "too_many_requests",
  "slow_down",
  "ramp_limit_exceeded",
  "limit_requests",
  "limit_burst_rate",
  "Throttling.RateQuota",
  "Throttling.BurstRate",
  // Mistral rate limit exceeded.
  "1300",
]);

const RETRYABLE_CLASSES = new Set<ModelErrorClass>([
  "rate_limit_temporary",
  "capacity",
  "network",
  "server",
]);

const SAFE_PROVIDER_CODE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** Keeps a provider code only when it is a short machine token, never prose. */
export function sanitizeProviderErrorCode(code: string | null | undefined): string | null {
  const trimmed = code?.trim();
  return trimmed && SAFE_PROVIDER_CODE.test(trimmed) ? trimmed : null;
}

function classFor(failure: ModelProviderFailure, code: string | null): ModelErrorClass {
  const { status } = failure;
  if (failure.networkError || (code !== null && NETWORK_CODES.has(code))) return "network";
  // Billing and capacity codes outrank the status: providers reuse 429 (and
  // Anthropic 400) for spend limits, and 429 for model capacity.
  if (code !== null && (BILLING_CODES.has(code) || BILLING_CODE_PATTERN.test(code))) {
    return "billing_quota_hard";
  }
  if (code !== null && CAPACITY_CODES.has(code)) return "capacity";
  switch (status) {
    case 401:
      return "auth";
    case 402:
      return "billing_quota_hard";
    case 403:
      return "permission";
    case 408:
      return "network";
    case 409:
      // A transient conflict (documented as retryable by Anthropic).
      return "server";
    case 429:
      return "rate_limit_temporary";
    case 503:
    case 529:
      return "capacity";
    default:
      break;
  }
  if (code !== null && RATE_LIMIT_CODES.has(code)) return "rate_limit_temporary";
  if (typeof status === "number" && status >= 500 && status <= 599) return "server";
  // 400/404/422 and any other 4xx: the request or the model is the problem.
  // A failure with no status and no network flag is treated the same way —
  // it must not be retried blind.
  return "invalid_request";
}

export function classifyModelProviderFailure(
  failure: ModelProviderFailure,
): ModelErrorClassification {
  const code = sanitizeProviderErrorCode(failure.code) ?? sanitizeProviderErrorCode(failure.type);
  const errorClass = classFor(failure, code);
  const retryable = RETRYABLE_CLASSES.has(errorClass);
  const asked = failure.retryAfterMs;
  return {
    errorClass,
    status:
      typeof failure.status === "number" &&
      Number.isInteger(failure.status) &&
      failure.status >= 100 &&
      failure.status <= 599
        ? failure.status
        : null,
    providerCode: code,
    retryable,
    // A hard quota or a rejected key is not made retryable by a header.
    retryAfterMs:
      retryable && typeof asked === "number" && Number.isFinite(asked) && asked >= 0
        ? Math.min(Math.round(asked), MAX_RETRY_AFTER_MS)
        : null,
  };
}
