import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import { assistantText } from "./pi-runtime-errors.js";

/**
 * What counts as shown to the member during a streamed call. The fallback
 * loop may only restart or switch keys before anything here is visible:
 * after shown text, nothing restarts silently on another key or provider.
 */

/**
 * Whether reply text counts as shown. With `blankIsEmpty`, whitespace-only text does not: a call
 * whose empty reply is repeated holds it back, so a blank reply can still be discarded.
 */
export function isShownText(text: string, blankIsEmpty: boolean): boolean {
  return (blankIsEmpty ? text.trim() : text).length > 0;
}

/**
 * Reply text or a tool call. Thinking alone is never shown or run, so a call that has only
 * thought can be retried from scratch with its thinking discarded.
 */
export function assistantHasVisibleOutput(
  message: AssistantMessage,
  blankIsEmpty = false,
): boolean {
  return message.content.some(
    (part) =>
      part.type === "toolCall" || (part.type === "text" && isShownText(part.text, blankIsEmpty)),
  );
}

/**
 * Reply text the user is shown as it streams. Thinking and tool calls are held back until the
 * call ends: no tool runs before then and nothing renders a tool call's arguments, so a call that
 * fails before any text can be retried from scratch with its partial tool calls discarded. With
 * `blankIsEmpty`, whitespace-only text is held back too.
 */
export function eventHasVisibleText(
  event: Exclude<AssistantMessageEvent, { type: "done" } | { type: "error" }>,
  blankIsEmpty = false,
): boolean {
  if (event.type === "text_delta") return isShownText(event.delta, blankIsEmpty);
  if (event.type === "text_end") return isShownText(event.content, blankIsEmpty);
  return isShownText(assistantText(event.partial), blankIsEmpty);
}
