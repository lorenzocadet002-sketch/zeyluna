import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { poolFailoverDecision } from "../../models/governance/model-credential-health.js";
import {
  GATEWAY_WAIT_BOUNDS,
  ModelConnectionUnavailableError,
  ModelGatewayLimitError,
} from "../../models/governance/model-gateway-reservations.js";
import type { ModelPoolCandidate } from "../../models/governance/model-pool-selection.js";
import { modelPoolScopeKey } from "../../models/governance/model-pool-selection.js";
import { isLocalModelConnection } from "../../models/governance/model-token-estimation.js";
import type { PiGatewayState } from "./pi-gateway-attempt.js";
import { classifyGatewayFailure, resolvePoolCandidateTarget } from "./pi-gateway-attempt.js";
import { messageHasToolCall } from "./pi-runtime-errors.js";
import type { RuntimeModelTarget } from "./pi-runtime-models.js";
import type { ModelResponseCapture } from "./stream/pi-runtime-stream.js";

/**
 * Explicit-pool orchestration for one model call inside the Pi fallback
 * loop: pick this attempt's key, and decide after a failure whether
 * another key may serve. Rotation stays inside the pool the member
 * activated for the choice — same provider, same model, same logical
 * endpoint — and only before visible output or a produced tool call.
 * Cross-provider movement remains the explicitly ordered backups' job.
 */

export type PoolCandidate = ModelPoolCandidate & { halfOpen: boolean };
export interface PoolProbeClaim {
  claimUntil: Date;
  previousCooldownUntil: Date;
}

/** Bounded wait a saturated or cooling-down pool may take, once per call. */
function poolWaitBoundMs(gateway: PiGatewayState | undefined): number {
  return gateway?.background ? GATEWAY_WAIT_BOUNDS.backgroundMs : GATEWAY_WAIT_BOUNDS.interactiveMs;
}

/**
 * Picks this attempt's pool key: eligible members in strategy order, first
 * one that resolves to the anchor's auth/endpoint identity and, when
 * half-open, wins the single-probe claim. No eligible key waits once,
 * bounded, for the earliest cooldown, then fails cleanly — the caller may
 * still move to an explicitly ordered backup. `blocked` is updated in
 * place with keys that could not resolve or were capacity-blocked.
 */
export async function selectPoolTarget(input: {
  gateway: PiGatewayState;
  request: AgentRunRequest;
  anchor: RuntimeModelTarget;
  tried: ReadonlySet<string>;
  blocked: Set<string>;
  waitUsed: boolean;
  signal: AbortSignal;
  /** Waiting for capacity is not model time; the caller extends its budget. */
  onWaited(waitedMs: number): void;
}): Promise<{
  target: RuntimeModelTarget;
  candidate: PoolCandidate;
  claim: PoolProbeClaim | undefined;
  waitUsed: boolean;
}> {
  const { gateway, anchor } = input;
  let waitUsed = input.waitUsed;
  for (;;) {
    const selection = await gateway.service.poolCandidates({
      userId: gateway.userId,
      spaceId: gateway.spaceId,
      poolKey: anchor.config.poolKey!,
      provider: anchor.config.provider,
      modelId: anchor.config.id,
      strategy: anchor.config.poolStrategy,
      excludeCredentialIds: new Set([...input.tried, ...input.blocked]),
    });
    const unresolvable = new Set<string>();
    for (const candidate of selection.ordered) {
      if (input.signal.aborted) throw new Error("Model request was aborted");
      const resolved = await resolvePoolCandidateTarget({
        request: input.request,
        anchor,
        candidate,
      });
      if (!resolved) {
        unresolvable.add(candidate.credentialId);
        continue;
      }
      let claim: PoolProbeClaim | undefined;
      if (candidate.halfOpen) {
        claim =
          (await gateway.service.claimPoolProbe({
            userId: gateway.userId,
            spaceId: gateway.spaceId,
            credentialId: candidate.credentialId,
          })) ?? undefined;
        if (!claim) {
          unresolvable.add(candidate.credentialId);
          continue;
        }
      }
      if (candidate.credentialId !== anchor.config.connectionId || candidate.halfOpen) {
        await gateway.service.recordEvent({
          userId: gateway.userId,
          spaceId: gateway.spaceId,
          type: "pool_choice",
          credentialId: candidate.credentialId,
          scopeId: candidate.limitScopeId,
          detail: {
            provider: anchor.config.provider,
            modelId: anchor.config.id,
            poolKey: anchor.config.poolKey,
            strategy: anchor.config.poolStrategy ?? "priority_least_used",
            halfOpen: candidate.halfOpen,
          },
        });
      }
      return { target: resolved, candidate, claim, waitUsed };
    }
    // Every eligible key failed resolution, or none was eligible.
    for (const credentialId of unresolvable) input.blocked.add(credentialId);
    const retryAt = selection.earliestRetryAt;
    const retryMs = retryAt ? retryAt.getTime() - gateway.service.nowMs() : null;
    if (!waitUsed && retryMs !== null && retryMs > 0 && retryMs <= poolWaitBoundMs(gateway)) {
      waitUsed = true;
      await gateway.service.recordEvent({
        userId: gateway.userId,
        spaceId: gateway.spaceId,
        type: "wait",
        detail: {
          provider: anchor.config.provider,
          modelId: anchor.config.id,
          poolKey: anchor.config.poolKey,
          retryAfterMs: retryMs,
        },
      });
      const waitStarted = Date.now();
      await gateway.service.waitMs(retryMs, input.signal);
      input.onWaited(Date.now() - waitStarted);
      for (const credentialId of [...input.blocked]) {
        if (!input.tried.has(credentialId)) input.blocked.delete(credentialId);
      }
      continue;
    }
    const reasons = new Set(selection.excluded.map((exclusion) => exclusion.reason));
    if (selection.ordered.length === 0 && reasons.size === 1 && reasons.has("invalid")) {
      throw new ModelConnectionUnavailableError("invalid");
    }
    if (
      selection.ordered.length === 0 &&
      reasons.size === 1 &&
      reasons.has("cooldown_needs_action")
    ) {
      throw new ModelConnectionUnavailableError("cooldown_needs_action");
    }
    throw new Error(
      retryAt
        ? `No connection in this pool can serve now; the earliest may serve at ${retryAt.toISOString()}. Keys on the same account share its limit.`
        : "No connection in this pool can serve now. Check that a pool connection is enabled, compatible with the model, and has a valid key.",
    );
  }
}

/**
 * After a failed attempt: whether another pool key may serve this call,
 * the bounded same-key retry delay when that is the conduct, and the
 * actionable message for a local server that is off. Records the failover
 * event when switching. The caller owns restarting or backing up.
 */
export async function poolFailoverForError(input: {
  gateway: PiGatewayState;
  target: RuntimeModelTarget;
  candidate: PoolCandidate | undefined;
  capture: ModelResponseCapture;
  message: AssistantMessage;
  lastPartial: AssistantMessage | undefined;
  visibleOutput: boolean;
  tried: ReadonlySet<string>;
  blocked: ReadonlySet<string>;
  attemptsUsed: number;
}): Promise<{
  switchPoolKey: boolean;
  retrySameDelayMs: number | null;
  message?: string;
  errorClass: string;
}> {
  const { gateway, target, candidate } = input;
  const classification = classifyGatewayFailure({
    target,
    capture: input.capture,
    message: input.message,
  });
  const nextSelection = candidate
    ? await gateway.service.poolCandidates({
        userId: gateway.userId,
        spaceId: gateway.spaceId,
        poolKey: target.config.poolKey!,
        provider: target.config.provider,
        modelId: target.config.id,
        strategy: target.config.poolStrategy,
        excludeCredentialIds: new Set([...input.tried, ...input.blocked, candidate.credentialId]),
      })
    : { ordered: [], excluded: [], earliestRetryAt: null };
  const failedScope = candidate ? modelPoolScopeKey(candidate) : null;
  const decision = poolFailoverDecision({
    classification,
    visibleOutput: input.visibleOutput,
    toolCallProduced:
      messageHasToolCall(input.message) ||
      (input.lastPartial ? messageHasToolCall(input.lastPartial) : false),
    poolActivated: Boolean(candidate),
    localServer: isLocalModelConnection({
      provider: target.config.provider,
      baseUrl: target.config.baseUrl ?? target.model.baseUrl,
    }),
    candidateAvailable: nextSelection.ordered.length > 0,
    distinctScopeCandidateAvailable: nextSelection.ordered.some(
      (next) => modelPoolScopeKey(next) !== failedScope,
    ),
    attemptsUsed: input.attemptsUsed,
  });
  if (decision.switchPoolKey && candidate) {
    await gateway.service.recordEvent({
      userId: gateway.userId,
      spaceId: gateway.spaceId,
      type: "failover",
      credentialId: nextSelection.ordered[0]?.credentialId,
      scopeId: nextSelection.ordered[0]?.limitScopeId,
      detail: {
        provider: target.config.provider,
        modelId: target.config.id,
        poolKey: target.config.poolKey,
        fromCredentialId: candidate.credentialId,
        errorClass: classification.errorClass,
        reason: decision.reason,
      },
    });
  }
  return {
    switchPoolKey: decision.switchPoolKey && Boolean(candidate),
    retrySameDelayMs: decision.retrySameDelayMs,
    ...(decision.message && classification.errorClass === "network"
      ? { message: decision.message }
      : {}),
    errorClass: classification.errorClass,
  };
}

/**
 * A pool candidate the reservation engine blocked on capacity: another
 * scope may still serve, a saturated shared scope waits once bounded, and
 * otherwise the call fails cleanly — rotating keys on one account adds no
 * capacity, and the message never promises more quota. `blocked` is
 * updated in place; the caller restarts selection on `retry`.
 */
export async function poolCapacityBlock(input: {
  gateway: PiGatewayState;
  target: RuntimeModelTarget;
  candidate: PoolCandidate;
  error: ModelGatewayLimitError;
  tried: ReadonlySet<string>;
  blocked: Set<string>;
  waitUsed: boolean;
  signal: AbortSignal;
  onWaited(waitedMs: number): void;
}): Promise<{ action: "retry"; waitUsed: boolean } | { action: "fail"; error: Error }> {
  const { gateway, target, candidate, error } = input;
  input.blocked.add(candidate.credentialId);
  const blockedScope = modelPoolScopeKey(candidate);
  const selection = await gateway.service.poolCandidates({
    userId: gateway.userId,
    spaceId: gateway.spaceId,
    poolKey: target.config.poolKey!,
    provider: target.config.provider,
    modelId: target.config.id,
    strategy: target.config.poolStrategy,
    excludeCredentialIds: new Set([...input.tried, ...input.blocked]),
  });
  if (selection.ordered.some((next) => modelPoolScopeKey(next) !== blockedScope)) {
    return { action: "retry", waitUsed: input.waitUsed };
  }
  if (!input.waitUsed && error.retryAfterMs <= poolWaitBoundMs(gateway)) {
    const waitStarted = Date.now();
    await gateway.service.waitMs(error.retryAfterMs, input.signal);
    input.onWaited(Date.now() - waitStarted);
    input.blocked.clear();
    return { action: "retry", waitUsed: true };
  }
  const shared = error.blockedBy.some((blocked) => blocked.target.kind === "scope");
  return {
    action: "fail",
    error: shared
      ? new ModelGatewayLimitError(
          error.blockedBy,
          error.retryAfterMs,
          "Keys on the same account share that limit, so rotating keys adds no capacity",
        )
      : error,
  };
}
