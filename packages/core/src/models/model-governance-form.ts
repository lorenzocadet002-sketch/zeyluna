import type {
  ModelCredentialGovernance,
  ModelGovernanceUsage,
  ModelLimitDimension,
  ModelLimitRule,
  ModelLimits,
  ModelPoolStrategy,
  ModelRoleChoice,
  ModelUsageSource,
} from "@rakazo/contracts";
import {
  MODEL_LIMIT_DIMENSION_FIELDS,
  modelEndpointLocality,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "@rakazo/contracts";

/**
 * Shared rules behind the provider, key and quota screens on web and mobile:
 * where a model runs, what state a connection is in, how limit fields parse,
 * how usage figures merge with declared limits, and when a pool or a move to
 * a provider needs the member's explicit say-so. Screens render these; they
 * never re-derive them.
 */

/** Where the model actually runs, as the badge on every model and provider. */
export type ModelExecutionPlace = "provider" | "this_computer" | "local_network";

function hostPlace(baseUrl: string): ModelExecutionPlace {
  switch (modelEndpointLocality(baseUrl)) {
    case "loopback":
      return "this_computer";
    case "lan":
      return "local_network";
    default:
      // Public, blocked (metadata/link-local) and unparsable prove no local run.
      return "provider";
  }
}

/**
 * The execution place of one connection or offer. A compatible server is
 * placed by its address: loopback is this computer, a private or mDNS
 * address is the local network, anything else is the provider's. A local
 * preset with no address yet still reads as this computer. CLI connections
 * run on this computer; catalog providers run at the provider.
 */
export function modelExecutionPlace(input: {
  provider: string;
  baseUrl?: string | null;
  authKind?: string | null;
  presetGroup?: string | null;
}): ModelExecutionPlace {
  if (input.authKind === "cli") return "this_computer";
  if (input.baseUrl?.trim() && modelEndpointLocality(input.baseUrl) !== null) {
    return hostPlace(input.baseUrl.trim());
  }
  if (input.presetGroup === "local") return "this_computer";
  if (input.provider === OPENAI_COMPATIBLE_PROVIDER_ID && input.presetGroup === "other")
    return "provider";
  return "provider";
}

/** True when picking `next` moves work from this computer or network to a provider. */
export function remoteSwitchNeedsWarning(
  current: ModelExecutionPlace | null | undefined,
  next: ModelExecutionPlace,
): boolean {
  return (current === "this_computer" || current === "local_network") && next === "provider";
}

/** One connection's state on its card; text always accompanies the colour. */
export type ModelConnectionState =
  | "not_connected"
  | "connected"
  | "degraded"
  | "cooldown"
  | "invalid"
  | "disabled"
  | "unknown";

export function modelConnectionState(
  governance: ModelCredentialGovernance | undefined,
  now: Date = new Date(),
): ModelConnectionState {
  if (!governance) return "unknown";
  if (!governance.enabled) return "disabled";
  if (governance.healthStatus === "invalid") return "invalid";
  if (
    governance.healthStatus === "cooldown" ||
    (governance.cooldownUntil && new Date(governance.cooldownUntil).getTime() > now.getTime())
  )
    return "cooldown";
  if (governance.healthStatus === "degraded") return "degraded";
  if (governance.healthStatus === "healthy") return "connected";
  return "unknown";
}

/** A provider card's state: the worst of its connections, or not connected. */
export function modelProviderState(
  connectionCount: number,
  governance: readonly ModelCredentialGovernance[],
  now: Date = new Date(),
): ModelConnectionState {
  if (connectionCount === 0) return "not_connected";
  const states = governance.map((entry) => modelConnectionState(entry, now));
  for (const state of ["invalid", "cooldown", "degraded", "connected", "unknown"] as const)
    if (states.includes(state)) return state;
  return states.length ? "disabled" : "unknown";
}

/** Limit fields in the order screens show them: requests, tokens, concurrency. */
export const MODEL_LIMIT_FIELD_ORDER = [
  "requestsPerMinute",
  "requestsPerDay",
  "totalTokensPerMinute",
  "maxConcurrency",
  "requestsPerSecond",
  "requestsPerMonth",
  "inputTokensPerMinute",
  "outputTokensPerMinute",
  "tokensPerDay",
] as const satisfies readonly (keyof ModelLimits)[];

export type ModelLimitFieldKey = (typeof MODEL_LIMIT_FIELD_ORDER)[number];

export const MODEL_LIMIT_FIELD_DIMENSIONS = Object.fromEntries(
  Object.entries(MODEL_LIMIT_DIMENSION_FIELDS).map(([dimension, field]) => [field, dimension]),
) as Record<ModelLimitFieldKey, ModelLimitDimension>;

export type ModelLimitFieldError = "invalid" | "too_large";

/**
 * Parses the limit fields a member typed. Empty means not governed locally —
 * never zero and never a claim about the provider's own limit. Anything else
 * must be a positive whole number within the contract's bound.
 */
export function parseModelLimitFields(fields: Partial<Record<ModelLimitFieldKey, string>>): {
  limits: Required<ModelLimits>;
  errors: Partial<Record<ModelLimitFieldKey, ModelLimitFieldError>>;
  /** No dimension declared: the provider's limit is not exposed to Zeyluna. */
  empty: boolean;
} {
  const limits = {} as Required<ModelLimits>;
  const errors: Partial<Record<ModelLimitFieldKey, ModelLimitFieldError>> = {};
  for (const field of MODEL_LIMIT_FIELD_ORDER) {
    const raw = fields[field]?.trim() ?? "";
    if (!raw) {
      limits[field] = null;
      continue;
    }
    if (!/^\d+$/.test(raw) || Number(raw) === 0) {
      errors[field] = "invalid";
      limits[field] = null;
      continue;
    }
    if (Number(raw) > 2_147_483_647) {
      errors[field] = "too_large";
      limits[field] = null;
      continue;
    }
    limits[field] = Number(raw);
  }
  return {
    limits,
    errors,
    empty: MODEL_LIMIT_FIELD_ORDER.every((field) => limits[field] === null),
  };
}

/** The field text for a stored limit set; ungoverned dimensions stay empty. */
export function modelLimitFieldValues(
  limits: ModelLimits | null | undefined,
): Record<ModelLimitFieldKey, string> {
  return Object.fromEntries(
    MODEL_LIMIT_FIELD_ORDER.map((field) => [field, limits?.[field]?.toString() ?? ""]),
  ) as Record<ModelLimitFieldKey, string>;
}

/** One quota line as screens show it, with where every figure came from. */
export type ModelUsageDisplayRow = {
  dimension: ModelLimitDimension;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  resetAt: string | null;
  source: ModelUsageSource;
  observedAt: string | null;
  /** used/limit when both are known; the most constraining row is the max. */
  ratio: number | null;
};

/**
 * Merges aggregated usage with the limits declared for one connection (its
 * own set and its scope's, model-specific winning per dimension). A provider
 * observation keeps its own limit and source; a declared limit only fills a
 * dimension nobody observed. Rows with neither usage nor limit are left out.
 */
export function modelUsageDisplayRows(input: {
  usage: readonly ModelGovernanceUsage[];
  limits: readonly ModelLimitRule[];
  credentialId?: string | null;
  scopeId?: string | null;
  modelId?: string | null;
}): ModelUsageDisplayRow[] {
  const declared = new Map<ModelLimitDimension, number>();
  const rules = input.limits
    .filter(
      (rule) =>
        (input.credentialId && rule.credentialId === input.credentialId) ||
        (input.scopeId && rule.scopeId === input.scopeId),
    )
    .sort((a, b) => Number(a.modelId != null) - Number(b.modelId != null));
  for (const rule of rules) {
    if (rule.modelId != null && input.modelId && rule.modelId !== input.modelId) continue;
    for (const field of MODEL_LIMIT_FIELD_ORDER) {
      const value = rule.limits[field];
      if (value != null) declared.set(MODEL_LIMIT_FIELD_DIMENSIONS[field], value);
    }
  }
  const rows = new Map<ModelLimitDimension, ModelUsageDisplayRow>();
  for (const entry of input.usage) {
    const mine =
      (input.credentialId && entry.credentialId === input.credentialId) ||
      (input.scopeId && entry.scopeId === input.scopeId);
    if (!mine) continue;
    if (entry.modelId != null && input.modelId && entry.modelId !== input.modelId) continue;
    const existing = rows.get(entry.dimension);
    // A model-specific or provider-observed row speaks over a plain estimate.
    if (existing && existing.source === "provider" && entry.source !== "provider") continue;
    const limit = entry.limit ?? declared.get(entry.dimension) ?? null;
    rows.set(entry.dimension, {
      dimension: entry.dimension,
      used: entry.used,
      limit,
      remaining:
        entry.remaining ??
        (limit !== null && entry.used !== null ? Math.max(0, limit - entry.used) : null),
      resetAt: entry.resetAt,
      source: entry.limit !== null ? entry.source : limit !== null ? "declared" : entry.source,
      observedAt: entry.observedAt,
      ratio: limit && entry.used !== null ? entry.used / limit : null,
    });
  }
  for (const [dimension, limit] of declared) {
    if (rows.has(dimension)) continue;
    rows.set(dimension, {
      dimension,
      used: null,
      limit,
      remaining: null,
      resetAt: null,
      source: "declared",
      observedAt: null,
      ratio: null,
    });
  }
  const order = MODEL_LIMIT_FIELD_ORDER.map((field) => MODEL_LIMIT_FIELD_DIMENSIONS[field]);
  return [...rows.values()].sort((a, b) => order.indexOf(a.dimension) - order.indexOf(b.dimension));
}

/** The known limit closest to binding, for a provider card's one quota line. */
export function constrainingUsageRow(
  rows: readonly ModelUsageDisplayRow[],
): ModelUsageDisplayRow | null {
  let best: ModelUsageDisplayRow | null = null;
  for (const row of rows) {
    if (row.limit === null) continue;
    if (!best || (row.ratio ?? -1) > (best.ratio ?? -1)) best = row;
  }
  return best;
}

/** Whether a cooldown or reset instant is still ahead, and by how much. */
export function governanceInstantState(
  iso: string | null | undefined,
  now: Date = new Date(),
): { kind: "future" | "past" | "none"; ms: number } {
  if (!iso) return { kind: "none", ms: 0 };
  const ms = new Date(iso).getTime() - now.getTime();
  if (Number.isNaN(ms)) return { kind: "none", ms: 0 };
  return { kind: ms > 0 ? "future" : "past", ms: Math.abs(ms) };
}

/** Pools the member already grouped this provider's connections into. */
export function modelPoolOptions(
  connections: readonly ModelCredentialGovernance[],
  provider: string,
): Array<{ poolKey: string; members: number }> {
  const counts = new Map<string, number>();
  for (const connection of connections) {
    if (connection.provider !== provider || !connection.poolKey) continue;
    counts.set(connection.poolKey, (counts.get(connection.poolKey) ?? 0) + 1);
  }
  return [...counts]
    .map(([poolKey, members]) => ({ poolKey, members }))
    .sort((a, b) => a.poolKey.localeCompare(b.poolKey));
}

/** A pool name the member typed, or null for no pool; undefined when invalid. */
export function parseModelPoolKey(raw: string): string | null | undefined {
  const poolKey = raw.trim();
  if (!poolKey) return null;
  return poolKey.length <= 128 ? poolKey : undefined;
}

/**
 * Activates or deactivates a pool on one role choice. The pinned connection
 * stays pinned either way: activation only lets the gateway rotate among the
 * pool's connections, and deactivation returns to the pin alone.
 */
export function modelChoiceWithPool(
  choice: ModelRoleChoice,
  poolKey: string | null,
  strategy?: ModelPoolStrategy | null,
): ModelRoleChoice {
  if (!poolKey) return { ...choice, poolKey: null, poolStrategy: null };
  return { ...choice, poolKey, poolStrategy: strategy ?? choice.poolStrategy ?? null };
}

/** Priority inside a pool, as typed; undefined when not a whole number in range. */
export function parseModelPriority(raw: string): number | undefined {
  const value = raw.trim();
  if (!/^-?\d+$/.test(value)) return undefined;
  const priority = Number(value);
  return priority >= -1_000_000 && priority <= 1_000_000 ? priority : undefined;
}

/** How a key can be tested, cheapest first. */
export type ModelConnectionTestKind =
  | "compatible_probe"
  | "catalog_probe"
  | "cli_probe"
  | "needs_typed_key"
  | "model_call_confirmation";

/**
 * A test never spends silently: listing models proves a compatible or
 * catalog-probe key for free, a CLI probe checks the local sign-in, and
 * anything else would need a model call the member confirms first — or a
 * replacement key pasted here, which the catalog probe can then check.
 */
export function modelConnectionTestKind(input: {
  provider: string;
  catalogProbe?: boolean;
  authKind?: string | null;
  hasTypedKey?: boolean;
}): ModelConnectionTestKind {
  if (input.authKind === "cli") return "cli_probe";
  if (input.provider === OPENAI_COMPATIBLE_PROVIDER_ID) return "compatible_probe";
  if (input.catalogProbe) return input.hasTypedKey ? "catalog_probe" : "needs_typed_key";
  return "model_call_confirmation";
}

/** What a new connection's governance draft carries until the key is saved. */
export type ModelGovernanceDraft = {
  label: string;
  /** "" for no shared scope, "new" to create one, else a scope id. */
  scopeId: string;
  scopeLabel: string;
  scopeKind: string;
  scopeRegion: string;
  poolKey: string;
  fields: Record<ModelLimitFieldKey, string>;
};

export function emptyModelGovernanceDraft(): ModelGovernanceDraft {
  return {
    label: "",
    scopeId: "",
    scopeLabel: "",
    scopeKind: "account",
    scopeRegion: "",
    poolKey: "",
    fields: modelLimitFieldValues(null),
  };
}

/**
 * Applies a draft to the connection just saved: name, scope, pool, limits.
 * One implementation for web and mobile; `send` is each app's RPC caller and
 * answers the created scope for `models/governance/createScope`.
 */
export async function applyModelGovernanceDraft(
  send: (proc: string, input: Record<string, unknown>) => Promise<unknown>,
  input: { credentialId: string; provider: string; draft: ModelGovernanceDraft },
): Promise<void> {
  const { credentialId, provider, draft } = input;
  if (draft.label.trim()) await send("models/rename", { credentialId, label: draft.label.trim() });
  let scopeId: string | null = null;
  if (draft.scopeId === "new" && draft.scopeLabel.trim()) {
    const scope = await send("models/governance/createScope", {
      provider,
      label: draft.scopeLabel.trim(),
      kind: draft.scopeKind,
      region: draft.scopeRegion.trim() || null,
    });
    scopeId = (scope as { id?: string }).id ?? null;
  } else if (draft.scopeId && draft.scopeId !== "new") {
    scopeId = draft.scopeId;
  }
  const poolKey = parseModelPoolKey(draft.poolKey);
  if (scopeId || poolKey)
    await send("models/governance/updateConnection", {
      credentialId,
      ...(scopeId ? { limitScopeId: scopeId } : {}),
      ...(poolKey ? { poolKey } : {}),
    });
  const { limits, empty, errors } = parseModelLimitFields(draft.fields);
  if (!empty && !Object.keys(errors).length)
    await send("models/governance/setLimit", {
      ...(scopeId ? { scopeId } : { credentialId }),
      modelId: null,
      limits,
    });
}
