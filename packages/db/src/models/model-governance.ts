import type {
  ModelCredentialGovernance,
  ModelCredentialGovernanceUpdate,
  ModelCredentialHealthStatus,
  ModelGovernanceUsage,
  ModelGovernanceView,
  ModelLimitDimension,
  ModelLimitRemove,
  ModelLimitRule,
  ModelLimitScope,
  ModelLimitScopeCreate,
  ModelLimitScopeKind,
  ModelLimitScopeUpdate,
  ModelLimitSet,
  ModelLimits,
} from "@rakazo/contracts";
import {
  canonicalPiProviderId,
  emptyModelLimits,
  ModelCredentialHealthStatusSchema,
  ModelLimitDimensionSchema,
  ModelLimitScopeKindSchema,
  ModelLimitSourceSchema,
  ModelUsageSourceSchema,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";

/**
 * Stored model governance: limit scopes, declared limits, explicit pools and
 * connection health. The gateway reservation engine and pool selection read
 * this state on every attempt. Every read and write is scoped to the owning
 * member, and every answer is a contract DTO carrying no secret, key suffix
 * or header value.
 */

type GovernancePrisma = Pick<
  PrismaClient,
  | "userModelCredential"
  | "modelLimitScope"
  | "modelLimit"
  | "modelGatewayEvent"
  | "modelGatewayReservation"
  | "modelQuotaObservation"
>;

type CredentialGovernanceRow = {
  id: string;
  provider: string;
  enabled: boolean;
  priority: number;
  poolKey: string | null;
  limitScopeId: string | null;
  healthStatus: string;
  cooldownUntil: Date | null;
  quotaResetAt: Date | null;
  lastUsedAt: Date | null;
  lastSuccessAt: Date | null;
  lastErrorCode: string | null;
  lastErrorAt: Date | null;
};

type ScopeRow = {
  id: string;
  provider: string;
  label: string;
  kind: string;
  region: string | null;
  endpoint: string | null;
  resetTimeZone: string | null;
};

type LimitRow = {
  id: string;
  scopeId: string | null;
  credentialId: string | null;
  modelId: string | null;
  requestsPerSecond: number | null;
  requestsPerMinute: number | null;
  requestsPerDay: number | null;
  requestsPerMonth: number | null;
  inputTokensPerMinute: number | null;
  outputTokensPerMinute: number | null;
  totalTokensPerMinute: number | null;
  tokensPerDay: number | null;
  maxConcurrency: number | null;
  source: string;
  observedAt: Date | null;
  provenanceNote: string | null;
};

const credentialGovernanceSelect = {
  id: true,
  provider: true,
  enabled: true,
  priority: true,
  poolKey: true,
  limitScopeId: true,
  healthStatus: true,
  cooldownUntil: true,
  quotaResetAt: true,
  lastUsedAt: true,
  lastSuccessAt: true,
  lastErrorCode: true,
  lastErrorAt: true,
} as const;

function healthStatus(value: string): ModelCredentialHealthStatus {
  const parsed = ModelCredentialHealthStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : "unknown";
}

function scopeKind(value: string): ModelLimitScopeKind {
  const parsed = ModelLimitScopeKindSchema.safeParse(value);
  return parsed.success ? parsed.data : "account";
}

/** A stored error code is only ever shown in its sanitized shape. */
function sanitizedErrorCode(value: string | null): string | null {
  return value && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value) ? value : null;
}

export function modelCredentialGovernanceDto(
  row: CredentialGovernanceRow,
): ModelCredentialGovernance {
  return {
    credentialId: row.id,
    provider: row.provider,
    enabled: row.enabled,
    priority: row.priority,
    poolKey: row.poolKey,
    limitScopeId: row.limitScopeId,
    healthStatus: healthStatus(row.healthStatus),
    cooldownUntil: row.cooldownUntil?.toISOString() ?? null,
    quotaResetAt: row.quotaResetAt?.toISOString() ?? null,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null,
    lastErrorCode: sanitizedErrorCode(row.lastErrorCode),
    lastErrorAt: row.lastErrorAt?.toISOString() ?? null,
  };
}

function modelLimitScopeDto(row: ScopeRow): ModelLimitScope {
  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    kind: scopeKind(row.kind),
    region: row.region,
    endpoint: row.endpoint,
    resetTimeZone: row.resetTimeZone,
  };
}

export function modelLimitRuleDto(row: LimitRow): ModelLimitRule {
  const source = ModelLimitSourceSchema.safeParse(row.source);
  return {
    id: row.id,
    scopeId: row.scopeId,
    credentialId: row.credentialId,
    modelId: row.modelId,
    limits: {
      requestsPerSecond: row.requestsPerSecond,
      requestsPerMinute: row.requestsPerMinute,
      requestsPerDay: row.requestsPerDay,
      requestsPerMonth: row.requestsPerMonth,
      inputTokensPerMinute: row.inputTokensPerMinute,
      outputTokensPerMinute: row.outputTokensPerMinute,
      totalTokensPerMinute: row.totalTokensPerMinute,
      tokensPerDay: row.tokensPerDay,
      maxConcurrency: row.maxConcurrency,
    },
    source: source.success ? source.data : "user",
    observedAt: row.observedAt?.toISOString() ?? null,
    provenanceNote: row.provenanceNote,
  };
}

/** Every dimension explicitly stored: omitted means not governed, like null. */
export function storedModelLimits(limits: ModelLimits): Required<ModelLimits> {
  return { ...emptyModelLimits(), ...limits };
}

type UsageSums = {
  credentialId: string | null;
  scopeId: string | null;
  requests: number;
  inputTokens: number;
  outputTokens: number;
};

type UsageObservationRow = {
  credentialId: string | null;
  scopeId: string | null;
  modelId: string | null;
  dimension: string;
  limitValue: number | null;
  remaining: number | null;
  resetAt: Date | null;
  source: string;
  observedAt: Date;
};

/**
 * Aggregated usage for the settings screens, from the gateway's own
 * reservation sums and the latest provider quota observations. Reservation
 * figures are estimates (tokens are the larger of actual and estimated sums,
 * since a settled row carries both); an observation overrides the limit,
 * remaining, reset and source of its dimension. Bounded by construction:
 * one row per connection or scope and dimension. No secret is read.
 */
export function aggregateModelGovernanceUsage(input: {
  now: Date;
  /** Reservation sums per window, keyed like the dimension windows. */
  windows: {
    second: UsageSums[];
    minute: UsageSums[];
    day: UsageSums[];
    month: UsageSums[];
    concurrency: Array<{ credentialId: string | null; scopeId: string | null; count: number }>;
  };
  observations: UsageObservationRow[];
}): ModelGovernanceUsage[] {
  const { now } = input;
  const dayReset = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );
  const monthReset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const rows = new Map<string, ModelGovernanceUsage>();
  const put = (
    sums: { credentialId: string | null; scopeId: string | null },
    dimension: ModelLimitDimension,
    used: number,
    resetAt: Date | null,
  ) => {
    if (!sums.credentialId && !sums.scopeId) return;
    rows.set(`${sums.credentialId ?? ""}:${sums.scopeId ?? ""}::${dimension}`, {
      credentialId: sums.credentialId,
      scopeId: sums.scopeId,
      modelId: null,
      dimension,
      used,
      limit: null,
      remaining: null,
      resetAt: resetAt?.toISOString() ?? null,
      source: "estimated",
      observedAt: now.toISOString(),
    });
  };
  for (const sums of input.windows.second) put(sums, "requests_per_second", sums.requests, null);
  for (const sums of input.windows.minute) {
    put(sums, "requests_per_minute", sums.requests, null);
    put(sums, "input_tokens_per_minute", sums.inputTokens, null);
    put(sums, "output_tokens_per_minute", sums.outputTokens, null);
    put(sums, "total_tokens_per_minute", sums.inputTokens + sums.outputTokens, null);
  }
  for (const sums of input.windows.day) {
    put(sums, "requests_per_day", sums.requests, dayReset);
    put(sums, "tokens_per_day", sums.inputTokens + sums.outputTokens, dayReset);
  }
  for (const sums of input.windows.month)
    put(sums, "requests_per_month", sums.requests, monthReset);
  for (const entry of input.windows.concurrency) put(entry, "concurrency", entry.count, null);

  // Latest observation per target, model and dimension wins; input is newest first.
  const seen = new Set<string>();
  for (const observation of input.observations) {
    const dimension = ModelLimitDimensionSchema.safeParse(observation.dimension);
    if (!dimension.success) continue;
    if (!observation.credentialId && !observation.scopeId) continue;
    const key = `${observation.credentialId ?? ""}:${observation.scopeId ?? ""}:${observation.modelId ?? ""}:${dimension.data}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const source = ModelUsageSourceSchema.safeParse(
      observation.source === "user" ? "declared" : observation.source,
    );
    const baseKey = `${observation.credentialId ?? ""}:${observation.scopeId ?? ""}::${dimension.data}`;
    const base = observation.modelId ? undefined : rows.get(baseKey);
    const used =
      base?.used ??
      (observation.limitValue !== null && observation.remaining !== null
        ? Math.max(0, observation.limitValue - observation.remaining)
        : null);
    if (base) rows.delete(baseKey);
    rows.set(key, {
      credentialId: observation.credentialId,
      scopeId: observation.scopeId,
      modelId: observation.modelId,
      dimension: dimension.data,
      used,
      limit: observation.limitValue,
      remaining: observation.remaining,
      resetAt: observation.resetAt?.toISOString() ?? base?.resetAt ?? null,
      source: source.success ? source.data : "provider",
      observedAt: observation.observedAt.toISOString(),
    });
  }
  return [...rows.values()].slice(0, 2_000);
}

async function readModelGovernanceUsage(
  prisma: GovernancePrisma,
  userId: string,
  now: Date,
): Promise<ModelGovernanceUsage[]> {
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const sums = async (since: Date): Promise<UsageSums[]> => {
    const [byCredential, byScope] = await Promise.all([
      prisma.modelGatewayReservation.groupBy({
        by: ["credentialId"],
        where: { userId, status: { not: "released" }, startedAt: { gte: since } },
        _sum: {
          requestCount: true,
          actualInputTokens: true,
          estimatedInputTokens: true,
          actualOutputTokens: true,
          reservedOutputTokens: true,
        },
      }),
      prisma.modelGatewayReservation.groupBy({
        by: ["scopeId"],
        where: {
          userId,
          scopeId: { not: null },
          status: { not: "released" },
          startedAt: { gte: since },
        },
        _sum: {
          requestCount: true,
          actualInputTokens: true,
          estimatedInputTokens: true,
          actualOutputTokens: true,
          reservedOutputTokens: true,
        },
      }),
    ]);
    const map = (
      row: (typeof byCredential)[number] | (typeof byScope)[number],
      target: { credentialId: string | null; scopeId: string | null },
    ): UsageSums => ({
      ...target,
      requests: row._sum.requestCount ?? 0,
      inputTokens: Math.max(row._sum.actualInputTokens ?? 0, row._sum.estimatedInputTokens ?? 0),
      outputTokens: Math.max(row._sum.actualOutputTokens ?? 0, row._sum.reservedOutputTokens ?? 0),
    });
    return [
      ...byCredential.map((row) => map(row, { credentialId: row.credentialId, scopeId: null })),
      ...byScope.map((row) => map(row, { credentialId: null, scopeId: row.scopeId })),
    ];
  };
  const leaseFloor = new Date(now.getTime() - 15 * 60_000);
  const concurrencyWhere = {
    userId,
    status: "reserved",
    OR: [{ leaseExpiresAt: { gt: now } }, { leaseExpiresAt: null, startedAt: { gt: leaseFloor } }],
  };
  const [second, minute, day, month, concurrencyByCredential, concurrencyByScope, observations] =
    await Promise.all([
      sums(new Date(now.getTime() - 1_000)),
      sums(new Date(now.getTime() - 60_000)),
      sums(dayStart),
      sums(monthStart),
      prisma.modelGatewayReservation.groupBy({
        by: ["credentialId"],
        where: concurrencyWhere,
        _count: { _all: true },
      }),
      prisma.modelGatewayReservation.groupBy({
        by: ["scopeId"],
        where: { ...concurrencyWhere, scopeId: { not: null } },
        _count: { _all: true },
      }),
      prisma.modelQuotaObservation.findMany({
        where: { userId },
        orderBy: [{ observedAt: "desc" }, { id: "desc" }],
        take: 500,
        select: {
          credentialId: true,
          scopeId: true,
          modelId: true,
          dimension: true,
          limitValue: true,
          remaining: true,
          resetAt: true,
          source: true,
          observedAt: true,
        },
      }),
    ]);
  return aggregateModelGovernanceUsage({
    now,
    windows: {
      second,
      minute,
      day,
      month,
      concurrency: [
        ...concurrencyByCredential.map((row) => ({
          credentialId: row.credentialId,
          scopeId: null,
          count: row._count._all,
        })),
        ...concurrencyByScope.map((row) => ({
          credentialId: null,
          scopeId: row.scopeId,
          count: row._count._all,
        })),
      ],
    },
    observations,
  });
}

/** The member's whole governance state, connections newest first like the list. */
export async function getModelGovernance(
  prisma: GovernancePrisma,
  userId: string,
  now: Date = new Date(),
): Promise<ModelGovernanceView> {
  const [connections, scopes, limits, usage] = await Promise.all([
    prisma.userModelCredential.findMany({
      where: { userId },
      select: credentialGovernanceSelect,
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    }),
    prisma.modelLimitScope.findMany({
      where: { userId },
      orderBy: [{ provider: "asc" }, { label: "asc" }, { id: "asc" }],
    }),
    prisma.modelLimit.findMany({
      where: { userId },
      orderBy: [{ modelId: "asc" }, { id: "asc" }],
    }),
    readModelGovernanceUsage(prisma, userId, now),
  ]);
  return {
    connections: connections.map(modelCredentialGovernanceDto),
    scopes: scopes.map(modelLimitScopeDto),
    limits: limits.map(modelLimitRuleDto),
    usage,
  };
}

/**
 * Edits one connection's governance. A pool only ever groups connections of
 * one provider, and a scope only ever holds connections of its own provider:
 * rotating keys across accounts or providers is never a silent side effect.
 */
export async function updateModelCredentialGovernance(
  prisma: GovernancePrisma,
  userId: string,
  input: ModelCredentialGovernanceUpdate,
): Promise<ModelCredentialGovernance> {
  const credential = await prisma.userModelCredential.findFirst({
    where: { id: input.credentialId, userId },
    select: credentialGovernanceSelect,
  });
  if (!credential) throw new ClientError("NOT_FOUND", "Connection not found");

  if (input.poolKey != null) {
    const members = await prisma.userModelCredential.findMany({
      where: { userId, poolKey: input.poolKey, id: { not: credential.id } },
      select: { provider: true, limitScopeId: true },
    });
    const provider = canonicalPiProviderId(credential.provider);
    if (members.some((member) => canonicalPiProviderId(member.provider) !== provider)) {
      throw new ClientError("BAD_REQUEST", "A pool only groups connections of the same provider");
    }
    // One pool, one logical endpoint/region: members whose scopes declare
    // different regions or endpoints never rotate into each other. Limit
    // scopes themselves may differ — distinct accounts are the point.
    const scopeIds = [
      ...new Set(
        [credential.limitScopeId, ...members.map((member) => member.limitScopeId)].filter(
          (id): id is string => id !== null,
        ),
      ),
    ];
    if (scopeIds.length > 1) {
      const scopes = await prisma.modelLimitScope.findMany({
        where: { id: { in: scopeIds }, userId },
        select: { region: true, endpoint: true },
      });
      const regions = new Set(scopes.map((scope) => scope.region).filter(Boolean));
      const endpoints = new Set(scopes.map((scope) => scope.endpoint).filter(Boolean));
      if (regions.size > 1 || endpoints.size > 1) {
        throw new ClientError(
          "BAD_REQUEST",
          "A pool only groups connections on the same region and endpoint",
        );
      }
    }
  }

  if (input.limitScopeId != null) {
    const scope = await prisma.modelLimitScope.findFirst({
      where: { id: input.limitScopeId, userId },
      select: { provider: true },
    });
    if (!scope) throw new ClientError("NOT_FOUND", "Limit scope not found");
    if (canonicalPiProviderId(scope.provider) !== canonicalPiProviderId(credential.provider)) {
      throw new ClientError(
        "BAD_REQUEST",
        "A limit scope only holds connections of its own provider",
      );
    }
  }

  const updated = await prisma.userModelCredential.update({
    where: { id: credential.id },
    data: {
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(input.poolKey !== undefined ? { poolKey: input.poolKey } : {}),
      ...(input.limitScopeId !== undefined ? { limitScopeId: input.limitScopeId } : {}),
    },
    select: credentialGovernanceSelect,
  });
  return modelCredentialGovernanceDto(updated);
}

export async function createModelLimitScope(
  prisma: GovernancePrisma,
  userId: string,
  input: ModelLimitScopeCreate,
): Promise<ModelLimitScope> {
  const scope = await prisma.modelLimitScope.create({
    data: {
      userId,
      provider: input.provider,
      label: input.label,
      kind: input.kind,
      region: input.region ?? null,
      endpoint: input.endpoint ?? null,
      resetTimeZone: input.resetTimeZone ?? null,
    },
  });
  return modelLimitScopeDto(scope);
}

export async function updateModelLimitScope(
  prisma: GovernancePrisma,
  userId: string,
  input: ModelLimitScopeUpdate,
): Promise<ModelLimitScope> {
  const existing = await prisma.modelLimitScope.findFirst({
    where: { id: input.scopeId, userId },
    select: { id: true },
  });
  if (!existing) throw new ClientError("NOT_FOUND", "Limit scope not found");
  const scope = await prisma.modelLimitScope.update({
    where: { id: existing.id },
    data: {
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.region !== undefined ? { region: input.region } : {}),
      ...(input.endpoint !== undefined ? { endpoint: input.endpoint } : {}),
      ...(input.resetTimeZone !== undefined ? { resetTimeZone: input.resetTimeZone } : {}),
    },
  });
  return modelLimitScopeDto(scope);
}

/** Deleting a scope unlinks its connections and drops its limits, nothing else. */
export async function removeModelLimitScope(
  prisma: GovernancePrisma,
  userId: string,
  scopeId: string,
): Promise<void> {
  const removed = await prisma.modelLimitScope.deleteMany({ where: { id: scopeId, userId } });
  if (removed.count === 0) throw new ClientError("NOT_FOUND", "Limit scope not found");
}

async function assertLimitTarget(
  prisma: GovernancePrisma,
  userId: string,
  target: { scopeId?: string | null; credentialId?: string | null },
): Promise<{ scopeId: string | null; credentialId: string | null }> {
  if (target.scopeId != null) {
    const scope = await prisma.modelLimitScope.findFirst({
      where: { id: target.scopeId, userId },
      select: { id: true },
    });
    if (!scope) throw new ClientError("NOT_FOUND", "Limit scope not found");
    return { scopeId: scope.id, credentialId: null };
  }
  const credential = await prisma.userModelCredential.findFirst({
    where: { id: target.credentialId ?? "", userId },
    select: { id: true },
  });
  if (!credential) throw new ClientError("NOT_FOUND", "Connection not found");
  return { scopeId: null, credentialId: credential.id };
}

/**
 * Declares the limit set of one target and model, replacing what was there.
 * One row per target and model is also a database unique index; the read
 * first keeps the common path a plain update.
 */
export async function setModelLimit(
  prisma: GovernancePrisma,
  userId: string,
  input: ModelLimitSet,
): Promise<ModelLimitRule> {
  const target = await assertLimitTarget(prisma, userId, input);
  const modelId = input.modelId ?? null;
  const limits = storedModelLimits(input.limits);
  const existing = await prisma.modelLimit.findFirst({
    where: { userId, ...target, modelId },
    select: { id: true },
  });
  const row = existing
    ? await prisma.modelLimit.update({
        where: { id: existing.id },
        data: { ...limits, source: "user", observedAt: null, provenanceNote: null },
      })
    : await prisma.modelLimit.create({
        data: { userId, ...target, modelId, ...limits, source: "user" },
      });
  return modelLimitRuleDto(row);
}

export async function removeModelLimit(
  prisma: GovernancePrisma,
  userId: string,
  input: ModelLimitRemove,
): Promise<void> {
  const target = await assertLimitTarget(prisma, userId, input);
  await prisma.modelLimit.deleteMany({
    where: { userId, ...target, modelId: input.modelId ?? null },
  });
}

/**
 * Returns one connection to service after its key was tested or replaced:
 * health re-observed from `unknown`, cooldown and quota reset cleared, and
 * a recovery event recorded. This is the way out of `invalid` and of a
 * hard-quota cooldown with no known reset — neither bricks a key for good.
 */
export async function resetModelCredentialHealth(
  prisma: GovernancePrisma,
  userId: string,
  input: { credentialId: string; reason: "tested" | "replaced" | "manual" },
): Promise<ModelCredentialGovernance> {
  const credential = await prisma.userModelCredential.findFirst({
    where: { id: input.credentialId, userId },
    select: credentialGovernanceSelect,
  });
  if (!credential) throw new ClientError("NOT_FOUND", "Connection not found");
  const updated = await prisma.userModelCredential.update({
    where: { id: credential.id },
    data: {
      healthStatus: "unknown",
      cooldownUntil: null,
      quotaResetAt: null,
      lastErrorCode: null,
      lastErrorAt: null,
    },
    select: credentialGovernanceSelect,
  });
  await prisma.modelGatewayEvent.create({
    data: {
      userId,
      type: "recovery",
      credentialId: credential.id,
      scopeId: credential.limitScopeId,
      detail: { provider: credential.provider, reason: input.reason },
    },
  });
  return modelCredentialGovernanceDto(updated);
}
