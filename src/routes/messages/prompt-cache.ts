import type { AnthropicMessagesPayload } from "./anthropic-types"

const PROMPT_CACHE_BREAKPOINT = { type: "ephemeral" } as const

/**
 * Messages caches a prompt only up to blocks marked with `cache_control`, so
 * mark the end of the instructions and the end of the conversation, as
 * Copilot's own Claude client does. The next turn then reads that prefix from
 * the cache instead of processing it again. Thinking and empty text blocks
 * cannot carry a marker.
 */
export function markPromptCacheBreakpoints(
  payload: AnthropicMessagesPayload,
): void {
  if (typeof payload.system === "string" && payload.system) {
    payload.system = [
      {
        type: "text",
        text: payload.system,
        cache_control: { ...PROMPT_CACHE_BREAKPOINT },
      },
    ]
  }
  const last = payload.messages.at(-1)
  if (!last) return
  if (typeof last.content === "string") {
    if (!last.content) return
    last.content = [
      {
        type: "text",
        text: last.content,
        cache_control: { ...PROMPT_CACHE_BREAKPOINT },
      },
    ]
    return
  }
  const block = last.content.findLast(
    (candidate) =>
      candidate.type !== "thinking"
      && candidate.type !== "redacted_thinking"
      && (candidate.type !== "text"
        || (typeof candidate.text === "string" && candidate.text.length > 0)),
  )
  if (block) block.cache_control = { ...PROMPT_CACHE_BREAKPOINT }
}
