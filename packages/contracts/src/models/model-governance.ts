import * as z from "zod";
import { Id, IsoDate } from "../ids.js";

/**
 * Governance contracts for model connections.
 *
 * Scopes and limits govern admission through the gateway reservation engine;
 * explicit pools, health and cooldown govern which connection of a pool an
 * attempt uses and how it recovers. The shapes freeze the vocabulary so a
 * limit, a pool and an error mean the same thing in contracts, adapters and
 * storage.
 *
 * A limit field set to `null` means "not governed locally". It never means
 * zero and never means unlimited at the provider: unknown provider limits
 * are left empty rather than invented.
 */

/** Every dimension a provider limit can apply to. */
export const ModelLimitDimensionSchema = z.enum([
  "requests_per_second",
  "requests_per_minute",
  "requests_per_day",
  "requests_per_month",
  "input_tokens_per_minute",
  "output_tokens_per_minute",
  "total_tokens_per_minute",
  "tokens_per_day",
  "concurrency",
]);
export type ModelLimitDimension = z.infer<typeof ModelLimitDimensionSchema>;

/** Where a limit value came from. Provider values are shown with their source. */
export const ModelLimitSourceSchema = z.enum(["user", "provider", "preset", "learned"]);
export type ModelLimitSource = z.infer<typeof ModelLimitSourceSchema>;

/**
 * What a limit is shared across. Most providers limit an account,
 * organization, project, team or workspace — often per model — not a single
 * key, so several connections can point at one scope and share its counters.
 * Rotating keys inside one scope never multiplies the provider quota.
 */
export const ModelLimitScopeKindSchema = z.enum([
  "account",
  "organization",
  "project",
  "team",
  "workspace",
  "region",
  "endpoint",
  "local_server",
]);
export type ModelLimitScopeKind = z.infer<typeof ModelLimitScopeKindSchema>;

export const ModelLimitScopeSchema = z.object({
  id: Id,
  provider: z.string().trim().min(1).max(128),
  /** Chosen by the user, e.g. "Main account". Never a key or key suffix. */
  label: z.string().trim().min(1).max(200),
  kind: ModelLimitScopeKindSchema,
  region: z.string().trim().min(1).max(128).nullable().optional(),
  /** Logical endpoint identity, without credentials. */
  endpoint: z.string().trim().min(1).max(512).nullable().optional(),
  /** IANA time zone governing daily/monthly resets, when known. */
  resetTimeZone: z.string().trim().min(1).max(128).nullable().optional(),
});
export type ModelLimitScope = z.infer<typeof ModelLimitScopeSchema>;

const limitValue = z.number().int().positive().max(2_147_483_647).nullable();

/** One value per dimension; `null` (or omitted) is not governed locally. */
export const ModelLimitsSchema = z.object({
  requestsPerSecond: limitValue.optional(),
  requestsPerMinute: limitValue.optional(),
  requestsPerDay: limitValue.optional(),
  requestsPerMonth: limitValue.optional(),
  inputTokensPerMinute: limitValue.optional(),
  outputTokensPerMinute: limitValue.optional(),
  totalTokensPerMinute: limitValue.optional(),
  tokensPerDay: limitValue.optional(),
  maxConcurrency: limitValue.optional(),
});
export type ModelLimits = z.infer<typeof ModelLimitsSchema>;

/** The `ModelLimits` field carrying each dimension. */
export const MODEL_LIMIT_DIMENSION_FIELDS = {
  requests_per_second: "requestsPerSecond",
  requests_per_minute: "requestsPerMinute",
  requests_per_day: "requestsPerDay",
  requests_per_month: "requestsPerMonth",
  input_tokens_per_minute: "inputTokensPerMinute",
  output_tokens_per_minute: "outputTokensPerMinute",
  total_tokens_per_minute: "totalTokensPerMinute",
  tokens_per_day: "tokensPerDay",
  concurrency: "maxConcurrency",
} as const satisfies Record<ModelLimitDimension, keyof ModelLimits>;

/** Every dimension explicitly unknown: nothing is governed locally. */
export function emptyModelLimits(): Required<ModelLimits> {
  return {
    requestsPerSecond: null,
    requestsPerMinute: null,
    requestsPerDay: null,
    requestsPerMonth: null,
    inputTokensPerMinute: null,
    outputTokensPerMinute: null,
    totalTokensPerMinute: null,
    tokensPerDay: null,
    maxConcurrency: null,
  };
}

/** The local limit for one dimension, or `null` when it is not governed. */
export function modelLimitValue(
  limits: ModelLimits | null | undefined,
  dimension: ModelLimitDimension,
): number | null {
  return limits?.[MODEL_LIMIT_DIMENSION_FIELDS[dimension]] ?? null;
}

/**
 * One declared limit set. It applies to a scope or to a single connection,
 * and to one model (`modelId` set) or as the default for every model.
 */
export const ModelLimitRuleSchema = z.object({
  id: Id,
  scopeId: Id.nullable().optional(),
  credentialId: Id.nullable().optional(),
  modelId: z.string().trim().min(1).max(512).nullable().optional(),
  limits: ModelLimitsSchema,
  source: ModelLimitSourceSchema,
  /** When a provider/preset/learned value was observed; absent for user values. */
  observedAt: IsoDate.nullable().optional(),
  /** Where the value came from, without any secret. */
  provenanceNote: z.string().trim().min(1).max(500).nullable().optional(),
});
export type ModelLimitRule = z.infer<typeof ModelLimitRuleSchema>;

/** Health of one connection, as last observed. `unknown` is the honest start. */
export const ModelCredentialHealthStatusSchema = z.enum([
  "unknown",
  "healthy",
  "degraded",
  "invalid",
  "cooldown",
]);
export type ModelCredentialHealthStatus = z.infer<typeof ModelCredentialHealthStatusSchema>;

/** How a pool picks among its eligible connections. */
export const ModelPoolStrategySchema = z.enum([
  "priority_least_used",
  "priority_strict",
  "round_robin",
  "least_used",
]);
export type ModelPoolStrategy = z.infer<typeof ModelPoolStrategySchema>;

/**
 * A pool of connections the user grouped explicitly. Pools are never formed
 * automatically, and a pool stays within one provider and model; moving to
 * another provider happens only through backups the user ordered.
 */
export const ModelPoolSchema = z.object({
  poolKey: z.string().trim().min(1).max(128),
  provider: z.string().trim().min(1).max(128),
  modelId: z.string().trim().min(1).max(512).nullable().optional(),
  strategy: ModelPoolStrategySchema,
  explicit: z.literal(true),
});
export type ModelPool = z.infer<typeof ModelPoolSchema>;

/** Defaults agreed for the governance lots; later lots read them from here. */
export const MODEL_GOVERNANCE_DEFAULTS = {
  poolStrategy: "priority_least_used",
  /** No automatic failover between providers; ordered backups only. */
  crossProviderAutoFailover: false,
  /** One request at a time per local server unless the user raises it. */
  localServerConcurrency: 1,
} as const satisfies {
  poolStrategy: ModelPoolStrategy;
  crossProviderAutoFailover: boolean;
  localServerConcurrency: number;
};

/**
 * A limit value read from a provider response. `null` fields were not
 * reported; they are never filled in from a guess.
 */
export const ModelQuotaObservationSchema = z.object({
  dimension: ModelLimitDimensionSchema,
  limit: z.number().int().nonnegative().max(2_147_483_647).nullable(),
  remaining: z.number().int().nonnegative().max(2_147_483_647).nullable(),
  /** ISO instant the window resets, when the provider reported one. */
  resetAt: IsoDate.nullable(),
  source: ModelLimitSourceSchema,
  observedAt: IsoDate,
});
export type ModelQuotaObservation = z.infer<typeof ModelQuotaObservationSchema>;

/**
 * The shared error taxonomy. Each class has one conduct: `auth` marks the
 * key invalid, `permission` needs a configuration fix, `billing_quota_hard`
 * waits for money or a reset, `rate_limit_temporary` backs off,
 * `capacity` backs off or uses an ordered backup, `invalid_request` fixes
 * the request or model, `network` reports reachability, `server` retries
 * within bounds.
 */
export const ModelErrorClassSchema = z.enum([
  "auth",
  "permission",
  "billing_quota_hard",
  "rate_limit_temporary",
  "capacity",
  "invalid_request",
  "network",
  "server",
]);
export type ModelErrorClass = z.infer<typeof ModelErrorClassSchema>;

/**
 * A classified provider failure, safe to store and show: it carries no
 * message body, no header values and no secret — only the class, the HTTP
 * status, a sanitized provider code and a bounded retry delay.
 */
export const ModelErrorClassificationSchema = z.object({
  errorClass: ModelErrorClassSchema,
  status: z.number().int().min(100).max(599).nullable(),
  providerCode: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/)
    .nullable(),
  retryable: z.boolean(),
  retryAfterMs: z.number().int().nonnegative().nullable(),
});
export type ModelErrorClassification = z.infer<typeof ModelErrorClassificationSchema>;

/**
 * The governance state of one connection, as clients read and edit it. It
 * carries no secret, no key suffix and no header value: the connection itself
 * is identified by id and provider only.
 */
export const ModelCredentialGovernanceSchema = z.object({
  credentialId: Id,
  provider: z.string().trim().min(1).max(128),
  enabled: z.boolean(),
  /** Neutral order inside a pool; higher wins once pools govern. */
  priority: z.number().int().min(-1_000_000).max(1_000_000),
  /** Explicit pool the member grouped this connection into; null means no pool. */
  poolKey: z.string().trim().min(1).max(128).nullable(),
  limitScopeId: Id.nullable(),
  healthStatus: ModelCredentialHealthStatusSchema,
  cooldownUntil: IsoDate.nullable(),
  quotaResetAt: IsoDate.nullable(),
  lastUsedAt: IsoDate.nullable(),
  lastSuccessAt: IsoDate.nullable(),
  /** Normalized error class or sanitized provider code, never a message body. */
  lastErrorCode: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/)
    .nullable(),
  lastErrorAt: IsoDate.nullable(),
});
export type ModelCredentialGovernance = z.infer<typeof ModelCredentialGovernanceSchema>;

/** Where a usage figure came from, as shown next to it. */
export const ModelUsageSourceSchema = z.enum(["provider", "declared", "estimated"]);
export type ModelUsageSource = z.infer<typeof ModelUsageSourceSchema>;

/**
 * One aggregated usage figure for a connection or a limit scope, in the
 * dimension's current window. `used` counts this member's gateway
 * reservations (estimated tokens where the provider reported none);
 * `limit`/`remaining` come from a provider observation when one exists and
 * are null when nobody knows them — never invented. Carries no secret.
 */
export const ModelGovernanceUsageSchema = z.object({
  credentialId: Id.nullable(),
  scopeId: Id.nullable(),
  modelId: z.string().trim().min(1).max(512).nullable().optional(),
  dimension: ModelLimitDimensionSchema,
  /** Null when only a provider observation exists and it reported no usage. */
  used: z.number().int().nonnegative().nullable(),
  limit: z.number().int().nonnegative().nullable(),
  remaining: z.number().int().nonnegative().nullable(),
  resetAt: IsoDate.nullable(),
  source: ModelUsageSourceSchema,
  observedAt: IsoDate,
});
export type ModelGovernanceUsage = z.infer<typeof ModelGovernanceUsageSchema>;

/** Everything governance stores for one member, in one read. */
export const ModelGovernanceViewSchema = z.object({
  connections: z.array(ModelCredentialGovernanceSchema),
  scopes: z.array(ModelLimitScopeSchema),
  limits: z.array(ModelLimitRuleSchema),
  /** Aggregated usage per connection/scope and dimension; older servers omit it. */
  usage: z.array(ModelGovernanceUsageSchema).max(2_000).default([]),
});
export type ModelGovernanceView = z.infer<typeof ModelGovernanceViewSchema>;

/**
 * Edits one connection's governance. Every field is optional; an omitted field
 * keeps its stored value, while `poolKey: null` leaves the pool and
 * `limitScopeId: null` unlinks the scope. Joining a pool is always explicit:
 * the server refuses a pool whose members span providers.
 */
export const ModelCredentialGovernanceUpdateSchema = z
  .object({
    credentialId: Id,
    enabled: z.boolean().optional(),
    priority: z.number().int().min(-1_000_000).max(1_000_000).optional(),
    poolKey: z.string().trim().min(1).max(128).nullable().optional(),
    limitScopeId: Id.nullable().optional(),
  })
  .refine(
    (input) =>
      input.enabled !== undefined ||
      input.priority !== undefined ||
      input.poolKey !== undefined ||
      input.limitScopeId !== undefined,
    { message: "Nothing to update" },
  );
export type ModelCredentialGovernanceUpdate = z.infer<typeof ModelCredentialGovernanceUpdateSchema>;

/** Creates a limit scope. The provider is fixed at creation. */
export const ModelLimitScopeCreateSchema = z.object({
  provider: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(200),
  kind: ModelLimitScopeKindSchema.default("account"),
  region: z.string().trim().min(1).max(128).nullable().optional(),
  endpoint: z.string().trim().min(1).max(512).nullable().optional(),
  resetTimeZone: z.string().trim().min(1).max(128).nullable().optional(),
});
export type ModelLimitScopeCreate = z.infer<typeof ModelLimitScopeCreateSchema>;

/** Edits a limit scope; omitted fields keep their stored value. */
export const ModelLimitScopeUpdateSchema = z
  .object({
    scopeId: Id,
    label: z.string().trim().min(1).max(200).optional(),
    kind: ModelLimitScopeKindSchema.optional(),
    region: z.string().trim().min(1).max(128).nullable().optional(),
    endpoint: z.string().trim().min(1).max(512).nullable().optional(),
    resetTimeZone: z.string().trim().min(1).max(128).nullable().optional(),
  })
  .refine(
    (input) =>
      input.label !== undefined ||
      input.kind !== undefined ||
      input.region !== undefined ||
      input.endpoint !== undefined ||
      input.resetTimeZone !== undefined,
    { message: "Nothing to update" },
  );
export type ModelLimitScopeUpdate = z.infer<typeof ModelLimitScopeUpdateSchema>;

/**
 * Declares the limit set of one target and model, replacing what was there.
 * Exactly one of `scopeId`/`credentialId` names the target; `modelId: null`
 * is the default for every model. A dimension left null is not governed
 * locally. Member-declared values are the only ones written through this
 * input, so the source is always `user`.
 */
export const ModelLimitSetSchema = z
  .object({
    scopeId: Id.nullable().optional(),
    credentialId: Id.nullable().optional(),
    modelId: z.string().trim().min(1).max(512).nullable().optional(),
    limits: ModelLimitsSchema,
  })
  .refine((input) => (input.scopeId != null) !== (input.credentialId != null), {
    message: "A limit belongs to a scope or to one connection",
  });
export type ModelLimitSet = z.infer<typeof ModelLimitSetSchema>;

/**
 * Governance events worth showing, without any secret: a pool choice, a
 * bounded wait, a cooldown, a pool failover, an invalidated key, a hard
 * quota, a recovery after cooldown or reset.
 */
export const ModelGatewayEventTypeSchema = z.enum([
  "pool_choice",
  "wait",
  "cooldown",
  "failover",
  "key_invalidated",
  "quota_hard",
  "recovery",
]);
export type ModelGatewayEventType = z.infer<typeof ModelGatewayEventTypeSchema>;

/**
 * Returns one connection to service after its key was tested or replaced:
 * health goes back to `unknown` and any cooldown or quota reset is cleared,
 * so an invalidated or cooled-down key is never bricked for good. The next
 * real attempt re-observes its health.
 */
export const ModelCredentialHealthResetSchema = z.object({
  credentialId: Id,
  /** Why the member believes the connection works again; never a secret. */
  reason: z.enum(["tested", "replaced", "manual"]).default("manual"),
});
export type ModelCredentialHealthReset = z.infer<typeof ModelCredentialHealthResetSchema>;

/** Removes the limit set of one target and model, back to not governed. */
export const ModelLimitRemoveSchema = z
  .object({
    scopeId: Id.nullable().optional(),
    credentialId: Id.nullable().optional(),
    modelId: z.string().trim().min(1).max(512).nullable().optional(),
  })
  .refine((input) => (input.scopeId != null) !== (input.credentialId != null), {
    message: "A limit belongs to a scope or to one connection",
  });
export type ModelLimitRemove = z.infer<typeof ModelLimitRemoveSchema>;
