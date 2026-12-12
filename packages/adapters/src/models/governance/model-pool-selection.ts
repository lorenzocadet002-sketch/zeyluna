import type { ModelCredentialHealthStatus, ModelPoolStrategy } from "@rakazo/contracts";
import { canonicalPiProviderId, MODEL_GOVERNANCE_DEFAULTS } from "@rakazo/contracts";

/**
 * Pure selection inside one explicit model pool.
 *
 * A pool only ever rotates the member's own connections that they grouped
 * under one pool key, for one provider and one model. Nothing here forms a
 * pool, widens one, or reaches another provider: moving sideways stays with
 * the backups the member ordered explicitly. Subscription sign-ins (OAuth,
 * personal CLI plans) are never rotated to work around their allowances.
 *
 * Eligibility, in order: same pool and provider, enabled, compatible with
 * the model, not invalid, not in cooldown (its own, or the shared cooldown
 * of its limit scope), and an auth kind that may rotate. Capacity and
 * concurrency are not guessed here: the reservation engine decides them
 * atomically per candidate, and a saturated shared scope stays saturated
 * whichever of its keys is picked — changing key never creates capacity.
 *
 * A connection whose cooldown just expired re-enters progressively: it is
 * half-open, ranked behind connections that are already healthy, and the
 * store claims it for one probe attempt at a time so a recovering key never
 * takes the whole traffic at once.
 */

/** How a connection authenticates, when known. OAuth/CLI plans never rotate. */
type ModelPoolAuthKind = "api_key" | "openai_compatible" | "oauth" | "cli" | "unknown";

/** One pool member as selection sees it; no secret, no key suffix. */
export interface ModelPoolCandidate {
  credentialId: string;
  provider: string;
  poolKey: string | null;
  priority: number;
  enabled: boolean;
  healthStatus: ModelCredentialHealthStatus;
  cooldownUntil: Date | null;
  quotaResetAt: Date | null;
  /** Shared limit scope; null means this connection is its own scope. */
  limitScopeId: string | null;
  /** Region/endpoint identity declared on the scope, when known. */
  scopeRegion?: string | null;
  scopeEndpoint?: string | null;
  /**
   * Counted usage over the most constraining declared limit, from the
   * gateway counters. Null when nothing is governed locally.
   */
  utilization: number | null;
  lastUsedAt: Date | null;
  /** Known only once the secret is resolved; absent means not yet checked. */
  authKind?: ModelPoolAuthKind;
  /** False when this connection cannot run the model; absent means unchecked. */
  modelCompatible?: boolean;
  /**
   * Cooldown shared by this candidate's limit scope (a sibling key hit the
   * scope's rate limit or hard quota). Rotating inside the scope cannot
   * help until it passes.
   */
  scopeCooldownUntil?: Date | null;
  /** The shared scope hit a hard quota with no known reset: member action. */
  scopeBlockedNeedsAction?: boolean;
}

type ModelPoolExclusionReason =
  | "not_in_pool"
  | "other_provider"
  | "disabled"
  | "model_incompatible"
  | "invalid"
  | "cooldown"
  | "cooldown_needs_action"
  | "scope_cooldown"
  | "subscription_auth"
  | "already_tried";

interface ModelPoolExclusion {
  credentialId: string;
  reason: ModelPoolExclusionReason;
  /** When the candidate may serve again, when that is known. */
  retryAt: Date | null;
}

export interface ModelPoolSelection {
  /** Eligible candidates in the order attempts should try them. */
  ordered: Array<ModelPoolCandidate & { halfOpen: boolean }>;
  excluded: ModelPoolExclusion[];
  /** Earliest known instant an excluded candidate may serve again. */
  earliestRetryAt: Date | null;
}

/** The limit scope a candidate counts against; unscoped keys count alone. */
export function modelPoolScopeKey(
  candidate: Pick<ModelPoolCandidate, "credentialId" | "limitScopeId">,
): string {
  return candidate.limitScopeId ?? `credential:${candidate.credentialId}`;
}

/** Whether two candidates share one provider limit scope. */
export function sameModelPoolScope(
  left: Pick<ModelPoolCandidate, "credentialId" | "limitScopeId">,
  right: Pick<ModelPoolCandidate, "credentialId" | "limitScopeId">,
): boolean {
  return modelPoolScopeKey(left) === modelPoolScopeKey(right);
}

function exclusionFor(
  candidate: ModelPoolCandidate,
  input: {
    poolKey: string;
    provider: string;
    now: Date;
    excludeCredentialIds?: ReadonlySet<string>;
  },
): ModelPoolExclusion | null {
  const at = (reason: ModelPoolExclusionReason, retryAt: Date | null = null) => ({
    credentialId: candidate.credentialId,
    reason,
    retryAt,
  });
  if (candidate.poolKey !== input.poolKey) return at("not_in_pool");
  if (canonicalPiProviderId(candidate.provider) !== canonicalPiProviderId(input.provider)) {
    return at("other_provider");
  }
  if (input.excludeCredentialIds?.has(candidate.credentialId)) return at("already_tried");
  if (!candidate.enabled) return at("disabled");
  if (candidate.modelCompatible === false) return at("model_incompatible");
  if (candidate.authKind === "oauth" || candidate.authKind === "cli") {
    return at("subscription_auth");
  }
  // An invalid key stays out until the member tests or replaces it (the
  // health reset), never forever and never by silently retrying it.
  if (candidate.healthStatus === "invalid") return at("invalid");
  const nowMs = input.now.getTime();
  if (candidate.scopeBlockedNeedsAction) return at("scope_cooldown");
  if (candidate.scopeCooldownUntil && candidate.scopeCooldownUntil.getTime() > nowMs) {
    return at("scope_cooldown", candidate.scopeCooldownUntil);
  }
  if (candidate.cooldownUntil && candidate.cooldownUntil.getTime() > nowMs) {
    return at("cooldown", candidate.cooldownUntil);
  }
  if (candidate.healthStatus === "cooldown" && !candidate.cooldownUntil) {
    // A hard quota with no known reset waits for money or a member action,
    // not for a timer. A known quota reset is the retry instant.
    return candidate.quotaResetAt && candidate.quotaResetAt.getTime() > nowMs
      ? at("cooldown", candidate.quotaResetAt)
      : at("cooldown_needs_action");
  }
  return null;
}

/** Cooldown expired but health not yet re-observed: one probe at a time. */
function isHalfOpen(candidate: ModelPoolCandidate, now: Date): boolean {
  return (
    candidate.healthStatus === "cooldown" &&
    candidate.cooldownUntil !== null &&
    candidate.cooldownUntil.getTime() <= now.getTime()
  );
}

function lastUsedMs(candidate: ModelPoolCandidate): number {
  return candidate.lastUsedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
}

function utilizationOf(candidate: ModelPoolCandidate): number {
  return candidate.utilization ?? 0;
}

function compareCandidates(
  strategy: ModelPoolStrategy,
  left: ModelPoolCandidate & { halfOpen: boolean },
  right: ModelPoolCandidate & { halfOpen: boolean },
): number {
  // Progressive re-entry outranks every strategy: a half-open connection
  // probes only when no already-healthy candidate ranks ahead of it.
  if (left.halfOpen !== right.halfOpen) return left.halfOpen ? 1 : -1;
  const byPriority = right.priority - left.priority;
  const byUtilization = utilizationOf(left) - utilizationOf(right);
  const byLastUsed = lastUsedMs(left) - lastUsedMs(right);
  const byId =
    left.credentialId < right.credentialId ? -1 : left.credentialId > right.credentialId ? 1 : 0;
  switch (strategy) {
    case "priority_strict":
      return byPriority || byLastUsed || byId;
    case "round_robin":
      // Least recently used first; lastUsedAt is written on every
      // reservation, so consecutive calls walk the pool in turn.
      return byLastUsed || byPriority || byId;
    case "least_used":
      return byUtilization || byLastUsed || byId;
    case "priority_least_used":
      return byPriority || byUtilization || byLastUsed || byId;
  }
}

/**
 * Orders the eligible members of one explicit pool for one model call.
 * Deterministic for identical inputs: every strategy ends in a stable
 * credential-id tiebreak, so tests and two processes agree on the order.
 */
export function selectModelPoolCandidates(input: {
  poolKey: string;
  provider: string;
  strategy?: ModelPoolStrategy;
  now: Date;
  candidates: readonly ModelPoolCandidate[];
  /** Keys already attempted (or blocked) in this call; never retried in it. */
  excludeCredentialIds?: ReadonlySet<string>;
}): ModelPoolSelection {
  const strategy = input.strategy ?? MODEL_GOVERNANCE_DEFAULTS.poolStrategy;
  const ordered: ModelPoolSelection["ordered"] = [];
  const excluded: ModelPoolExclusion[] = [];
  for (const candidate of input.candidates) {
    const exclusion = exclusionFor(candidate, input);
    if (exclusion) excluded.push(exclusion);
    else ordered.push({ ...candidate, halfOpen: isHalfOpen(candidate, input.now) });
  }
  ordered.sort((left, right) => compareCandidates(strategy, left, right));
  const retryTimes = excluded
    .map((exclusion) => exclusion.retryAt?.getTime())
    .filter((time): time is number => time !== undefined && time > input.now.getTime());
  return {
    ordered,
    excluded,
    earliestRetryAt: retryTimes.length ? new Date(Math.min(...retryTimes)) : null,
  };
}

/** The endpoint/account identity a resolved connection would call. */
interface ModelPoolEndpointIdentity {
  baseUrl?: string | null;
  region?: string | null;
  projectId?: string | null;
  accountId?: string | null;
  gatewayId?: string | null;
}

function normalizedBaseUrl(baseUrl: string | null | undefined): string | null {
  if (!baseUrl) return null;
  try {
    const url = new URL(baseUrl);
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return baseUrl.trim().replace(/\/+$/, "") || null;
  }
}

/**
 * Whether a resolved pool member calls the same logical endpoint, region,
 * project and account routing as the connection the choice named. A pool
 * never silently moves a call to another region, project or server; limit
 * scopes may still differ, which is what makes another key useful when one
 * account is rate-limited.
 */
function sameModelPoolEndpoint(
  anchor: ModelPoolEndpointIdentity,
  candidate: ModelPoolEndpointIdentity,
): boolean {
  return (
    normalizedBaseUrl(anchor.baseUrl) === normalizedBaseUrl(candidate.baseUrl) &&
    (anchor.region ?? null) === (candidate.region ?? null) &&
    (anchor.projectId ?? null) === (candidate.projectId ?? null) &&
    (anchor.accountId ?? null) === (candidate.accountId ?? null) &&
    (anchor.gatewayId ?? null) === (candidate.gatewayId ?? null)
  );
}

/** Auth kind of a resolved run model, for the pool's same-auth rule. */
export function modelPoolAuthKind(config: {
  provider: string;
  oauth?: unknown;
  apiKey?: string;
  billing?: string;
}): ModelPoolAuthKind {
  if (config.oauth || config.billing === "subscription") return "oauth";
  if (config.provider === "openai-compatible" || config.billing === "custom_endpoint") {
    return "openai_compatible";
  }
  if (config.apiKey) return "api_key";
  return "unknown";
}

/**
 * Whether a resolved candidate may serve in place of the anchor connection:
 * same auth kind (subscriptions never rotate), same logical endpoint. An
 * unknown auth kind (a keyless local server) only matches the identical
 * endpoint, so rotation cannot drift to a different server.
 */
export function poolCandidateMatchesAnchor(
  anchor: ModelPoolEndpointIdentity & { authKind: ModelPoolAuthKind },
  candidate: ModelPoolEndpointIdentity & { authKind: ModelPoolAuthKind },
): boolean {
  if (candidate.authKind === "oauth" || candidate.authKind === "cli") return false;
  if (anchor.authKind === "oauth" || anchor.authKind === "cli") return false;
  if (anchor.authKind !== candidate.authKind) return false;
  if (!sameModelPoolEndpoint(anchor, candidate)) return false;
  if (anchor.authKind === "unknown" && !normalizedBaseUrl(anchor.baseUrl)) return false;
  return true;
}
