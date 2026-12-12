import type { ModelErrorClass, ModelErrorClassification } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  credentialBackoffMs,
  credentialHealthTransition,
  MAX_POOL_ATTEMPTS_PER_CALL,
  poolFailoverDecision,
  resetCredentialHealthTransition,
} from "./model-credential-health.js";

const NOW = new Date("2027-01-30T12:00:00.000Z");

function classification(
  errorClass: ModelErrorClass,
  overrides: Partial<ModelErrorClassification> = {},
): ModelErrorClassification {
  return {
    errorClass,
    status: null,
    providerCode: null,
    retryable: false,
    retryAfterMs: null,
    ...overrides,
  };
}

function decide(errorClass: ModelErrorClass, overrides: object = {}) {
  return poolFailoverDecision({
    classification: classification(errorClass),
    visibleOutput: false,
    toolCallProduced: false,
    poolActivated: true,
    localServer: false,
    candidateAvailable: true,
    distinctScopeCandidateAvailable: true,
    attemptsUsed: 1,
    jitter: 0,
    ...overrides,
  });
}

describe("credential health transitions", () => {
  it("marks auth invalid, permission degraded, invalid requests harmless", () => {
    expect(
      credentialHealthTransition({ classification: classification("auth"), now: NOW }),
    ).toMatchObject({ healthStatus: "invalid", eventType: "key_invalidated" });
    expect(
      credentialHealthTransition({ classification: classification("permission"), now: NOW }),
    ).toMatchObject({ healthStatus: "degraded", cooldownUntil: null });
    expect(
      credentialHealthTransition({
        classification: classification("invalid_request"),
        previousHealth: "healthy",
        now: NOW,
      }),
    ).toMatchObject({ healthStatus: "healthy", eventType: null });
  });

  it("cools a hard quota down to its reset, or until the member acts", () => {
    const resetAt = new Date(NOW.getTime() + 3_600_000);
    expect(
      credentialHealthTransition({
        classification: classification("billing_quota_hard"),
        now: NOW,
        quotaResetAt: resetAt,
      }),
    ).toMatchObject({
      healthStatus: "cooldown",
      cooldownUntil: resetAt,
      quotaResetAt: resetAt,
      eventType: "quota_hard",
    });
    expect(
      credentialHealthTransition({
        classification: classification("billing_quota_hard"),
        now: NOW,
      }),
    ).toMatchObject({ healthStatus: "cooldown", cooldownUntil: null, quotaResetAt: null });
  });

  it("bounds Retry-After and backs off exponentially with injected jitter", () => {
    expect(
      credentialHealthTransition({
        classification: classification("rate_limit_temporary", { retryAfterMs: 999_999_999 }),
        now: NOW,
      }).retryAfterMs,
    ).toBe(300_000);
    expect(
      credentialHealthTransition({
        classification: classification("rate_limit_temporary", { retryAfterMs: 45_000 }),
        now: NOW,
      }),
    ).toMatchObject({
      healthStatus: "cooldown",
      cooldownUntil: new Date(NOW.getTime() + 45_000),
      eventType: "cooldown",
    });
    expect(credentialBackoffMs({ errorClass: "rate_limit_temporary", jitter: 0 })).toBe(10_000);
    expect(
      credentialBackoffMs({
        errorClass: "rate_limit_temporary",
        consecutiveFailures: 2,
        jitter: 0.5,
      }),
    ).toBe(45_000);
    expect(
      credentialBackoffMs({ errorClass: "server", consecutiveFailures: 99, jitter: 0.999 }),
    ).toBeLessThanOrEqual(300_000);
  });

  it("recovers on success and on the member's test/replace reset", () => {
    expect(
      credentialHealthTransition({ classification: null, previousHealth: "cooldown", now: NOW }),
    ).toMatchObject({ healthStatus: "healthy", cooldownUntil: null, eventType: "recovery" });
    expect(resetCredentialHealthTransition()).toMatchObject({
      healthStatus: "unknown",
      cooldownUntil: null,
      quotaResetAt: null,
      lastErrorCode: null,
      eventType: "recovery",
    });
  });
});

describe("pool failover decision", () => {
  it("switches keys for a rejected key, only distinct scopes for quota and rate limits", () => {
    expect(decide("auth")).toMatchObject({ switchPoolKey: true, reason: "key_rejected" });
    expect(decide("billing_quota_hard")).toMatchObject({ switchPoolKey: true });
    expect(decide("billing_quota_hard", { distinctScopeCandidateAvailable: false })).toMatchObject({
      switchPoolKey: false,
      reason: "hard_quota",
    });
    expect(decide("rate_limit_temporary")).toMatchObject({ switchPoolKey: true });
    const shared = decide("rate_limit_temporary", { distinctScopeCandidateAvailable: false });
    expect(shared.switchPoolKey).toBe(false);
    expect(shared.reason).toBe("shared_scope_rate_limited");
    expect(shared.message).toContain("share that limit");
    expect(shared.message).not.toMatch(/multipl|more quota|extra quota/i);
    expect(decide("permission", { distinctScopeCandidateAvailable: false }).switchPoolKey).toBe(
      false,
    );
  });

  it("retries the same key with backoff for capacity and server failures", () => {
    expect(decide("capacity")).toMatchObject({ switchPoolKey: false, retrySameDelayMs: 2_000 });
    expect(decide("server", { consecutiveFailures: 2 })).toMatchObject({
      switchPoolKey: false,
      retrySameDelayMs: 8_000,
    });
    expect(decide("invalid_request").switchPoolKey).toBe(false);
  });

  it("never restarts after visible output or a tool call, nor without an explicit pool", () => {
    expect(decide("auth", { visibleOutput: true })).toMatchObject({
      switchPoolKey: false,
      reason: "visible_output",
    });
    expect(decide("auth", { toolCallProduced: true }).switchPoolKey).toBe(false);
    expect(decide("auth", { poolActivated: false })).toMatchObject({
      switchPoolKey: false,
      reason: "no_explicit_pool",
    });
    expect(decide("auth", { attemptsUsed: MAX_POOL_ATTEMPTS_PER_CALL }).switchPoolKey).toBe(false);
  });

  it("keeps a local server failure local, with an actionable message", () => {
    const decision = decide("network", { localServer: true });
    expect(decision.switchPoolKey).toBe(false);
    expect(decision.retrySameDelayMs).toBeNull();
    expect(decision.message).toContain("Start it");
    expect(decision.message).toContain("not moved to a remote provider");
    expect(decide("network")).toMatchObject({ switchPoolKey: false, retrySameDelayMs: 2_000 });
  });
});
