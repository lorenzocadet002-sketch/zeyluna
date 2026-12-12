import { describe, expect, it } from "vitest";
import type { GatewayCounterEntry, GatewayTargetLimits } from "./model-gateway-limits.js";
import {
  emptyGatewayLimits,
  evaluateGatewayAdmission,
  gatewayCalendarWindow,
  gatewayLimitsEmpty,
  gatewayPruneCutoff,
  gatewayUtilization,
  gatewayWindowFloor,
} from "./model-gateway-limits.js";

const NOW = new Date("2026-12-12T10:00:00.000Z");

function entry(overrides: Partial<GatewayCounterEntry> = {}): GatewayCounterEntry {
  return {
    status: "committed",
    credentialId: "cred-1",
    scopeId: "scope-1",
    modelId: "model-a",
    startedAt: new Date(NOW.getTime() - 5_000),
    leaseExpiresAt: null,
    requestCount: 1,
    estimatedInputTokens: 100,
    actualInputTokens: 100,
    reservedOutputTokens: 50,
    actualOutputTokens: 50,
    ...overrides,
  };
}

function scopeLimits(
  limits: Partial<ReturnType<typeof emptyGatewayLimits>>,
  modelId: string | null = null,
): GatewayTargetLimits {
  return {
    target: { kind: "scope", id: "scope-1" },
    modelId,
    limits: { ...emptyGatewayLimits(), ...limits },
  };
}

function admit(overrides: Partial<Parameters<typeof evaluateGatewayAdmission>[0]>) {
  return evaluateGatewayAdmission({
    now: NOW,
    candidate: {
      credentialId: "cred-1",
      scopeId: "scope-1",
      modelId: "model-a",
      estimatedInputTokens: 100,
      reservedOutputTokens: 50,
    },
    limitSets: [],
    entries: [],
    ...overrides,
  });
}

describe("gateway admission", () => {
  it("admits when nothing is governed, however much was used", () => {
    const result = admit({
      limitSets: [scopeLimits({})],
      entries: Array.from({ length: 500 }, () => entry()),
    });
    expect(result).toEqual({ admitted: true });
    expect(gatewayLimitsEmpty([scopeLimits({})])).toBe(true);
  });

  it("slides the per-second and per-minute request windows", () => {
    const recent = entry({ startedAt: new Date(NOW.getTime() - 400) });
    const blocked = admit({
      limitSets: [scopeLimits({ requestsPerSecond: 1 })],
      entries: [recent],
    });
    expect(blocked.admitted).toBe(false);
    if (!blocked.admitted) {
      expect(blocked.blockedBy[0]?.dimension).toBe("requests_per_second");
      expect(blocked.retryAfterMs).toBe(600);
    }
    // One second later the same entry no longer counts.
    expect(
      admit({
        now: new Date(NOW.getTime() + 601),
        limitSets: [scopeLimits({ requestsPerSecond: 1 })],
        entries: [recent],
      }).admitted,
    ).toBe(true);

    const minute = admit({
      limitSets: [scopeLimits({ requestsPerMinute: 2 })],
      entries: [
        entry({ startedAt: new Date(NOW.getTime() - 50_000) }),
        entry({ startedAt: new Date(NOW.getTime() - 10_000) }),
      ],
    });
    expect(minute.admitted).toBe(false);
    if (!minute.admitted) expect(minute.retryAfterMs).toBe(10_000);
  });

  it("counts input, output and total tokens per minute separately", () => {
    const entries = [entry({ actualInputTokens: 900, actualOutputTokens: 90 })];
    const input = admit({
      limitSets: [scopeLimits({ inputTokensPerMinute: 1_000 })],
      entries,
    });
    expect(input.admitted).toBe(true); // 900 + 100 fits exactly
    const output = admit({
      limitSets: [scopeLimits({ outputTokensPerMinute: 100 })],
      entries,
    });
    expect(output.admitted).toBe(false);
    const total = admit({
      limitSets: [scopeLimits({ totalTokensPerMinute: 1_100 })],
      entries,
    });
    expect(total.admitted).toBe(false); // 990 + 150 over
    if (!total.admitted) expect(total.blockedBy[0]?.used).toBe(990);
  });

  it("counts actual usage above the reservation, reducing later capacity", () => {
    const overshot = entry({
      estimatedInputTokens: 100,
      actualInputTokens: 5_000,
      reservedOutputTokens: 50,
      actualOutputTokens: 2_000,
    });
    const result = admit({
      limitSets: [scopeLimits({ totalTokensPerMinute: 6_000 })],
      entries: [overshot],
    });
    expect(result.admitted).toBe(false);
    if (!result.admitted) expect(result.blockedBy[0]?.used).toBe(7_000);
  });

  it("lets one oversized token attempt go alone into an empty window", () => {
    const alone = admit({
      limitSets: [scopeLimits({ outputTokensPerMinute: 10 })],
      entries: [],
    });
    expect(alone.admitted).toBe(true);
    const notAlone = admit({
      limitSets: [scopeLimits({ outputTokensPerMinute: 10 })],
      entries: [entry({ actualOutputTokens: 5 })],
    });
    expect(notAlone.admitted).toBe(false);
  });

  it("applies the model set over the default, completing null dimensions", () => {
    const sets = [
      scopeLimits({ requestsPerMinute: 60, requestsPerDay: 2 }),
      scopeLimits({ requestsPerMinute: 1 }, "model-a"),
    ];
    const entries = [entry()];
    const result = admit({ limitSets: sets, entries });
    expect(result.admitted).toBe(false);
    if (!result.admitted) {
      // Model RPM 1 blocks; the default daily limit of 2 does not yet.
      expect(result.blockedBy.map((blocked) => blocked.dimension)).toEqual(["requests_per_minute"]);
      expect(result.blockedBy[0]?.modelSpecific).toBe(true);
    }
    // Another model's reservations count toward the default, not the model set.
    const otherModel = admit({
      limitSets: sets,
      entries: [entry({ modelId: "model-b" }), entry({ modelId: "model-b" })],
    });
    expect(otherModel.admitted).toBe(false);
    if (!otherModel.admitted) {
      expect(otherModel.blockedBy.map((blocked) => blocked.dimension)).toEqual([
        "requests_per_day",
      ]);
    }
  });

  it("shares scope counters across connections and tightens per connection", () => {
    const shared = admit({
      limitSets: [scopeLimits({ requestsPerMinute: 1 })],
      entries: [entry({ credentialId: "cred-2" })],
    });
    expect(shared.admitted).toBe(false);
    const credentialSet: GatewayTargetLimits = {
      target: { kind: "credential", id: "cred-1" },
      modelId: null,
      limits: { ...emptyGatewayLimits(), requestsPerMinute: 1 },
    };
    const own = admit({ limitSets: [credentialSet], entries: [entry()] });
    expect(own.admitted).toBe(false);
    const other = admit({
      limitSets: [credentialSet],
      entries: [entry({ credentialId: "cred-2" })],
    });
    expect(other.admitted).toBe(true);
  });

  it("holds concurrency by lease and frees it when the lease lapses", () => {
    const holder = entry({
      status: "reserved",
      actualInputTokens: null,
      actualOutputTokens: null,
      leaseExpiresAt: new Date(NOW.getTime() + 60_000),
    });
    const blocked = admit({
      limitSets: [scopeLimits({ maxConcurrency: 1 })],
      entries: [holder],
    });
    expect(blocked.admitted).toBe(false);
    if (!blocked.admitted) expect(blocked.blockedBy[0]?.dimension).toBe("concurrency");

    const lapsed = admit({
      now: new Date(NOW.getTime() + 60_001),
      limitSets: [scopeLimits({ maxConcurrency: 1 })],
      entries: [holder],
    });
    expect(lapsed.admitted).toBe(true);

    // An expired reservation still counts requests: it may have been sent.
    const expired = entry({ status: "expired", startedAt: new Date(NOW.getTime() - 1_000) });
    const counted = admit({
      limitSets: [scopeLimits({ requestsPerMinute: 1 })],
      entries: [expired],
    });
    expect(counted.admitted).toBe(false);
    // A released one counts nothing.
    const released = entry({ status: "released", startedAt: new Date(NOW.getTime() - 1_000) });
    expect(
      admit({ limitSets: [scopeLimits({ requestsPerMinute: 1 })], entries: [released] }).admitted,
    ).toBe(true);
  });

  it("applies the local-server concurrency default only when identified local", () => {
    const holder = entry({
      status: "reserved",
      scopeId: null,
      leaseExpiresAt: new Date(NOW.getTime() + 60_000),
    });
    const local = admit({
      candidate: {
        credentialId: "cred-1",
        scopeId: null,
        modelId: "model-a",
        estimatedInputTokens: 10,
        reservedOutputTokens: 10,
      },
      entries: [holder],
      localServer: true,
    });
    expect(local.admitted).toBe(false);
    const remote = admit({ entries: [holder], localServer: false });
    expect(remote.admitted).toBe(true);
    // A declared concurrency replaces the default.
    const declared = admit({
      limitSets: [
        {
          target: { kind: "credential", id: "cred-1" },
          modelId: null,
          limits: { ...emptyGatewayLimits(), maxConcurrency: 2 },
        },
      ],
      entries: [holder],
      localServer: true,
    });
    expect(declared.admitted).toBe(true);
  });

  it("blocks during cooldown and marks a long one as hard quota", () => {
    const short = admit({ cooldownUntil: new Date(NOW.getTime() + 30_000) });
    expect(short.admitted).toBe(false);
    if (!short.admitted) {
      expect(short.blockedBy[0]?.dimension).toBe("cooldown");
      expect(short.blockedBy[0]?.hardQuota).toBe(false);
      expect(short.retryAfterMs).toBe(30_000);
    }
    const long = admit({ cooldownUntil: new Date(NOW.getTime() + 3_600_000) });
    if (!long.admitted) expect(long.blockedBy[0]?.hardQuota).toBe(true);
  });
});

describe("gateway calendar windows", () => {
  it("uses the scope reset time zone for the day window", () => {
    // 10:00 UTC is 23:00 the same day in Auckland (UTC+13 in December).
    const window = gatewayCalendarWindow(NOW, "Pacific/Auckland", "day");
    expect(window.start.toISOString()).toBe("2026-12-11T11:00:00.000Z");
    expect(window.end.toISOString()).toBe("2026-12-12T11:00:00.000Z");
    // An entry from the previous Auckland day does not count.
    const yesterday = entry({ startedAt: new Date("2026-12-11T10:59:00.000Z") });
    const result = admit({
      limitSets: [scopeLimits({ requestsPerDay: 1 })],
      entries: [yesterday],
      resetTimeZone: "Pacific/Auckland",
    });
    expect(result.admitted).toBe(true);
    const today = entry({ startedAt: new Date("2026-12-11T11:00:00.000Z") });
    const blocked = admit({
      limitSets: [scopeLimits({ requestsPerDay: 1 })],
      entries: [today],
      resetTimeZone: "Pacific/Auckland",
    });
    expect(blocked.admitted).toBe(false);
    if (!blocked.admitted) {
      expect(blocked.blockedBy[0]?.hardQuota).toBe(true);
      expect(blocked.blockedBy[0]?.resetAt?.toISOString()).toBe("2026-12-12T11:00:00.000Z");
    }
  });

  it("handles DST and half-hour zones, and falls back to UTC when invalid", () => {
    // US spring forward 2026-03-08: the New York day is 23 hours.
    const spring = gatewayCalendarWindow(
      new Date("2026-03-08T12:00:00.000Z"),
      "America/New_York",
      "day",
    );
    expect(spring.start.toISOString()).toBe("2026-03-08T05:00:00.000Z");
    expect(spring.end.toISOString()).toBe("2026-03-09T04:00:00.000Z");
    const kathmandu = gatewayCalendarWindow(NOW, "Asia/Kathmandu", "day");
    expect(kathmandu.start.toISOString()).toBe("2026-12-11T18:15:00.000Z");
    const invalid = gatewayCalendarWindow(NOW, "Not/AZone", "day");
    expect(invalid.start.toISOString()).toBe("2026-12-12T00:00:00.000Z");
  });

  it("windows the month by calendar and honors a known provider reset", () => {
    const month = gatewayCalendarWindow(NOW, "UTC", "month");
    expect(month.start.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(month.end.toISOString()).toBe("2027-01-01T00:00:00.000Z");

    const resetAt = new Date("2026-12-20T00:00:00.000Z");
    const beforeResetWindow = entry({ startedAt: new Date("2026-11-19T23:00:00.000Z") });
    const result = admit({
      limitSets: [scopeLimits({ requestsPerMonth: 1 })],
      entries: [beforeResetWindow],
      knownResets: [{ dimension: "requests_per_month", resetAt }],
    });
    // The provider window started 2026-11-20, so the older entry is outside.
    expect(result.admitted).toBe(true);
    const inside = admit({
      limitSets: [scopeLimits({ requestsPerMonth: 1 })],
      entries: [entry({ startedAt: new Date("2026-11-21T00:00:00.000Z") })],
      knownResets: [{ dimension: "requests_per_month", resetAt }],
    });
    expect(inside.admitted).toBe(false);
    if (!inside.admitted)
      expect(inside.blockedBy[0]?.resetAt?.toISOString()).toBe(resetAt.toISOString());
  });

  it("bounds the fetch floor and the prune cutoff past the widest window", () => {
    expect(gatewayWindowFloor(NOW, "UTC").toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(gatewayPruneCutoff(NOW).getTime()).toBe(NOW.getTime() - 35 * 86_400_000);
  });
});

describe("gateway utilization", () => {
  it("reports the most constraining declared limit, null when ungoverned", () => {
    const input = {
      now: NOW,
      candidate: {
        credentialId: "cred-1",
        scopeId: "scope-1",
        modelId: "model-a",
        estimatedInputTokens: 0,
        reservedOutputTokens: 0,
      },
      entries: [entry(), entry(), entry()],
    };
    expect(gatewayUtilization({ ...input, limitSets: [] })).toEqual({
      ratio: null,
      dimension: null,
    });
    expect(
      gatewayUtilization({
        ...input,
        limitSets: [scopeLimits({ requestsPerMinute: 10, totalTokensPerMinute: 600 })],
      }),
    ).toEqual({ ratio: 0.75, dimension: "total_tokens_per_minute" });
  });
});
