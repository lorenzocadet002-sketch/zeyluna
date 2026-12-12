import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { createModelGovernanceService } from "./model-governance-service.js";

function fakePrisma() {
  return {
    userModelCredential: {
      findFirst: vi.fn().mockResolvedValue({
        id: "credential-1",
        provider: "openai",
        enabled: true,
        priority: 0,
        poolKey: null,
        limitScopeId: null,
        healthStatus: "unknown",
        cooldownUntil: null,
        quotaResetAt: null,
        lastUsedAt: null,
        lastSuccessAt: null,
        lastErrorCode: null,
        lastErrorAt: null,
      }),
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn().mockImplementation(async ({ data }) => ({
        id: "credential-1",
        provider: "openai",
        enabled: true,
        priority: 0,
        poolKey: null,
        limitScopeId: null,
        healthStatus: "unknown",
        cooldownUntil: null,
        quotaResetAt: null,
        lastUsedAt: null,
        lastSuccessAt: null,
        lastErrorCode: null,
        lastErrorAt: null,
        ...data,
      })),
    },
    modelLimitScope: {
      findFirst: vi.fn().mockResolvedValue({ id: "scope-1", provider: "openai" }),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockImplementation(async ({ data }) => ({ id: "scope-1", ...data })),
      update: vi.fn(),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    modelLimit: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockImplementation(async ({ data }) => ({ id: "limit-1", ...data })),
      update: vi.fn(),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
}

describe("model governance service", () => {
  it("validates inputs against the contracts before touching storage", async () => {
    const prisma = fakePrisma();
    const service = createModelGovernanceService({
      prisma: prisma as unknown as PrismaClient,
    });

    await expect(
      service.setLimit("user-1", { scopeId: "scope-1", limits: { maxConcurrency: 0 } }),
    ).rejects.toThrow();
    await expect(
      service.setLimit("user-1", { scopeId: "scope-1", limits: { requestsPerMinute: -1 } }),
    ).rejects.toThrow();
    await expect(
      service.setLimit("user-1", { scopeId: "scope-1", credentialId: "c1", limits: {} }),
    ).rejects.toThrow();
    await expect(
      service.updateConnection("user-1", { credentialId: "credential-1" }),
    ).rejects.toThrow();
    expect(prisma.modelLimit.create).not.toHaveBeenCalled();
    expect(prisma.userModelCredential.update).not.toHaveBeenCalled();
  });

  it("stores a declared limit with every other dimension not governed", async () => {
    const prisma = fakePrisma();
    const service = createModelGovernanceService({
      prisma: prisma as unknown as PrismaClient,
    });

    const limit = await service.setLimit("user-1", {
      scopeId: "scope-1",
      modelId: null,
      limits: { requestsPerMinute: 60, maxConcurrency: 2 },
    });
    expect(limit.limits).toEqual({
      requestsPerSecond: null,
      requestsPerMinute: 60,
      requestsPerDay: null,
      requestsPerMonth: null,
      inputTokensPerMinute: null,
      outputTokensPerMinute: null,
      totalTokensPerMinute: null,
      tokensPerDay: null,
      maxConcurrency: 2,
    });
    expect(limit.source).toBe("user");
  });

  it("creates a scope with the account kind by default and joins a pool explicitly", async () => {
    const prisma = fakePrisma();
    const service = createModelGovernanceService({
      prisma: prisma as unknown as PrismaClient,
    });

    const scope = await service.createScope("user-1", {
      provider: "openai",
      label: "Main account",
      kind: "account",
    });
    expect(scope).toMatchObject({ id: "scope-1", kind: "account", region: null });

    const connection = await service.updateConnection("user-1", {
      credentialId: "credential-1",
      poolKey: "main",
      priority: 10,
    });
    expect(connection.poolKey).toBe("main");
    expect(connection.priority).toBe(10);
    expect(Object.keys(connection)).not.toContain("secretId");
  });
});
