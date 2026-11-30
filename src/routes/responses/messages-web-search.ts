import type {
  AnthropicAssistantContentBlock,
  AnthropicMessage,
  AnthropicNamedTool,
  AnthropicToolResultBlock,
} from "~/routes/messages/anthropic-types"
import type { ResponseOutputWebSearchCall } from "~/services/copilot/create-responses"
import type { ManagedWebRound } from "~/services/web/tool-loop"
import type { ManagedWebSearchReplay } from "~/services/web/web-search-replay"

import { createWebSearchAnthropicTool } from "~/services/copilot/mcp-web-search"
import { adoptManagedWebSearchTool } from "~/services/web/tool-context"
import {
  isReplayToolUse,
  managedWebSearchCall,
} from "~/services/web/web-search-replay"

import { isAnthropicAssistantMessage } from "../messages/anthropic-types"

/**
 * A `web_search_call` for each managed call of a round, keyed by its
 * tool_use ID, carrying the call and the result the loop sent the model.
 */
export function managedWebSearchCalls(
  round: ManagedWebRound,
): Map<string, ResponseOutputWebSearchCall> {
  const content: Array<unknown> =
    Array.isArray(round.response.content) ? round.response.content : []
  const answered = content.flatMap((block) => {
    if (!isReplayToolUse(block)) return []
    const done = round.completed.find((entry) => entry.call.id === block.id)
    return done ? [{ block, result: done.result }] : []
  })
  const calls = new Map<string, ResponseOutputWebSearchCall>()
  for (const [index, { block, result }] of answered.entries()) {
    calls.set(
      block.id,
      managedWebSearchCall(block, result, { index, count: answered.length }),
    )
  }
  return calls
}

function appendAssistantBlock(
  messages: Array<AnthropicMessage>,
  block: AnthropicAssistantContentBlock,
): void {
  const previous = messages.at(-1)
  if (
    previous
    && isAnthropicAssistantMessage(previous)
    && Array.isArray(previous.content)
  ) {
    previous.content.push(block)
    return
  }
  messages.push({ role: "assistant", content: [block] })
}

/** Reasoning and assistant text can sit between the calls of one round. */
function continuesAssistantTurn(item: Record<string, unknown>): boolean {
  return (
    item.type === "reasoning"
    || ((item.type === undefined || item.type === "message")
      && item.role === "assistant")
  )
}

/**
 * Rebuilds replayed managed searches as the loop sent them: each call joins
 * the assistant turn that requested it, and the round's results form the
 * next user turn once its last call is replayed.
 */
export class ManagedWebSearchHistory {
  readonly toolNames = new Set<string>()
  private readonly messages: Array<AnthropicMessage>
  private readonly results: Array<AnthropicToolResultBlock> = []

  constructor(messages: Array<AnthropicMessage>) {
    this.messages = messages
  }

  /** Close an unfinished round before an item that cannot belong to it. */
  settleBefore(
    item: Record<string, unknown>,
    replay: ManagedWebSearchReplay | undefined,
  ): void {
    if (replay ? replay.index > 0 : continuesAssistantTurn(item)) return
    this.flush()
  }

  add(replay: ManagedWebSearchReplay): void {
    appendAssistantBlock(this.messages, structuredClone(replay.toolUse))
    this.results.push(structuredClone(replay.toolResult))
    this.toolNames.add(replay.toolUse.name)
    if (replay.index === replay.count - 1) this.flush()
  }

  flush(): void {
    if (this.results.length === 0) return
    this.messages.push({ role: "user", content: this.results.splice(0) })
  }
}

/**
 * The Anthropic Messages API rejects tool history in a request that declares
 * no tools. A request without tools of its own declares the replayed search
 * tools, owned by the gateway so the managed loop answers them if Claude
 * searches again.
 */
export function declareReplayedWebSearchTools(
  tools: Array<AnthropicNamedTool> | undefined,
  names: ReadonlySet<string>,
): Array<AnthropicNamedTool> | undefined {
  if ((tools && tools.length > 0) || names.size === 0) return tools
  return [...names].map((name) => {
    adoptManagedWebSearchTool(name)
    return { ...createWebSearchAnthropicTool(), name }
  })
}
