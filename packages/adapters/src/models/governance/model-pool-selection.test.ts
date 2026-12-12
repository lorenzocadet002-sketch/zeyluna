import { describe, expect, it } from "vitest";
import type { ModelPoolCandidate } from "./model-pool-selection.js";
import {
  modelPoolAuthKind,
  poolCandidateMatchesAnchor,
  sameModelPoolScope,
  selectModelPoolCandidates,
} from "./model-pool-selection.js";

const NOW = new Date("2027-01-30T12:00:00.000Z");

function candidate(overrides: Partial<ModelPoolCandidate> = {}): ModelPoolCandidate {
  return {
    credentialId: "cred-a",
    provider: "openai",
    poolKey: "pool-1",
    priority: 0,
    enabled: true,
    healthStatus: "healthy",
    cooldownUntil: null,
    quotaResetAt: null,
    limitScopeId: "scope-a",
    utilization: null,
    lastUsedAt: null,
    ...overrides,
  };
}

function select(candidates: ModelPoolCandidate[], extra: object = {}) {
  return selectModelPoolCandidates({
    poolKey: "pool-1",
    provider: "openai",
    now: NOW,
    candidates,
    ...extra,
  });
}

const ids = (selection: ReturnType<typeof select>) =>
  selection.ordered.map((entry) => entry.credentialId);

describe("model pool selection", () => {
  it("defaults to priority, then least constraining utilization, then least recently used", () => {
    const selection = select([
      candidate({ credentialId: "low-priority", priority: 1, utilization: 0 }),
      candidate({
        credentialId: "busy",
        priority: 5,
        utilization: 0.9,
        lastUsedAt: new Date(NOW.getTime() - 60_000),
      }),
      candidate({
        credentialId: "recent",
        priority: 5,
        utilization: 0.2,
        lastUsedAt: new Date(NOW.getTime() - 1_000),
      }),
      candidate({
        credentialId: "idle",
        priority: 5,
        utilization: 0.2,
        lastUsedAt: new Date(NOW.getTime() - 120_000),
      }),
    ]);
    expect(ids(selection)).toEqual(["idle", "recent", "busy", "low-priority"]);
  });

  it("supports priority strict, round-robin and least used, deterministically", () => {
    const pool = [
      candidate({
        credentialId: "b",
        priority: 1,
        utilization: 0.1,
        lastUsedAt: new Date(NOW.getTime() - 1_000),
      }),
      candidate({
        credentialId: "a",
        priority: 9,
        utilization: 0.8,
        lastUsedAt: new Date(NOW.getTime() - 5_000),
      }),
      candidate({
        credentialId: "c",
        priority: 1,
        utilization: 0.1,
        lastUsedAt: new Date(NOW.getTime() - 9_000),
      }),
    ];
    expect(ids(select(pool, { strategy: "priority_strict" }))).toEqual(["a", "c", "b"]);
    expect(ids(select(pool, { strategy: "round_robin" }))).toEqual(["c", "a", "b"]);
    expect(ids(select(pool, { strategy: "least_used" }))).toEqual(["c", "b", "a"]);
    // Identical inputs in another order select identically.
    expect(ids(select([...pool].reverse(), { strategy: "least_used" }))).toEqual(["c", "b", "a"]);
  });

  it("filters disabled, invalid, cooldown, incompatible and subscription members", () => {
    const selection = select([
      candidate({ credentialId: "ok" }),
      candidate({ credentialId: "off", enabled: false }),
      candidate({ credentialId: "bad-key", healthStatus: "invalid" }),
      candidate({
        credentialId: "cooling",
        healthStatus: "cooldown",
        cooldownUntil: new Date(NOW.getTime() + 60_000),
      }),
      candidate({ credentialId: "quota", healthStatus: "cooldown", cooldownUntil: null }),
      candidate({ credentialId: "wrong-model", modelCompatible: false }),
      candidate({ credentialId: "plan", authKind: "oauth" }),
      candidate({ credentialId: "elsewhere", poolKey: "pool-2" }),
      candidate({ credentialId: "other-provider", provider: "anthropic" }),
    ]);
    expect(ids(selection)).toEqual(["ok"]);
    expect(
      Object.fromEntries(selection.excluded.map((entry) => [entry.credentialId, entry.reason])),
    ).toEqual({
      off: "disabled",
      "bad-key": "invalid",
      cooling: "cooldown",
      quota: "cooldown_needs_action",
      "wrong-model": "model_incompatible",
      plan: "subscription_auth",
      elsewhere: "not_in_pool",
      "other-provider": "other_provider",
    });
    expect(selection.earliestRetryAt).toEqual(new Date(NOW.getTime() + 60_000));
  });

  it("excludes tried keys and keys sharing a cooled-down scope", () => {
    const selection = select(
      [
        candidate({ credentialId: "tried" }),
        candidate({
          credentialId: "sibling",
          scopeCooldownUntil: new Date(NOW.getTime() + 30_000),
        }),
        candidate({ credentialId: "distinct", limitScopeId: "scope-b" }),
      ],
      { excludeCredentialIds: new Set(["tried"]) },
    );
    expect(ids(selection)).toEqual(["distinct"]);
    expect(selection.excluded.map((entry) => entry.reason)).toEqual([
      "already_tried",
      "scope_cooldown",
    ]);
  });

  it("re-enters a cooled-down key progressively, behind healthy keys", () => {
    const selection = select([
      candidate({
        credentialId: "recovering",
        priority: 99,
        healthStatus: "cooldown",
        cooldownUntil: new Date(NOW.getTime() - 1_000),
      }),
      candidate({ credentialId: "healthy", priority: 0 }),
    ]);
    expect(ids(selection)).toEqual(["healthy", "recovering"]);
    expect(selection.ordered[1]?.halfOpen).toBe(true);
    expect(selection.ordered[0]?.halfOpen).toBe(false);
  });

  it("knows shared scopes from distinct ones", () => {
    expect(sameModelPoolScope(candidate(), candidate({ credentialId: "x" }))).toBe(true);
    expect(
      sameModelPoolScope(candidate(), candidate({ credentialId: "x", limitScopeId: "scope-b" })),
    ).toBe(false);
    expect(
      sameModelPoolScope(
        candidate({ limitScopeId: null }),
        candidate({ credentialId: "x", limitScopeId: null }),
      ),
    ).toBe(false);
  });

  it("matches anchor auth and endpoint identity, never subscriptions", () => {
    const anchor = { authKind: "api_key" as const, region: "eu", projectId: "p1" };
    expect(
      poolCandidateMatchesAnchor(anchor, { authKind: "api_key", region: "eu", projectId: "p1" }),
    ).toBe(true);
    expect(
      poolCandidateMatchesAnchor(anchor, { authKind: "api_key", region: "us", projectId: "p1" }),
    ).toBe(false);
    expect(
      poolCandidateMatchesAnchor(anchor, { authKind: "oauth", region: "eu", projectId: "p1" }),
    ).toBe(false);
    const local = { authKind: "openai_compatible" as const, baseUrl: "http://127.0.0.1:11434/v1/" };
    expect(
      poolCandidateMatchesAnchor(local, {
        authKind: "openai_compatible",
        baseUrl: "http://127.0.0.1:11434/v1",
      }),
    ).toBe(true);
    expect(
      poolCandidateMatchesAnchor(local, {
        authKind: "openai_compatible",
        baseUrl: "http://127.0.0.1:8000/v1",
      }),
    ).toBe(false);
    expect(modelPoolAuthKind({ provider: "openai", oauth: {} })).toBe("oauth");
    expect(modelPoolAuthKind({ provider: "openai-compatible" })).toBe("openai_compatible");
    expect(modelPoolAuthKind({ provider: "openai", apiKey: "k" })).toBe("api_key");
  });
});
