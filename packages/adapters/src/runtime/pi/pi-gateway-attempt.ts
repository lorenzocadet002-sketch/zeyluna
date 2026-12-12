import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import type { ModelErrorClassification } from "@rakazo/contracts";
import { providerRejection } from "@rakazo/core";
import { classifyModelProviderFailure } from "../../models/governance/model-error-classification.js";
import type {
  GatewayAttemptHandle,
  ModelGatewayService,
} from "../../models/governance/model-gateway-reservations.js";
import type { ModelPoolCandidate } from "../../models/governance/model-pool-selection.js";
import {
  modelPoolAuthKind,
  poolCandidateMatchesAnchor,
} from "../../models/governance/model-pool-selection.js";
import {
  estimateGatewayInputTokens,
  isLocalModelConnection,
  plannedGatewayOutputTokens,
} from "../../models/governance/model-token-estimation.js";
import { parseModelRateLimitHeaders } from "../../models/governance/rate-limit-headers.js";
import { estimateModelContextTokens } from "../../models/model-context.js";
import { estimatePiImageTokens } from "./pi-image-context.js";
import { assistantText } from "./pi-runtime-errors.js";
import type { RuntimeModelTarget } from "./pi-runtime-models.js";
import { cardOutputCeiling, modelForCompletion, resolveRuntimeModel } from "./pi-runtime-models.js";
import type { ModelResponseCapture } from "./stream/pi-runtime-stream.js";

/**
 * One attempt's gateway reservation inside the Pi fallback loop: reserve
 * before sending, settle with reported usage and captured rate-limit
 * headers after, release only when nothing was sent. Kept apart from the
 * fallback loop so each file stays about one responsibility.
 */
export interface PiGatewayState {
  service: ModelGatewayService;
  userId: string;
  spaceId?: string;
  /** Routines wait longer for capacity than interactive runs. */
  background?: boolean;
  /** Attribution of the attempt about to stream, for usage records. */
  onReservation?(attribution: { credentialId: string; scopeId: string | null } | undefined): void;
}

/**
 * Reserves this attempt against the shared counters. Only stored member
 * connections are governed; credit-funded, organization, deployment and
 * operator-local attempts carry no credential row and answer undefined.
 * Throws the gateway's normalized limit/disabled error when blocked beyond
 * the wait bound; the caller decides about explicitly ordered backups.
 */
export async function reserveGatewayAttempt(input: {
  gateway: PiGatewayState | undefined;
  target: RuntimeModelTarget;
  sentMaxTokens: number;
  modelMaxTokens: number | undefined;
  context: TranscriptContext;
  runId: string;
  signal: AbortSignal;
  /** Pool candidates answer at once; the caller waits once, bounded. */
  wait?: "bounded" | "none";
  probeClaimed?: boolean;
  previousHealth?: ModelPoolCandidate["healthStatus"];
}): Promise<GatewayAttemptHandle | undefined> {
  const { gateway, target } = input;
  gateway?.onReservation?.(undefined);
  const credentialId = target.config.connectionId;
  if (!gateway || !credentialId || credentialId.startsWith("credits:")) return undefined;
  const handle = await gateway.service.reserve({
    userId: gateway.userId,
    spaceId: gateway.spaceId,
    credentialId,
    provider: target.config.provider,
    modelId: target.config.id,
    runId: input.runId,
    estimatedInputTokens: estimateGatewayInputTokens(
      estimateModelContextTokens(input.context, estimatePiImageTokens),
    ),
    reservedOutputTokens: plannedGatewayOutputTokens(input.sentMaxTokens, input.modelMaxTokens),
    localServer: isLocalModelConnection({
      provider: target.config.provider,
      baseUrl: target.config.baseUrl ?? target.model.baseUrl,
    }),
    background: gateway.background,
    wait: input.wait,
    probeClaimed: input.probeClaimed,
    previousHealth: input.previousHealth,
    signal: input.signal,
  });
  gateway.onReservation?.({ credentialId, scopeId: handle.scopeId });
  return handle;
}

/**
 * A machine error code quoted in a provider error message, when one is
 * present in a bounded shape. Free text is never forwarded: the classifier
 * keeps only short machine tokens, so a secret quoted by a provider cannot
 * leak into stored health or events.
 */
function providerErrorCode(errorMessage: string | undefined): string | null {
  if (!errorMessage) return null;
  const quoted = /"(?:code|type)"\s*:\s*"([A-Za-z0-9][A-Za-z0-9_.-]{0,63})"/.exec(errorMessage);
  if (quoted) return quoted[1] ?? null;
  const network = /\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE)\b/.exec(
    errorMessage,
  );
  return network?.[1] ?? null;
}

/**
 * Usage as the gateway settles it. Pi zeroes unreported usage, so an all-zero
 * report reads as unreported and settlement falls back to the prudent
 * estimate; a provider rejection is zeroed by the service from its status.
 */
function gatewayUsage(message: AssistantMessage) {
  const { input, output, cacheRead, cacheWrite } = message.usage;
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null;
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  };
}

/** Classifies one failed attempt for health recording and pool failover. */
export function classifyGatewayFailure(input: {
  target: RuntimeModelTarget;
  capture: ModelResponseCapture;
  message: AssistantMessage;
}): ModelErrorClassification {
  const { target, capture, message } = input;
  const headers = capture.headers
    ? parseModelRateLimitHeaders(capture.headers, { provider: target.config.provider })
    : null;
  const { status } = providerRejection(message.errorMessage ?? "");
  return classifyModelProviderFailure({
    provider: target.config.provider,
    status: capture.status ?? status ?? null,
    code: providerErrorCode(message.errorMessage),
    networkError: capture.status === null && status === undefined && message.stopReason === "error",
    retryAfterMs: headers?.retryAfterMs ?? null,
  });
}

/**
 * Whether this target's choice activated an explicit pool the gateway may
 * rotate. A fixed personal connection (a bot's pinned key) never rotates,
 * and neither do credit-funded, organization or deployment targets, which
 * have no member connection to rotate among.
 */
export function poolActivatedFor(
  target: RuntimeModelTarget,
  request: Pick<AgentRunRequest, "resolvePoolModel">,
  gateway: PiGatewayState | undefined,
): boolean {
  const { config } = target;
  return Boolean(
    gateway &&
      request.resolvePoolModel &&
      config.poolKey &&
      !config.fixedPersonalConnection &&
      config.connectionId &&
      !config.connectionId.startsWith("credits:") &&
      !config.connectionId.startsWith("organization:"),
  );
}

/**
 * Resolves one gateway-selected pool candidate into a runtime target, or
 * undefined when it may not serve in the anchor's place: another provider
 * or model, a subscription sign-in, a different auth kind, or a different
 * logical endpoint/region/project. Resolution errors propagate as
 * undefined too — the caller excludes the candidate and tries the next,
 * and resolver messages can quote credential details, so they never log.
 */
export async function resolvePoolCandidateTarget(input: {
  request: Pick<AgentRunRequest, "resolvePoolModel" | "contextBudgetTokens">;
  anchor: RuntimeModelTarget;
  candidate: ModelPoolCandidate;
}): Promise<RuntimeModelTarget | undefined> {
  const { anchor, candidate } = input;
  if (candidate.credentialId === anchor.config.connectionId) return anchor;
  const poolKey = anchor.config.poolKey;
  if (!poolKey || !input.request.resolvePoolModel) return undefined;
  let config: AgentRunRequest["model"];
  try {
    config = await input.request.resolvePoolModel(
      anchor.config.provider,
      anchor.config.id,
      poolKey,
      candidate.credentialId,
    );
  } catch {
    return undefined;
  }
  if (
    config.provider !== anchor.config.provider ||
    config.id !== anchor.config.id ||
    config.connectionId !== candidate.credentialId
  ) {
    return undefined;
  }
  const anchorIdentity = {
    baseUrl: anchor.config.baseUrl,
    region: anchor.config.region,
    projectId: anchor.config.projectId,
    accountId: anchor.config.accountId,
    gatewayId: anchor.config.gatewayId,
    authKind: modelPoolAuthKind(anchor.config),
  };
  const candidateIdentity = {
    baseUrl: config.baseUrl,
    region: config.region,
    projectId: config.projectId,
    accountId: config.accountId,
    gatewayId: config.gatewayId,
    authKind: modelPoolAuthKind(config),
  };
  if (!poolCandidateMatchesAnchor(anchorIdentity, candidateIdentity)) return undefined;
  const resolved = resolveRuntimeModel(config);
  if (
    !resolved.model ||
    resolved.model.provider !== config.provider ||
    resolved.model.id !== config.id
  ) {
    return undefined;
  }
  return {
    config: { ...config, poolKey, poolStrategy: anchor.config.poolStrategy },
    models: resolved.models,
    model: modelForCompletion(resolved.model, config.maxTokens, input.request.contextBudgetTokens),
    cardMaxTokens: cardOutputCeiling(resolved.model, resolved.hasCardCeiling),
    apiKey: resolved.apiKey,
    credentials: resolved.credentials,
  };
}

/** Regularizes one sent attempt: usage, classification, quota observations. */
export async function settleGatewayAttempt(input: {
  handle: GatewayAttemptHandle | undefined;
  target: RuntimeModelTarget;
  capture: ModelResponseCapture;
  message: AssistantMessage;
  aborted?: boolean;
}): Promise<void> {
  const { handle, target, capture, message } = input;
  if (!handle) return;
  const headers = capture.headers
    ? parseModelRateLimitHeaders(capture.headers, { provider: target.config.provider })
    : null;
  const failed = message.stopReason === "error" || message.stopReason === "aborted";
  await handle.settle({
    usage: gatewayUsage(message),
    observedOutputTokens: Math.ceil(assistantText(message).length / 4),
    aborted: input.aborted || message.stopReason === "aborted",
    classification: failed ? classifyGatewayFailure({ target, capture, message }) : null,
    headers,
  });
}

/** A synthetic terminal message for an attempt whose stream threw or ended bare. */
export function gatewayFailureMessage(
  target: RuntimeModelTarget,
  partial: AssistantMessage | undefined,
  errorMessage: string,
  aborted: boolean,
): AssistantMessage {
  return {
    ...(partial ?? {
      role: "assistant" as const,
      content: [],
      api: target.model.api,
      provider: target.model.provider,
      model: target.model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: Date.now(),
    }),
    stopReason: aborted ? "aborted" : "error",
    errorMessage,
  };
}
