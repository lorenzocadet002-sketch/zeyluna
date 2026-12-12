import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createModelGatewayReservationStore,
  resetModelCredentialHealth,
  setModelLimit,
} from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createModelGatewayService,
  ModelConnectionUnavailableError,
  ModelGatewayLimitError,
} from "./model-gateway-reservations.js";

/**
 * The shared counters against real PostgreSQL: advisory-lock serialization
 * across concurrent attempts, scope sharing, lease expiry, settlement,
 * cooldown, attribution and bounded pruning. Skipped unless VERIFY_DATABASE
 * and DATABASE_URL point at a test database, like every postgres suite.
 */
const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

describePostgres("model gateway reservations (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `gateway-user-${suffix}`;
  const organizationId = `gateway-organization-${suffix}`;
  const spaceId = `gateway-space-${suffix}`;
  const scopeId = `gateway-scope-${suffix}`;
  const first = `gateway-first-${suffix}`;
  const second = `gateway-second-${suffix}`;
  let prisma: PrismaClient;
  let close: () => Promise<void>;

  const connect = async (id: string) => {
    await prisma.secret.create({
      data: { id, userId, kind: "model", ciphertext: "fake-ciphertext" },
    });
    await prisma.userModelCredential.create({
      data: { id, userId, provider: "openai", label: id, secretId: id, limitScopeId: scopeId },
    });
  };

  beforeAll(async () => {
    const db = createDb(process.env.DATABASE_URL!);
    prisma = asSystem(db.prisma);
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    const createdAt = new Date();
    await prisma.user.create({
      data: { id: userId, name: "Gateway", email: `${userId}@rakazo.test`, emailVerified: false },
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "Gateway", slug: organizationId, createdAt },
    });
    await prisma.member.create({
      data: { id: `${userId}-member`, organizationId, userId, role: "owner", createdAt },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: spaceId, createdByUserId: userId },
    });
    await prisma.spaceMember.create({
      data: { id: `${spaceId}-member`, spaceId, organizationId, userId, createdAt },
    });
    await prisma.modelLimitScope.create({
      data: { id: scopeId, userId, provider: "openai", label: "Main account", kind: "account" },
    });
  });

  beforeEach(async () => {
    await prisma.modelGatewayEvent.deleteMany({ where: { userId } });
    await prisma.modelQuotaObservation.deleteMany({ where: { userId } });
    await prisma.modelGatewayReservation.deleteMany({ where: { userId } });
    await prisma.modelLimit.deleteMany({ where: { userId } });
    await prisma.userModelCredential.deleteMany({ where: { userId } });
    await prisma.secret.deleteMany({ where: { userId } });
    await connect(first);
    await connect(second);
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await close();
  });

  const service = () =>
    createModelGatewayService({
      store: createModelGatewayReservationStore(prisma),
      jitterMs: () => 0,
    });

  const attempt = (credentialId: string) =>
    service().reserve({
      userId,
      spaceId,
      credentialId,
      provider: "openai",
      modelId: "model-a",
      estimatedInputTokens: 100,
      reservedOutputTokens: 50,
    });

  it("serializes concurrent attempts on one scope without overshooting", async () => {
    await setModelLimit(prisma, userId, {
      scopeId,
      modelId: null,
      limits: { requestsPerMinute: 1 },
    });
    const results = await Promise.allSettled([attempt(first), attempt(second)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.status).toBe("rejected");
    if (rejected?.status === "rejected")
      expect(rejected.reason).toBeInstanceOf(ModelGatewayLimitError);
    const rows = await prisma.modelGatewayReservation.findMany({ where: { userId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.scopeId).toBe(scopeId);
  });

  it("settles actual usage, records health and frees concurrency", async () => {
    await setModelLimit(prisma, userId, {
      scopeId,
      modelId: null,
      limits: { maxConcurrency: 1, totalTokensPerMinute: 1_000 },
    });
    const handle = await attempt(first);
    await handle.settle({ usage: { inputTokens: 900, outputTokens: 200 } });
    const row = await prisma.modelGatewayReservation.findFirstOrThrow({ where: { userId } });
    expect(row).toMatchObject({
      status: "committed",
      actualInputTokens: 900,
      actualOutputTokens: 200,
      credentialId: first,
      scopeId,
    });
    const credential = await prisma.userModelCredential.findFirstOrThrow({
      where: { id: first },
    });
    expect(credential.healthStatus).toBe("healthy");
    expect(credential.lastUsedAt).not.toBeNull();
    // Overshoot (1,100 > 1,000) blocks the next attempt in this minute.
    await expect(attempt(second)).rejects.toBeInstanceOf(ModelGatewayLimitError);
  });

  it("expires a lapsed lease so a dead process cannot block forever", async () => {
    await setModelLimit(prisma, userId, {
      scopeId,
      modelId: null,
      limits: { maxConcurrency: 1 },
    });
    const store = createModelGatewayReservationStore(prisma);
    const past = new Date(Date.now() - 20 * 60_000);
    const reserved = await store.tryReserve({
      userId,
      spaceId,
      credentialId: first,
      provider: "openai",
      modelId: "model-a",
      estimatedInputTokens: 10,
      reservedOutputTokens: 10,
      leaseMs: 60_000,
      now: past,
    });
    expect(reserved.kind).toBe("reserved");
    const next = await attempt(second);
    expect(next.reservationId).not.toBeNull();
    const expired = await prisma.modelGatewayReservation.findFirst({
      where: { userId, credentialId: first },
    });
    expect(expired?.status).toBe("expired");
  });

  it("releases before sending and refuses a disabled connection", async () => {
    await setModelLimit(prisma, userId, {
      scopeId,
      modelId: null,
      limits: { requestsPerMinute: 1 },
    });
    const cancelled = await attempt(first);
    await cancelled.release();
    const sent = await attempt(second);
    expect(sent.reservationId).not.toBeNull();
    await prisma.userModelCredential.update({
      where: { id: first },
      data: { enabled: false },
    });
    await expect(attempt(first)).rejects.toThrow("disabled");
  });

  it("records a 429 cooldown and quota observations without secrets", async () => {
    const handle = await attempt(first);
    await handle.settle({
      usage: { inputTokens: 0, outputTokens: 0 },
      classification: {
        errorClass: "rate_limit_temporary",
        status: 429,
        providerCode: "rate_limit_exceeded",
        retryable: true,
        retryAfterMs: 20_000,
      },
      headers: {
        observations: [
          {
            dimension: "requests_per_minute",
            limit: 60,
            remaining: 0,
            resetAt: new Date(Date.now() + 20_000).toISOString(),
            resetAfterMs: 20_000,
          },
        ],
        retryAfterMs: 20_000,
        requestId: "req_123",
      },
    });
    const credential = await prisma.userModelCredential.findFirstOrThrow({
      where: { id: first },
    });
    expect(credential.healthStatus).toBe("cooldown");
    expect(credential.cooldownUntil).not.toBeNull();
    const observations = await prisma.modelQuotaObservation.findMany({ where: { userId } });
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      dimension: "requests_per_minute",
      remaining: 0,
      providerRequestId: "req_123",
      credentialId: first,
      scopeId,
    });
    const events = await prisma.modelGatewayEvent.findMany({ where: { userId } });
    expect(events.map((event: { type: string }) => event.type)).toContain("cooldown");
    expect(JSON.stringify(events)).not.toContain("Bearer");
  });

  it("prunes only rows past the retention window", async () => {
    const store = createModelGatewayReservationStore(prisma);
    const old = new Date(Date.now() - 40 * 86_400_000);
    await prisma.modelGatewayReservation.create({
      data: {
        userId,
        credentialId: first,
        scopeId,
        provider: "openai",
        modelId: "model-a",
        status: "committed",
        startedAt: old,
        finishedAt: old,
      },
    });
    const handle = await attempt(first);
    await handle.settle({ usage: { inputTokens: 1, outputTokens: 1 } });
    const pruned = await store.prune({ now: new Date() });
    expect(pruned.reservations).toBe(1);
    const remaining = await prisma.modelGatewayReservation.findMany({ where: { userId } });
    expect(remaining).toHaveLength(1);
  });

  it("lists explicit pool candidates with shared-scope cooldown and utilization", async () => {
    await prisma.userModelCredential.updateMany({
      where: { userId },
      data: { poolKey: "pool-1" },
    });
    await setModelLimit(prisma, userId, {
      scopeId,
      modelId: null,
      limits: { requestsPerMinute: 10 },
    });
    const handle = await attempt(first);
    await handle.settle({
      usage: { inputTokens: 0, outputTokens: 0 },
      classification: {
        errorClass: "rate_limit_temporary",
        status: 429,
        providerCode: "rate_limit_exceeded",
        retryable: true,
        retryAfterMs: 20_000,
      },
    });
    const selection = await service().poolCandidates({
      userId,
      spaceId,
      poolKey: "pool-1",
      provider: "openai",
      modelId: "model-a",
    });
    // Both keys share the cooled-down scope: neither may serve.
    expect(selection.ordered).toHaveLength(0);
    expect(
      Object.fromEntries(selection.excluded.map((entry) => [entry.credentialId, entry.reason])),
    ).toEqual({ [first]: "cooldown", [second]: "scope_cooldown" });
    const credential = await prisma.userModelCredential.findFirstOrThrow({ where: { id: first } });
    expect(credential.lastErrorCode).toBe("rate_limit_temporary");
  });

  it("claims a half-open probe once and recovers on success", async () => {
    await prisma.userModelCredential.update({
      where: { id: first },
      data: {
        poolKey: "pool-1",
        healthStatus: "cooldown",
        cooldownUntil: new Date(Date.now() - 1_000),
        lastErrorCode: "rate_limit_temporary",
      },
    });
    const gateway = service();
    const claims = await Promise.all([
      gateway.claimPoolProbe({ userId, spaceId, credentialId: first }),
      gateway.claimPoolProbe({ userId, spaceId, credentialId: first }),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const handle = await gateway.reserve({
      userId,
      spaceId,
      credentialId: first,
      provider: "openai",
      modelId: "model-a",
      estimatedInputTokens: 10,
      reservedOutputTokens: 5,
      wait: "none",
      probeClaimed: true,
      previousHealth: "cooldown",
    });
    await handle.settle({ usage: { inputTokens: 5, outputTokens: 2 } });
    const credential = await prisma.userModelCredential.findFirstOrThrow({ where: { id: first } });
    expect(credential.healthStatus).toBe("healthy");
    expect(credential.cooldownUntil).toBeNull();
    const events = await prisma.modelGatewayEvent.findMany({ where: { userId } });
    expect(events.map((event: { type: string }) => event.type)).toContain("recovery");
  });

  it("refuses an invalid key until the member resets its health", async () => {
    await prisma.userModelCredential.update({
      where: { id: first },
      data: { healthStatus: "invalid", lastErrorCode: "auth" },
    });
    await expect(attempt(first)).rejects.toBeInstanceOf(ModelConnectionUnavailableError);
    const reset = await resetModelCredentialHealth(prisma, userId, {
      credentialId: first,
      reason: "replaced",
    });
    expect(reset.healthStatus).toBe("unknown");
    const handle = await attempt(first);
    expect(handle.reservationId).not.toBeNull();
    await handle.settle({ usage: { inputTokens: 1, outputTokens: 1 } });
  });

  it("does not govern an unknown credential", async () => {
    const handle = await attempt("credits:offering");
    expect(handle.reservationId).toBeNull();
  });
});
