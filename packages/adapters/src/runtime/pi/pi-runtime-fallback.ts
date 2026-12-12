import type {
  AssistantMessage,
  AssistantMessageEvent,
  ModelsSimpleStreamOptions,
  ModelThinkingLevel,
  ThinkingLevelMap,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import {
  isModelCredentialRejected,
  isRetryableProviderUnavailable,
  isTransientModelError,
} from "@rakazo/adapter-kit";
import type { ModelBackupOutcome } from "@rakazo/core";
import {
  abortableDelay,
  isAbortError,
  isMalformedToolCallArguments,
  MODEL_CONTEXT_TOO_SMALL_ERROR,
  MODEL_OUTPUT_CUT_ERROR,
  MODEL_OUTPUT_LIMIT_ERROR,
  MODEL_REQUEST_LIMIT_ERROR,
  providerRejection,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { affordableOpenRouterOutput } from "../../models/endpoints/openrouter-output-budget.js";
import type { PacerSlot } from "../../models/endpoints/token-pacer.js";
import { pacerTokensPerMinute, sharedTokenPacer } from "../../models/endpoints/token-pacer.js";
import { ModelGatewayLimitError } from "../../models/governance/model-gateway-reservations.js";
import { isLocalModelConnection } from "../../models/governance/model-token-estimation.js";
import { estimateModelContextTokens } from "../../models/model-context.js";
import { modelProviderDefinition } from "../../models/model-provider-registry.js";
import { ModelImageLimitError } from "../context/context-pruning.js";
import { ContextBudgetError } from "../context/context-selection.js";
import { reportedContextWindow } from "../context/reported-context-window.js";
import {
  isThinkingSignatureMismatch,
  withoutThinkingBlocks,
  withoutThinkingFrom,
} from "../thinking-signatures.js";
import type { PiGatewayState } from "./pi-gateway-attempt.js";
import {
  gatewayFailureMessage,
  poolActivatedFor,
  reserveGatewayAttempt,
  settleGatewayAttempt,
} from "./pi-gateway-attempt.js";
import { estimatePiImageTokens } from "./pi-image-context.js";
import { lengthRecovery } from "./pi-length-recovery.js";
import type { PoolCandidate, PoolProbeClaim } from "./pi-pool-attempt.js";
import { poolCapacityBlock, poolFailoverForError, selectPoolTarget } from "./pi-pool-attempt.js";
import { createBackupSelector } from "./pi-runtime-backups.js";
import { assistantText, messageHasToolCall, sanitizeProviderError } from "./pi-runtime-errors.js";
import {
  cappedRequestedOutput,
  effectiveOutputReserve,
  modelStreamTimeoutMs,
  operatorMaxTokens,
  resolveCompletionMaxTokens,
} from "./pi-runtime-limits.js";
import type { RuntimeModelTarget } from "./pi-runtime-models.js";
import {
  acceptedReasoningEfforts,
  modelTargetKey,
  sameModelTarget,
  thinkingLevelFor,
  withOutputBudget,
} from "./pi-runtime-models.js";
import {
  assistantHasVisibleOutput,
  eventHasVisibleText,
  isShownText,
} from "./pi-visible-output.js";
import {
  MODEL_STREAM_IDLE_TIMEOUT_MESSAGE,
  modelResponseCapture,
} from "./stream/pi-runtime-stream.js";

const MODEL_PROVIDER_RETRY_DELAYS_MS = [2_000, 8_000, 20_000] as const;
/** Same-model repeats of a call that ended normally with nothing to show, before a backup. */
const EMPTY_REPLY_RETRIES = 2;

/** Why a reply ended before the model finished it. */
export type CutReplyReason = "connection" | "limit";

export interface FallbackStreamState {
  request: AgentRunRequest;
  getActive(): RuntimeModelTarget;
  signal: AbortSignal;
  attempted: Set<string>;
  primaryFailure?: string;
  backupOutcomes: Map<string, ModelBackupOutcome>;
  /** Calls repeated, given more room or continued after a cut; bounded per run. */
  selfRecoveries: number;
  /** More room for the next call, after a call ran out of it inside a tool call. */
  nextCallRecovery?: { maxTokens?: number; thinkingLevel?: ModelThinkingLevel };
  /**
   * Replies ended early by a dropped connection or the output limit; the runtime asks the model
   * to continue them. Absent where nothing asks (subagents), so a cut there is not continued.
   */
  cutReplies?: WeakMap<AssistantMessage["content"], CutReplyReason>;
  /** The next call continues a cut reply, so a dropped connection there is not continued again. */
  continuingCutReply?: boolean;
  /**
   * Whether an empty reply now would leave the user with nothing at all. Such a reply is repeated
   * and then tried on the backups. Once the run has shown text or run tools, the runtime handles
   * an empty reply itself, so it passes through. Absent where nothing repeats one (subagents).
   */
  retriesEmptyReply?(): boolean;
  requiresImageInput(): boolean;
  onSwitch(target: RuntimeModelTarget): Promise<void>;
  onContextLimit(contextWindow: number): void;
  /**
   * The context a backup's own context policy would send on its first call. The policy shortens
   * older tool results and drops older turns to fit the backup's window, so a backup is judged on
   * that, not on a transcript sized for the primary. Throws ContextBudgetError when nothing fits.
   */
  prepareForTarget(
    target: RuntimeModelTarget,
    context: TranscriptContext,
    outputTokens: number,
  ): { context: TranscriptContext; bounded: boolean };
  isProviderFailure(message: AssistantMessage): boolean;
  /** Set once a provider rejected replayed thinking signatures; see thinking-signatures.ts. */
  dropThinkingBlocks?: boolean;
  /** Output reservations reduced by a rejected request, scoped to this run and connection. */
  outputCaps?: Map<string, number>;
  /** Thinking levels narrowed to the reasoning efforts an endpoint accepts, scoped to this run and connection. */
  thinkingLevelMaps?: Map<string, ThinkingLevelMap>;
  /**
   * Messages written before the last switch to a backup model. Their thinking is bound to the
   * model and transcript it was written for, and the backup's policy starts with a rebuild that
   * can rewrite earlier messages, so requests leave that thinking out from the switch on.
   */
  messagesBeforeSwitch?: number;
  stream(
    target: RuntimeModelTarget,
    context: TranscriptContext,
    options: ModelsSimpleStreamOptions | undefined,
  ): AssistantMessageEventStream;
  /**
   * Model gateway reservation service, when the deployment wired one. Each
   * attempt on a stored connection reserves against the shared counters
   * before sending and settles after; attempts without a stored connection
   * (deployment, organization, credits, operator local) are not governed.
   */
  gateway?: PiGatewayState;
}

export const MAX_SELF_RECOVERIES_PER_RUN = 3;
export function fallbackAwareModelStream(
  state: FallbackStreamState,
  context: TranscriptContext,
  options: ModelsSimpleStreamOptions | undefined,
): AssistantMessageEventStream {
  const output = new AssistantMessageEventStream();
  let lastPartial: AssistantMessage | undefined;
  const signal = options?.signal ? AbortSignal.any([state.signal, options.signal]) : state.signal;
  // Once a signature is rejected, requests omit those thinking blocks. Backup fit
  // must use that same context, or a usable backup can be skipped on discarded text.
  // A backup is judged on the context it would get after the switch, without earlier thinking.
  const requestContext = (switching = false) => {
    if (state.dropThinkingBlocks) return withoutThinkingBlocks(context);
    const before = switching ? context.messages.length : state.messagesBeforeSwitch;
    if (!before) return context;
    const messages = withoutThinkingFrom(context.messages, 0, before);
    return messages === context.messages ? context : { ...context, messages };
  };
  const signalAborted = () => signal.aborted;
  // A rotated pool key serves the requested model itself, not a backup.
  const servesRequestModel = (target: RuntimeModelTarget) =>
    sameModelTarget(target.config, state.request.model) ||
    Boolean(
      target.config.poolKey &&
        target.config.poolKey === state.request.model.poolKey &&
        target.config.provider === state.request.model.provider &&
        target.config.id === state.request.model.id,
    );
  const recordFailure = (target: RuntimeModelTarget, error: string) => {
    if (servesRequestModel(target)) return;
    state.backupOutcomes.set(modelTargetKey(target.config), {
      provider: target.config.provider,
      modelId: target.config.id,
      status: "failed",
      reason: sanitizeProviderError(target.config.provider, error),
    });
  };
  const finishWithThrownError = (target: RuntimeModelTarget, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    recordFailure(target, message);
    const aborted = signalAborted() || isAbortError(error);
    const stopReason: "aborted" | "error" = aborted ? "aborted" : "error";
    const failure: AssistantMessage = {
      role: "assistant",
      content: lastPartial?.content ?? [],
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
      stopReason,
      errorMessage: message,
      timestamp: Date.now(),
    };
    output.push({ type: "error", reason: stopReason, error: failure });
    output.end(failure);
  };
  const failIfAborted = (target: RuntimeModelTarget) => {
    if (!signalAborted()) return false;
    finishWithThrownError(target, new Error("Model request was aborted"));
    return true;
  };
  const nextBackup = createBackupSelector(state, signal, () => requestContext(true), options);
  /** Moves the run to the next usable backup; false when none is left. */
  const switchToNext = async (current: RuntimeModelTarget): Promise<boolean> => {
    const next = await nextBackup(current);
    if (!next || signalAborted()) return false;
    state.messagesBeforeSwitch = context.messages.length;
    await state.onSwitch(next);
    return true;
  };
  const run = async () => {
    let buffered: AssistantMessageEvent[] = [];
    let retries = 0;
    let recoveredIdle = false;
    let sizingFailure: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
    // Bound same-model retries. Explicit backups retain their per-model header
    // timeout: a post-header idle watchdog can already exceed that timeout.
    let startedAt = Date.now();
    const timeoutMs = options?.timeoutMs ?? modelStreamTimeoutMs();
    let firstRetryableError: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
    // Set once this call has been repeated after spending its output budget on nothing visible.
    let lengthRecovered = false;
    let regeneratedToolCall = false;
    let emptyRetries = 0;
    // Explicit-pool rotation for this call: keys tried or capacity-blocked,
    // the selected candidate and its half-open claim, and the one bounded
    // wait a saturated pool may take before failing cleanly or backing up.
    let poolTried = new Set<string>();
    let poolBlocked = new Set<string>();
    let poolAttempts = 0;
    let poolWaitUsed = false;
    let poolOverride: RuntimeModelTarget | undefined;
    let poolCandidate: PoolCandidate | undefined;
    let poolClaim: PoolProbeClaim | undefined;
    let poolRetryDelayMs: number | undefined;
    let outputBudget = state.nextCallRecovery?.maxTokens;
    let thinkingOverride = state.nextCallRecovery?.thinkingLevel;
    state.nextCallRecovery = undefined;
    // Each backup gets a fresh deadline, retry allowance, and model-specific settings.
    const resetForBackup = () => {
      startedAt = Date.now();
      retries = 0;
      recoveredIdle = false;
      firstRetryableError = undefined;
      outputBudget = undefined;
      thinkingOverride = undefined;
      sizingFailure = undefined;
      lengthRecovered = false;
      emptyRetries = 0;
      buffered = [];
      poolTried = new Set();
      poolBlocked = new Set();
      poolAttempts = 0;
      poolWaitUsed = false;
      poolOverride = undefined;
      poolCandidate = undefined;
      poolClaim = undefined;
      poolRetryDelayMs = undefined;
    };
    const releasePoolClaim = async () => {
      if (poolClaim && poolCandidate && state.gateway) {
        await state.gateway.service.releasePoolProbe({
          userId: state.gateway.userId,
          spaceId: state.gateway.spaceId,
          credentialId: poolCandidate.credentialId,
          ...poolClaim,
        });
      }
      poolClaim = undefined;
    };
    const continuingCutReply = Boolean(state.continuingCutReply);
    state.continuingCutReply = false;
    while (!signalAborted()) {
      const remainingMs = timeoutMs - (Date.now() - startedAt);
      const failure = sizingFailure ?? firstRetryableError;
      if ((retries > 0 || sizingFailure) && remainingMs <= 0 && failure) {
        output.push(failure);
        output.end(failure.error);
        return;
      }
      let active = poolOverride ?? state.getActive();
      // Explicit pool: choose this attempt's key before sizing or sending.
      // Retries of the same attempt keep the chosen key; a pool switch or
      // capacity block clears it and selection runs again, excluding tried.
      if (!poolCandidate && poolActivatedFor(active, state.request, state.gateway)) {
        try {
          const selected = await selectPoolTarget({
            gateway: state.gateway,
            request: state.request,
            anchor: active,
            tried: poolTried,
            blocked: poolBlocked,
            waitUsed: poolWaitUsed,
            signal,
            onWaited: (waitedMs) => {
              startedAt += waitedMs;
            },
          });
          active = selected.target;
          poolOverride = active;
          poolCandidate = selected.candidate;
          poolClaim = selected.claim;
          poolWaitUsed = selected.waitUsed;
        } catch (error) {
          if (signalAborted()) return finishWithThrownError(active, error);
          recordFailure(active, error instanceof Error ? error.message : String(error));
          if (await switchToNext(active)) {
            resetForBackup();
            continue;
          }
          return finishWithThrownError(active, error);
        }
      }
      const connectionKey = modelTargetKey(active.config);
      const thinkingLevelMap = state.thinkingLevelMaps?.get(connectionKey);
      const target = thinkingLevelMap
        ? { ...active, model: { ...active.model, thinkingLevelMap } }
        : active;
      const outputCap = state.outputCaps?.get(connectionKey);
      // Capture status and rate-limit headers of this attempt for the
      // gateway, chaining any caller hook.
      const responseCapture = modelResponseCapture(options?.onResponse);
      const attemptOptions = {
        ...options,
        ...(retries > 0 || sizingFailure ? { timeoutMs: remainingMs } : {}),
        maxTokens: cappedRequestedOutput(options?.maxTokens, outputCap),
        onResponse: responseCapture.onResponse,
      };
      lastPartial = undefined;
      let sawVisibleOutput = false;
      // A call whose empty reply would be repeated holds back whitespace-only text until real
      // output arrives, so a blank reply can still be discarded and repeated.
      const blankIsEmpty = state.retriesEmptyReply?.() === true;
      let restart = false;
      let stream: AssistantMessageEventStream;
      // A backup runs at its own effort, never the main model's.
      const runsRequestModel = servesRequestModel(target);
      const requestedThinking =
        target.config.thinkingLevel ??
        (runsRequestModel ? (options?.reasoning ?? state.request.model.thinkingLevel) : undefined);
      const thinkingLevel =
        thinkingOverride ??
        (target.model.reasoning ? thinkingLevelFor(target.model, requestedThinking) : "off");
      const sentTarget = outputBudget ? withOutputBudget(target, outputBudget) : target;
      const sentMaxTokens = resolveCompletionMaxTokens(
        sentTarget.model.maxTokens,
        sentTarget.config.maxTokens,
        attemptOptions.maxTokens,
        sentTarget.model.reasoning,
        sentTarget.model.contextWindow,
        operatorMaxTokens(sentTarget.model),
      );
      // Reserve against the shared gateway counters before this attempt is
      // sent. A blocked attempt may still move to an explicitly ordered
      // backup; it never rotates or fails over on its own.
      let gatewayHandle: Awaited<ReturnType<typeof reserveGatewayAttempt>>;
      try {
        gatewayHandle = await reserveGatewayAttempt({
          gateway: state.gateway,
          target,
          sentMaxTokens,
          modelMaxTokens: sentTarget.model.maxTokens,
          context: requestContext(),
          runId: state.request.runId,
          signal,
          // Pool keys answer at once: another scope may have capacity, and
          // a saturated shared scope waits once, bounded, below.
          wait: poolCandidate ? "none" : "bounded",
          probeClaimed: Boolean(poolClaim),
          previousHealth: poolCandidate?.healthStatus,
        });
      } catch (error) {
        await releasePoolClaim();
        if (signalAborted()) return finishWithThrownError(target, error);
        if (poolCandidate && error instanceof ModelGatewayLimitError && state.gateway) {
          const block = await poolCapacityBlock({
            gateway: state.gateway,
            target,
            candidate: poolCandidate,
            error,
            tried: poolTried,
            blocked: poolBlocked,
            waitUsed: poolWaitUsed,
            signal,
            onWaited: (waitedMs) => {
              startedAt += waitedMs;
            },
          });
          poolCandidate = undefined;
          poolOverride = undefined;
          if (block.action === "retry") {
            poolWaitUsed = block.waitUsed;
            continue;
          }
          recordFailure(target, block.error.message);
          if (await switchToNext(target)) {
            resetForBackup();
            continue;
          }
          return finishWithThrownError(target, block.error);
        }
        recordFailure(target, error instanceof Error ? error.message : String(error));
        if (await switchToNext(target)) {
          resetForBackup();
          continue;
        }
        return finishWithThrownError(target, error);
      }
      // Time spent waiting for capacity is not model time.
      if (gatewayHandle) startedAt += gatewayHandle.waitedMs;
      if (gatewayHandle && failIfAborted(target)) {
        await gatewayHandle.release();
        await releasePoolClaim();
        return;
      }
      const settleGateway = (message: AssistantMessage, aborted = false) =>
        settleGatewayAttempt({
          handle: gatewayHandle,
          target,
          capture: responseCapture,
          message,
          aborted,
        });
      // Wait only as long as RAKAZO_LOCAL_TOKENS_PER_MINUTE needs (token-pacer.ts).
      // The pacer serves the operator local provider, which has no stored
      // connection; when the gateway reserved this attempt, its counters are
      // the only ones that apply, so the same tokens are never counted twice.
      let paceSlot: PacerSlot | undefined;
      const paceLimit = gatewayHandle?.reservationId
        ? undefined
        : pacerTokensPerMinute(target.config.provider);
      if (paceLimit !== undefined) {
        const paced = await sharedTokenPacer.acquire(
          `${target.config.provider}|${sentTarget.model.baseUrl}`,
          estimateModelContextTokens(requestContext(), estimatePiImageTokens),
          paceLimit,
          signal,
        );
        paceSlot = paced.slot;
        // Time spent pacing is not model time: keep it out of the request budget.
        startedAt += paced.waitedMs;
        if (paced.waitedMs >= 1_000) {
          getLogger().info("model.pacer.wait", {
            runId: state.request.runId,
            provider: target.config.provider,
            waitedMs: paced.waitedMs,
          });
        }
      }
      if (poolCandidate) poolAttempts += 1;
      try {
        const apiKey = target.credentials?.accessToken ?? target.apiKey;
        const reasoning = thinkingLevel === "off" ? undefined : thinkingLevel;
        stream = state.stream(
          sentTarget,
          requestContext(),
          // With backups the switch replaces the SDK's retry, so a hung model is not waited on twice.
          // A gateway reservation likewise covers exactly one HTTP attempt, so
          // hidden SDK retries are off and this loop's own retries re-reserve.
          state.request.fallbackModels?.length || gatewayHandle?.reservationId
            ? { ...attemptOptions, apiKey, reasoning, maxRetries: 0 }
            : thinkingOverride
              ? { ...attemptOptions, reasoning }
              : attemptOptions,
        );
      } catch (error) {
        paceSlot?.release();
        // The stream never started, so nothing was sent: free the reservation.
        await gatewayHandle?.release();
        await releasePoolClaim();
        if (
          (error instanceof ContextBudgetError || error instanceof ModelImageLimitError) &&
          !signalAborted()
        ) {
          const diagnostic = sizingFailure?.error.errorMessage ?? error.message;
          const reason = sanitizeProviderError(target.config.provider, diagnostic);
          if (runsRequestModel) state.primaryFailure = reason;
          recordFailure(target, reason);
          if (await switchToNext(target)) {
            resetForBackup();
            continue;
          }
          return finishWithThrownError(target, reason);
        }
        return finishWithThrownError(target, error);
      }
      try {
        for await (const event of stream) {
          if (event.type === "error") paceSlot?.release();
          if (event.type === "done")
            paceSlot?.settle(event.message.usage.input + event.message.usage.cacheRead);
          // Settle before any restart, backup switch or terminal handling:
          // the next attempt must already see this attempt in the counters,
          // and a concurrency slot must be free before it reserves its own.
          if (event.type === "done") await settleGateway(event.message);
          if (event.type === "error") await settleGateway(event.error);
          if (event.type === "error") {
            recordFailure(target, event.error.errorMessage ?? "Model request failed.");
            let terminalEvent = event;
            let requestLimitTooSmall = false;
            const { status, requestLimit, pausedEndpoint } = providerRejection(
              event.error.errorMessage ?? "",
            );
            const requestTooLarge = requestLimit !== undefined;
            // A failed call runs none of its tool calls, so only text counts as shown.
            const hasTerminalVisibleOutput = isShownText(assistantText(event.error), blankIsEmpty);
            if (
              !sawVisibleOutput &&
              !hasTerminalVisibleOutput &&
              event.reason === "error" &&
              !signalAborted() &&
              !sizingFailure &&
              state.isProviderFailure(event.error)
            ) {
              const malformedToolCall =
                !requestTooLarge &&
                (event.error.rawStopReason === "MALFORMED_FUNCTION_CALL" ||
                  isMalformedToolCallArguments(event.error.errorMessage ?? ""));
              if (
                malformedToolCall &&
                !regeneratedToolCall &&
                state.selfRecoveries < MAX_SELF_RECOVERIES_PER_RUN
              ) {
                // The provider rejected its own output. Regenerate only this model step;
                // the context already contains the results of all previously executed tools.
                regeneratedToolCall = true;
                state.selfRecoveries += 1;
                getLogger().info("model.malformed_tool_call.retry", {
                  runId: state.request.runId,
                  provider: target.config.provider,
                  model: target.config.id,
                });
                lastPartial = undefined;
                buffered = [];
                restart = true;
                break;
              }
              const requestWindow = modelProviderDefinition(
                target.config.provider,
              )?.requestContextWindow?.(
                status,
                event.error.errorMessage,
                target.model.contextWindow,
              );
              const contextWindow =
                requestWindow ??
                reportedContextWindow(
                  target.config.provider,
                  event.error.errorMessage,
                  target.model.contextWindow,
                );
              if (contextWindow !== undefined && Date.now() - startedAt < timeoutMs) {
                const requiredContext = requestContext();
                const minimumInput = estimateModelContextTokens({
                  ...requiredContext,
                  messages: requiredContext.messages.filter((message) => message.role === "system"),
                });
                const outputReserve = effectiveOutputReserve(contextWindow, sentMaxTokens);
                requestLimitTooSmall = minimumInput >= contextWindow - outputReserve;
                getLogger().info(
                  requestLimitTooSmall
                    ? "model.context_limit.refused"
                    : "model.context_limit.reduced",
                  {
                    runId: state.request.runId,
                    provider: target.config.provider,
                    model: target.config.id,
                    contextWindow,
                  },
                );
                if (!requestLimitTooSmall) {
                  state.onContextLimit(contextWindow);
                  sizingFailure = event;
                  buffered = [];
                  restart = true;
                  break;
                }
                if (status !== 413 || requestWindow !== undefined) {
                  const limitError =
                    requestWindow === undefined
                      ? MODEL_CONTEXT_TOO_SMALL_ERROR
                      : MODEL_REQUEST_LIMIT_ERROR;
                  terminalEvent = { ...event, error: { ...event.error, errorMessage: limitError } };
                  recordFailure(target, limitError);
                }
              }
              const affordable = affordableOpenRouterOutput(
                target.config.provider,
                event.error.errorMessage,
                sentMaxTokens,
              );
              if (affordable !== undefined && Date.now() - startedAt < timeoutMs) {
                state.outputCaps ??= new Map();
                state.outputCaps.set(connectionKey, affordable);
                getLogger().info("model.output_reservation.reduced", {
                  runId: state.request.runId,
                  provider: target.config.provider,
                  model: target.config.id,
                  requestedMaxTokens: sentMaxTokens,
                  effectiveMaxTokens: affordable,
                });
                sizingFailure = event;
                buffered = [];
                restart = true;
                break;
              }
            }
            const narrowedThinking =
              !sawVisibleOutput &&
              !hasTerminalVisibleOutput &&
              event.reason === "error" &&
              !signalAborted() &&
              !requestTooLarge &&
              !thinkingLevelMap
                ? acceptedReasoningEfforts(target.model, event.error.errorMessage)
                : undefined;
            if (narrowedThinking) {
              state.thinkingLevelMaps ??= new Map();
              state.thinkingLevelMaps.set(connectionKey, narrowedThinking);
              buffered = [];
              restart = true;
              break;
            }
            if (
              !sawVisibleOutput &&
              !hasTerminalVisibleOutput &&
              event.reason === "error" &&
              !signalAborted() &&
              !requestTooLarge &&
              !state.dropThinkingBlocks &&
              isThinkingSignatureMismatch(event.error.errorMessage)
            ) {
              // Later calls in this run skip the stale thinking up front instead of failing first.
              state.dropThinkingBlocks = true;
              buffered = [];
              restart = true;
              break;
            }
            // Explicit pool failover, before any backup: another key of the
            // same provider/model may serve only before visible output or a
            // produced tool call, and only when the error class makes a
            // different key plausible (see model-credential-health).
            const localTarget = isLocalModelConnection({
              provider: target.config.provider,
              baseUrl: target.config.baseUrl ?? target.model.baseUrl,
            });
            if (
              (poolCandidate || localTarget) &&
              state.gateway &&
              event.reason === "error" &&
              !signalAborted() &&
              !sizingFailure
            ) {
              const decision = await poolFailoverForError({
                gateway: state.gateway,
                target,
                candidate: poolCandidate,
                capture: responseCapture,
                message: event.error,
                lastPartial,
                visibleOutput: sawVisibleOutput || hasTerminalVisibleOutput,
                tried: poolTried,
                blocked: poolBlocked,
                attemptsUsed: poolAttempts,
              });
              poolRetryDelayMs = decision.retrySameDelayMs ?? undefined;
              if (decision.switchPoolKey && poolCandidate) {
                poolTried.add(poolCandidate.credentialId);
                poolCandidate = undefined;
                poolClaim = undefined;
                poolOverride = undefined;
                poolRetryDelayMs = undefined;
                lastPartial = undefined;
                buffered = [];
                restart = true;
                break;
              }
              if (decision.message) {
                // A local server that is off: actionable, and never a
                // silent move remote. An explicitly ordered backup below
                // may still serve; that is the member's own choice.
                terminalEvent = {
                  ...event,
                  error: { ...event.error, errorMessage: decision.message },
                };
              }
            }
            const requiresDifferentModel =
              requestLimitTooSmall || requestTooLarge || pausedEndpoint;
            if (
              !sawVisibleOutput &&
              !hasTerminalVisibleOutput &&
              event.reason === "error" &&
              !signalAborted() &&
              state.isProviderFailure(event.error) &&
              (requiresDifferentModel ||
                isRetryableProviderUnavailable(event.error) ||
                isModelCredentialRejected(event.error))
            ) {
              const reason = terminalEvent.error.errorMessage ?? "Model request failed.";
              if (
                runsRequestModel &&
                (requiresDifferentModel || state.primaryFailure === undefined)
              )
                state.primaryFailure = sanitizeProviderError(target.config.provider, reason);
              const switched = await switchToNext(target);
              if (failIfAborted(target)) return;
              if (switched) {
                resetForBackup();
                restart = true;
                break;
              }
              // A paused endpoint or a request that cannot fit needs a different model.
              // Other failures retry the same model only when they are transient.
              if (!requiresDifferentModel && isTransientModelError(event.error)) {
                firstRetryableError ??= event;
                const idle = event.error.errorMessage === MODEL_STREAM_IDLE_TIMEOUT_MESSAGE;
                const baseDelay = idle
                  ? recoveredIdle
                    ? undefined
                    : MODEL_PROVIDER_RETRY_DELAYS_MS[0]
                  : MODEL_PROVIDER_RETRY_DELAYS_MS[retries];
                // Class backoff (capacity/server/network/rate limit) can
                // only lengthen the bounded same-key retry, never shorten
                // it or extend it past the attempt window checked below.
                const delay =
                  baseDelay === undefined ? undefined : Math.max(baseDelay, poolRetryDelayMs ?? 0);
                if (idle && delay !== undefined) {
                  // The post-header idle bound can outlast the header retry window.
                  // Renew it once for this empty call, retaining completed tool results.
                  recoveredIdle = true;
                  startedAt = Date.now();
                }
                // Ordinary failures and backoff share the remaining retry window.
                if (delay !== undefined && Date.now() - startedAt + delay < timeoutMs) {
                  retries += 1;
                  await abortableDelay(delay, signal);
                  if (failIfAborted(target)) return;
                  if (Date.now() - startedAt < timeoutMs) {
                    buffered = [];
                    restart = true;
                    break;
                  }
                }
                terminalEvent = firstRetryableError;
              }
            }
            const cutText = lastPartial ? assistantText(lastPartial) : "";
            if (
              state.cutReplies &&
              sawVisibleOutput &&
              lastPartial &&
              cutText &&
              !continuingCutReply &&
              !messageHasToolCall(lastPartial) &&
              event.reason === "error" &&
              !signalAborted() &&
              state.selfRecoveries < MAX_SELF_RECOVERIES_PER_RUN &&
              isTransientModelError(event.error)
            ) {
              // End the call with the text the user already sees; the runtime asks for the rest.
              // The terminal message can hold text that never arrived as a delta.
              const { errorMessage: _dropped, ...ended } = event.error;
              const cut: AssistantMessage = {
                ...ended,
                content: (assistantText(event.error) ? event.error : lastPartial).content.filter(
                  (part) => part.type === "text",
                ),
                stopReason: "stop",
              };
              state.selfRecoveries += 1;
              state.cutReplies.set(cut.content, "connection");
              state.continuingCutReply = true;
              for (const pending of buffered) output.push(pending);
              buffered = [];
              output.push({ type: "done", reason: "stop", message: cut });
              output.end(cut);
              return;
            }
            for (const pending of buffered) output.push(pending);
            buffered = [];
            const terminal =
              sawVisibleOutput && event.error.content.length === 0 && lastPartial
                ? { ...event, error: { ...event.error, content: lastPartial.content } }
                : terminalEvent;
            output.push(terminal);
            output.end(terminal.error);
            return;
          }
          if (event.type === "done") {
            sizingFailure = undefined;
            state.primaryFailure = undefined;
            state.backupOutcomes.delete(modelTargetKey(target.config));
            if (
              event.message.stopReason === "length" &&
              !event.message.errorMessage &&
              messageHasToolCall(event.message)
            ) {
              // pi fails a tool call cut at the limit and asks for it again. That re-issue gets
              // more room; once the run's recoveries are spent, the run fails instead of looping.
              if (state.selfRecoveries >= MAX_SELF_RECOVERIES_PER_RUN) {
                const failure: AssistantMessage = {
                  ...event.message,
                  content: event.message.content.filter((part) => part.type !== "toolCall"),
                  stopReason: "error",
                  errorMessage: assistantText(event.message).trim()
                    ? MODEL_OUTPUT_CUT_ERROR
                    : MODEL_OUTPUT_LIMIT_ERROR,
                };
                for (const pending of buffered) output.push(pending);
                buffered = [];
                output.push({ type: "error", reason: "error", error: failure });
                output.end(failure);
                return;
              }
              state.selfRecoveries += 1;
              state.nextCallRecovery = lengthRecovery(
                target,
                sentMaxTokens,
                thinkingLevel,
                outputCap,
              );
            }
            if (
              state.cutReplies &&
              event.message.stopReason === "length" &&
              !event.message.errorMessage &&
              !messageHasToolCall(event.message) &&
              assistantText(event.message).trim() &&
              !signalAborted()
            ) {
              // A reply that ran out of room mid-way is not an answer. It is continued in a call
              // with more room, again if the continuation runs out too, while the run has
              // recoveries left; after that the run fails and keeps the text written so far.
              const ended: AssistantMessage = {
                ...event.message,
                content: event.message.content.filter((part) => part.type === "text"),
              };
              const message: AssistantMessage =
                state.selfRecoveries >= MAX_SELF_RECOVERIES_PER_RUN
                  ? { ...ended, stopReason: "error", errorMessage: MODEL_OUTPUT_CUT_ERROR }
                  : { ...ended, stopReason: "stop" };
              if (message.stopReason === "stop") {
                state.selfRecoveries += 1;
                state.cutReplies.set(message.content, "limit");
                state.continuingCutReply = true;
                state.nextCallRecovery = lengthRecovery(
                  target,
                  sentMaxTokens,
                  thinkingLevel,
                  outputCap,
                );
              }
              for (const pending of buffered) output.push(pending);
              buffered = [];
              output.push(
                message.stopReason === "stop"
                  ? { type: "done", reason: "stop", message }
                  : { type: "error", reason: "error", error: message },
              );
              output.end(message);
              return;
            }
            const recovery =
              !lengthRecovered &&
              event.message.stopReason === "length" &&
              !event.message.errorMessage &&
              !assistantHasVisibleOutput(event.message) &&
              state.selfRecoveries < MAX_SELF_RECOVERIES_PER_RUN &&
              !signalAborted()
                ? lengthRecovery(target, sentMaxTokens, thinkingLevel, outputCap)
                : undefined;
            if (recovery) {
              // Repeat the call from the same context; its thinking is discarded with `buffered`.
              state.selfRecoveries += 1;
              lengthRecovered = true;
              outputBudget = recovery.maxTokens ?? outputBudget;
              thinkingOverride = recovery.thinkingLevel ?? thinkingOverride;
              buffered = [];
              restart = true;
              break;
            }
            if (
              event.message.stopReason === "stop" &&
              !sawVisibleOutput &&
              blankIsEmpty &&
              !assistantHasVisibleOutput(event.message, true) &&
              !signalAborted()
            ) {
              // An empty or thinking-only reply is a provider glitch, not an answer. Repeat the
              // call from the same context with backoff, then try the backups; only when every
              // attempt is empty does the reply pass through. Its thinking is discarded with
              // `buffered`, so nothing of a repeated call reaches the transcript.
              getLogger().info("model.empty_reply", {
                runId: state.request.runId,
                provider: target.config.provider,
                model: target.config.id,
                retries: emptyRetries,
              });
              // A cancellation while waiting must not carry the discarded call's thinking.
              lastPartial = undefined;
              if (emptyRetries < EMPTY_REPLY_RETRIES) {
                await abortableDelay(MODEL_PROVIDER_RETRY_DELAYS_MS[emptyRetries] ?? 0, signal);
                if (failIfAborted(target)) return;
                emptyRetries += 1;
                // The empty call finished, so the next one gets its own request window.
                startedAt = Date.now();
                buffered = [];
                restart = true;
                break;
              }
              const switched = await switchToNext(target);
              if (failIfAborted(target)) return;
              if (switched) {
                resetForBackup();
                restart = true;
                break;
              }
            }
            for (const pending of buffered) output.push(pending);
            buffered = [];
            output.push(event);
            output.end(event.message);
            return;
          }
          lastPartial = {
            ...event.partial,
            content: event.partial.content.map((part) => ({ ...part })),
          };
          if (eventHasVisibleText(event, blankIsEmpty)) {
            sawVisibleOutput = true;
            for (const pending of buffered) output.push(pending);
            buffered = [];
            output.push(event);
          } else if (sawVisibleOutput) {
            output.push(event);
          } else {
            buffered.push(event);
          }
        }
      } catch (error) {
        // The attempt may have reached the provider: settle it as sent with
        // the prudent estimate, never release it.
        await settleGateway(
          gatewayFailureMessage(
            target,
            lastPartial,
            error instanceof Error ? error.message : String(error),
            signalAborted(),
          ),
          signalAborted(),
        );
        for (const pending of buffered) output.push(pending);
        return finishWithThrownError(target, error);
      }
      if (restart) continue;
      await settleGateway(
        gatewayFailureMessage(
          target,
          lastPartial,
          "Model stream ended without a terminal event",
          false,
        ),
      );
      for (const pending of buffered) output.push(pending);
      return finishWithThrownError(
        target,
        new Error("Model stream ended without a terminal event"),
      );
    }
    const target = state.getActive();
    finishWithThrownError(target, new Error("Model request was aborted"));
  };
  void run().catch((error: unknown) => finishWithThrownError(state.getActive(), error));
  return output;
}
