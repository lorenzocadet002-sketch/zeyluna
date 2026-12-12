import { modelEndpointLocality } from "@rakazo/contracts";
import { LOCAL_PROVIDER_ID } from "../../runtime/pi/models/pi-local-provider-id.js";

/**
 * Prudent token estimates for gateway reservations.
 *
 * Input starts from the context estimate the runtime already plans with
 * (`estimateModelContextTokens`: message framing, tool schemas and image
 * planning included), then adds a safety margin: the estimator is
 * character-based and undercounts some scripts and tokenizers — the local
 * token pacer learns a correction ratio up to 3x for exactly this reason.
 * Reserving slightly too much only delays the next attempt inside a declared
 * window; reserving too little would let a declared limit be overshot.
 * Settlement replaces the estimate with reported usage, so the margin never
 * distorts recorded consumption.
 */
const GATEWAY_INPUT_ESTIMATE_FACTOR = 1.15;
const GATEWAY_INPUT_ESTIMATE_FLOOR_TOKENS = 32;

export function estimateGatewayInputTokens(baseEstimate: number): number {
  const base = Number.isFinite(baseEstimate) && baseEstimate > 0 ? baseEstimate : 0;
  return Math.ceil(base * GATEWAY_INPUT_ESTIMATE_FACTOR) + GATEWAY_INPUT_ESTIMATE_FLOOR_TOKENS;
}

/**
 * The planned output ceiling an attempt reserves: the `maxTokens` actually
 * sent, so output-token limits see the worst case the provider may produce.
 * When no ceiling is sent and the model ceiling is unknown, nothing is
 * reserved for output and settlement records the actual usage (the
 * overshoot then reduces later capacity, per the reservation rules). A
 * single attempt larger than a whole token limit still goes alone into an
 * empty window, so a generous default ceiling cannot brick a connection.
 */
export function plannedGatewayOutputTokens(
  sentMaxTokens: number | undefined,
  modelMaxTokens: number | undefined,
): number {
  const planned = sentMaxTokens ?? modelMaxTokens ?? 0;
  return Number.isFinite(planned) && planned > 0 ? Math.ceil(planned) : 0;
}

/**
 * Whether a connection reliably targets a local server: the operator local
 * provider, or an endpoint on loopback or the person's own network. Only
 * then does the default concurrency of one request at a time apply; a
 * remote endpoint that merely looks local in its name never qualifies. A
 * scope the member declared `local_server` is recognized by the store itself.
 */
export function isLocalModelConnection(input: {
  provider: string;
  baseUrl?: string | null;
}): boolean {
  if (input.provider === LOCAL_PROVIDER_ID) return true;
  const locality = modelEndpointLocality(input.baseUrl);
  return locality === "loopback" || locality === "lan";
}
