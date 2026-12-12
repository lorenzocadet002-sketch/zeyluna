import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import {
  aggregateModelGovernanceUsage,
  getModelGovernance,
  modelCredentialGovernanceDto,
  modelLimitRuleDto,
  removeModelLimitScope,
  resetModelCredentialHealth,
  setModelLimit,
  storedModelLimits,
  updateModelCredentialGovernance,
} from "./model-governance.js";

const credentialRow = {
  id: "credential-1",
  provider: "openai",
  enabled: true,
  priority: 0,
  poolKey: null,
  limitScopeId: "scope-1",
  healthStatus: "unknown",
  cooldownUntil: null,
  quotaResetAt: null,
  lastUsedAt: null,
  lastSuccessAt: null,
  lastErrorCode: null,
  lastErrorAt: null,
};

const limitRow = {
  id: "limit-1",
  scopeId: "scope-1",
  credentialId: null,
  modelId: null,
  requestsPerSecond: null,
  requestsPerMinute: 60,
  requestsPerDay: null,
  requestsPerMonth: null,
  inputTokensPerMinute: null,
  outputTokensPerMinute: null,
  totalTokensPerMinute: null,
  tokensPerDay: null,
  maxConcurrency: null,
  source: "user",
  observedAt: null,
  provenanceNote: null,
};

describe("model governance DTOs", () => {
  it("never carries a secret, and only shows a sanitized error code", () => {
    const dto = modelCredentialGovernanceDto({
      ...credentialRow,
      healthStatus: "degraded",
      lastErrorCode: "rate_limit_exceeded",
      lastErrorAt: new Date("2027-01-30T00:00:00.000Z"),
    });
    expect(dto).toEqual({
      credentialId: "credential-1",
      provider: "openai",
      enabled: true,
      priority: 0,
      poolKey: null,
      limitScopeId: "scope-1",
      healthStatus: "degraded",
      cooldownUntil: null,
      quotaResetAt: null,
      lastUsedAt: null,
      lastSuccessAt: null,
      lastErrorCode: "rate_limit_exceeded",
      lastErrorAt: "2027-01-30T00:00:00.000Z",
    });
    expect(Object.keys(dto)).not.toContain("secretId");
    // A stored value that is not a machine token is hidden, not echoed.
    expect(
      modelCredentialGovernanceDto({ ...credentialRow, lastErrorCode: "Bearer <redacted>" })
        .lastErrorCode,
    ).toBeNull();
    // An unknown stored health reads as unknown, never as healthy.
    expect(
      modelCredentialGovernanceDto({ ...credentialRow, healthStatus: "fine" }).healthStatus,
    ).toBe("unknown");
  });

  it("keeps every limit dimension explicit, null when not governed", () => {
    expect(modelLimitRuleDto(limitRow).limits).toEqual({
      requestsPerSecond: null,
      requestsPerMinute: 60,
      requestsPerDay: null,
      requestsPerMonth: null,
      inputTokensPerMinute: null,
      outputTokensPerMinute: null,
      totalTokensPerMinute: null,
      tokensPerDay: null,
      maxConcurrency: null,
    });
    expect(storedModelLimits({ maxConcurrency: 1 })).toEqual({
      requestsPerSecond: null,
      requestsPerMinute: null,
      requestsPerDay: null,
      requestsPerMonth: null,
      inputTokensPerMinute: null,
      outputTokensPerMinute: null,
      totalTokensPerMinute: null,
      tokensPerDay: null,
      maxConcurrency: 1,
    });
  });
});

describe("updateModelCredentialGovernance", () => {
  function fakePrisma(overrides: Record<string, unknown> = {}) {
    return {
      userModelCredential: {
        findFirst: vi.fn().mockResolvedValue(credentialRow),
        findMany: vi.fn().mockResolvedValue([]),
        update: vi.fn().mockImplementation(async ({ data }) => ({ ...credentialRow, ...data })),
      },
      modelLimitScope: {
        findFirst: vi.fn().mockResolvedValue({ provider: "openai" }),
      },
      modelLimit: {},
      ...overrides,
    } as unknown as PrismaClient;
  }

  it("refuses a pool whose members span providers", async () => {
    const prisma = fakePrisma({
      userModelCredential: {
        findFirst: vi.fn().mockResolvedValue(credentialRow),
        findMany: vi.fn().mockResolvedValue([{ provider: "anthropic" }]),
        update: vi.fn(),
      },
    });
    await expect(
      updateModelCredentialGovernance(prisma, "user-1", {
        credentialId: "credential-1",
        poolKey: "main",
      }),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
    expect(prisma.userModelCredential.update).not.toHaveBeenCalled();
  });

  it("refuses a scope of another provider, and a scope the member does not own", async () => {
    const otherProvider = fakePrisma({
      modelLimitScope: { findFirst: vi.fn().mockResolvedValue({ provider: "anthropic" }) },
    });
    await expect(
      updateModelCredentialGovernance(otherProvider, "user-1", {
        credentialId: "credential-1",
        limitScopeId: "scope-2",
      }),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });

    const missing = fakePrisma({
      modelLimitScope: { findFirst: vi.fn().mockResolvedValue(null) },
    });
    await expect(
      updateModelCredentialGovernance(missing, "user-1", {
        credentialId: "credential-1",
        limitScopeId: "scope-2",
      }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });

  it("refuses a pool whose scopes declare different regions", async () => {
    const prisma = fakePrisma({
      userModelCredential: {
        findFirst: vi.fn().mockResolvedValue(credentialRow),
        findMany: vi.fn().mockResolvedValue([{ provider: "openai", limitScopeId: "scope-2" }]),
        update: vi.fn(),
      },
      modelLimitScope: {
        findFirst: vi.fn().mockResolvedValue({ provider: "openai" }),
        findMany: vi.fn().mockResolvedValue([
          { region: "eu", endpoint: null },
          { region: "us", endpoint: null },
        ]),
      },
    });
    await expect(
      updateModelCredentialGovernance(prisma, "user-1", {
        credentialId: "credential-1",
        poolKey: "main",
      }),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
    expect(prisma.userModelCredential.update).not.toHaveBeenCalled();
  });

  it("writes only the fields the member sent, scoped to the owner", async () => {
    const prisma = fakePrisma();
    const updated = await updateModelCredentialGovernance(prisma, "user-1", {
      credentialId: "credential-1",
      enabled: false,
      poolKey: null,
    });
    expect(prisma.userModelCredential.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "credential-1", userId: "user-1" } }),
    );
    expect(prisma.userModelCredential.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "credential-1" },
        data: { enabled: false, poolKey: null },
      }),
    );
    expect(updated.enabled).toBe(false);
    expect(updated.priority).toBe(0);
  });
});

describe("setModelLimit", () => {
  it("creates one row per target and model, then updates it in place", async () => {
    const create = vi.fn().mockResolvedValue(limitRow);
    const update = vi.fn().mockResolvedValue({ ...limitRow, requestsPerMinute: 30 });
    const prisma = {
      userModelCredential: { findFirst: vi.fn() },
      modelLimitScope: { findFirst: vi.fn().mockResolvedValue({ id: "scope-1" }) },
      modelLimit: {
        findFirst: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "limit-1" }),
        create,
        update,
      },
    } as unknown as PrismaClient;

    const created = await setModelLimit(prisma, "user-1", {
      scopeId: "scope-1",
      modelId: null,
      limits: { requestsPerMinute: 60 },
    });
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: "user-1",
        scopeId: "scope-1",
        credentialId: null,
        modelId: null,
        requestsPerMinute: 60,
        requestsPerDay: null,
        maxConcurrency: null,
        source: "user",
      }),
    });
    expect(created.limits.requestsPerMinute).toBe(60);

    const replaced = await setModelLimit(prisma, "user-1", {
      scopeId: "scope-1",
      modelId: null,
      limits: { requestsPerMinute: 30 },
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: "limit-1" },
      data: expect.objectContaining({ requestsPerMinute: 30, source: "user" }),
    });
    expect(replaced.id).toBe("limit-1");
  });

  it("refuses a target the member does not own", async () => {
    const prisma = {
      userModelCredential: { findFirst: vi.fn().mockResolvedValue(null) },
      modelLimitScope: { findFirst: vi.fn() },
      modelLimit: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    } as unknown as PrismaClient;
    await expect(
      setModelLimit(prisma, "user-1", { credentialId: "other", limits: {} }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
    expect(prisma.modelLimit.create).not.toHaveBeenCalled();
  });
});

describe("getModelGovernance and removeModelLimitScope", () => {
  it("reads only the member's rows and maps them to DTOs", async () => {
    const prisma = {
      userModelCredential: { findMany: vi.fn().mockResolvedValue([credentialRow]) },
      modelLimitScope: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "scope-1",
            provider: "openai",
            label: "Main account",
            kind: "account",
            region: null,
            endpoint: null,
            resetTimeZone: null,
          },
        ]),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      modelLimit: { findMany: vi.fn().mockResolvedValue([limitRow]) },
      modelGatewayReservation: { groupBy: vi.fn().mockResolvedValue([]) },
      modelQuotaObservation: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient;

    const view = await getModelGovernance(prisma, "user-1");
    expect(prisma.userModelCredential.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "user-1" } }),
    );
    expect(view.connections).toHaveLength(1);
    expect(view.scopes[0]?.label).toBe("Main account");
    expect(view.limits[0]?.limits.requestsPerMinute).toBe(60);
    expect(view.usage).toEqual([]);

    await removeModelLimitScope(prisma, "user-1", "scope-1");
    expect(prisma.modelLimitScope.deleteMany).toHaveBeenCalledWith({
      where: { id: "scope-1", userId: "user-1" },
    });
  });
});

describe("resetModelCredentialHealth", () => {
  it("returns an invalid connection to service and records recovery", async () => {
    const invalid = { ...credentialRow, healthStatus: "invalid", lastErrorCode: "auth" };
    const create = vi.fn().mockResolvedValue({});
    const prisma = {
      userModelCredential: {
        findFirst: vi.fn().mockResolvedValue(invalid),
        update: vi.fn().mockImplementation(async ({ data }) => ({ ...invalid, ...data })),
      },
      modelGatewayEvent: { create },
    } as unknown as PrismaClient;
    const reset = await resetModelCredentialHealth(prisma, "user-1", {
      credentialId: "credential-1",
      reason: "replaced",
    });
    expect(reset.healthStatus).toBe("unknown");
    expect(reset.lastErrorCode).toBeNull();
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: "recovery", credentialId: "credential-1" }),
    });
  });
});

describe("aggregateModelGovernanceUsage", () => {
  it("merges reservation estimates with the latest provider observation, without secrets", () => {
    const now = new Date("2026-12-12T10:00:00.000Z");
    const sums = {
      credentialId: "credential-1",
      scopeId: null,
      requests: 12,
      inputTokens: 300,
      outputTokens: 100,
    };
    const usage = aggregateModelGovernanceUsage({
      now,
      windows: {
        second: [],
        minute: [sums],
        day: [sums],
        month: [],
        concurrency: [{ credentialId: "credential-1", scopeId: null, count: 2 }],
      },
      observations: [
        {
          credentialId: "credential-1",
          scopeId: null,
          modelId: null,
          dimension: "requests_per_minute",
          limitValue: 60,
          remaining: 48,
          resetAt: new Date("2026-12-12T10:01:00.000Z"),
          source: "provider",
          observedAt: now,
        },
        {
          credentialId: "credential-1",
          scopeId: null,
          modelId: null,
          dimension: "requests_per_minute",
          limitValue: 10,
          remaining: 0,
          resetAt: null,
          source: "provider",
          observedAt: new Date("2026-12-12T09:00:00.000Z"),
        },
        {
          credentialId: null,
          scopeId: "scope-1",
          modelId: "model-a",
          dimension: "tokens_per_day",
          limitValue: null,
          remaining: null,
          resetAt: null,
          source: "learned",
          observedAt: now,
        },
      ],
    });
    const rpm = usage.find((row) => row.dimension === "requests_per_minute");
    expect(rpm).toMatchObject({ used: 12, limit: 60, remaining: 48, source: "provider" });
    expect(usage.find((row) => row.dimension === "concurrency")?.used).toBe(2);
    expect(usage.find((row) => row.dimension === "total_tokens_per_minute")).toMatchObject({
      used: 400,
      source: "estimated",
      limit: null,
    });
    // An observation with no figures keeps used unknown instead of inventing zero.
    expect(usage.find((row) => row.modelId === "model-a")?.used).toBeNull();
    expect(JSON.stringify(usage)).not.toContain("secret");
  });
});
