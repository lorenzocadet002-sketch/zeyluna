import type { ModelLimits } from "@rakazo/contracts";
import { emptyModelLimits } from "@rakazo/contracts";
import type { GatewayCounterEntry, GatewayTargetLimits } from "@rakazo/core";
import { evaluateGatewayAdmission, gatewayPruneCutoff, gatewayUtilization } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { classifyModelProviderFailure } from "./model-error-classification.js";
import type {
  ModelGatewayClock,
  ModelGatewayReservationStore,
} from "./model-gateway-reservations.js";
import {
  createModelGatewayService,
  ModelConnectionDisabledError,
  ModelConnectionUnavailableError,
  ModelGatewayLimitError,
} from "./model-gateway-reservations.js";
import { parseModelRateLimitHeaders } from "./rate-limit-headers.js";

/**
 * A serialized in-memory store standing in for the Postgres transaction:
 * every tryReserve runs the shared pure admission decision under a mutex, so
 * concurrent attempts cannot both pass a limit. It proves the logic; the
 * Postgres suite proves the SQL, locks and row security.
 */
class FakeStore implements ModelGatewayReservationStore {
  entries: Array<GatewayCounterEntry & { id: string; userId: string }> = [];
  limitSets: GatewayTargetLimits[] = [];
  scopes = new Map<string, { resetTimeZone: string | null; kind: string }>();
  credentials = new Map<
    string,
    {
      userId: string;
      scopeId: string | null;
      enabled: boolean;
      cooldownUntil: Date | null;
      quotaResetAt: Date | null;
      healthStatus: string;
      lastErrorCode: string | null;
      provider: string;
      poolKey: string | null;
      priority: number;
      lastUsedAt: Date | null;
    }
  >();
  observations: unknown[] = [];
  events: Array<{ type: string; detail?: Record<string, unknown> }> = [];
  private chain: Promise<unknown> = Promise.resolve();
  private sequence = 0;

  private serialized<T>(fn: () => T): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  addCredential(
    id: string,
    scopeId: string | null,
    overrides: Partial<{
      enabled: boolean;
      cooldownUntil: Date | null;
      healthStatus: string;
      poolKey: string | null;
      priority: number;
      lastUsedAt: Date | null;
      lastErrorCode: string | null;
    }> = {},
  ) {
    this.credentials.set(id, {
      userId: "user-1",
      scopeId,
      enabled: overrides.enabled ?? true,
      cooldownUntil: overrides.cooldownUntil ?? null,
      quotaResetAt: null,
      healthStatus: overrides.healthStatus ?? "unknown",
      lastErrorCode: overrides.lastErrorCode ?? null,
      provider: "openai",
      poolKey: overrides.poolKey ?? null,
      priority: overrides.priority ?? 0,
      lastUsedAt: overrides.lastUsedAt ?? null,
    });
  }

  setLimits(
    target: GatewayTargetLimits["target"],
    limits: Partial<ModelLimits>,
    modelId: string | null = null,
  ) {
    this.limitSets.push({
      target,
      modelId,
      limits: { ...emptyModelLimits(), ...limits },
    });
  }

  tryReserve(input: Parameters<ModelGatewayReservationStore["tryReserve"]>[0]) {
    return this.serialized(() => {
      const credential = this.credentials.get(input.credentialId);
      if (!credential || credential.userId !== input.userId)
        return { kind: "not_governed" } as const;
      if (!credential.enabled) return { kind: "disabled" } as const;
      if (credential.healthStatus === "invalid")
        return { kind: "unavailable", reason: "invalid" } as const;
      if (
        credential.healthStatus === "cooldown" &&
        !credential.cooldownUntil &&
        !(credential.quotaResetAt && credential.quotaResetAt > input.now)
      )
        return { kind: "unavailable", reason: "cooldown_needs_action" } as const;
      const scope = credential.scopeId ? this.scopes.get(credential.scopeId) : undefined;
      const admission = evaluateGatewayAdmission({
        now: input.now,
        candidate: {
          credentialId: input.credentialId,
          scopeId: credential.scopeId,
          modelId: input.modelId,
          estimatedInputTokens: input.estimatedInputTokens,
          reservedOutputTokens: input.reservedOutputTokens,
        },
        limitSets: this.limitSets.filter(
          (set) =>
            (set.target.kind === "scope" && set.target.id === credential.scopeId) ||
            (set.target.kind === "credential" && set.target.id === input.credentialId),
        ),
        entries: this.entries,
        resetTimeZone: scope?.resetTimeZone ?? null,
        cooldownUntil: input.probeClaimed
          ? null
          : (credential.cooldownUntil ??
            (credential.healthStatus === "cooldown" ? credential.quotaResetAt : null)),
        localServer: input.localServer || scope?.kind === "local_server",
      });
      if (!admission.admitted) {
        if (input.recordWaitEvent)
          this.events.push({
            type: admission.blockedBy.some((blocked) => blocked.hardQuota) ? "quota_hard" : "wait",
          });
        return {
          kind: "blocked",
          blockedBy: admission.blockedBy,
          retryAfterMs: admission.retryAfterMs,
        } as const;
      }
      const id = `reservation-${++this.sequence}`;
      this.entries.push({
        id,
        userId: input.userId,
        status: "reserved",
        credentialId: input.credentialId,
        scopeId: credential.scopeId,
        modelId: input.modelId,
        startedAt: input.now,
        leaseExpiresAt: new Date(input.now.getTime() + input.leaseMs),
        requestCount: 1,
        estimatedInputTokens: input.estimatedInputTokens,
        actualInputTokens: null,
        reservedOutputTokens: input.reservedOutputTokens,
        actualOutputTokens: null,
      });
      credential.lastUsedAt = input.now;
      return { kind: "reserved", reservationId: id, scopeId: credential.scopeId } as const;
    });
  }

  settle(input: Parameters<ModelGatewayReservationStore["settle"]>[0]) {
    return this.serialized(() => {
      const entry = this.entries.find((candidate) => candidate.id === input.reservationId);
      if (entry?.status !== "reserved") return false;
      entry.status = "committed";
      entry.actualInputTokens = input.actualInputTokens;
      entry.actualOutputTokens = input.actualOutputTokens;
      entry.leaseExpiresAt = null;
      const credential = this.credentials.get(entry.credentialId)!;
      if (input.health && !input.aborted) {
        credential.healthStatus = input.health.healthStatus;
        credential.cooldownUntil = input.health.cooldownUntil;
        credential.quotaResetAt = input.health.quotaResetAt;
        credential.lastErrorCode = input.health.lastErrorCode;
        if (input.health.eventType) this.events.push({ type: input.health.eventType });
      } else if (input.errorClass === null) {
        credential.healthStatus = "healthy";
        credential.cooldownUntil = null;
      } else if (input.errorClass === "auth") {
        credential.healthStatus = "invalid";
        credential.lastErrorCode = input.providerCode ?? "auth";
      } else if (
        (input.errorClass === "rate_limit_temporary" && input.retryAfterMs) ||
        input.errorClass === "billing_quota_hard"
      ) {
        credential.healthStatus = "cooldown";
        credential.cooldownUntil =
          input.quotaResetAt ??
          (input.retryAfterMs ? new Date(input.now.getTime() + input.retryAfterMs) : null);
      } else {
        credential.healthStatus = "degraded";
      }
      this.observations.push(...(input.observations ?? []));
      return true;
    });
  }

  release(input: Parameters<ModelGatewayReservationStore["release"]>[0]) {
    return this.serialized(() => {
      const entry = this.entries.find((candidate) => candidate.id === input.reservationId);
      if (entry?.status !== "reserved") return false;
      entry.status = "released";
      entry.leaseExpiresAt = null;
      return true;
    });
  }

  renewLease(input: Parameters<ModelGatewayReservationStore["renewLease"]>[0]) {
    return this.serialized(() => {
      const entry = this.entries.find((candidate) => candidate.id === input.reservationId);
      if (entry?.status !== "reserved") return false;
      entry.leaseExpiresAt = new Date(input.now.getTime() + input.leaseMs);
      return true;
    });
  }

  listPoolCandidates(input: Parameters<ModelGatewayReservationStore["listPoolCandidates"]>[0]) {
    return this.serialized(() => {
      const members = [...this.credentials.entries()].filter(
        ([, credential]) =>
          credential.userId === input.userId && credential.poolKey === input.poolKey,
      );
      return members.map(([id, credential]) => {
        const siblingCooldown = members
          .filter(
            ([siblingId, sibling]) =>
              siblingId !== id &&
              sibling.scopeId !== null &&
              sibling.scopeId === credential.scopeId &&
              sibling.healthStatus === "cooldown" &&
              (sibling.lastErrorCode === "rate_limit_temporary" ||
                sibling.lastErrorCode === "billing_quota_hard"),
          )
          .map(([, sibling]) => sibling.cooldownUntil ?? sibling.quotaResetAt);
        const limitSets = this.limitSets.filter(
          (set) =>
            (set.target.kind === "scope" && set.target.id === credential.scopeId) ||
            (set.target.kind === "credential" && set.target.id === id),
        );
        return {
          credentialId: id,
          provider: credential.provider,
          poolKey: credential.poolKey,
          priority: credential.priority,
          enabled: credential.enabled,
          healthStatus: credential.healthStatus as never,
          cooldownUntil: credential.cooldownUntil,
          quotaResetAt: credential.quotaResetAt,
          limitScopeId: credential.scopeId,
          scopeRegion: null,
          scopeEndpoint: null,
          utilization: gatewayUtilization({
            now: input.now,
            candidate: {
              credentialId: id,
              scopeId: credential.scopeId,
              modelId: input.modelId,
              estimatedInputTokens: 0,
              reservedOutputTokens: 0,
            },
            limitSets,
            entries: this.entries,
          }).ratio,
          lastUsedAt: credential.lastUsedAt,
          scopeCooldownUntil:
            siblingCooldown.filter((until) => until && until > input.now).sort()[0] ?? null,
          scopeBlockedNeedsAction: siblingCooldown.some((until) => until === null),
        };
      });
    });
  }

  claimHalfOpenProbe(input: Parameters<ModelGatewayReservationStore["claimHalfOpenProbe"]>[0]) {
    return this.serialized(() => {
      const credential = this.credentials.get(input.credentialId);
      if (
        !credential?.enabled ||
        credential.healthStatus !== "cooldown" ||
        !credential.cooldownUntil ||
        credential.cooldownUntil > input.now
      ) {
        return null;
      }
      const previousCooldownUntil = credential.cooldownUntil;
      const claimUntil = new Date(input.now.getTime() + input.leaseMs);
      credential.cooldownUntil = claimUntil;
      return { claimUntil, previousCooldownUntil };
    });
  }

  releaseHalfOpenProbe(input: Parameters<ModelGatewayReservationStore["releaseHalfOpenProbe"]>[0]) {
    return this.serialized(() => {
      const credential = this.credentials.get(input.credentialId);
      if (!credential || credential.cooldownUntil?.getTime() !== input.claimUntil.getTime())
        return false;
      credential.cooldownUntil = input.previousCooldownUntil;
      return true;
    });
  }

  recordGatewayEvent(input: Parameters<ModelGatewayReservationStore["recordGatewayEvent"]>[0]) {
    return this.serialized(() => {
      this.events.push({ type: input.type, detail: input.detail });
    });
  }

  prune(input: { now: Date }) {
    return this.serialized(() => {
      const cutoff = gatewayPruneCutoff(input.now);
      const before = this.entries.length;
      this.entries = this.entries.filter((entry) => entry.startedAt >= cutoff);
      return { reservations: before - this.entries.length, observations: 0, events: 0 };
    });
  }
}

class FakeClock implements ModelGatewayClock {
  sleeps: number[] = [];
  constructor(public nowMs: number) {}
  now() {
    return this.nowMs;
  }
  async sleep(ms: number, signal?: AbortSignal) {
    if (signal?.aborted) throw signal.reason;
    this.sleeps.push(ms);
    this.nowMs += ms;
  }
}

const T0 = Date.parse("2026-12-12T10:00:00.000Z");

function setup() {
  const store = new FakeStore();
  store.scopes.set("scope-1", { resetTimeZone: "UTC", kind: "account" });
  store.addCredential("cred-1", "scope-1");
  store.addCredential("cred-2", "scope-1");
  const clock = new FakeClock(T0);
  const service = createModelGatewayService({
    store,
    clock,
    jitterMs: () => 0,
    jitter: () => 0,
    timers: { setInterval: () => 0, clearInterval: () => undefined },
  });
  const attempt = (overrides: Partial<Parameters<typeof service.reserve>[0]> = {}) =>
    service.reserve({
      userId: "user-1",
      spaceId: "space-1",
      credentialId: "cred-1",
      provider: "openai",
      modelId: "model-a",
      runId: "run-1",
      estimatedInputTokens: 100,
      reservedOutputTokens: 50,
      ...overrides,
    });
  return { store, clock, service, attempt };
}

describe("model gateway reservations", () => {
  it("traces usage without blocking when limits are empty", async () => {
    const { store, attempt } = setup();
    const handle = await attempt();
    expect(handle.reservationId).not.toBeNull();
    expect(handle.scopeId).toBe("scope-1");
    await handle.settle({ usage: { inputTokens: 90, outputTokens: 40 } });
    expect(store.entries[0]).toMatchObject({
      status: "committed",
      actualInputTokens: 90,
      actualOutputTokens: 40,
    });
    expect(store.credentials.get("cred-1")?.healthStatus).toBe("healthy");
  });

  it("does not govern an unknown credential", async () => {
    const { attempt } = setup();
    const handle = await attempt({ credentialId: "credits:offering" });
    expect(handle.reservationId).toBeNull();
    await handle.settle({ usage: { inputTokens: 1, outputTokens: 1 } });
  });

  it("refuses a disabled connection", async () => {
    const { store, attempt } = setup();
    store.credentials.get("cred-1")!.enabled = false;
    await expect(attempt()).rejects.toBeInstanceOf(ModelConnectionDisabledError);
  });

  it("never lets two concurrent attempts overshoot a shared scope limit", async () => {
    const { store, attempt } = setup();
    store.setLimits({ kind: "scope", id: "scope-1" }, { requestsPerMinute: 1 });
    const results = await Promise.allSettled([attempt(), attempt({ credentialId: "cred-2" })]);
    const reserved = results.filter((result) => result.status === "fulfilled");
    const blocked = results.filter((result) => result.status === "rejected");
    // The loser waits inside its bound; the fake clock advances a minute of
    // sleeps only if the bound allows, and 60s exceeds the interactive 30s,
    // so it fails cleanly instead of overshooting.
    expect(reserved).toHaveLength(1);
    expect(blocked).toHaveLength(1);
    expect(store.entries.filter((entry) => entry.status === "reserved")).toHaveLength(1);
  });

  it("waits bounded and visibly for a sliding window, then reserves", async () => {
    const { store, clock, attempt } = setup();
    store.setLimits({ kind: "scope", id: "scope-1" }, { requestsPerSecond: 1 });
    const first = await attempt();
    await first.settle({ usage: { inputTokens: 10, outputTokens: 5 } });
    const waits: unknown[] = [];
    const second = await attempt({ onWait: (wait) => waits.push(wait) });
    expect(second.waitedMs).toBe(1_000);
    expect(clock.sleeps).toEqual([1_000]);
    expect(waits).toHaveLength(1);
    expect(store.events).toEqual([{ type: "wait" }]);
  });

  it("fails cleanly on a hard daily quota instead of parking", async () => {
    const { store, clock, attempt } = setup();
    store.setLimits({ kind: "scope", id: "scope-1" }, { requestsPerDay: 1 });
    const first = await attempt();
    await first.settle({ usage: { inputTokens: 10, outputTokens: 5 } });
    const error = await attempt({ background: true }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelGatewayLimitError);
    expect((error as ModelGatewayLimitError).hardQuota).toBe(true);
    expect(clock.sleeps).toEqual([]);
    expect(store.events).toContainEqual({ type: "quota_hard" });
  });

  it("is cancellable while waiting through the run signal", async () => {
    const { store, attempt } = setup();
    store.setLimits({ kind: "scope", id: "scope-1" }, { requestsPerSecond: 1 });
    await (await attempt()).settle({ usage: { inputTokens: 1, outputTokens: 1 } });
    const controller = new AbortController();
    controller.abort(new Error("run stopped"));
    await expect(attempt({ signal: controller.signal })).rejects.toThrow("run stopped");
  });

  it("holds local concurrency at one and frees it on settle or lease expiry", async () => {
    const { clock, attempt } = setup();
    const first = await attempt({ localServer: true });
    // Second attempt waits for the slot; settling the first frees it, but
    // the fake clock only advances on sleep, so release via lease expiry:
    clock.nowMs += 11 * 60_000;
    const second = await attempt({ localServer: true });
    expect(second.reservationId).not.toBeNull();
    await second.settle({ usage: { inputTokens: 1, outputTokens: 1 } });
    const third = await attempt({ localServer: true });
    expect(third.reservationId).not.toBeNull();
    await first.release();
  });

  it("releases only before sending; a settled attempt cannot be released", async () => {
    const { store, attempt } = setup();
    store.setLimits({ kind: "scope", id: "scope-1" }, { requestsPerMinute: 1 });
    const cancelled = await attempt();
    await cancelled.release();
    expect(store.entries[0]?.status).toBe("released");
    // The freed capacity admits the next attempt immediately.
    const sent = await attempt();
    await sent.settle({ usage: { inputTokens: 10, outputTokens: 5 } });
    await sent.release();
    expect(store.entries[1]?.status).toBe("committed");
  });

  it("counts a 429 as a request with no tokens and records the cooldown", async () => {
    const { store, attempt } = setup();
    store.setLimits({ kind: "scope", id: "scope-1" }, { requestsPerMinute: 10 });
    const handle = await attempt();
    const headers = parseModelRateLimitHeaders(
      {
        "retry-after": "20",
        "x-ratelimit-limit-requests": "10",
        "x-ratelimit-remaining-requests": "0",
      },
      { provider: "openai", now: T0 },
    );
    await handle.settle({
      usage: { inputTokens: 0, outputTokens: 0 },
      classification: classifyModelProviderFailure({
        provider: "openai",
        status: 429,
        code: "rate_limit_exceeded",
        retryAfterMs: headers.retryAfterMs,
      }),
      headers,
    });
    expect(store.entries[0]).toMatchObject({
      status: "committed",
      requestCount: 1,
      actualInputTokens: 0,
      actualOutputTokens: 0,
    });
    expect(store.credentials.get("cred-1")?.healthStatus).toBe("cooldown");
    expect(store.observations).toHaveLength(1);
    // The next attempt waits out the 20s cooldown inside the interactive bound.
    const next = await attempt();
    expect(next.waitedMs).toBeGreaterThanOrEqual(20_000);
  });

  it("regularizes unreported usage with the prudent estimate after sending", async () => {
    const { store, attempt } = setup();
    const handle = await attempt();
    await handle.settle({
      usage: { inputTokens: null, outputTokens: null },
      observedOutputTokens: 12,
      classification: classifyModelProviderFailure({ networkError: true }),
    });
    expect(store.entries[0]).toMatchObject({
      actualInputTokens: 100,
      actualOutputTokens: 12,
    });
    expect(store.credentials.get("cred-1")?.healthStatus).toBe("degraded");
  });

  it("marks auth failures invalid without echoing provider prose", async () => {
    const { store, attempt } = setup();
    const handle = await attempt();
    await handle.settle({
      usage: { inputTokens: 0, outputTokens: 0 },
      classification: classifyModelProviderFailure({ status: 401, code: "invalid_api_key" }),
    });
    expect(store.credentials.get("cred-1")).toMatchObject({
      healthStatus: "invalid",
      lastErrorCode: "auth",
    });
  });

  it("prunes reservations past the retention window only", async () => {
    const { store, attempt } = setup();
    const old = await attempt();
    await old.settle({ usage: { inputTokens: 1, outputTokens: 1 } });
    const result = await store.prune({ now: new Date(T0 + 36 * 86_400_000) });
    expect(result.reservations).toBe(1);
    const kept = await store.prune({ now: new Date(T0 + 30 * 86_400_000) });
    expect(kept.reservations).toBe(0);
  });
});

describe("model gateway explicit pools", () => {
  function poolSetup() {
    const base = setup();
    base.store.scopes.set("scope-2", { resetTimeZone: "UTC", kind: "account" });
    for (const credential of base.store.credentials.values()) credential.poolKey = "pool-1";
    base.store.addCredential("cred-3", "scope-2", { poolKey: "pool-1" });
    const candidates = (exclude = new Set<string>()) =>
      base.service.poolCandidates({
        userId: "user-1",
        spaceId: "space-1",
        poolKey: "pool-1",
        provider: "openai",
        modelId: "model-a",
        excludeCredentialIds: exclude,
      });
    return { ...base, candidates };
  }

  it("orders pool keys by priority then utilization and excludes invalid keys", async () => {
    const { store, attempt, candidates } = poolSetup();
    store.credentials.get("cred-1")!.priority = 5;
    store.credentials.get("cred-3")!.priority = 5;
    store.setLimits({ kind: "scope", id: "scope-1" }, { requestsPerMinute: 10 });
    await (await attempt()).settle({ usage: { inputTokens: 1, outputTokens: 1 } });
    const selection = await candidates();
    // cred-3 shares the priority but its scope is unused; cred-2 is lower.
    expect(selection.ordered.map((entry) => entry.credentialId)).toEqual([
      "cred-3",
      "cred-1",
      "cred-2",
    ]);
    store.credentials.get("cred-3")!.healthStatus = "invalid";
    const after = await candidates();
    expect(after.ordered.map((entry) => entry.credentialId)).toEqual(["cred-1", "cred-2"]);
    expect(after.excluded).toContainEqual({
      credentialId: "cred-3",
      reason: "invalid",
      retryAt: null,
    });
  });

  it("a saturated shared scope blocks its keys; a distinct scope still reserves", async () => {
    const { store, attempt, candidates } = poolSetup();
    store.setLimits({ kind: "scope", id: "scope-1" }, { requestsPerMinute: 1 });
    await (await attempt()).settle({ usage: { inputTokens: 1, outputTokens: 1 } });
    // Same scope, other key: no new capacity, answered at once.
    await expect(attempt({ credentialId: "cred-2", wait: "none" })).rejects.toBeInstanceOf(
      ModelGatewayLimitError,
    );
    // Distinct scope: real capacity.
    const distinct = await attempt({ credentialId: "cred-3", wait: "none" });
    expect(distinct.reservationId).not.toBeNull();
    await distinct.settle({ usage: { inputTokens: 1, outputTokens: 1 } });
    expect((await candidates()).ordered.length).toBeGreaterThan(0);
  });

  it("refuses invalid and hard-quota keys cleanly until reset", async () => {
    const { store, attempt } = poolSetup();
    const handle = await attempt();
    await handle.settle({
      usage: { inputTokens: 0, outputTokens: 0 },
      classification: classifyModelProviderFailure({ status: 401 }),
    });
    const error = await attempt({ wait: "none" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelConnectionUnavailableError);
    expect((error as Error).message).toContain("Test or replace the key");
    // The member replaces the key: health reset returns it to service.
    const credential = store.credentials.get("cred-1")!;
    credential.healthStatus = "unknown";
    credential.lastErrorCode = null;
    const again = await attempt({ wait: "none" });
    expect(again.reservationId).not.toBeNull();
    await again.settle({
      usage: { inputTokens: 0, outputTokens: 0 },
      classification: classifyModelProviderFailure({ status: 402 }),
    });
    expect(credential.healthStatus).toBe("cooldown");
    await expect(attempt({ wait: "none" })).rejects.toBeInstanceOf(ModelConnectionUnavailableError);
    expect(store.events.map((event) => event.type)).toContain("quota_hard");
  });

  it("cools a rate-limited scope down for its siblings, with bounded backoff", async () => {
    const { store, attempt, candidates } = poolSetup();
    const handle = await attempt();
    await handle.settle({
      usage: { inputTokens: 0, outputTokens: 0 },
      classification: classifyModelProviderFailure({ status: 429 }),
    });
    // No Retry-After: exponential backoff base, jitter pinned to zero.
    expect(store.credentials.get("cred-1")?.cooldownUntil?.getTime()).toBe(T0 + 10_000);
    const selection = await candidates();
    expect(selection.ordered.map((entry) => entry.credentialId)).toEqual(["cred-3"]);
    expect(
      Object.fromEntries(selection.excluded.map((entry) => [entry.credentialId, entry.reason])),
    ).toEqual({ "cred-1": "cooldown", "cred-2": "scope_cooldown" });
    expect(store.events.map((event) => event.type)).toContain("cooldown");
  });

  it("re-enters after cooldown through one claimed half-open probe", async () => {
    const { store, clock, service, attempt, candidates } = poolSetup();
    const credential = store.credentials.get("cred-1")!;
    credential.healthStatus = "cooldown";
    credential.cooldownUntil = new Date(T0 - 1_000);
    credential.priority = 99;
    const selection = await candidates();
    // Behind healthy keys despite the priority: progressive re-entry.
    expect(selection.ordered.at(-1)).toMatchObject({ credentialId: "cred-1", halfOpen: true });
    const claim = await service.claimPoolProbe({
      userId: "user-1",
      spaceId: "space-1",
      credentialId: "cred-1",
    });
    expect(claim).not.toBeNull();
    // A second selector cannot claim the same probe, and selection hides it.
    expect(
      await service.claimPoolProbe({
        userId: "user-1",
        spaceId: "space-1",
        credentialId: "cred-1",
      }),
    ).toBeNull();
    expect((await candidates()).ordered.map((entry) => entry.credentialId)).not.toContain("cred-1");
    const probe = await attempt({
      wait: "none",
      probeClaimed: true,
      previousHealth: "cooldown",
    });
    await probe.settle({ usage: { inputTokens: 1, outputTokens: 1 } });
    expect(credential.healthStatus).toBe("healthy");
    expect(credential.cooldownUntil).toBeNull();
    expect(store.events.map((event) => event.type)).toContain("recovery");
    expect(clock.sleeps).toEqual([]);
  });

  it("records pool events without secrets", async () => {
    const { store, service } = poolSetup();
    await service.recordEvent({
      userId: "user-1",
      spaceId: "space-1",
      type: "failover",
      credentialId: "cred-3",
      scopeId: "scope-2",
      detail: { provider: "openai", modelId: "model-a", poolKey: "pool-1", reason: "key_rejected" },
    });
    expect(store.events).toEqual([
      {
        type: "failover",
        detail: {
          provider: "openai",
          modelId: "model-a",
          poolKey: "pool-1",
          reason: "key_rejected",
        },
      },
    ]);
  });
});
