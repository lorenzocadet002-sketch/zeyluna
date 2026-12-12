import type { ModelCredentialGovernance } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  applyModelGovernanceDraft,
  constrainingUsageRow,
  emptyModelGovernanceDraft,
  governanceInstantState,
  modelChoiceWithPool,
  modelConnectionState,
  modelConnectionTestKind,
  modelExecutionPlace,
  modelLimitFieldValues,
  modelPoolOptions,
  modelProviderState,
  modelUsageDisplayRows,
  parseModelLimitFields,
  parseModelPoolKey,
  parseModelPriority,
  remoteSwitchNeedsWarning,
} from "./model-governance-form.js";

const governance = (over: Partial<ModelCredentialGovernance> = {}): ModelCredentialGovernance => ({
  credentialId: "c1",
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
  ...over,
});

describe("modelExecutionPlace", () => {
  it("places local servers, LAN servers and providers by address", () => {
    expect(
      modelExecutionPlace({ provider: "openai-compatible", baseUrl: "http://127.0.0.1:11434/v1" }),
    ).toBe("this_computer");
    expect(
      modelExecutionPlace({ provider: "openai-compatible", baseUrl: "http://localhost:8000/v1" }),
    ).toBe("this_computer");
    expect(
      modelExecutionPlace({
        provider: "openai-compatible",
        baseUrl: "http://192.168.1.20:11434/v1",
      }),
    ).toBe("local_network");
    expect(
      modelExecutionPlace({ provider: "openai-compatible", baseUrl: "http://nas.local:8000/v1" }),
    ).toBe("local_network");
    expect(
      modelExecutionPlace({
        provider: "openai-compatible",
        baseUrl: "https://api.cohere.ai/compatibility/v1",
      }),
    ).toBe("provider");
    expect(modelExecutionPlace({ provider: "openai" })).toBe("provider");
    expect(modelExecutionPlace({ provider: "claude-cli", authKind: "cli" })).toBe("this_computer");
    expect(modelExecutionPlace({ provider: "openai-compatible", presetGroup: "local" })).toBe(
      "this_computer",
    );
  });

  it("warns only when work leaves this computer or network for a provider", () => {
    expect(remoteSwitchNeedsWarning("this_computer", "provider")).toBe(true);
    expect(remoteSwitchNeedsWarning("local_network", "provider")).toBe(true);
    expect(remoteSwitchNeedsWarning("provider", "provider")).toBe(false);
    expect(remoteSwitchNeedsWarning("this_computer", "local_network")).toBe(false);
    expect(remoteSwitchNeedsWarning(null, "provider")).toBe(false);
  });
});

describe("connection and provider state", () => {
  const now = new Date("2026-12-12T10:00:00.000Z");
  it("reads health, cooldown and disabled honestly", () => {
    expect(modelConnectionState(governance({ healthStatus: "healthy" }), now)).toBe("connected");
    expect(modelConnectionState(governance({ healthStatus: "invalid" }), now)).toBe("invalid");
    expect(
      modelConnectionState(governance({ cooldownUntil: "2026-12-12T10:05:00.000Z" }), now),
    ).toBe("cooldown");
    expect(
      modelConnectionState(governance({ cooldownUntil: "2026-12-12T09:55:00.000Z" }), now),
    ).toBe("unknown");
    expect(modelConnectionState(governance({ enabled: false, healthStatus: "healthy" }), now)).toBe(
      "disabled",
    );
    expect(modelConnectionState(undefined, now)).toBe("unknown");
  });
  it("aggregates a provider card to its worst connection", () => {
    expect(modelProviderState(0, [], now)).toBe("not_connected");
    expect(
      modelProviderState(
        2,
        [
          governance({ healthStatus: "healthy" }),
          governance({ credentialId: "c2", healthStatus: "degraded" }),
        ],
        now,
      ),
    ).toBe("degraded");
    expect(modelProviderState(1, [], now)).toBe("unknown");
  });
});

describe("limit fields", () => {
  it("treats empty as not governed and rejects invalid values", () => {
    const parsed = parseModelLimitFields({ requestsPerMinute: " 60 ", maxConcurrency: "1" });
    expect(parsed.limits.requestsPerMinute).toBe(60);
    expect(parsed.limits.requestsPerDay).toBeNull();
    expect(parsed.empty).toBe(false);
    expect(parseModelLimitFields({}).empty).toBe(true);
    const bad = parseModelLimitFields({
      requestsPerMinute: "0",
      totalTokensPerMinute: "1.5",
      requestsPerDay: "-3",
      maxConcurrency: "9999999999",
    });
    expect(bad.errors).toEqual({
      requestsPerMinute: "invalid",
      totalTokensPerMinute: "invalid",
      requestsPerDay: "invalid",
      maxConcurrency: "too_large",
    });
    expect(modelLimitFieldValues({ requestsPerMinute: 60 }).requestsPerMinute).toBe("60");
    expect(modelLimitFieldValues(null).maxConcurrency).toBe("");
  });
});

describe("usage display rows", () => {
  it("merges declared limits, provider observations and sources", () => {
    const rows = modelUsageDisplayRows({
      credentialId: "c1",
      scopeId: "s1",
      usage: [
        {
          credentialId: "c1",
          scopeId: null,
          modelId: null,
          dimension: "requests_per_minute",
          used: 30,
          limit: null,
          remaining: null,
          resetAt: null,
          source: "estimated",
          observedAt: "2026-12-12T10:00:00.000Z",
        },
        {
          credentialId: null,
          scopeId: "s1",
          modelId: null,
          dimension: "requests_per_day",
          used: 900,
          limit: 1000,
          remaining: 100,
          resetAt: "2026-12-13T00:00:00.000Z",
          source: "provider",
          observedAt: "2026-12-12T10:00:00.000Z",
        },
        {
          credentialId: "other",
          scopeId: null,
          modelId: null,
          dimension: "concurrency",
          used: 9,
          limit: null,
          remaining: null,
          resetAt: null,
          source: "estimated",
          observedAt: "2026-12-12T10:00:00.000Z",
        },
      ],
      limits: [
        {
          id: "l1",
          scopeId: "s1",
          credentialId: null,
          modelId: null,
          limits: { requestsPerMinute: 60, maxConcurrency: 2 },
          source: "user",
        },
      ],
    });
    expect(rows.map((row) => row.dimension)).toEqual([
      "requests_per_minute",
      "requests_per_day",
      "concurrency",
    ]);
    expect(rows[0]).toMatchObject({
      used: 30,
      limit: 60,
      remaining: 30,
      source: "declared",
      ratio: 0.5,
    });
    expect(rows[1]).toMatchObject({ source: "provider", remaining: 100 });
    expect(rows[2]).toMatchObject({ used: null, limit: 2, source: "declared" });
    expect(constrainingUsageRow(rows)?.dimension).toBe("requests_per_day");
  });

  it("formats cooldown and reset instants by direction", () => {
    const now = new Date("2026-12-12T10:00:00.000Z");
    expect(governanceInstantState("2026-12-12T10:05:00.000Z", now)).toEqual({
      kind: "future",
      ms: 300_000,
    });
    expect(governanceInstantState("2026-12-12T09:00:00.000Z", now).kind).toBe("past");
    expect(governanceInstantState(null, now).kind).toBe("none");
  });
});

describe("pools and test kind", () => {
  it("lists explicit pools and keeps the pin when activating one", () => {
    const connections = [
      governance({ poolKey: "main" }),
      governance({ credentialId: "c2", poolKey: "main" }),
      governance({ credentialId: "c3", provider: "anthropic", poolKey: "other" }),
    ];
    expect(modelPoolOptions(connections, "openai")).toEqual([{ poolKey: "main", members: 2 }]);
    const choice = { provider: "openai", modelId: "m", credentialId: "c1" };
    expect(modelChoiceWithPool(choice, "main", "least_used")).toEqual({
      ...choice,
      poolKey: "main",
      poolStrategy: "least_used",
    });
    expect(
      modelChoiceWithPool({ ...choice, poolKey: "main", poolStrategy: "least_used" }, null),
    ).toEqual({ ...choice, poolKey: null, poolStrategy: null });
    expect(parseModelPoolKey("  main ")).toBe("main");
    expect(parseModelPoolKey("")).toBeNull();
    expect(parseModelPoolKey("x".repeat(129))).toBeUndefined();
    expect(parseModelPriority("-2")).toBe(-2);
    expect(parseModelPriority("1.5")).toBeUndefined();
  });

  it("never tests by spending silently", () => {
    expect(modelConnectionTestKind({ provider: "openai-compatible" })).toBe("compatible_probe");
    expect(
      modelConnectionTestKind({ provider: "openrouter", catalogProbe: true, hasTypedKey: true }),
    ).toBe("catalog_probe");
    expect(modelConnectionTestKind({ provider: "openrouter", catalogProbe: true })).toBe(
      "needs_typed_key",
    );
    expect(modelConnectionTestKind({ provider: "anthropic" })).toBe("model_call_confirmation");
    expect(modelConnectionTestKind({ provider: "claude-cli", authKind: "cli" })).toBe("cli_probe");
  });
});

describe("governance draft for a second key", () => {
  it("groups into a new scope and pool with limits, or leaves the key alone", async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const send = async (proc: string, input: Record<string, unknown>) => {
      calls.push([proc, input]);
      return { id: "scope-1" };
    };
    const draft = {
      ...emptyModelGovernanceDraft(),
      label: "Second key",
      scopeId: "new",
      scopeLabel: "Main account",
      poolKey: "main",
      fields: { ...emptyModelGovernanceDraft().fields, requestsPerMinute: "60" },
    };
    await applyModelGovernanceDraft(send, {
      credentialId: "c2",
      provider: "openai",
      draft,
    });
    expect(calls.map(([proc]) => proc)).toEqual([
      "models/rename",
      "models/governance/createScope",
      "models/governance/updateConnection",
      "models/governance/setLimit",
    ]);
    expect(calls[2]?.[1]).toMatchObject({ limitScopeId: "scope-1", poolKey: "main" });
    expect(calls[3]?.[1]).toMatchObject({ scopeId: "scope-1", limits: { requestsPerMinute: 60 } });

    calls.length = 0;
    await applyModelGovernanceDraft(send, {
      credentialId: "c3",
      provider: "openai",
      draft: emptyModelGovernanceDraft(),
    });
    expect(calls).toEqual([]);
  });
});
