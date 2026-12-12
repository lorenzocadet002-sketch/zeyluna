import { i18n } from "@lingui/core";
import type {
  ModelLimitDimension,
  ModelLimitScopeKind,
  ModelPoolStrategy,
  ModelUsageSource,
} from "@rakazo/contracts";
import type { ModelConnectionState, ModelExecutionPlace } from "@rakazo/core";

/** Where a model runs, as the badge on provider and model rows. */
export function modelExecutionPlaceLabel(place: ModelExecutionPlace): string {
  switch (place) {
    case "provider":
      return i18n._({ id: "At the provider", message: "At the provider" });
    case "this_computer":
      return i18n._({ id: "On this computer", message: "On this computer" });
    case "local_network":
      return i18n._({ id: "On your local network", message: "On your local network" });
  }
}

/** A connection's or provider's state, in words and never colour alone. */
export function modelConnectionStateLabel(state: ModelConnectionState): string {
  switch (state) {
    case "not_connected":
      return i18n._({ id: "Not connected", message: "Not connected" });
    case "connected":
      return i18n._({ id: "Connected", message: "Connected" });
    case "degraded":
      return i18n._({ id: "Degraded", message: "Degraded" });
    case "cooldown":
      return i18n._({ id: "Cooling down", message: "Cooling down" });
    case "invalid":
      return i18n._({ id: "Key invalid", message: "Key invalid" });
    case "disabled":
      return i18n._({ id: "Disabled", message: "Disabled" });
    case "unknown":
      return i18n._({ id: "Not checked yet", message: "Not checked yet" });
  }
}

/** One limit dimension, as its field and quota line read. */
export function modelLimitDimensionLabel(dimension: ModelLimitDimension): string {
  switch (dimension) {
    case "requests_per_second":
      return i18n._({ id: "Requests per second", message: "Requests per second" });
    case "requests_per_minute":
      return i18n._({ id: "Requests per minute (RPM)", message: "Requests per minute (RPM)" });
    case "requests_per_day":
      return i18n._({ id: "Requests per day (RPD)", message: "Requests per day (RPD)" });
    case "requests_per_month":
      return i18n._({ id: "Requests per month", message: "Requests per month" });
    case "input_tokens_per_minute":
      return i18n._({ id: "Input tokens per minute", message: "Input tokens per minute" });
    case "output_tokens_per_minute":
      return i18n._({ id: "Output tokens per minute", message: "Output tokens per minute" });
    case "total_tokens_per_minute":
      return i18n._({ id: "Tokens per minute (TPM)", message: "Tokens per minute (TPM)" });
    case "tokens_per_day":
      return i18n._({ id: "Tokens per day", message: "Tokens per day" });
    case "concurrency":
      return i18n._({ id: "Simultaneous requests", message: "Simultaneous requests" });
  }
}

/** Where a quota figure came from. */
export function modelUsageSourceLabel(source: ModelUsageSource): string {
  switch (source) {
    case "provider":
      return i18n._({ id: "From the provider", message: "From the provider" });
    case "declared":
      return i18n._({ id: "Declared by you", message: "Declared by you" });
    case "estimated":
      return i18n._({ id: "Estimated by Zeyluna", message: "Estimated by Zeyluna" });
  }
}

/** How an activated pool picks among its connections. */
export function modelPoolStrategyLabel(strategy: ModelPoolStrategy): string {
  switch (strategy) {
    case "priority_least_used":
      return i18n._({ id: "Priority, then least used", message: "Priority, then least used" });
    case "priority_strict":
      return i18n._({ id: "Highest priority first", message: "Highest priority first" });
    case "round_robin":
      return i18n._({ id: "Take turns", message: "Take turns" });
    case "least_used":
      return i18n._({ id: "Least used first", message: "Least used first" });
  }
}

/** What a limit scope is shared across. */
export function modelLimitScopeKindLabel(kind: ModelLimitScopeKind): string {
  switch (kind) {
    case "account":
      return i18n._({ id: "Account", message: "Account" });
    case "organization":
      return i18n._({ id: "Organization", message: "Organization" });
    case "project":
      return i18n._({ id: "Project", message: "Project" });
    case "team":
      return i18n._({ id: "Team", message: "Team" });
    case "workspace":
      return i18n._({ id: "Workspace", message: "Workspace" });
    case "region":
      return i18n._({ id: "Region", message: "Region" });
    case "endpoint":
      return i18n._({ id: "Endpoint", message: "Endpoint" });
    case "local_server":
      return i18n._({ id: "Local server", message: "Local server" });
  }
}
