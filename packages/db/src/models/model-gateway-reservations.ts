import type {
  ModelCredentialHealthStatus,
  ModelErrorClass,
  ModelGatewayEventType,
  ModelLimitDimension,
  ModelQuotaObservation,
} from "@rakazo/contracts";
import { MODEL_GOVERNANCE_DEFAULTS } from "@rakazo/contracts";
import type {
  GatewayBlockedDimension,
  GatewayCounterEntry,
  GatewayKnownReset,
  GatewayTargetLimits,
} from "@rakazo/core";
import {
  evaluateGatewayAdmission,
  GATEWAY_PRUNE_BATCH,
  gatewayLimitsEmpty,
  gatewayPruneCutoff,
  gatewayUtilization,
  gatewayWindowFloor,
} from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";
import { runAsSystem, runAsTenant } from "../database/row-security.js";
import { findModelPoolMemberCredentials } from "./model-credentials.js";
import { modelLimitRuleDto } from "./model-governance.js";

/**
 * Postgres reservation store for the model gateway: the shared counters API
 * and worker processes decide against, so a declared limit holds across
 * processes, not per process.
 *
 * Admission runs in one transaction under advisory locks keyed by limit
 * scope (then connection, always in that order): concurrent attempts on one
 * scope serialize their check-and-reserve, so no race can overshoot a
 * declared limit. The decision itself is the pure
 * `evaluateGatewayAdmission` from `@rakazo/core`, shared with the in-memory
 * store tests use. Settling records actual usage without rewriting history;
 * releasing is only for attempts that never left; leases expire so a dead
 * process cannot hold concurrency forever.
 *
 * Pool candidates, half-open probe claims and governance events also live
 * here: selection itself is pure adapter logic, but the candidate state,
 * the atomic probe claim and the event rows are shared Postgres state.
 *
 * Only connections stored for the member are governed. Organization,
 * deployment, credit-funded and operator-local calls have no
 * `UserModelCredential` row and answer `not_governed`: governance extends to
 * them only after the member model is proven, per the governance plan.
 */

interface GatewayTryReserveInput {
  userId: string;
  spaceId?: string;
  credentialId: string;
  provider: string;
  modelId: string;
  runId?: string;
  estimatedInputTokens: number;
  reservedOutputTokens: number;
  /** Reliably identified local server: the default concurrency of 1 applies. */
  localServer?: boolean;
  leaseMs: number;
  now: Date;
  /** Record one visible wait/quota event for this block (first block only). */
  recordWaitEvent?: boolean;
  /**
   * This attempt is the claimed half-open probe of a connection whose
   * cooldown expired: its claim lease stands in `cooldownUntil` and must
   * not block the probe itself. Every declared limit still applies.
   */
  probeClaimed?: boolean;
}

type GatewayTryReserveResult =
  | { kind: "reserved"; reservationId: string; scopeId: string | null }
  | { kind: "blocked"; blockedBy: GatewayBlockedDimension[]; retryAfterMs: number }
  | { kind: "not_governed" }
  | { kind: "disabled" }
  /** Invalid key, or hard-quota cooldown with no timer: member action. */
  | { kind: "unavailable"; reason: "invalid" | "cooldown_needs_action" };

interface GatewaySettleInput {
  userId: string;
  spaceId?: string;
  reservationId: string;
  actualInputTokens: number;
  actualOutputTokens: number;
  /** Null on success; otherwise the classified failure. */
  errorClass: ModelErrorClass | null;
  /** The run was stopped mid-attempt: count usage, leave health alone. */
  aborted?: boolean;
  providerCode?: string | null;
  /** Bounded provider Retry-After for a temporary rate limit. */
  retryAfterMs?: number | null;
  /** Known quota reset for a hard quota, when headers reported one. */
  quotaResetAt?: Date | null;
  observations?: readonly ModelQuotaObservation[];
  providerRequestId?: string | null;
  /**
   * Health transition decided by the gateway service (the pure conduct
   * table lives in adapters, which import this store, not the reverse).
   * Absent, the store derives the basic transition itself.
   */
  health?: {
    healthStatus: ModelCredentialHealthStatus;
    cooldownUntil: Date | null;
    quotaResetAt: Date | null;
    lastErrorCode: string | null;
    eventType: ModelGatewayEventType | null;
    retryAfterMs: number | null;
  };
  now: Date;
}

/** One explicit-pool member as selection reads it; no secret. */
interface ModelPoolCandidateRow {
  credentialId: string;
  provider: string;
  poolKey: string | null;
  priority: number;
  enabled: boolean;
  healthStatus: ModelCredentialHealthStatus;
  cooldownUntil: Date | null;
  quotaResetAt: Date | null;
  limitScopeId: string | null;
  scopeRegion: string | null;
  scopeEndpoint: string | null;
  /** Usage over the most constraining declared limit; null if ungoverned. */
  utilization: number | null;
  lastUsedAt: Date | null;
  scopeCooldownUntil: Date | null;
  scopeBlockedNeedsAction: boolean;
}

export interface ModelGatewayReservationStore {
  tryReserve(input: GatewayTryReserveInput): Promise<GatewayTryReserveResult>;
  /** False when the reservation was already settled or released. */
  settle(input: GatewaySettleInput): Promise<boolean>;
  /** False when it was no longer reserved (already sent and settled). */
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
  /** Every connection the member grouped under one pool key, with state. */
  listPoolCandidates(input: {
    userId: string;
    spaceId?: string;
    poolKey: string;
    modelId: string;
    now: Date;
  }): Promise<ModelPoolCandidateRow[]>;
  /**
   * Atomically claim a half-open connection for one probe attempt: the
   * expired cooldown becomes a short claim lease, so concurrent selectors
   * see it as cooling down and only this probe goes through. Null when
   * another probe already claimed it or it is no longer half-open.
   */
  claimHalfOpenProbe(input: {
    userId: string;
    spaceId?: string;
    credentialId: string;
    leaseMs: number;
    now: Date;
  }): Promise<{ claimUntil: Date; previousCooldownUntil: Date } | null>;
  /** Undo a probe claim that never sent (capacity block, bad resolution). */
  releaseHalfOpenProbe(input: {
    userId: string;
    spaceId?: string;
    credentialId: string;
    claimUntil: Date;
    previousCooldownUntil: Date;
  }): Promise<boolean>;
  /** Record one governance event; detail carries no secret. */
  recordGatewayEvent(input: {
    userId: string;
    spaceId?: string;
    type: ModelGatewayEventType;
    credentialId?: string | null;
    scopeId?: string | null;
    detail: Record<string, unknown>;
  }): Promise<void>;
}

type GatewayPrisma = Pick<
  PrismaClient,
  | "$transaction"
  | "$queryRaw"
  | "userModelCredential"
  | "modelLimitScope"
  | "modelLimit"
  | "modelGatewayReservation"
  | "modelQuotaObservation"
  | "modelGatewayEvent"
>;

const RESET_DIMENSIONS: ModelLimitDimension[] = [
  "requests_per_day",
  "tokens_per_day",
  "requests_per_month",
];

function asTenant<T>(input: { userId: string; spaceId?: string }, fn: () => Promise<T>) {
  return input.spaceId
    ? runAsTenant({ spaceId: input.spaceId, userId: input.userId }, fn)
    : runAsSystem("model gateway reservation", fn);
}

async function lock(tx: Pick<PrismaClient, "$queryRaw">, key: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text AS "lock"`;
}

export function createModelGatewayReservationStore(
  prisma: GatewayPrisma,
): ModelGatewayReservationStore {
  return {
    tryReserve: (input) =>
      asTenant(input, () =>
        prisma.$transaction(
          async (tx) => {
            const credential = await tx.userModelCredential.findFirst({
              where: { id: input.credentialId, userId: input.userId },
              select: { id: true, limitScopeId: true },
            });
            if (!credential) return { kind: "not_governed" } as const;
            const scopeId = credential.limitScopeId;
            // Fixed lock order (scope, then connection) keeps concurrent
            // attempts deadlock-free while serializing each shared counter.
            if (scopeId) await lock(tx, `model-gateway:scope:${scopeId}`);
            await lock(tx, `model-gateway:credential:${credential.id}`);

            const current = await tx.userModelCredential.findFirst({
              where: { id: credential.id, userId: input.userId },
              select: {
                enabled: true,
                healthStatus: true,
                cooldownUntil: true,
                quotaResetAt: true,
                limitScopeId: true,
              },
            });
            if (!current) return { kind: "not_governed" } as const;
            if (!current.enabled) return { kind: "disabled" } as const;
            // An invalid key is never sent again until tested or replaced;
            // a hard-quota cooldown with no timer waits for member action.
            // Both fail cleanly here instead of hammering the provider.
            if (current.healthStatus === "invalid") {
              return { kind: "unavailable", reason: "invalid" } as const;
            }
            if (
              current.healthStatus === "cooldown" &&
              !current.cooldownUntil &&
              !(current.quotaResetAt && current.quotaResetAt > input.now)
            ) {
              return { kind: "unavailable", reason: "cooldown_needs_action" } as const;
            }

            const scope = scopeId
              ? await tx.modelLimitScope.findFirst({
                  where: { id: scopeId, userId: input.userId },
                  select: { kind: true, resetTimeZone: true },
                })
              : null;
            const localServer = input.localServer === true || scope?.kind === "local_server";

            const limitRows = await tx.modelLimit.findMany({
              where: {
                userId: input.userId,
                OR: [...(scopeId ? [{ scopeId }] : []), { credentialId: credential.id }],
                AND: [{ OR: [{ modelId: null }, { modelId: input.modelId }] }],
              },
            });
            const limitSets: GatewayTargetLimits[] = limitRows.map((row) => ({
              target: row.scopeId
                ? { kind: "scope" as const, id: row.scopeId }
                : { kind: "credential" as const, id: row.credentialId ?? credential.id },
              modelId: row.modelId,
              limits: modelLimitRuleDto(row).limits,
            }));

            const governed = !gatewayLimitsEmpty(limitSets) || localServer;
            let entries: GatewayCounterEntry[] = [];
            const knownResets: GatewayKnownReset[] = [];
            if (governed) {
              // Lazily expire lapsed leases on this counter so stored status
              // matches what admission already assumes.
              await tx.modelGatewayReservation.updateMany({
                where: {
                  userId: input.userId,
                  status: "reserved",
                  leaseExpiresAt: { lt: input.now },
                  OR: [...(scopeId ? [{ scopeId }] : []), { credentialId: credential.id }],
                },
                data: { status: "expired" },
              });
              const observationRows = await tx.modelQuotaObservation.findMany({
                where: {
                  userId: input.userId,
                  dimension: { in: RESET_DIMENSIONS },
                  resetAt: { gt: input.now },
                  OR: [...(scopeId ? [{ scopeId }] : []), { credentialId: credential.id }],
                },
                orderBy: { observedAt: "desc" },
                take: 20,
                select: { dimension: true, resetAt: true },
              });
              const seen = new Set<string>();
              for (const row of observationRows) {
                if (!row.resetAt || seen.has(row.dimension)) continue;
                seen.add(row.dimension);
                knownResets.push({
                  dimension: row.dimension as ModelLimitDimension,
                  resetAt: row.resetAt,
                });
              }
              const floor = gatewayWindowFloor(input.now, scope?.resetTimeZone, knownResets);
              const rows = await tx.modelGatewayReservation.findMany({
                where: {
                  userId: input.userId,
                  status: { in: ["reserved", "committed", "expired"] },
                  startedAt: { gte: floor },
                  OR: [...(scopeId ? [{ scopeId }] : []), { credentialId: credential.id }],
                },
                select: {
                  status: true,
                  credentialId: true,
                  scopeId: true,
                  modelId: true,
                  startedAt: true,
                  leaseExpiresAt: true,
                  requestCount: true,
                  estimatedInputTokens: true,
                  actualInputTokens: true,
                  reservedOutputTokens: true,
                  actualOutputTokens: true,
                },
              });
              entries = rows.map((row) => ({
                ...row,
                status: row.status as GatewayCounterEntry["status"],
              }));
            }

            const admission = evaluateGatewayAdmission({
              now: input.now,
              candidate: {
                credentialId: credential.id,
                scopeId,
                modelId: input.modelId,
                estimatedInputTokens: input.estimatedInputTokens,
                reservedOutputTokens: input.reservedOutputTokens,
              },
              limitSets,
              entries,
              resetTimeZone: scope?.resetTimeZone ?? null,
              knownResets,
              // The claimed probe's lease is not a cooldown for itself.
              cooldownUntil: input.probeClaimed
                ? null
                : (current.cooldownUntil ??
                  (current.healthStatus === "cooldown" ? current.quotaResetAt : null)),
              localServer,
              localServerConcurrency: MODEL_GOVERNANCE_DEFAULTS.localServerConcurrency,
            });
            if (!admission.admitted) {
              if (input.recordWaitEvent) {
                const hard = admission.blockedBy.some((blocked) => blocked.hardQuota);
                await tx.modelGatewayEvent.create({
                  data: {
                    userId: input.userId,
                    type: hard ? "quota_hard" : "wait",
                    credentialId: credential.id,
                    scopeId,
                    detail: {
                      provider: input.provider,
                      modelId: input.modelId,
                      dimensions: admission.blockedBy.map((blocked) => blocked.dimension),
                      retryAfterMs: admission.retryAfterMs,
                    },
                  },
                });
              }
              return {
                kind: "blocked",
                blockedBy: admission.blockedBy,
                retryAfterMs: admission.retryAfterMs,
              } as const;
            }

            const reservation = await tx.modelGatewayReservation.create({
              data: {
                userId: input.userId,
                credentialId: credential.id,
                scopeId,
                provider: input.provider,
                modelId: input.modelId,
                runId: input.runId ?? null,
                status: "reserved",
                estimatedInputTokens: input.estimatedInputTokens,
                reservedOutputTokens: input.reservedOutputTokens,
                requestCount: 1,
                startedAt: input.now,
                leaseExpiresAt: new Date(input.now.getTime() + input.leaseMs),
              },
              select: { id: true },
            });
            await tx.userModelCredential.update({
              where: { id: credential.id },
              data: { lastUsedAt: input.now },
            });
            return { kind: "reserved", reservationId: reservation.id, scopeId } as const;
          },
          { maxWait: 10_000, timeout: 15_000 },
        ),
      ),

    settle: (input) =>
      asTenant(input, () =>
        prisma.$transaction(async (tx) => {
          const reservation = await tx.modelGatewayReservation.findFirst({
            where: { id: input.reservationId, userId: input.userId },
            select: {
              id: true,
              credentialId: true,
              scopeId: true,
              provider: true,
              modelId: true,
              status: true,
            },
          });
          if (reservation?.status !== "reserved") return false;
          await tx.modelGatewayReservation.update({
            where: { id: reservation.id },
            data: {
              status: "committed",
              actualInputTokens: input.actualInputTokens,
              actualOutputTokens: input.actualOutputTokens,
              finishedAt: input.now,
              leaseExpiresAt: null,
              errorCode: input.errorClass,
            },
          });

          // Health/cooldown recording. The gateway service decides the
          // transition (one conduct per error class, bounded cooldown,
          // progressive re-entry); without its directive the basic
          // derivation below keeps direct store callers honest. The stored
          // error code is the normalized class, so pool selection can tell
          // a shared-scope cooldown from a single key's failure; the
          // sanitized provider code rides in the event detail.
          const providerCode =
            input.providerCode && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(input.providerCode)
              ? input.providerCode
              : null;
          const directed = input.aborted ? undefined : input.health;
          const health = input.aborted
            ? {}
            : directed
              ? {
                  healthStatus: directed.healthStatus,
                  cooldownUntil: directed.cooldownUntil,
                  quotaResetAt: directed.quotaResetAt,
                  lastErrorCode: directed.lastErrorCode,
                  lastErrorAt: directed.lastErrorCode ? input.now : null,
                  ...(input.errorClass === null ? { lastSuccessAt: input.now } : {}),
                }
              : input.errorClass === null
                ? {
                    healthStatus: "healthy",
                    lastSuccessAt: input.now,
                    lastErrorCode: null,
                    lastErrorAt: null,
                    cooldownUntil: null,
                    quotaResetAt: null,
                  }
                : input.errorClass === "auth"
                  ? { healthStatus: "invalid", lastErrorCode: "auth", lastErrorAt: input.now }
                  : input.errorClass === "billing_quota_hard"
                    ? {
                        healthStatus: "cooldown",
                        lastErrorCode: "billing_quota_hard",
                        lastErrorAt: input.now,
                        cooldownUntil: input.quotaResetAt ?? null,
                        quotaResetAt: input.quotaResetAt ?? null,
                      }
                    : input.errorClass === "rate_limit_temporary" &&
                        input.retryAfterMs != null &&
                        input.retryAfterMs > 0
                      ? {
                          healthStatus: "cooldown",
                          lastErrorCode: "rate_limit_temporary",
                          lastErrorAt: input.now,
                          cooldownUntil: new Date(input.now.getTime() + input.retryAfterMs),
                        }
                      : {
                          healthStatus: "degraded",
                          lastErrorCode: input.errorClass,
                          lastErrorAt: input.now,
                        };
          if (Object.keys(health).length > 0) {
            await tx.userModelCredential.update({
              where: { id: reservation.credentialId },
              data: health,
            });
          }

          if (input.observations?.length) {
            await tx.modelQuotaObservation.createMany({
              data: input.observations.map((observation) => ({
                userId: input.userId,
                credentialId: reservation.credentialId,
                scopeId: reservation.scopeId,
                modelId: reservation.modelId,
                dimension: observation.dimension,
                limitValue: observation.limit,
                remaining: observation.remaining,
                resetAt: observation.resetAt ? new Date(observation.resetAt) : null,
                source: observation.source,
                observedAt: new Date(observation.observedAt),
                providerRequestId: input.providerRequestId ?? null,
              })),
            });
          }
          const eventType = directed
            ? directed.eventType
            : input.errorClass === "auth"
              ? "key_invalidated"
              : input.errorClass === "billing_quota_hard"
                ? "quota_hard"
                : input.errorClass === "rate_limit_temporary" &&
                    input.retryAfterMs != null &&
                    input.retryAfterMs > 0
                  ? "cooldown"
                  : null;
          if (eventType) {
            await tx.modelGatewayEvent.create({
              data: {
                userId: input.userId,
                type: eventType,
                credentialId: reservation.credentialId,
                scopeId: reservation.scopeId,
                detail: {
                  provider: reservation.provider,
                  modelId: reservation.modelId,
                  errorClass: input.errorClass,
                  ...(providerCode ? { providerCode } : {}),
                  ...(input.retryAfterMs != null ? { retryAfterMs: input.retryAfterMs } : {}),
                  ...(input.quotaResetAt ? { quotaResetAt: input.quotaResetAt.toISOString() } : {}),
                },
              },
            });
          }
          return true;
        }),
      ),

    release: (input) =>
      asTenant(input, async () => {
        const released = await prisma.modelGatewayReservation.updateMany({
          where: { id: input.reservationId, userId: input.userId, status: "reserved" },
          data: { status: "released", finishedAt: input.now, leaseExpiresAt: null },
        });
        return released.count > 0;
      }),

    renewLease: (input) =>
      asTenant(input, async () => {
        const renewed = await prisma.modelGatewayReservation.updateMany({
          where: { id: input.reservationId, userId: input.userId, status: "reserved" },
          data: { leaseExpiresAt: new Date(input.now.getTime() + input.leaseMs) },
        });
        return renewed.count > 0;
      }),

    listPoolCandidates: (input) =>
      asTenant(input, async () => {
        const credentials = await findModelPoolMemberCredentials(
          prisma,
          { userId: input.userId },
          input.poolKey,
        );
        if (credentials.length === 0) return [];
        const scopeIds = [
          ...new Set(
            credentials.map((credential) => credential.limitScopeId).filter((id) => id !== null),
          ),
        ];
        const credentialIds = credentials.map((credential) => credential.id);
        const [scopes, limitRows] = await Promise.all([
          scopeIds.length
            ? prisma.modelLimitScope.findMany({
                where: { id: { in: scopeIds }, userId: input.userId },
                select: { id: true, region: true, endpoint: true, resetTimeZone: true },
              })
            : Promise.resolve([]),
          prisma.modelLimit.findMany({
            where: {
              userId: input.userId,
              OR: [
                ...(scopeIds.length ? [{ scopeId: { in: scopeIds } }] : []),
                { credentialId: { in: credentialIds } },
              ],
              AND: [{ OR: [{ modelId: null }, { modelId: input.modelId }] }],
            },
          }),
        ]);
        const scopeById = new Map<
          string,
          { region: string | null; endpoint: string | null; resetTimeZone: string | null }
        >(scopes.map((scope) => [scope.id, scope]));
        const limitSets: GatewayTargetLimits[] = limitRows.map((row) => ({
          target: row.scopeId
            ? { kind: "scope" as const, id: row.scopeId }
            : { kind: "credential" as const, id: row.credentialId ?? "" },
          modelId: row.modelId,
          limits: modelLimitRuleDto(row).limits,
        }));
        // Counter rows only when a declared limit can rank candidates;
        // ungoverned pools rank by priority and last use alone.
        let entries: GatewayCounterEntry[] = [];
        if (!gatewayLimitsEmpty(limitSets)) {
          const floor = gatewayWindowFloor(input.now, null);
          const rows = await prisma.modelGatewayReservation.findMany({
            where: {
              userId: input.userId,
              status: { in: ["reserved", "committed", "expired"] },
              startedAt: { gte: floor },
              OR: [
                ...(scopeIds.length ? [{ scopeId: { in: scopeIds } }] : []),
                { credentialId: { in: credentialIds } },
              ],
            },
            select: {
              status: true,
              credentialId: true,
              scopeId: true,
              modelId: true,
              startedAt: true,
              leaseExpiresAt: true,
              requestCount: true,
              estimatedInputTokens: true,
              actualInputTokens: true,
              reservedOutputTokens: true,
              actualOutputTokens: true,
            },
          });
          entries = rows.map((row) => ({
            ...row,
            status: row.status as GatewayCounterEntry["status"],
          }));
        }
        // A rate-limit or hard-quota cooldown on one key cools its whole
        // limit scope: siblings share the provider limit that was hit.
        const scopeCooldown = new Map<string, { until: Date | null; needsAction: boolean }>();
        for (const credential of credentials) {
          if (!credential.limitScopeId || credential.healthStatus !== "cooldown") continue;
          if (
            credential.lastErrorCode !== "rate_limit_temporary" &&
            credential.lastErrorCode !== "billing_quota_hard"
          ) {
            continue;
          }
          const until = credential.cooldownUntil ?? credential.quotaResetAt;
          const current = scopeCooldown.get(credential.limitScopeId);
          if (!until) {
            scopeCooldown.set(credential.limitScopeId, { until: null, needsAction: true });
          } else if (until > input.now && !current?.needsAction) {
            if (!current?.until || until > current.until) {
              scopeCooldown.set(credential.limitScopeId, { until, needsAction: false });
            }
          }
        }
        return credentials.map((credential) => {
          const scope = credential.limitScopeId
            ? scopeById.get(credential.limitScopeId)
            : undefined;
          const shared = credential.limitScopeId
            ? scopeCooldown.get(credential.limitScopeId)
            : undefined;
          // The cooled-down key itself is excluded by its own cooldown;
          // the shared block is what excludes its siblings.
          const ownCooldown =
            credential.healthStatus === "cooldown" &&
            (credential.lastErrorCode === "rate_limit_temporary" ||
              credential.lastErrorCode === "billing_quota_hard");
          const utilization = gatewayLimitsEmpty(limitSets)
            ? null
            : gatewayUtilization({
                now: input.now,
                candidate: {
                  credentialId: credential.id,
                  scopeId: credential.limitScopeId,
                  modelId: input.modelId,
                  estimatedInputTokens: 0,
                  reservedOutputTokens: 0,
                },
                limitSets: limitSets.filter(
                  (set) =>
                    (set.target.kind === "scope" && set.target.id === credential.limitScopeId) ||
                    (set.target.kind === "credential" && set.target.id === credential.id),
                ),
                entries,
                resetTimeZone: scope?.resetTimeZone ?? null,
              }).ratio;
          return {
            credentialId: credential.id,
            provider: credential.provider,
            poolKey: credential.poolKey,
            priority: credential.priority,
            enabled: credential.enabled,
            healthStatus: (["unknown", "healthy", "degraded", "invalid", "cooldown"].includes(
              credential.healthStatus,
            )
              ? credential.healthStatus
              : "unknown") as ModelCredentialHealthStatus,
            cooldownUntil: credential.cooldownUntil,
            quotaResetAt: credential.quotaResetAt,
            limitScopeId: credential.limitScopeId,
            scopeRegion: scope?.region ?? null,
            scopeEndpoint: scope?.endpoint ?? null,
            utilization,
            lastUsedAt: credential.lastUsedAt,
            scopeCooldownUntil: ownCooldown ? null : (shared?.until ?? null),
            scopeBlockedNeedsAction: ownCooldown ? false : (shared?.needsAction ?? false),
          };
        });
      }),

    claimHalfOpenProbe: (input) =>
      asTenant(input, async () => {
        const current = await prisma.userModelCredential.findFirst({
          where: { id: input.credentialId, userId: input.userId },
          select: { healthStatus: true, cooldownUntil: true, enabled: true },
        });
        if (
          !current?.enabled ||
          current.healthStatus !== "cooldown" ||
          !current.cooldownUntil ||
          current.cooldownUntil > input.now
        ) {
          return null;
        }
        const claimUntil = new Date(input.now.getTime() + input.leaseMs);
        // Conditional on the exact expired cooldown just read: of two
        // racing selectors, only the first update matches.
        const claimed = await prisma.userModelCredential.updateMany({
          where: {
            id: input.credentialId,
            userId: input.userId,
            healthStatus: "cooldown",
            cooldownUntil: current.cooldownUntil,
          },
          data: { cooldownUntil: claimUntil },
        });
        return claimed.count > 0
          ? { claimUntil, previousCooldownUntil: current.cooldownUntil }
          : null;
      }),

    releaseHalfOpenProbe: (input) =>
      asTenant(input, async () => {
        const released = await prisma.userModelCredential.updateMany({
          where: {
            id: input.credentialId,
            userId: input.userId,
            healthStatus: "cooldown",
            cooldownUntil: input.claimUntil,
          },
          data: { cooldownUntil: input.previousCooldownUntil },
        });
        return released.count > 0;
      }),

    recordGatewayEvent: (input) =>
      asTenant(input, async () => {
        await prisma.modelGatewayEvent.create({
          data: {
            userId: input.userId,
            type: input.type,
            credentialId: input.credentialId ?? null,
            scopeId: input.scopeId ?? null,
            detail: input.detail as never,
          },
        });
      }),

    prune: (input) =>
      runAsSystem("model gateway retention prune", async () => {
        const cutoff = gatewayPruneCutoff(input.now);
        // Bounded batches: one call never deletes unboundedly, and rows
        // inside the widest counting window (a calendar month, plus margin)
        // are never touched. Usage aggregates live in UsageRecord.
        const pruneTable = async (
          findIds: () => Promise<Array<{ id: string }>>,
          deleteIds: (ids: string[]) => Promise<{ count: number }>,
        ): Promise<number> => {
          let total = 0;
          for (let batch = 0; batch < 10; batch += 1) {
            const rows = await findIds();
            if (rows.length === 0) break;
            const removed = await deleteIds(rows.map((row) => row.id));
            total += removed.count;
            if (rows.length < GATEWAY_PRUNE_BATCH) break;
          }
          return total;
        };
        const reservations = await pruneTable(
          () =>
            prisma.modelGatewayReservation.findMany({
              where: { startedAt: { lt: cutoff } },
              select: { id: true },
              take: GATEWAY_PRUNE_BATCH,
            }),
          (ids) => prisma.modelGatewayReservation.deleteMany({ where: { id: { in: ids } } }),
        );
        const observations = await pruneTable(
          () =>
            prisma.modelQuotaObservation.findMany({
              where: { observedAt: { lt: cutoff } },
              select: { id: true },
              take: GATEWAY_PRUNE_BATCH,
            }),
          (ids) => prisma.modelQuotaObservation.deleteMany({ where: { id: { in: ids } } }),
        );
        const events = await pruneTable(
          () =>
            prisma.modelGatewayEvent.findMany({
              where: { createdAt: { lt: cutoff } },
              select: { id: true },
              take: GATEWAY_PRUNE_BATCH,
            }),
          (ids) => prisma.modelGatewayEvent.deleteMany({ where: { id: { in: ids } } }),
        );
        return { reservations, observations, events };
      }),
  };
}
