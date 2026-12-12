import type {
  ModelCredentialHealthStatus,
  ModelErrorClass,
  ModelErrorClassification,
  ModelGatewayEventType,
  ModelPoolStrategy,
  ModelQuotaObservation,
} from "@rakazo/contracts";
import type { GatewayBlockedDimension } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import { credentialHealthTransition } from "./model-credential-health.js";
import type { ModelPoolCandidate, ModelPoolSelection } from "./model-pool-selection.js";
import { selectModelPoolCandidates } from "./model-pool-selection.js";
import type { ModelRateLimitHeaders } from "./rate-limit-headers.js";

/**
 * The model gateway reservation service: reserve before every HTTP attempt,
 * settle with reported usage after, release only when nothing was sent.
 *
 * The store is the shared Postgres counter (`@rakazo/db`); this service owns
 * the waiting policy around it. Capacity that frees soon is waited for,
 * bounded and visible; a hard quota (day/month window, long cooldown) fails
 * cleanly at once instead of parking a run until a distant reset. Waiting
 * is cancellable through the run's existing abort signal.
 *
 * Explicit pools live here too: candidate listing and ordering, half-open
 * probe claims, health/cooldown transitions on settle, and secret-free
 * governance events. Rotation stays inside one provider and model; a
 * blocked or failed attempt surfaces to the runtime, whose explicitly
 * ordered backups remain the only way to another provider.
 *
 * The wait state reaches the UI in lot 5; today it is a structured log
 * line and a `wait` gateway event, both without secrets.
 */

/** Structural store port; the Postgres implementation lives in `@rakazo/db`. */
export interface ModelGatewayReservationStore {
  tryReserve(input: {
    userId: string;
    spaceId?: string;
    credentialId: string;
    provider: string;
    modelId: string;
    runId?: string;
    estimatedInputTokens: number;
    reservedOutputTokens: number;
    localServer?: boolean;
    leaseMs: number;
    now: Date;
    recordWaitEvent?: boolean;
    /** Claimed half-open probe: its claim lease must not block itself. */
    probeClaimed?: boolean;
  }): Promise<
    | { kind: "reserved"; reservationId: string; scopeId: string | null }
    | { kind: "blocked"; blockedBy: GatewayBlockedDimension[]; retryAfterMs: number }
    | { kind: "not_governed" }
    | { kind: "disabled" }
    | { kind: "unavailable"; reason: "invalid" | "cooldown_needs_action" }
  >;
  settle(input: {
    userId: string;
    spaceId?: string;
    reservationId: string;
    actualInputTokens: number;
    actualOutputTokens: number;
    errorClass: ModelErrorClass | null;
    /** The run was stopped mid-attempt: count usage, leave health alone. */
    aborted?: boolean;
    providerCode?: string | null;
    retryAfterMs?: number | null;
    quotaResetAt?: Date | null;
    observations?: readonly ModelQuotaObservation[];
    providerRequestId?: string | null;
    health?: {
      healthStatus: ModelCredentialHealthStatus;
      cooldownUntil: Date | null;
      quotaResetAt: Date | null;
      lastErrorCode: string | null;
      eventType: ModelGatewayEventType | null;
      retryAfterMs: number | null;
    };
    now: Date;
  }): Promise<boolean>;
  release(input: {
    userId: string;
    spaceId?: string;
    reservationId: string;
    now: Date;
  }): Promise<boolean>;
  renewLease(input: {
    userId: string;
    spaceId?: string;
    reservationId: string;
    leaseMs: number;
    now: Date;
  }): Promise<boolean>;
  prune(input: { now: Date }): Promise<{
    reservations: number;
    observations: number;
    events: number;
  }>;
  listPoolCandidates(input: {
    userId: string;
    spaceId?: string;
    poolKey: string;
    modelId: string;
    now: Date;
  }): Promise<ModelPoolCandidate[]>;
  claimHalfOpenProbe(input: {
    userId: string;
    spaceId?: string;
    credentialId: string;
    leaseMs: number;
    now: Date;
  }): Promise<{ claimUntil: Date; previousCooldownUntil: Date } | null>;
  releaseHalfOpenProbe(input: {
    userId: string;
    spaceId?: string;
    credentialId: string;
    claimUntil: Date;
    previousCooldownUntil: Date;
  }): Promise<boolean>;
  recordGatewayEvent(input: {
    userId: string;
    spaceId?: string;
    type: ModelGatewayEventType;
    credentialId?: string | null;
    scopeId?: string | null;
    detail: Record<string, unknown>;
  }): Promise<void>;
}

export interface ModelGatewayClock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const realClock: ModelGatewayClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason ?? new Error("Aborted"));
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason ?? new Error("Aborted"));
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    }),
};

/**
 * Wait bounds. Interactive runs wait briefly for a sliding window or a
 * concurrency slot; background work (routines) may wait longer. Neither
 * waits for a hard quota reset. Configurable per service for tests and for
 * the lot-5 settings surface; the defaults are the agreed starting point.
 */
export const GATEWAY_WAIT_BOUNDS = {
  interactiveMs: 30_000,
  backgroundMs: 5 * 60_000,
  /** Longest single sleep before re-checking; holders often finish sooner. */
  pollMs: 5_000,
} as const;

/** Concurrency lease per attempt; renewed while the attempt streams. */
const GATEWAY_LEASE_MS = 10 * 60_000;

export class ModelGatewayLimitError extends Error {
  readonly blockedBy: GatewayBlockedDimension[];
  readonly retryAfterMs: number;
  readonly hardQuota: boolean;

  constructor(blockedBy: GatewayBlockedDimension[], retryAfterMs: number, note?: string) {
    const dimensions = [...new Set(blockedBy.map((blocked) => blocked.dimension))].join(", ");
    const reset = blockedBy.find((blocked) => blocked.resetAt)?.resetAt;
    super(
      `Model limit reached (${dimensions}); retry after ${Math.ceil(retryAfterMs / 1000)}s` +
        (reset ? ` (resets ${reset.toISOString()})` : "") +
        (note ? `. ${note}` : ""),
    );
    this.name = "ModelGatewayLimitError";
    this.blockedBy = blockedBy;
    this.retryAfterMs = retryAfterMs;
    this.hardQuota = blockedBy.some((blocked) => blocked.hardQuota);
  }
}

export class ModelConnectionDisabledError extends Error {
  constructor() {
    super("This model connection is disabled");
    this.name = "ModelConnectionDisabledError";
  }
}

/**
 * The connection cannot serve until the member acts: its key was rejected,
 * or its account hit a hard quota with no known reset. The message says
 * what to do; testing or replacing the key returns it to service.
 */
export class ModelConnectionUnavailableError extends Error {
  readonly reason: "invalid" | "cooldown_needs_action";
  constructor(reason: "invalid" | "cooldown_needs_action") {
    super(
      reason === "invalid"
        ? "This connection's key was rejected. Test or replace the key, then try again."
        : "This account has reached its spending or quota limit. Add credit or wait for the reset, then test the connection.",
    );
    this.name = "ModelConnectionUnavailableError";
    this.reason = reason;
  }
}

interface GatewayAttemptInput {
  userId: string;
  spaceId?: string;
  credentialId: string;
  provider: string;
  modelId: string;
  runId?: string;
  estimatedInputTokens: number;
  reservedOutputTokens: number;
  localServer?: boolean;
  /** Routines and other background work wait longer than interactive runs. */
  background?: boolean;
  /**
   * `bounded` waits for capacity inside the wait bound (one pinned key).
   * `none` answers at once (pool candidates: try the next key, then wait
   * once for the earliest capacity instead of waiting per key).
   */
  wait?: "bounded" | "none";
  /** Claimed half-open probe of a connection leaving cooldown. */
  probeClaimed?: boolean;
  /** Health observed at selection, for the settle transition. */
  previousHealth?: ModelCredentialHealthStatus;
  signal?: AbortSignal;
  /** Visible wait state, without secrets, for logs today and UI in lot 5. */
  onWait?: (wait: { retryAfterMs: number; dimensions: string[] }) => void;
}

interface GatewaySettleOutcome {
  /** Reported usage; null fields were not reported by the provider. */
  usage?: {
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens?: number | null;
    cacheWriteTokens?: number | null;
  } | null;
  /** Output tokens estimated from text actually received, when unreported. */
  observedOutputTokens?: number;
  /** Classification of the failure; absent/null on success. */
  classification?: ModelErrorClassification | null;
  /** The run was stopped mid-attempt: count usage, leave health alone. */
  aborted?: boolean;
  /** Parsed rate-limit headers from the response, when captured. */
  headers?: ModelRateLimitHeaders | null;
  providerRequestId?: string | null;
}

export interface GatewayAttemptHandle {
  /** Null when the attempt is not governed (no stored connection). */
  reservationId: string | null;
  credentialId: string;
  scopeId: string | null;
  waitedMs: number;
  /** Regularize with reported usage. Idempotent; never throws to the run. */
  settle(outcome: GatewaySettleOutcome): Promise<void>;
  /** Free the reservation; only valid before anything was sent. Idempotent. */
  release(): Promise<void>;
}

export interface ModelGatewayService {
  reserve(input: GatewayAttemptInput): Promise<GatewayAttemptHandle>;
  /**
   * Eligible members of one explicit pool, in attempt order, with the
   * excluded members and why. Selection only: capacity is still decided
   * atomically by `reserve`, per candidate.
   */
  poolCandidates(input: {
    userId: string;
    spaceId?: string;
    poolKey: string;
    provider: string;
    modelId: string;
    strategy?: ModelPoolStrategy;
    excludeCredentialIds?: ReadonlySet<string>;
  }): Promise<ModelPoolSelection>;
  /** Claim a half-open candidate for one probe; null when already claimed. */
  claimPoolProbe(input: {
    userId: string;
    spaceId?: string;
    credentialId: string;
  }): Promise<{ claimUntil: Date; previousCooldownUntil: Date } | null>;
  /** Undo a probe claim whose attempt never sent. */
  releasePoolProbe(input: {
    userId: string;
    spaceId?: string;
    credentialId: string;
    claimUntil: Date;
    previousCooldownUntil: Date;
  }): Promise<void>;
  /** Record one secret-free governance event; never fails the run. */
  recordEvent(input: {
    userId: string;
    spaceId?: string;
    type: ModelGatewayEventType;
    credentialId?: string | null;
    scopeId?: string | null;
    detail: Record<string, unknown>;
  }): Promise<void>;
  /** Bounded, cancellable sleep on the service clock (pool waits). */
  waitMs(ms: number, signal?: AbortSignal): Promise<void>;
  /** Current service-clock time, for bounded-wait accounting. */
  nowMs(): number;
}

/** Half-open probe claim lease: one probe attempt, then re-observation. */
const POOL_PROBE_LEASE_MS = 60_000;

/** Statuses that reject before generation: the request counts, tokens do not. */
const REJECTED_BEFORE_GENERATION = new Set([400, 401, 402, 403, 404, 405, 406, 413, 415, 422, 429]);

export function createModelGatewayService(deps: {
  store: ModelGatewayReservationStore;
  clock?: ModelGatewayClock;
  /** Jitter added to each wait sleep, injected for deterministic tests. */
  jitterMs?: () => number;
  /** Backoff jitter fraction in [0, 1), injected for deterministic tests. */
  jitter?: () => number;
  waitBounds?: Partial<typeof GATEWAY_WAIT_BOUNDS>;
  leaseMs?: number;
  /** Lease renewal timers; injected so tests never wait on real time. */
  timers?: {
    setInterval(fn: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
  };
}): ModelGatewayService {
  const clock = deps.clock ?? realClock;
  const jitterMs = deps.jitterMs ?? (() => Math.floor(Math.random() * 250));
  const jitter = deps.jitter ?? (() => Math.random());
  // Consecutive transient failures per connection, for backoff growth.
  // Process-local on purpose: the recorded cooldown is the shared state,
  // this only sizes the next delay. Bounded by the connections in use.
  const consecutiveFailures = new Map<string, number>();
  const bounds = { ...GATEWAY_WAIT_BOUNDS, ...deps.waitBounds };
  const leaseMs = deps.leaseMs ?? GATEWAY_LEASE_MS;
  const timers = deps.timers ?? {
    setInterval: (fn: () => void, ms: number) => {
      const timer = setInterval(fn, ms);
      timer.unref?.();
      return timer;
    },
    clearInterval: (handle: unknown) => clearInterval(handle as NodeJS.Timeout),
  };
  let lastPruneAt = 0;

  const maybePrune = () => {
    const now = clock.now();
    if (now - lastPruneAt < 3_600_000) return;
    lastPruneAt = now;
    // Retention is housekeeping: bounded in the store, best-effort here, at
    // most hourly per process. A scheduled sweep can replace this in lot 7.
    void deps.store.prune({ now: new Date(now) }).catch((error: unknown) => {
      getLogger().warn("model.gateway.prune_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  return {
    async reserve(input) {
      const startedAt = clock.now();
      const waitBound = input.background ? bounds.backgroundMs : bounds.interactiveMs;
      let firstBlock = true;
      for (;;) {
        input.signal?.throwIfAborted();
        const result = await deps.store.tryReserve({
          userId: input.userId,
          spaceId: input.spaceId,
          credentialId: input.credentialId,
          provider: input.provider,
          modelId: input.modelId,
          runId: input.runId,
          estimatedInputTokens: input.estimatedInputTokens,
          reservedOutputTokens: input.reservedOutputTokens,
          localServer: input.localServer,
          leaseMs,
          now: new Date(clock.now()),
          recordWaitEvent: firstBlock,
          probeClaimed: input.probeClaimed,
        });
        if (result.kind === "not_governed") {
          return {
            reservationId: null,
            credentialId: input.credentialId,
            scopeId: null,
            waitedMs: clock.now() - startedAt,
            settle: async () => undefined,
            release: async () => undefined,
          };
        }
        if (result.kind === "disabled") throw new ModelConnectionDisabledError();
        if (result.kind === "unavailable") {
          throw new ModelConnectionUnavailableError(result.reason);
        }
        if (result.kind === "reserved") {
          const reservationId = result.reservationId;
          let finished = false;
          const renewTimer = timers.setInterval(
            () => {
              void bestEffort(
                "renew model gateway lease",
                deps.store.renewLease({
                  userId: input.userId,
                  spaceId: input.spaceId,
                  reservationId,
                  leaseMs,
                  now: new Date(clock.now()),
                }),
              );
            },
            Math.max(1_000, Math.floor(leaseMs / 3)),
          );
          const finish = () => {
            if (finished) return false;
            finished = true;
            timers.clearInterval(renewTimer);
            return true;
          };
          return {
            reservationId,
            credentialId: input.credentialId,
            scopeId: result.scopeId,
            waitedMs: clock.now() - startedAt,
            settle: async (outcome) => {
              if (!finish()) return;
              const classification = outcome.classification ?? null;
              const rejected =
                classification?.status != null &&
                REJECTED_BEFORE_GENERATION.has(classification.status) &&
                (outcome.usage?.inputTokens ?? 0) === 0 &&
                (outcome.usage?.outputTokens ?? 0) === 0;
              // Reported prompt tokens include cache buckets, like the
              // pacer: providers limit the whole prompt, cached or not.
              const reportedInput =
                outcome.usage?.inputTokens == null
                  ? null
                  : outcome.usage.inputTokens +
                    (outcome.usage.cacheReadTokens ?? 0) +
                    (outcome.usage.cacheWriteTokens ?? 0);
              const actualInputTokens = rejected
                ? 0
                : (reportedInput ?? input.estimatedInputTokens);
              const actualOutputTokens = rejected
                ? 0
                : (outcome.usage?.outputTokens ?? outcome.observedOutputTokens ?? 0);
              const observations: ModelQuotaObservation[] = (
                outcome.headers?.observations ?? []
              ).map((observation) => ({
                dimension: observation.dimension,
                limit: observation.limit,
                remaining: observation.remaining,
                resetAt: observation.resetAt,
                source: "provider" as const,
                observedAt: new Date(clock.now()).toISOString(),
              }));
              const quotaResetAt =
                classification?.errorClass === "billing_quota_hard"
                  ? (observations
                      .map((observation) => observation.resetAt)
                      .filter((resetAt): resetAt is string => resetAt !== null)
                      .sort()[0] ?? null)
                  : null;
              const failuresBefore = consecutiveFailures.get(input.credentialId) ?? 0;
              if (!outcome.aborted) {
                if (classification === null) consecutiveFailures.delete(input.credentialId);
                else if (
                  classification.errorClass === "rate_limit_temporary" ||
                  classification.errorClass === "capacity" ||
                  classification.errorClass === "server" ||
                  classification.errorClass === "network"
                ) {
                  consecutiveFailures.set(input.credentialId, failuresBefore + 1);
                }
              }
              const health = outcome.aborted
                ? undefined
                : credentialHealthTransition({
                    classification,
                    previousHealth: input.previousHealth,
                    now: new Date(clock.now()),
                    quotaResetAt: quotaResetAt ? new Date(quotaResetAt) : null,
                    consecutiveFailures: failuresBefore,
                    jitter: jitter(),
                  });
              try {
                await deps.store.settle({
                  userId: input.userId,
                  spaceId: input.spaceId,
                  reservationId,
                  actualInputTokens,
                  actualOutputTokens,
                  errorClass: outcome.aborted ? null : (classification?.errorClass ?? null),
                  aborted: outcome.aborted ?? false,
                  providerCode: classification?.providerCode ?? null,
                  retryAfterMs:
                    health?.retryAfterMs ??
                    classification?.retryAfterMs ??
                    outcome.headers?.retryAfterMs ??
                    null,
                  quotaResetAt: quotaResetAt ? new Date(quotaResetAt) : null,
                  health: health
                    ? {
                        healthStatus: health.healthStatus,
                        cooldownUntil: health.cooldownUntil,
                        quotaResetAt: health.quotaResetAt,
                        lastErrorCode: health.lastErrorCode,
                        eventType: health.eventType,
                        retryAfterMs: health.retryAfterMs,
                      }
                    : undefined,
                  observations,
                  providerRequestId:
                    outcome.providerRequestId ?? outcome.headers?.requestId ?? null,
                  now: new Date(clock.now()),
                });
              } catch (error) {
                // The attempt already happened; a failed regularization must
                // not fail the run. The reservation expires by lease and its
                // estimate keeps counting in the window meanwhile.
                getLogger().warn("model.gateway.settle_failed", {
                  runId: input.runId,
                  provider: input.provider,
                  error: error instanceof Error ? error.message : String(error),
                });
              }
              maybePrune();
            },
            release: async () => {
              if (!finish()) return;
              try {
                await deps.store.release({
                  userId: input.userId,
                  spaceId: input.spaceId,
                  reservationId,
                  now: new Date(clock.now()),
                });
              } catch (error) {
                getLogger().warn("model.gateway.release_failed", {
                  runId: input.runId,
                  provider: input.provider,
                  error: error instanceof Error ? error.message : String(error),
                });
              }
            },
          };
        }
        // Blocked: wait only when capacity plausibly frees inside the bound.
        if (input.wait === "none") {
          throw new ModelGatewayLimitError(result.blockedBy, result.retryAfterMs);
        }
        const waitedMs = clock.now() - startedAt;
        const remainingMs = waitBound - waitedMs;
        if (result.retryAfterMs > remainingMs) {
          throw new ModelGatewayLimitError(result.blockedBy, result.retryAfterMs);
        }
        const dimensions = [...new Set(result.blockedBy.map((blocked) => blocked.dimension))];
        if (firstBlock) {
          getLogger().info("model.gateway.wait", {
            runId: input.runId,
            provider: input.provider,
            model: input.modelId,
            dimensions,
            retryAfterMs: result.retryAfterMs,
          });
          input.onWait?.({ retryAfterMs: result.retryAfterMs, dimensions });
        }
        firstBlock = false;
        const sleepMs = Math.min(result.retryAfterMs, bounds.pollMs, remainingMs) + jitterMs();
        await clock.sleep(Math.max(1, sleepMs), input.signal);
      }
    },

    async poolCandidates(input) {
      const candidates = await deps.store.listPoolCandidates({
        userId: input.userId,
        spaceId: input.spaceId,
        poolKey: input.poolKey,
        modelId: input.modelId,
        now: new Date(clock.now()),
      });
      return selectModelPoolCandidates({
        poolKey: input.poolKey,
        provider: input.provider,
        strategy: input.strategy,
        now: new Date(clock.now()),
        candidates,
        excludeCredentialIds: input.excludeCredentialIds,
      });
    },

    claimPoolProbe: (input) =>
      deps.store.claimHalfOpenProbe({
        ...input,
        leaseMs: POOL_PROBE_LEASE_MS,
        now: new Date(clock.now()),
      }),

    async releasePoolProbe(input) {
      await bestEffort("release model pool probe", deps.store.releaseHalfOpenProbe(input));
    },

    async recordEvent(input) {
      try {
        await deps.store.recordGatewayEvent(input);
      } catch (error) {
        // An event row must never fail the run it describes.
        getLogger().warn("model.gateway.event_failed", {
          type: input.type,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },

    waitMs: (ms, signal) => clock.sleep(Math.max(1, ms), signal),
    nowMs: () => clock.now(),
  };
}
