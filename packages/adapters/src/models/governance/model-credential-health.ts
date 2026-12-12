import type {
  ModelCredentialHealthStatus,
  ModelErrorClassification,
  ModelGatewayEventType,
} from "@rakazo/contracts";
import { MAX_RETRY_AFTER_MS } from "@rakazo/core";

/**
 * Health, cooldown and failover conduct for model connections.
 *
 * One classified failure has one conduct, shared by the reservation settle
 * (which records health), pool selection (which filters by it) and the
 * runtime fallback loop (which decides whether another pool key may serve).
 * Everything is pure and clock/jitter-injected, so tests are deterministic
 * and no delay is ever unbounded or silent.
 *
 * Conduct by class:
 * - `auth`: the key is invalid until tested or replaced; another pool key
 *   may serve, because the key itself is the plausible cause.
 * - `permission`: configuration (region, workspace, plan) is wrong; no
 *   loop, another key only when its scope/configuration really differs.
 * - `billing_quota_hard`: cooldown until the known reset, else until the
 *   member acts; another key only on a distinct limit scope.
 * - `rate_limit_temporary`: cooldown for the bounded `Retry-After`, else
 *   exponential backoff with jitter; another key only on a distinct scope
 *   with real capacity — keys sharing a scope share its limit.
 * - `capacity` / `server`: bounded backoff and retry of the same key
 *   before any visible output; rotating keys does not fix the provider.
 * - `network`: degraded; a local server that is off gets an actionable
 *   message and never a silent move to a remote provider.
 * - `invalid_request`: the request or model is wrong; no pool switch, no
 *   health damage.
 *
 * After visible output or a produced tool call, nothing restarts silently
 * on another key or provider.
 */

/** Backoff bases per retryable class; doubling per consecutive failure. */
const BACKOFF_BASE_MS = {
  rate_limit_temporary: 10_000,
  capacity: 2_000,
  server: 2_000,
  network: 2_000,
} as const;

/** Longest cooldown/backoff this module ever asks for. */
const MAX_CREDENTIAL_COOLDOWN_MS = MAX_RETRY_AFTER_MS;

/**
 * Exponential backoff with injected jitter: `base * 2^failures`, capped,
 * plus up to one base of jitter. `jitter` is a fraction in [0, 1) so tests
 * pin it exactly; production passes `Math.random`.
 */
export function credentialBackoffMs(input: {
  errorClass: keyof typeof BACKOFF_BASE_MS;
  consecutiveFailures?: number;
  jitter?: number;
}): number {
  const base = BACKOFF_BASE_MS[input.errorClass];
  const failures = Math.max(0, Math.min(input.consecutiveFailures ?? 0, 10));
  const exponential = Math.min(base * 2 ** failures, MAX_CREDENTIAL_COOLDOWN_MS);
  const jitterMs = Math.floor(base * Math.max(0, Math.min(input.jitter ?? 0, 0.999_999)));
  return Math.min(exponential + jitterMs, MAX_CREDENTIAL_COOLDOWN_MS);
}

/** A provider `Retry-After`, bounded; null when absent or unusable. */
function boundedRetryAfterMs(retryAfterMs: number | null | undefined): number | null {
  if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) {
    return null;
  }
  return Math.min(Math.round(retryAfterMs), MAX_CREDENTIAL_COOLDOWN_MS);
}

interface CredentialHealthTransition {
  healthStatus: ModelCredentialHealthStatus;
  /** Null clears the cooldown; a date sets it. */
  cooldownUntil: Date | null;
  /** Null clears the known quota reset; a date records it. */
  quotaResetAt: Date | null;
  /** Normalized error class recorded on the connection; null on success. */
  lastErrorCode: string | null;
  /** Governance event to record, without any secret. */
  eventType: ModelGatewayEventType | null;
  /** Bounded delay before this connection should be tried again, if any. */
  retryAfterMs: number | null;
}

/**
 * The health a connection carries after one settled attempt. `classification`
 * is null on success. A success after cooldown/degradation is a recovery;
 * a success after `invalid` cannot happen through selection (invalid keys
 * are filtered), only through the member's test/replace reset.
 */
export function credentialHealthTransition(input: {
  classification: ModelErrorClassification | null;
  previousHealth?: ModelCredentialHealthStatus;
  now: Date;
  /** Known hard-quota reset from provider headers, when reported. */
  quotaResetAt?: Date | null;
  /** Consecutive failures before this one, for backoff growth. */
  consecutiveFailures?: number;
  /** Jitter fraction in [0, 1); injected for deterministic tests. */
  jitter?: number;
}): CredentialHealthTransition {
  const { classification, now } = input;
  if (!classification) {
    return {
      healthStatus: "healthy",
      cooldownUntil: null,
      quotaResetAt: null,
      lastErrorCode: null,
      eventType:
        input.previousHealth === "cooldown" || input.previousHealth === "degraded"
          ? "recovery"
          : null,
      retryAfterMs: null,
    };
  }
  const errorClass = classification.errorClass;
  const base = {
    quotaResetAt: null,
    lastErrorCode: errorClass,
    eventType: null,
    retryAfterMs: null,
  } satisfies Partial<CredentialHealthTransition>;
  switch (errorClass) {
    case "auth":
      return {
        ...base,
        healthStatus: "invalid",
        cooldownUntil: null,
        eventType: "key_invalidated",
      };
    case "permission":
      return { ...base, healthStatus: "degraded", cooldownUntil: null };
    case "billing_quota_hard": {
      const resetAt = input.quotaResetAt ?? null;
      return {
        ...base,
        healthStatus: "cooldown",
        // No known reset: cooldown with no timer, cleared by the member's
        // action (top up, then test/reset) — never by blind retrying.
        cooldownUntil: resetAt,
        quotaResetAt: resetAt,
        eventType: "quota_hard",
        retryAfterMs: resetAt ? Math.max(0, resetAt.getTime() - now.getTime()) : null,
      };
    }
    case "rate_limit_temporary": {
      const delayMs =
        boundedRetryAfterMs(classification.retryAfterMs) ??
        credentialBackoffMs({
          errorClass,
          consecutiveFailures: input.consecutiveFailures,
          jitter: input.jitter,
        });
      return {
        ...base,
        healthStatus: "cooldown",
        cooldownUntil: new Date(now.getTime() + delayMs),
        eventType: "cooldown",
        retryAfterMs: delayMs,
      };
    }
    case "capacity":
    case "server":
    case "network":
      return {
        ...base,
        healthStatus: "degraded",
        cooldownUntil: null,
        retryAfterMs: credentialBackoffMs({
          errorClass,
          consecutiveFailures: input.consecutiveFailures,
          jitter: input.jitter,
        }),
      };
    case "invalid_request":
      // The request or model is wrong, not the connection: keep the health
      // the connection had, record only the error class. A half-open probe
      // that ends this way has still re-entered, so it lands degraded
      // rather than in a cooldown with no timer.
      return {
        ...base,
        healthStatus:
          input.previousHealth === "cooldown" ? "degraded" : (input.previousHealth ?? "unknown"),
        cooldownUntil: null,
      };
  }
}

/**
 * Back to service after the member tested or replaced the key: health is
 * re-observed from `unknown`, cooldown and quota reset cleared. This is the
 * way out of `invalid` and of a hard-quota cooldown with no known reset.
 */
export function resetCredentialHealthTransition(): CredentialHealthTransition {
  return {
    healthStatus: "unknown",
    cooldownUntil: null,
    quotaResetAt: null,
    lastErrorCode: null,
    eventType: "recovery",
    retryAfterMs: null,
  };
}

interface PoolFailoverDecision {
  /** Another key of the explicit pool may serve this call now. */
  switchPoolKey: boolean;
  /** Bounded delay before retrying the same key, when that is the conduct. */
  retrySameDelayMs: number | null;
  /** Machine-readable reason, safe to log and store in an event. */
  reason: string;
  /** Actionable member-facing message when the call must stop here. */
  message?: string;
}

/** Most pool keys one call may try, however large the pool is. */
export const MAX_POOL_ATTEMPTS_PER_CALL = 4;

/**
 * Whether a failed attempt may move to another key of the same explicit
 * pool. Cross-provider movement is never decided here: only the backups
 * the member ordered explicitly may do that, in the existing fallback loop.
 */
export function poolFailoverDecision(input: {
  classification: ModelErrorClassification;
  /** Text already shown to the member in this call. */
  visibleOutput: boolean;
  /** This call already produced a tool call. */
  toolCallProduced: boolean;
  /** The choice activated a pool; without it there is no rotation at all. */
  poolActivated: boolean;
  /** The attempt targeted a server on the member's own computer. */
  localServer: boolean;
  /** An untried eligible pool key exists. */
  candidateAvailable: boolean;
  /** An untried eligible pool key on a distinct limit scope exists. */
  distinctScopeCandidateAvailable: boolean;
  /** Pool keys already attempted in this call, this failure included. */
  attemptsUsed: number;
  consecutiveFailures?: number;
  jitter?: number;
}): PoolFailoverDecision {
  const { classification } = input;
  const stop = (reason: string, message?: string): PoolFailoverDecision => ({
    switchPoolKey: false,
    retrySameDelayMs: null,
    reason,
    ...(message ? { message } : {}),
  });
  if (input.visibleOutput || input.toolCallProduced) {
    return stop("visible_output");
  }
  // A local server that is off stops here with an actionable message,
  // pool or not: the call never silently moves to a remote provider.
  if (classification.errorClass === "network" && input.localServer) {
    return stop(
      "local_server_unreachable",
      "The model server on this computer is not reachable. Start it (for example Ollama, vLLM or llama.cpp), check its address in the connection settings, then try again. The call was not moved to a remote provider.",
    );
  }
  if (!input.poolActivated) return stop("no_explicit_pool");
  if (input.attemptsUsed >= MAX_POOL_ATTEMPTS_PER_CALL) return stop("pool_attempts_exhausted");

  const backoff = (errorClass: keyof typeof BACKOFF_BASE_MS) =>
    credentialBackoffMs({
      errorClass,
      consecutiveFailures: input.consecutiveFailures,
      jitter: input.jitter,
    });

  switch (classification.errorClass) {
    case "auth":
      // The key itself was rejected: another key is the plausible fix, even
      // on the same account. Each key is tried at most once per call.
      return input.candidateAvailable
        ? { switchPoolKey: true, retrySameDelayMs: null, reason: "key_rejected" }
        : stop(
            "no_pool_candidate",
            "This connection's key was rejected. Test or replace the key, then try again.",
          );
    case "permission":
      return input.distinctScopeCandidateAvailable
        ? { switchPoolKey: true, retrySameDelayMs: null, reason: "distinct_configuration" }
        : stop(
            "permission_configuration",
            "This connection is not allowed to use that model or region. Check the connection's account, workspace and region.",
          );
    case "billing_quota_hard":
      return input.distinctScopeCandidateAvailable
        ? { switchPoolKey: true, retrySameDelayMs: null, reason: "distinct_scope_quota" }
        : stop(
            "hard_quota",
            "This account has reached its spending or quota limit. Add credit or wait for the reset, then test the connection.",
          );
    case "rate_limit_temporary": {
      if (input.distinctScopeCandidateAvailable) {
        return { switchPoolKey: true, retrySameDelayMs: null, reason: "distinct_scope_capacity" };
      }
      // Same scope: another key shares the same limit and adds no capacity.
      const delayMs =
        boundedRetryAfterMs(classification.retryAfterMs) ?? backoff("rate_limit_temporary");
      return {
        switchPoolKey: false,
        retrySameDelayMs: delayMs,
        reason: input.candidateAvailable ? "shared_scope_rate_limited" : "rate_limited",
        message:
          "The account limit for this model was reached. Keys on the same account share that limit, so the call waits or stops instead of rotating keys.",
      };
    }
    case "capacity":
      return {
        switchPoolKey: false,
        retrySameDelayMs: backoff("capacity"),
        reason: "provider_capacity",
      };
    case "server":
      return {
        switchPoolKey: false,
        retrySameDelayMs: backoff("server"),
        reason: "provider_server",
      };
    case "network":
      if (input.localServer) {
        return stop(
          "local_server_unreachable",
          "The model server on this computer is not reachable. Start it (for example Ollama, vLLM or llama.cpp), check its address in the connection settings, then try again. The call was not moved to a remote provider.",
        );
      }
      return { switchPoolKey: false, retrySameDelayMs: backoff("network"), reason: "network" };
    case "invalid_request":
      return stop(
        "invalid_request",
        "The provider rejected this request or model. Check the selected model and its settings; another key would not change the request.",
      );
  }
}
