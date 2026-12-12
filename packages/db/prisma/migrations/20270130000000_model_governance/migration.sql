-- Model governance storage: limit scopes, declared limits, gateway reservations,
-- quota observations and governance events, plus health/pool fields on the
-- connection and attribution on usage. Additive only: the previous release never
-- reads any of this, rows it writes take the defaults (enabled, neutral priority,
-- no pool, unknown health), and no secret, model choice or backup changes.
-- Nothing governs a request yet; enforcement lands in later lots.

-- CreateTable
CREATE TABLE "model_limit_scopes" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'account',
    "region" TEXT,
    "endpoint" TEXT,
    "resetTimeZone" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "model_limit_scopes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "model_limit_scopes_kind_check" CHECK ("kind" IN ('account', 'organization', 'project', 'team', 'workspace', 'region', 'endpoint', 'local_server'))
);

-- CreateTable
CREATE TABLE "model_limits" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "scopeId" TEXT,
    "credentialId" TEXT,
    "modelId" TEXT,
    "requestsPerSecond" INTEGER,
    "requestsPerMinute" INTEGER,
    "requestsPerDay" INTEGER,
    "requestsPerMonth" INTEGER,
    "inputTokensPerMinute" INTEGER,
    "outputTokensPerMinute" INTEGER,
    "totalTokensPerMinute" INTEGER,
    "tokensPerDay" INTEGER,
    "maxConcurrency" INTEGER,
    "source" TEXT NOT NULL DEFAULT 'user',
    "observedAt" TIMESTAMP(3),
    "provenanceNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "model_limits_pkey" PRIMARY KEY ("id"),
    -- A limit belongs to a scope or to one connection, never both, never neither.
    CONSTRAINT "model_limits_target_xor_check" CHECK (("scopeId" IS NOT NULL) <> ("credentialId" IS NOT NULL)),
    CONSTRAINT "model_limits_source_check" CHECK ("source" IN ('user', 'provider', 'preset', 'learned')),
    -- A null dimension is not governed locally; a set one is a real ceiling.
    CONSTRAINT "model_limits_values_check" CHECK (
        ("requestsPerSecond" IS NULL OR "requestsPerSecond" > 0)
        AND ("requestsPerMinute" IS NULL OR "requestsPerMinute" > 0)
        AND ("requestsPerDay" IS NULL OR "requestsPerDay" > 0)
        AND ("requestsPerMonth" IS NULL OR "requestsPerMonth" > 0)
        AND ("inputTokensPerMinute" IS NULL OR "inputTokensPerMinute" > 0)
        AND ("outputTokensPerMinute" IS NULL OR "outputTokensPerMinute" > 0)
        AND ("totalTokensPerMinute" IS NULL OR "totalTokensPerMinute" > 0)
        AND ("tokensPerDay" IS NULL OR "tokensPerDay" > 0)
        AND ("maxConcurrency" IS NULL OR "maxConcurrency" >= 1)
    )
);

-- CreateTable
CREATE TABLE "model_gateway_reservations" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "scopeId" TEXT,
    "provider" TEXT NOT NULL,
    "modelId" TEXT NOT NULL,
    "runId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'reserved',
    "estimatedInputTokens" INTEGER,
    "actualInputTokens" INTEGER,
    "reservedOutputTokens" INTEGER,
    "actualOutputTokens" INTEGER,
    "requestCount" INTEGER NOT NULL DEFAULT 1,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "leaseExpiresAt" TIMESTAMP(3),
    "errorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "model_gateway_reservations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "model_gateway_reservations_status_check" CHECK ("status" IN ('reserved', 'committed', 'released', 'expired')),
    CONSTRAINT "model_gateway_reservations_counts_check" CHECK (
        "requestCount" >= 0
        AND ("estimatedInputTokens" IS NULL OR "estimatedInputTokens" >= 0)
        AND ("actualInputTokens" IS NULL OR "actualInputTokens" >= 0)
        AND ("reservedOutputTokens" IS NULL OR "reservedOutputTokens" >= 0)
        AND ("actualOutputTokens" IS NULL OR "actualOutputTokens" >= 0)
    )
);

-- CreateTable
CREATE TABLE "model_quota_observations" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "credentialId" TEXT,
    "scopeId" TEXT,
    "modelId" TEXT,
    "dimension" TEXT NOT NULL,
    "limitValue" INTEGER,
    "remaining" INTEGER,
    "resetAt" TIMESTAMP(3),
    "source" TEXT NOT NULL DEFAULT 'provider',
    "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "providerRequestId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "model_quota_observations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "model_quota_observations_dimension_check" CHECK ("dimension" IN ('requests_per_second', 'requests_per_minute', 'requests_per_day', 'requests_per_month', 'input_tokens_per_minute', 'output_tokens_per_minute', 'total_tokens_per_minute', 'tokens_per_day', 'concurrency')),
    CONSTRAINT "model_quota_observations_source_check" CHECK ("source" IN ('user', 'provider', 'preset', 'learned')),
    CONSTRAINT "model_quota_observations_values_check" CHECK (
        ("limitValue" IS NULL OR "limitValue" >= 0)
        AND ("remaining" IS NULL OR "remaining" >= 0)
    )
);

-- CreateTable
CREATE TABLE "model_gateway_events" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "credentialId" TEXT,
    "scopeId" TEXT,
    "detail" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "model_gateway_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "model_gateway_events_type_check" CHECK ("type" IN ('pool_choice', 'wait', 'cooldown', 'failover', 'key_invalidated', 'quota_hard', 'recovery'))
);

-- AlterTable: governance fields on the connection. Every column is nullable or
-- defaulted, so the previous release keeps inserting connections unchanged.
ALTER TABLE "user_model_credentials"
    ADD COLUMN "enabled" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "priority" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "poolKey" TEXT,
    ADD COLUMN "limitScopeId" TEXT,
    ADD COLUMN "healthStatus" TEXT NOT NULL DEFAULT 'unknown',
    ADD COLUMN "cooldownUntil" TIMESTAMP(3),
    ADD COLUMN "quotaResetAt" TIMESTAMP(3),
    ADD COLUMN "lastUsedAt" TIMESTAMP(3),
    ADD COLUMN "lastSuccessAt" TIMESTAMP(3),
    ADD COLUMN "lastErrorCode" TEXT,
    ADD COLUMN "lastErrorAt" TIMESTAMP(3),
    ADD CONSTRAINT "user_model_credentials_healthStatus_check" CHECK ("healthStatus" IN ('unknown', 'healthy', 'degraded', 'invalid', 'cooldown'));

-- AlterTable: which connection and scope paid. No foreign keys, like botId:
-- deleting a connection must not delete or blank spend that really happened.
ALTER TABLE "usage_records"
    ADD COLUMN "credentialId" TEXT,
    ADD COLUMN "limitScopeId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "model_limit_scopes_id_userId_key" ON "model_limit_scopes"("id", "userId");

-- CreateIndex
CREATE INDEX "model_limit_scopes_userId_provider_updatedAt_idx" ON "model_limit_scopes"("userId", "provider", "updatedAt");

-- CreateIndex: one limit set per target and model, the model-less default included.
CREATE UNIQUE INDEX "model_limits_scopeId_modelId_key" ON "model_limits"("scopeId", "modelId") NULLS NOT DISTINCT WHERE "scopeId" IS NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "model_limits_credentialId_modelId_key" ON "model_limits"("credentialId", "modelId") NULLS NOT DISTINCT WHERE "credentialId" IS NOT NULL;

-- CreateIndex
CREATE INDEX "model_limits_userId_scopeId_idx" ON "model_limits"("userId", "scopeId");

-- CreateIndex
CREATE INDEX "model_limits_userId_credentialId_idx" ON "model_limits"("userId", "credentialId");

-- CreateIndex
CREATE INDEX "model_gateway_reservations_userId_credentialId_startedAt_idx" ON "model_gateway_reservations"("userId", "credentialId", "startedAt");

-- CreateIndex
CREATE INDEX "model_gateway_reservations_scopeId_status_startedAt_idx" ON "model_gateway_reservations"("scopeId", "status", "startedAt");

-- CreateIndex
CREATE INDEX "model_gateway_reservations_status_leaseExpiresAt_idx" ON "model_gateway_reservations"("status", "leaseExpiresAt");

-- CreateIndex
CREATE INDEX "model_quota_observations_userId_credentialId_observedAt_idx" ON "model_quota_observations"("userId", "credentialId", "observedAt");

-- CreateIndex
CREATE INDEX "model_quota_observations_userId_scopeId_observedAt_idx" ON "model_quota_observations"("userId", "scopeId", "observedAt");

-- CreateIndex
CREATE INDEX "model_gateway_events_userId_createdAt_idx" ON "model_gateway_events"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "model_gateway_events_credentialId_createdAt_idx" ON "model_gateway_events"("credentialId", "createdAt");

-- CreateIndex
CREATE INDEX "user_model_credentials_userId_poolKey_idx" ON "user_model_credentials"("userId", "poolKey");

-- CreateIndex
CREATE INDEX "user_model_credentials_limitScopeId_idx" ON "user_model_credentials"("limitScopeId");

-- CreateIndex
CREATE INDEX "usage_records_credentialId_createdAt_idx" ON "usage_records"("credentialId", "createdAt");

-- CreateIndex
CREATE INDEX "usage_records_limitScopeId_createdAt_idx" ON "usage_records"("limitScopeId", "createdAt");

-- AddForeignKey
ALTER TABLE "model_limit_scopes" ADD CONSTRAINT "model_limit_scopes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey: deleting a scope unlinks its connections, never deletes them.
-- Single-column on purpose: a composite SET NULL would also null the owner.
ALTER TABLE "user_model_credentials" ADD CONSTRAINT "user_model_credentials_limitScopeId_fkey" FOREIGN KEY ("limitScopeId") REFERENCES "model_limit_scopes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "model_limits" ADD CONSTRAINT "model_limits_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "model_limits" ADD CONSTRAINT "model_limits_scopeId_userId_fkey" FOREIGN KEY ("scopeId", "userId") REFERENCES "model_limit_scopes"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "model_limits" ADD CONSTRAINT "model_limits_credentialId_userId_fkey" FOREIGN KEY ("credentialId", "userId") REFERENCES "user_model_credentials"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "model_gateway_reservations" ADD CONSTRAINT "model_gateway_reservations_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "model_gateway_reservations" ADD CONSTRAINT "model_gateway_reservations_credentialId_userId_fkey" FOREIGN KEY ("credentialId", "userId") REFERENCES "user_model_credentials"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey: deleting a scope unlinks reservations instead of deleting history.
ALTER TABLE "model_gateway_reservations" ADD CONSTRAINT "model_gateway_reservations_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "model_limit_scopes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "model_quota_observations" ADD CONSTRAINT "model_quota_observations_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "model_quota_observations" ADD CONSTRAINT "model_quota_observations_credentialId_userId_fkey" FOREIGN KEY ("credentialId", "userId") REFERENCES "user_model_credentials"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "model_quota_observations" ADD CONSTRAINT "model_quota_observations_scopeId_userId_fkey" FOREIGN KEY ("scopeId", "userId") REFERENCES "model_limit_scopes"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "model_gateway_events" ADD CONSTRAINT "model_gateway_events_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "model_gateway_events" ADD CONSTRAINT "model_gateway_events_credentialId_userId_fkey" FOREIGN KEY ("credentialId", "userId") REFERENCES "user_model_credentials"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "model_gateway_events" ADD CONSTRAINT "model_gateway_events_scopeId_userId_fkey" FOREIGN KEY ("scopeId", "userId") REFERENCES "model_limit_scopes"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: one initial scope per existing connection, so accounts nobody has
-- grouped yet are never merged automatically. Limits stay empty and no pool is
-- formed; the member groups keys of one account or project later, explicitly.
INSERT INTO "model_limit_scopes" ("id", "userId", "provider", "label", "kind", "createdAt", "updatedAt")
SELECT
    'mls_' || md5(c."id"),
    c."userId",
    c."provider",
    c."label",
    'account',
    c."createdAt",
    c."updatedAt"
FROM "user_model_credentials" c
WHERE c."limitScopeId" IS NULL
ON CONFLICT ("id") DO NOTHING;

UPDATE "user_model_credentials" c
SET "limitScopeId" = 'mls_' || md5(c."id")
WHERE c."limitScopeId" IS NULL
  AND EXISTS (
    SELECT 1 FROM "model_limit_scopes" s
    WHERE s."id" = 'mls_' || md5(c."id") AND s."userId" = c."userId"
  );

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "model_limit_scopes" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "model_limits" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "model_gateway_reservations" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "model_quota_observations" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "model_gateway_events" TO rakazo_app;
  END IF;
END $$;

-- Same policies as user_model_credentials: the owner's rows, or a system bypass.
ALTER TABLE "model_limit_scopes" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "model_limit_scopes_tenant" ON "model_limit_scopes"
    USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "model_limit_scopes_system" ON "model_limit_scopes"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "model_limits" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "model_limits_tenant" ON "model_limits"
    USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "model_limits_system" ON "model_limits"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "model_gateway_reservations" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "model_gateway_reservations_tenant" ON "model_gateway_reservations"
    USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "model_gateway_reservations_system" ON "model_gateway_reservations"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "model_quota_observations" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "model_quota_observations_tenant" ON "model_quota_observations"
    USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "model_quota_observations_system" ON "model_quota_observations"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "model_gateway_events" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "model_gateway_events_tenant" ON "model_gateway_events"
    USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "model_gateway_events_system" ON "model_gateway_events"
    USING ((SELECT app_rls_bypass()));
