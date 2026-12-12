import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { effectiveOutputReserve } from "./pi-runtime-limits.js";
import type { RuntimeModelTarget } from "./pi-runtime-models.js";

/**
 * More room for a call that spent its output budget before writing
 * anything visible. Split from the fallback loop, which decides when a
 * recovery is spent; this module only sizes the next attempt.
 */

const LOWEST_FIRST_THINKING_LEVELS: readonly ModelThinkingLevel[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/**
 * A call that spent its whole output budget before writing anything gets one more try with
 * more room: double the budget within the model's ceiling, the input reserve and any output cap
 * the provider asked for, or, when the user set the budget or it is already at that ceiling,
 * one thinking level less (never off, which some endpoints refuse).
 */
export function lengthRecovery(
  target: RuntimeModelTarget,
  sentMaxTokens: number,
  thinkingLevel: ModelThinkingLevel,
  outputCap?: number,
): { maxTokens?: number; thinkingLevel?: ModelThinkingLevel } | undefined {
  if (target.config.maxTokens === undefined) {
    const doubled = Math.min(
      target.cardMaxTokens ?? Number.POSITIVE_INFINITY,
      outputCap ?? Number.POSITIVE_INFINITY,
      sentMaxTokens * 2,
    );
    const maxTokens = target.model.contextWindow
      ? effectiveOutputReserve(target.model.contextWindow, doubled)
      : doubled;
    if (Number.isFinite(maxTokens) && maxTokens > sentMaxTokens) return { maxTokens };
  }
  if (thinkingLevel === "off") return undefined;
  const supported = getSupportedThinkingLevels(target.model);
  const lower = LOWEST_FIRST_THINKING_LEVELS.slice(
    0,
    LOWEST_FIRST_THINKING_LEVELS.indexOf(thinkingLevel),
  ).findLast((level) => supported.includes(level));
  return lower ? { thinkingLevel: lower } : undefined;
}
