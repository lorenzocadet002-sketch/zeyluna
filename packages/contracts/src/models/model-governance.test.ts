import { describe, expect, it } from "vitest";
import {
  emptyModelLimits,
  MODEL_GOVERNANCE_DEFAULTS,
  MODEL_LIMIT_DIMENSION_FIELDS,
  ModelCredentialGovernanceSchema,
  ModelCredentialGovernanceUpdateSchema,
  ModelCredentialHealthResetSchema,
  ModelErrorClassificationSchema,
  ModelGatewayEventTypeSchema,
  ModelGovernanceViewSchema,
  ModelLimitDimensionSchema,
  ModelLimitRemoveSchema,
  ModelLimitRuleSchema,
  ModelLimitScopeCreateSchema,
  ModelLimitSetSchema,
  ModelLimitsSchema,
  ModelPoolSchema,
  modelLimitValue,
} from "./model-governance.js";
import { ModelRoleChoiceSchema } from "./model-roles.js";

describe("model governance contracts", () => {
  it("treats every unknown limit as not governed locally, never as zero", () => {
    const limits = emptyModelLimits();
    expect(ModelLimitsSchema.parse(limits)).toEqual(limits);
    for (const dimension of ModelLimitDimensionSchema.options) {
      expect(modelLimitValue(limits, dimension)).toBeNull();
      expect(modelLimitValue(undefined, dimension)).toBeNull();
    }
    expect(Object.keys(MODEL_LIMIT_DIMENSION_FIELDS).sort()).toEqual(
      [...ModelLimitDimensionSchema.options].sort(),
    );
  });

  it("keeps declared dimensions apart, including input and output tokens", () => {
    const limits = ModelLimitsSchema.parse({
      requestsPerSecond: 2,
      requestsPerMinute: 60,
      requestsPerDay: 1_000,
      requestsPerMonth: 20_000,
      inputTokensPerMinute: 100_000,
      outputTokensPerMinute: 20_000,
      totalTokensPerMinute: 120_000,
      tokensPerDay: 5_000_000,
      maxConcurrency: 3,
    });
    expect(modelLimitValue(limits, "requests_per_second")).toBe(2);
    expect(modelLimitValue(limits, "input_tokens_per_minute")).toBe(100_000);
    expect(modelLimitValue(limits, "output_tokens_per_minute")).toBe(20_000);
    expect(modelLimitValue(limits, "concurrency")).toBe(3);
  });

  it("rejects zero, negative and fractional limits", () => {
    for (const value of [0, -1, 1.5]) {
      expect(ModelLimitsSchema.safeParse({ requestsPerMinute: value }).success).toBe(false);
    }
  });

  it("records the source of a limit and the model it applies to", () => {
    const rule = ModelLimitRuleSchema.parse({
      id: "rule-1",
      scopeId: "scope-1",
      credentialId: null,
      modelId: null,
      limits: { requestsPerMinute: null },
      source: "user",
    });
    expect(rule.source).toBe("user");
    expect(ModelLimitRuleSchema.safeParse({ ...rule, source: "guessed" }).success).toBe(false);
  });

  it("only allows explicitly created pools", () => {
    const pool = {
      poolKey: "main",
      provider: "openai",
      modelId: null,
      strategy: MODEL_GOVERNANCE_DEFAULTS.poolStrategy,
      explicit: true,
    };
    expect(ModelPoolSchema.parse(pool)).toEqual(pool);
    expect(ModelPoolSchema.safeParse({ ...pool, explicit: false }).success).toBe(false);
    expect(MODEL_GOVERNANCE_DEFAULTS.crossProviderAutoFailover).toBe(false);
    expect(MODEL_GOVERNANCE_DEFAULTS.localServerConcurrency).toBe(1);
  });

  it("accepts only sanitized provider codes in a classification", () => {
    const classification = {
      errorClass: "rate_limit_temporary",
      status: 429,
      providerCode: "rate_limit_exceeded",
      retryable: true,
      retryAfterMs: 2_000,
    };
    expect(ModelErrorClassificationSchema.parse(classification)).toEqual(classification);
    expect(
      ModelErrorClassificationSchema.safeParse({
        ...classification,
        providerCode: "Bearer fake-secret-value",
      }).success,
    ).toBe(false);
  });

  it("carries no secret in the governance view of a connection", () => {
    const view = ModelGovernanceViewSchema.parse({
      connections: [
        {
          credentialId: "credential-1",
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
        },
      ],
      scopes: [
        {
          id: "scope-1",
          provider: "openai",
          label: "Main account",
          kind: "account",
          region: null,
          endpoint: null,
          resetTimeZone: null,
        },
      ],
      limits: [],
    });
    expect(Object.keys(view.connections[0] ?? {}).sort()).toEqual([
      "cooldownUntil",
      "credentialId",
      "enabled",
      "healthStatus",
      "lastErrorAt",
      "lastErrorCode",
      "lastSuccessAt",
      "lastUsedAt",
      "limitScopeId",
      "poolKey",
      "priority",
      "provider",
      "quotaResetAt",
    ]);
    // A secret-shaped extra field is stripped, never carried through.
    const parsed = ModelCredentialGovernanceSchema.parse({
      ...view.connections[0],
      secretId: "secret-1",
      apiKey: "sk-test",
    });
    expect(parsed).not.toHaveProperty("secretId");
    expect(parsed).not.toHaveProperty("apiKey");
  });

  it("validates governance edits: explicit fields, positive limits, one target", () => {
    expect(
      ModelCredentialGovernanceUpdateSchema.parse({ credentialId: "c1", poolKey: null }),
    ).toEqual({ credentialId: "c1", poolKey: null });
    expect(ModelCredentialGovernanceUpdateSchema.safeParse({ credentialId: "c1" }).success).toBe(
      false,
    );
    expect(
      ModelCredentialGovernanceUpdateSchema.safeParse({ credentialId: "c1", poolKey: "  " })
        .success,
    ).toBe(false);

    const scope = ModelLimitScopeCreateSchema.parse({ provider: "openai", label: "Main" });
    expect(scope.kind).toBe("account");

    expect(
      ModelLimitSetSchema.parse({
        scopeId: "scope-1",
        modelId: null,
        limits: { requestsPerMinute: null, maxConcurrency: 1 },
      }).limits.maxConcurrency,
    ).toBe(1);
    for (const limits of [{ maxConcurrency: 0 }, { requestsPerDay: -5 }, { tokensPerDay: 1.5 }]) {
      expect(ModelLimitSetSchema.safeParse({ scopeId: "s", limits }).success).toBe(false);
    }
    // Both targets, or neither, is refused.
    expect(
      ModelLimitSetSchema.safeParse({ scopeId: "s", credentialId: "c", limits: {} }).success,
    ).toBe(false);
    expect(ModelLimitSetSchema.safeParse({ limits: {} }).success).toBe(false);
    expect(ModelLimitRemoveSchema.safeParse({ credentialId: "c", modelId: null }).success).toBe(
      true,
    );
    expect(ModelLimitRemoveSchema.safeParse({}).success).toBe(false);
  });

  it("activates a pool per choice, explicitly, and deactivates with null", () => {
    const choice = ModelRoleChoiceSchema.parse({
      provider: "openai",
      modelId: "model-a",
      credentialId: "cred-1",
      poolKey: "pool-1",
      poolStrategy: "round_robin",
    });
    expect(choice.poolKey).toBe("pool-1");
    expect(
      ModelRoleChoiceSchema.parse({ provider: "openai", modelId: "m", poolKey: null }).poolKey,
    ).toBeNull();
    // A strategy without a pool, and a pool on hosted credits, are refused.
    expect(
      ModelRoleChoiceSchema.safeParse({
        provider: "openai",
        modelId: "m",
        poolStrategy: "least_used",
      }).success,
    ).toBe(false);
    expect(
      ModelRoleChoiceSchema.safeParse({
        provider: "openai",
        modelId: "m",
        creditOfferingId: "offer-1",
        poolKey: "pool-1",
      }).success,
    ).toBe(false);
    expect(ModelCredentialHealthResetSchema.parse({ credentialId: "c1" }).reason).toBe("manual");
    expect(ModelGatewayEventTypeSchema.options).toContain("failover");
  });
});
