import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem } from "../database/row-security.js";
import { getModelGovernance, setModelLimit } from "./model-governance.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

const migration = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    "../../prisma/migrations/20270130000000_model_governance/migration.sql",
  ),
  "utf8",
);
/** The migration's backfill of one scope per existing connection, without the DDL before it. */
const backfill = migration
  .slice(migration.indexOf('INSERT INTO "model_limit_scopes"'), migration.indexOf("DO $$"))
  .trim();

class Rollback extends Error {
  constructor(readonly rows: unknown) {
    super("rollback");
  }
}

describePostgres("model governance (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `model-governance-user-${suffix}`;
  const organizationId = `model-governance-organization-${suffix}`;
  const spaceId = `model-governance-space-${suffix}`;
  const first = `model-governance-first-${suffix}`;
  const second = `model-governance-second-${suffix}`;
  let prisma: PrismaClient;
  let close: () => Promise<void>;

  const connect = async (id: string, provider: string, label: string) => {
    await prisma.secret.create({
      data: { id, userId, kind: "model", ciphertext: "fake-ciphertext" },
    });
    await prisma.userModelCredential.create({
      data: { id, userId, provider, label, secretId: id },
    });
  };

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = asSystem(db.prisma);
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    const createdAt = new Date();
    await prisma.user.create({
      data: {
        id: userId,
        name: "Governance",
        email: `${userId}@rakazo.test`,
        emailVerified: false,
      },
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "Governance", slug: organizationId, createdAt },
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
  });

  beforeEach(async () => {
    await prisma.modelGatewayEvent.deleteMany({ where: { userId } });
    await prisma.modelQuotaObservation.deleteMany({ where: { userId } });
    await prisma.modelGatewayReservation.deleteMany({ where: { userId } });
    await prisma.modelLimit.deleteMany({ where: { userId } });
    await prisma.usageRecord.deleteMany({ where: { userId } });
    await prisma.userModelCredential.deleteMany({ where: { userId } });
    await prisma.modelLimitScope.deleteMany({ where: { userId } });
    await prisma.secret.deleteMany({ where: { userId } });
    await connect(first, "openai", "Main account");
    await connect(second, "openai", "Second account");
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await close();
  });

  it("defaults a new connection to enabled, neutral, pool-less and unknown health", async () => {
    const credential = await prisma.userModelCredential.findUniqueOrThrow({
      where: { id: first },
    });
    expect(credential).toMatchObject({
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
    });
  });

  it("backfills one scope per existing connection and merges nothing", async () => {
    const rows = await prisma
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe(backfill);
        throw new Rollback(
          await tx.userModelCredential.findMany({
            where: { userId },
            orderBy: { id: "asc" },
            select: {
              id: true,
              label: true,
              poolKey: true,
              limitScope: { select: { provider: true, label: true, kind: true } },
            },
          }),
        );
      })
      .catch((error: unknown) => {
        if (error instanceof Rollback) return error.rows;
        throw error;
      });
    // Two connections of one provider keep two scopes: accounts are never
    // merged automatically, and no pool or limit appears.
    expect(rows).toEqual([
      {
        id: first,
        label: "Main account",
        poolKey: null,
        limitScope: { provider: "openai", label: "Main account", kind: "account" },
      },
      {
        id: second,
        label: "Second account",
        poolKey: null,
        limitScope: { provider: "openai", label: "Second account", kind: "account" },
      },
    ]);
    expect(await prisma.modelLimit.count({ where: { userId } })).toBe(0);
  });

  it("keeps one limit set per target and model, the model-less default included", async () => {
    const scope = await prisma.modelLimitScope.create({
      data: { userId, provider: "openai", label: "Main account" },
    });
    await setModelLimit(prisma, userId, {
      scopeId: scope.id,
      modelId: null,
      limits: { requestsPerMinute: 60 },
    });
    await expect(
      prisma.modelLimit.create({
        data: { userId, scopeId: scope.id, modelId: null, requestsPerMinute: 30 },
      }),
    ).rejects.toThrow();
    // A per-model set and a connection set are different rows.
    await setModelLimit(prisma, userId, {
      scopeId: scope.id,
      modelId: "gpt-5",
      limits: { requestsPerMinute: 10 },
    });
    await setModelLimit(prisma, userId, {
      credentialId: first,
      modelId: null,
      limits: { maxConcurrency: 2 },
    });
    const view = await getModelGovernance(prisma, userId);
    expect(view.limits).toHaveLength(3);
    expect(view.limits.every((limit) => limit.source === "user")).toBe(true);
  });

  it("refuses a limit on both targets or neither, and non-positive values", async () => {
    const scope = await prisma.modelLimitScope.create({
      data: { userId, provider: "openai", label: "Main account" },
    });
    await expect(
      prisma.modelLimit.create({
        data: { userId, scopeId: scope.id, credentialId: first, requestsPerMinute: 60 },
      }),
    ).rejects.toThrow();
    await expect(
      prisma.modelLimit.create({ data: { userId, requestsPerMinute: 60 } }),
    ).rejects.toThrow();
    await expect(
      prisma.modelLimit.create({
        data: { userId, scopeId: scope.id, maxConcurrency: 0 },
      }),
    ).rejects.toThrow();
  });

  it("deleting a connection cleans its governance and keeps usage history", async () => {
    const scope = await prisma.modelLimitScope.create({
      data: { userId, provider: "openai", label: "Main account" },
    });
    await prisma.userModelCredential.update({
      where: { id: first },
      data: { limitScopeId: scope.id },
    });
    await prisma.modelLimit.create({
      data: { userId, credentialId: first, requestsPerMinute: 60 },
    });
    await prisma.modelGatewayReservation.create({
      data: {
        userId,
        credentialId: first,
        scopeId: scope.id,
        provider: "openai",
        modelId: "gpt-5",
        status: "committed",
      },
    });
    await prisma.modelQuotaObservation.create({
      data: { userId, credentialId: first, dimension: "requests_per_minute", remaining: 59 },
    });
    await prisma.modelGatewayEvent.create({
      data: { userId, credentialId: first, type: "cooldown", detail: { reason: "rate_limit" } },
    });
    const usage = await prisma.usageRecord.create({
      data: {
        spaceId,
        userId,
        provider: "openai",
        model: "gpt-5",
        credentialId: first,
        limitScopeId: scope.id,
      },
    });

    await prisma.userModelCredential.delete({ where: { id: first } });

    expect(await prisma.modelLimit.count({ where: { userId } })).toBe(0);
    expect(await prisma.modelGatewayReservation.count({ where: { userId } })).toBe(0);
    expect(await prisma.modelQuotaObservation.count({ where: { userId } })).toBe(0);
    expect(await prisma.modelGatewayEvent.count({ where: { userId } })).toBe(0);
    // The scope and the spend that really happened survive, attribution intact.
    expect(await prisma.modelLimitScope.count({ where: { userId } })).toBe(1);
    const kept = await prisma.usageRecord.findUniqueOrThrow({ where: { id: usage.id } });
    expect(kept.credentialId).toBe(first);
    expect(kept.limitScopeId).toBe(scope.id);
  });

  it("deleting a scope unlinks connections and reservations instead of deleting them", async () => {
    const scope = await prisma.modelLimitScope.create({
      data: { userId, provider: "openai", label: "Main account" },
    });
    await prisma.userModelCredential.update({
      where: { id: first },
      data: { limitScopeId: scope.id },
    });
    await prisma.modelLimit.create({
      data: { userId, scopeId: scope.id, requestsPerMinute: 60 },
    });
    const reservation = await prisma.modelGatewayReservation.create({
      data: {
        userId,
        credentialId: first,
        scopeId: scope.id,
        provider: "openai",
        modelId: "gpt-5",
        status: "committed",
      },
    });

    await prisma.modelLimitScope.delete({ where: { id: scope.id } });

    const credential = await prisma.userModelCredential.findUniqueOrThrow({
      where: { id: first },
    });
    expect(credential.limitScopeId).toBeNull();
    expect(await prisma.modelLimit.count({ where: { userId } })).toBe(0);
    const kept = await prisma.modelGatewayReservation.findUniqueOrThrow({
      where: { id: reservation.id },
    });
    expect(kept.scopeId).toBeNull();
  });
});
