import type { ModelLimitDimension, ModelLimits } from "@rakazo/contracts";
import { emptyModelLimits, modelLimitValue } from "@rakazo/contracts";
import { instantOfWallTime, validTimezoneOrUtc, wallTime } from "../primitives/time.js";

/**
 * Pure admission logic for the model gateway reservation engine.
 *
 * One HTTP attempt reserves 1 request, an estimated input-token count and a
 * planned output-token ceiling before it is sent, then settles with the usage
 * the provider reported. This module decides, from the declared limit sets
 * and the reservations already counted, whether a candidate attempt fits now
 * or must wait, and for how long. It performs no I/O: the Postgres store in
 * `@rakazo/db` runs it inside a transaction under advisory locks so API and
 * worker processes share one counter, and tests run it against a serialized
 * in-memory store. Both paths share this exact decision code.
 *
 * Rules, as agreed for the governance lots:
 * - A `null` dimension is not governed locally. It never blocks, and no
 *   provider limit is invented to fill it.
 * - Limit sets apply per target (a shared scope, or one connection) and per
 *   model. For one dimension, a model-specific value wins over the target's
 *   default value, and a dimension the model set leaves `null` falls back to
 *   the default ("the model limit completes the scope default"). Scope and
 *   connection sets both apply: a connection set only ever tightens.
 * - Counting follows the set that supplied the value: a model-specific value
 *   counts only that model's reservations on the target; a default value
 *   counts every model's reservations on the target.
 * - Second and minute windows slide. Day and month windows are calendar
 *   windows in the scope's reset time zone (UTC when none is known), unless
 *   a provider reset instant is known for that dimension, in which case the
 *   window ends at that reset and starts one day (or one calendar month)
 *   before it.
 * - A settled reservation counts its actual tokens; an in-flight one counts
 *   its estimate and reserved ceiling. Overshoot is therefore recorded, not
 *   rewritten: actual usage above the reservation reduces later capacity.
 * - Released reservations (never sent) count nothing. Expired ones (lease
 *   lapsed, process presumed dead) no longer hold concurrency, but still
 *   count requests and tokens in their windows: the attempt may have reached
 *   the provider, and under-counting would break the declared limit.
 * - A single attempt whose token estimate alone exceeds a token limit is
 *   admitted into an empty window and goes alone, like the local token
 *   pacer: refusing it would block the connection forever, since the planned
 *   output ceiling is often our own generous default. Request and
 *   concurrency limits are strict; a candidate is always 1 request.
 */

type GatewayReservationStatus = "reserved" | "committed" | "released" | "expired";

/** One stored reservation, projected to what admission counting needs. */
export interface GatewayCounterEntry {
  status: GatewayReservationStatus;
  credentialId: string;
  scopeId: string | null;
  modelId: string;
  startedAt: Date;
  /** Concurrency lease expiry; null only on rows written before leases. */
  leaseExpiresAt: Date | null;
  requestCount: number;
  estimatedInputTokens: number | null;
  actualInputTokens: number | null;
  reservedOutputTokens: number | null;
  actualOutputTokens: number | null;
}

/** The limit sets declared on one target, for one model and as its default. */
export interface GatewayTargetLimits {
  target: { kind: "scope" | "credential"; id: string };
  /** Set for the model's own model; null is the target default. */
  modelId: string | null;
  limits: ModelLimits;
}

/** What one candidate attempt would add to every window. */
interface GatewayCandidate {
  credentialId: string;
  scopeId: string | null;
  modelId: string;
  estimatedInputTokens: number;
  reservedOutputTokens: number;
}

/** A provider reset instant known for one dimension, from response headers. */
export interface GatewayKnownReset {
  dimension: ModelLimitDimension;
  resetAt: Date;
}

export interface GatewayBlockedDimension {
  dimension: ModelLimitDimension | "cooldown";
  target: { kind: "scope" | "credential"; id: string };
  /** True when the value came from the model-specific set, not the default. */
  modelSpecific: boolean;
  limit: number;
  /** Counted usage in the window before this candidate. */
  used: number;
  /** What this candidate would add. */
  candidate: number;
  /** Earliest delay after which this dimension may admit, in ms. */
  retryAfterMs: number;
  /** Window end, when the window has one (day, month, cooldown). */
  resetAt: Date | null;
  /**
   * A hard quota: waiting inside a run cannot help (a day/month window or a
   * long cooldown), so the caller fails cleanly instead of parking.
   */
  hardQuota: boolean;
}

type GatewayAdmission =
  | { admitted: true }
  | { admitted: false; blockedBy: GatewayBlockedDimension[]; retryAfterMs: number };

interface GatewayAdmissionInput {
  now: Date;
  candidate: GatewayCandidate;
  /** Every set that applies: scope default/model, connection default/model. */
  limitSets: readonly GatewayTargetLimits[];
  /** Reservations that may count; the store bounds them to the widest window. */
  entries: readonly GatewayCounterEntry[];
  /** IANA zone for day/month resets; null or invalid means UTC. */
  resetTimeZone?: string | null;
  /** Provider resets already observed for this scope/connection. */
  knownResets?: readonly GatewayKnownReset[];
  /** The connection is in provider cooldown until this instant, when set. */
  cooldownUntil?: Date | null;
  /**
   * The attempt targets a reliably identified local server (local preset or
   * loopback endpoint, or a `local_server` scope): the agreed default of one
   * request at a time applies unless a declared concurrency says otherwise.
   */
  localServer?: boolean;
  /** Default local concurrency; defaults to the governance contract value. */
  localServerConcurrency?: number;
}

const SECOND_MS = 1_000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** Dimensions whose candidate amount is tokens, eligible to go alone. */
const TOKEN_DIMENSIONS = new Set<ModelLimitDimension>([
  "input_tokens_per_minute",
  "output_tokens_per_minute",
  "total_tokens_per_minute",
  "tokens_per_day",
]);

const DIMENSIONS: readonly ModelLimitDimension[] = [
  "requests_per_second",
  "requests_per_minute",
  "requests_per_day",
  "requests_per_month",
  "input_tokens_per_minute",
  "output_tokens_per_minute",
  "total_tokens_per_minute",
  "tokens_per_day",
  "concurrency",
];

function entryInputTokens(entry: GatewayCounterEntry): number {
  return entry.actualInputTokens ?? entry.estimatedInputTokens ?? 0;
}

function entryOutputTokens(entry: GatewayCounterEntry): number {
  return entry.actualOutputTokens ?? entry.reservedOutputTokens ?? 0;
}

/** What one entry adds to one dimension. Concurrency is counted separately. */
function entryAmount(entry: GatewayCounterEntry, dimension: ModelLimitDimension): number {
  switch (dimension) {
    case "requests_per_second":
    case "requests_per_minute":
    case "requests_per_day":
    case "requests_per_month":
      return entry.requestCount;
    case "input_tokens_per_minute":
      return entryInputTokens(entry);
    case "output_tokens_per_minute":
      return entryOutputTokens(entry);
    case "total_tokens_per_minute":
    case "tokens_per_day":
      return entryInputTokens(entry) + entryOutputTokens(entry);
    case "concurrency":
      return 1;
  }
}

function candidateAmount(candidate: GatewayCandidate, dimension: ModelLimitDimension): number {
  switch (dimension) {
    case "requests_per_second":
    case "requests_per_minute":
    case "requests_per_day":
    case "requests_per_month":
    case "concurrency":
      return 1;
    case "input_tokens_per_minute":
      return candidate.estimatedInputTokens;
    case "output_tokens_per_minute":
      return candidate.reservedOutputTokens;
    case "total_tokens_per_minute":
    case "tokens_per_day":
      return candidate.estimatedInputTokens + candidate.reservedOutputTokens;
  }
}

/** Calendar day/month window containing `now` in `timeZone`, as instants. */
export function gatewayCalendarWindow(
  now: Date,
  timeZone: string | null | undefined,
  unit: "day" | "month",
): { start: Date; end: Date } {
  const zone = validTimezoneOrUtc(timeZone ?? "UTC");
  const wall = new Date(wallTime(now.getTime(), zone));
  const startWall =
    unit === "day"
      ? Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate())
      : Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), 1);
  const endWall =
    unit === "day"
      ? startWall + DAY_MS
      : Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth() + 1, 1);
  return {
    start: new Date(instantOfWallTime(startWall, zone)),
    end: new Date(instantOfWallTime(endWall, zone)),
  };
}

interface DimensionWindow {
  /** Entries starting at or after this instant count. */
  startMs: number;
  /** Window length for sliding windows; null for calendar windows. */
  slidingMs: number | null;
  resetAt: Date | null;
  hardQuota: boolean;
}

function dimensionWindow(
  dimension: ModelLimitDimension,
  now: Date,
  timeZone: string | null | undefined,
  knownResets: readonly GatewayKnownReset[],
): DimensionWindow {
  const nowMs = now.getTime();
  switch (dimension) {
    case "requests_per_second":
      return { startMs: nowMs - SECOND_MS, slidingMs: SECOND_MS, resetAt: null, hardQuota: false };
    case "requests_per_minute":
    case "input_tokens_per_minute":
    case "output_tokens_per_minute":
    case "total_tokens_per_minute":
      return { startMs: nowMs - MINUTE_MS, slidingMs: MINUTE_MS, resetAt: null, hardQuota: false };
    case "requests_per_day":
    case "tokens_per_day": {
      const known = knownResets.find(
        (reset) => reset.dimension === dimension && reset.resetAt.getTime() > nowMs,
      );
      if (known) {
        return {
          startMs: known.resetAt.getTime() - DAY_MS,
          slidingMs: null,
          resetAt: known.resetAt,
          hardQuota: true,
        };
      }
      const window = gatewayCalendarWindow(now, timeZone, "day");
      return {
        startMs: window.start.getTime(),
        slidingMs: null,
        resetAt: window.end,
        hardQuota: true,
      };
    }
    case "requests_per_month": {
      const known = knownResets.find(
        (reset) => reset.dimension === dimension && reset.resetAt.getTime() > nowMs,
      );
      if (known) {
        // One calendar month before the reset, in the reset zone.
        const zone = validTimezoneOrUtc(timeZone ?? "UTC");
        const wall = new Date(wallTime(known.resetAt.getTime(), zone));
        const startWall = Date.UTC(
          wall.getUTCFullYear(),
          wall.getUTCMonth() - 1,
          wall.getUTCDate(),
        );
        return {
          startMs: instantOfWallTime(startWall, zone),
          slidingMs: null,
          resetAt: known.resetAt,
          hardQuota: true,
        };
      }
      const window = gatewayCalendarWindow(now, timeZone, "month");
      return {
        startMs: window.start.getTime(),
        slidingMs: null,
        resetAt: window.end,
        hardQuota: true,
      };
    }
    case "concurrency":
      return {
        startMs: Number.NEGATIVE_INFINITY,
        slidingMs: null,
        resetAt: null,
        hardQuota: false,
      };
  }
}

/**
 * The earliest instant the store must fetch reservations from to decide every
 * dimension: the widest window start. Pruning keeps rows well past this.
 */
export function gatewayWindowFloor(
  now: Date,
  timeZone: string | null | undefined,
  knownResets: readonly GatewayKnownReset[] = [],
): Date {
  let floor = now.getTime() - MINUTE_MS;
  for (const dimension of DIMENSIONS) {
    if (dimension === "concurrency") continue;
    floor = Math.min(floor, dimensionWindow(dimension, now, timeZone, knownResets).startMs);
  }
  return new Date(floor);
}

interface EffectiveLimit {
  target: { kind: "scope" | "credential"; id: string };
  modelSpecific: boolean;
  value: number;
}

/**
 * The value governing one dimension on each target: the model-specific set
 * wins, the default completes dimensions it leaves null. The synthetic local
 * concurrency default applies only when nothing declares concurrency.
 */
function effectiveLimits(
  input: GatewayAdmissionInput,
  dimension: ModelLimitDimension,
): EffectiveLimit[] {
  const targets = new Map<
    string,
    { target: EffectiveLimit["target"]; sets: GatewayTargetLimits[] }
  >();
  for (const set of input.limitSets) {
    const key = `${set.target.kind}:${set.target.id}`;
    const group = targets.get(key) ?? { target: set.target, sets: [] };
    group.sets.push(set);
    targets.set(key, group);
  }
  const result: EffectiveLimit[] = [];
  for (const { target, sets } of targets.values()) {
    const modelSet = sets.find((set) => set.modelId === input.candidate.modelId);
    const defaultSet = sets.find((set) => set.modelId === null);
    const modelValue = modelLimitValue(modelSet?.limits, dimension);
    const defaultValue = modelLimitValue(defaultSet?.limits, dimension);
    if (modelValue !== null) result.push({ target, modelSpecific: true, value: modelValue });
    else if (defaultValue !== null)
      result.push({ target, modelSpecific: false, value: defaultValue });
  }
  if (dimension === "concurrency" && result.length === 0 && input.localServer) {
    result.push({
      target: { kind: "credential", id: input.candidate.credentialId },
      modelSpecific: false,
      value: input.localServerConcurrency ?? 1,
    });
  }
  return result;
}

function entryOnTarget(entry: GatewayCounterEntry, target: EffectiveLimit["target"]): boolean {
  return target.kind === "scope" ? entry.scopeId === target.id : entry.credentialId === target.id;
}

/** Whether an entry still holds a concurrency slot at `now`. */
function holdsConcurrency(entry: GatewayCounterEntry, nowMs: number): boolean {
  if (entry.status !== "reserved") return false;
  // Rows we write always carry a lease. A null lease is treated as held only
  // briefly, so a crashed writer cannot block the connection forever.
  const leaseMs = entry.leaseExpiresAt?.getTime() ?? entry.startedAt.getTime() + 15 * MINUTE_MS;
  return leaseMs > nowMs;
}

function checkDimension(
  input: GatewayAdmissionInput,
  dimension: ModelLimitDimension,
  effective: EffectiveLimit,
): GatewayBlockedDimension | null {
  const nowMs = input.now.getTime();
  const candidate = candidateAmount(input.candidate, dimension);
  const window = dimensionWindow(
    dimension,
    input.now,
    input.resetTimeZone,
    input.knownResets ?? [],
  );
  const counted = input.entries.filter(
    (entry) =>
      entry.status !== "released" &&
      entryOnTarget(entry, effective.target) &&
      (!effective.modelSpecific || entry.modelId === input.candidate.modelId),
  );

  if (dimension === "concurrency") {
    const holders = counted.filter((entry) => holdsConcurrency(entry, nowMs));
    if (holders.length + candidate <= effective.value) return null;
    const earliestLease = Math.min(
      ...holders.map(
        (entry) => entry.leaseExpiresAt?.getTime() ?? entry.startedAt.getTime() + 15 * MINUTE_MS,
      ),
    );
    return {
      dimension,
      target: effective.target,
      modelSpecific: effective.modelSpecific,
      limit: effective.value,
      used: holders.length,
      candidate,
      // A holder usually finishes long before its lease; the caller polls
      // within its wait bound and re-checks, so this is an upper bound.
      retryAfterMs: Math.max(1, earliestLease - nowMs),
      resetAt: null,
      hardQuota: false,
    };
  }

  // Sliding windows exclude the entry exactly one window old; calendar
  // windows include their first instant. Entries stamped slightly in the
  // future by a skewed peer clock still count: excluding them would
  // under-count a shared limit.
  const inWindow = counted
    .filter((entry) =>
      window.slidingMs !== null
        ? entry.startedAt.getTime() > window.startMs
        : entry.startedAt.getTime() >= window.startMs,
    )
    .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  const used = inWindow.reduce((sum, entry) => sum + entryAmount(entry, dimension), 0);
  if (used + candidate <= effective.value) return null;
  // One oversized attempt goes alone into an empty token window (see header).
  if (used === 0 && TOKEN_DIMENSIONS.has(dimension)) return null;

  let retryAfterMs: number;
  if (window.slidingMs !== null) {
    // Wait until enough of the oldest entries slide out of the window.
    const mustFree = used + candidate - effective.value;
    let freed = 0;
    retryAfterMs = window.slidingMs;
    for (const entry of inWindow) {
      freed += entryAmount(entry, dimension);
      if (freed >= mustFree) {
        retryAfterMs = Math.max(1, entry.startedAt.getTime() + window.slidingMs - nowMs);
        break;
      }
    }
  } else {
    retryAfterMs = Math.max(1, (window.resetAt?.getTime() ?? nowMs) - nowMs);
  }
  return {
    dimension,
    target: effective.target,
    modelSpecific: effective.modelSpecific,
    limit: effective.value,
    used,
    candidate,
    retryAfterMs,
    resetAt: window.resetAt,
    hardQuota: window.hardQuota,
  };
}

/** Decides whether the candidate attempt may be sent now. */
export function evaluateGatewayAdmission(input: GatewayAdmissionInput): GatewayAdmission {
  const blockedBy: GatewayBlockedDimension[] = [];
  const cooldownMs = input.cooldownUntil?.getTime() ?? 0;
  if (cooldownMs > input.now.getTime()) {
    blockedBy.push({
      dimension: "cooldown",
      target: { kind: "credential", id: input.candidate.credentialId },
      modelSpecific: false,
      limit: 0,
      used: 0,
      candidate: 1,
      retryAfterMs: cooldownMs - input.now.getTime(),
      resetAt: input.cooldownUntil ?? null,
      // A short provider cooldown is waited out; a long one is a hard quota
      // for this run. The caller applies its own wait bound on top.
      hardQuota: cooldownMs - input.now.getTime() > 5 * MINUTE_MS,
    });
  }
  for (const dimension of DIMENSIONS) {
    for (const effective of effectiveLimits(input, dimension)) {
      const blocked = checkDimension(input, dimension, effective);
      if (blocked) blockedBy.push(blocked);
    }
  }
  if (blockedBy.length === 0) return { admitted: true };
  return {
    admitted: false,
    blockedBy,
    retryAfterMs: Math.max(...blockedBy.map((blocked) => blocked.retryAfterMs)),
  };
}

/**
 * How full the most constraining declared limit already is for this
 * candidate, as a ratio of counted usage to the limit (concurrency holders
 * included). Pool selection ranks by it, so rotation prefers the connection
 * whose tightest window has the most room. `null` when no dimension is
 * governed locally: unknown limits are never invented to rank by.
 */
export function gatewayUtilization(input: GatewayAdmissionInput): {
  ratio: number | null;
  dimension: ModelLimitDimension | null;
} {
  const nowMs = input.now.getTime();
  let ratio: number | null = null;
  let dimension: ModelLimitDimension | null = null;
  for (const candidateDimension of DIMENSIONS) {
    for (const effective of effectiveLimits(input, candidateDimension)) {
      const counted = input.entries.filter(
        (entry) =>
          entry.status !== "released" &&
          entryOnTarget(entry, effective.target) &&
          (!effective.modelSpecific || entry.modelId === input.candidate.modelId),
      );
      let used: number;
      if (candidateDimension === "concurrency") {
        used = counted.filter((entry) => holdsConcurrency(entry, nowMs)).length;
      } else {
        const window = dimensionWindow(
          candidateDimension,
          input.now,
          input.resetTimeZone,
          input.knownResets ?? [],
        );
        used = counted
          .filter((entry) =>
            window.slidingMs !== null
              ? entry.startedAt.getTime() > window.startMs
              : entry.startedAt.getTime() >= window.startMs,
          )
          .reduce((sum, entry) => sum + entryAmount(entry, candidateDimension), 0);
      }
      const value = effective.value > 0 ? used / effective.value : 0;
      if (ratio === null || value > ratio) {
        ratio = value;
        dimension = candidateDimension;
      }
    }
  }
  return { ratio, dimension };
}

/** True when no declared dimension governs this attempt at all. */
export function gatewayLimitsEmpty(limitSets: readonly GatewayTargetLimits[]): boolean {
  return limitSets.every((set) =>
    DIMENSIONS.every((dimension) => modelLimitValue(set.limits, dimension) === null),
  );
}

/** Every dimension explicitly unknown, for building limit sets in tests. */
export function emptyGatewayLimits(): Required<ModelLimits> {
  return emptyModelLimits();
}

/**
 * Retention for reservations, observations and events. The widest counting
 * window is a calendar month, so rows older than this can never count again;
 * the margin covers month length, time zones and provider resets. Usage
 * aggregates live in `UsageRecord`, which pruning never touches.
 */
const GATEWAY_RETENTION_MS = 35 * DAY_MS;
export const GATEWAY_PRUNE_BATCH = 1_000;

export function gatewayPruneCutoff(now: Date): Date {
  return new Date(now.getTime() - GATEWAY_RETENTION_MS);
}
