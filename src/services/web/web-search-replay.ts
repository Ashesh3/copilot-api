import type {
  AnthropicToolResultBlock,
  AnthropicToolUseBlock,
} from "~/routes/messages/anthropic-types"
import type { ResponseOutputWebSearchCall } from "~/services/copilot/create-responses"

import type { ManagedToolResult } from "./tool-executor"
import type { CompletedWebCall } from "./tool-output"

import { RESPONSES_CALL_TYPES } from "./droid-web-protocol"
import { requestedWebPages } from "./page-urls"
import { isRecord } from "./tool-context"
import { records, responseOutputText } from "./tool-output"

/**
 * Opaque state of a gateway-run search that a Responses client keeps as a
 * `web_search_call`: the exact tool call and result of the search, in
 * Messages form, and the call's position in its round. The model's later
 * output in the turn followed that history, so a replay restores it as the
 * loop sent it: the Messages bridge as tool_use and tool_result, native
 * Responses as function_call and function_call_output. The tag names the
 * encoding; the content is not authenticated.
 */
const MANAGED_WEB_SEARCH_ENVELOPE_PREFIX = "capi_anthropic_web_search_v1:"
/** One limit for writing and reading, so every written envelope replays. */
const MAX_ENVELOPE_LENGTH = 4 * 1024 * 1024
/** The JSON bytes that stay within the limit once base64url-encoded. */
const MAX_ENVELOPE_JSON_BYTES = Math.floor(
  ((MAX_ENVELOPE_LENGTH - MANAGED_WEB_SEARCH_ENVELOPE_PREFIX.length) * 3) / 4,
)

type JsonRecord = Record<string, unknown>

export interface ManagedWebSearchReplay {
  readonly toolUse: AnthropicToolUseBlock
  readonly toolResult: AnthropicToolResultBlock
  /** The call's position among the managed calls of its round. */
  readonly index: number
  readonly count: number
  /** A root signature covers the complete decoded envelope, not one child. */
  readonly signed?: true
  /**
   * The round ended by handing client calls back to the client, so the
   * round's results follow those calls in a replay.
   */
  readonly handoff?: true
}

export function isReplayToolUse(
  value: unknown,
): value is AnthropicToolUseBlock {
  return (
    isRecord(value)
    && value.type === "tool_use"
    && typeof value.id === "string"
    && value.id.length > 0
    && typeof value.name === "string"
    && value.name.length > 0
    && isRecord(value.input)
  )
}

function isToolResult(
  value: unknown,
  toolUseId: string,
): value is AnthropicToolResultBlock {
  return (
    isRecord(value)
    && value.type === "tool_result"
    && value.tool_use_id === toolUseId
    && typeof value.content === "string"
    && (value.is_error === undefined || value.is_error === true)
  )
}

function isPosition(index: unknown, count: unknown): boolean {
  return (
    typeof index === "number"
    && typeof count === "number"
    && Number.isSafeInteger(index)
    && Number.isSafeInteger(count)
    && index >= 0
    && index < count
  )
}

function envelopeJson(replay: ManagedWebSearchReplay): string {
  return JSON.stringify({
    tool_use: replay.toolUse,
    tool_result: replay.toolResult,
    index: replay.index,
    count: replay.count,
    ...(replay.handoff ? { handoff: true } : {}),
  })
}

function fitsEnvelope(json: string): boolean {
  return Buffer.byteLength(json, "utf8") <= MAX_ENVELOPE_JSON_BYTES
}

/**
 * The envelope JSON within the limit. A result too large to fit keeps its
 * beginning and a note of the cut, so the call, its query and most of the
 * result still replay. That copy differs from the result the model read, so
 * Messages may drop the thinking that followed it in its turn; later turns
 * are produced after the shortened copy and replay it exactly. Undefined only
 * when the call itself cannot fit.
 */
function fitEnvelopeJson(replay: ManagedWebSearchReplay): string | undefined {
  const json = envelopeJson(replay)
  if (fitsEnvelope(json)) return json
  const text = replay.toolResult.content
  if (typeof text !== "string") return undefined
  const shortened = (kept: number) =>
    envelopeJson({
      ...replay,
      toolResult: {
        ...replay.toolResult,
        content: `${text.slice(0, kept)}\n\n[Result truncated by the gateway: showing the first ${kept} of ${text.length} characters.]`,
      },
    })
  if (!fitsEnvelope(shortened(0))) return undefined
  let low = 0
  let high = text.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (fitsEnvelope(shortened(middle))) low = middle
    else high = middle - 1
  }
  // Never cut a character in half: the last kept unit cannot open a pair.
  if (low > 0 && (text.codePointAt(low - 1) ?? 0) > 0xff_ff) low -= 1
  return shortened(low)
}

function encodeReplay(replay: ManagedWebSearchReplay): string | undefined {
  const json = fitEnvelopeJson(replay)
  if (json === undefined) return undefined
  return (
    MANAGED_WEB_SEARCH_ENVELOPE_PREFIX
    + Buffer.from(json, "utf8").toString("base64url")
  )
}

export function readManagedWebSearchReplay(
  value: unknown,
): ManagedWebSearchReplay | undefined {
  if (
    typeof value !== "string"
    || value.length > MAX_ENVELOPE_LENGTH
    || !value.startsWith(MANAGED_WEB_SEARCH_ENVELOPE_PREFIX)
  ) {
    return undefined
  }
  const encoded = value.slice(MANAGED_WEB_SEARCH_ENVELOPE_PREFIX.length)
  if (!/^[\w-]+$/.test(encoded)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as unknown
  } catch {
    return undefined
  }
  if (
    !isRecord(parsed)
    || !isReplayToolUse(parsed.tool_use)
    || !isToolResult(parsed.tool_result, parsed.tool_use.id)
    || !isPosition(parsed.index, parsed.count)
  ) {
    return undefined
  }
  return {
    toolUse: parsed.tool_use,
    toolResult: parsed.tool_result,
    index: parsed.index as number,
    count: parsed.count as number,
    ...((
      Object.keys(parsed).some((key) =>
        key.replaceAll("_", "").toLowerCase().endsWith("signature"),
      )
    ) ?
      { signed: true as const }
    : {}),
    ...(parsed.handoff === true ? { handoff: true as const } : {}),
  }
}

/** Rewrites a recognized replay without truncating edited result content. */
export function writeManagedWebSearchReplay(
  original: string,
  replay: ManagedWebSearchReplay,
): string | undefined {
  const before = readManagedWebSearchReplay(original)
  if (
    !before
    || before.signed
    || !isReplayToolUse(replay.toolUse)
    || !isToolResult(replay.toolResult, replay.toolUse.id)
    || !isPosition(replay.index, replay.count)
  ) {
    return undefined
  }
  const previous = JSON.parse(
    Buffer.from(
      original.slice(MANAGED_WEB_SEARCH_ENVELOPE_PREFIX.length),
      "base64url",
    ).toString("utf8"),
  ) as JsonRecord
  const json = JSON.stringify({
    ...previous,
    tool_use: replay.toolUse,
    tool_result: replay.toolResult,
    index: replay.index,
    count: replay.count,
  })
  if (!fitsEnvelope(json)) return undefined
  return (
    MANAGED_WEB_SEARCH_ENVELOPE_PREFIX
    + Buffer.from(json, "utf8").toString("base64url")
  )
}

/** What Codex shows for the search: the page it opened or the query. */
export function managedWebSearchAction(input: JsonRecord) {
  if (typeof input.url === "string" && input.url) {
    return { type: "open_page", url: input.url }
  }
  if (typeof input.query !== "string")
    return { type: "search", query: JSON.stringify(input) }
  // A URL in the query is read as a page, as the gateway runs it.
  const [page] = requestedWebPages(input.query)
  return page ?
      { type: "open_page", url: page }
    : { type: "search", query: input.query }
}

/**
 * The `web_search_call` a Responses client sees for one managed call: the
 * page it opened or the query, and state that replays the call and the
 * result the loop sent the model.
 */
export function managedWebSearchCall(
  toolUse: AnthropicToolUseBlock,
  result: ManagedToolResult,
  position: { index: number; count: number; handoff?: true },
): ResponseOutputWebSearchCall {
  const state = encodeReplay({
    toolUse: structuredClone(toolUse),
    toolResult: {
      type: "tool_result",
      tool_use_id: toolUse.id,
      content: result.text,
      ...(result.isError ? { is_error: true } : {}),
    },
    ...position,
  })
  return {
    id: `ws_${toolUse.id}`,
    type: "web_search_call",
    status: "completed",
    action: managedWebSearchAction(toolUse.input),
    ...(state ? { encrypted_content: state } : {}),
  }
}

function callInput(input: unknown): JsonRecord {
  if (isRecord(input)) return input
  if (typeof input !== "string") return {}
  try {
    const parsed: unknown = JSON.parse(input)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * A finished native Responses round with each answered function call
 * replaced, in place, by the replayable `web_search_call` the client keeps.
 * `handoff` marks a round that returns client calls to the client.
 */
export function withReplayedSearches(
  response: JsonRecord,
  completed: ReadonlyArray<CompletedWebCall>,
  options: { handoff?: boolean } = {},
): JsonRecord {
  const output = records(response.output).map((item): JsonRecord => {
    if (item.type !== "function_call" || item.namespace) return item
    const index = completed.findIndex(({ call }) => call.id === item.call_id)
    if (index === -1) return item
    const { call, result } = completed[index]
    return {
      ...managedWebSearchCall(
        {
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: callInput(call.input),
        },
        result,
        {
          index,
          count: completed.length,
          ...(options.handoff ? { handoff: true as const } : {}),
        },
      ),
    }
  })
  return { ...response, output, output_text: responseOutputText(output) }
}

/**
 * The calls and results as the continuation the model read carries them:
 * an operator may have edited either while Intercept held that request.
 * `sentBody` is the continuation body actually sent upstream.
 */
export function approvedCompletions(
  completed: ReadonlyArray<CompletedWebCall>,
  sentBody: string | undefined,
): Array<CompletedWebCall> {
  let input: Array<JsonRecord> = []
  try {
    const sent: unknown = sentBody ? JSON.parse(sentBody) : undefined
    if (isRecord(sent)) input = records(sent.input)
  } catch {
    return [...completed]
  }
  return completed.map(({ call, result }) => {
    const sentCall = input.find(
      (item) => item.type === "function_call" && item.call_id === call.id,
    )
    const sentOutput = input.find(
      (item) =>
        item.type === "function_call_output" && item.call_id === call.id,
    )
    return {
      call:
        typeof sentCall?.arguments === "string" ?
          { ...call, input: sentCall.arguments }
        : call,
      result:
        typeof sentOutput?.output === "string" ?
          { ...result, text: sentOutput.output }
        : result,
    }
  })
}

function replayOf(item: unknown): ManagedWebSearchReplay | undefined {
  return isRecord(item) && item.type === "web_search_call" ?
      readManagedWebSearchReplay(item.encrypted_content)
    : undefined
}

/**
 * Restore the function call and output each replayed search holds, for a
 * native Responses upstream, in the order the model saw them: a round's
 * results follow all of its calls (and any text between them), and a round
 * that handed client calls back has its results after those calls.
 */
export function expandReplayedSearches<T>(input: T): T {
  if (!Array.isArray(input) || !input.some((item) => replayOf(item)))
    return input
  const expanded: Array<unknown> = []
  let outputs: Array<JsonRecord> = []
  /** The current round still has managed calls to come. */
  let roundOpen = false
  let handoff = false
  const flush = () => {
    expanded.push(...outputs)
    outputs = []
  }
  for (const item of input as Array<unknown>) {
    const replay = replayOf(item)
    if (!replay) {
      const clientCall =
        isRecord(item) && RESPONSES_CALL_TYPES.has(String(item.type))
      if (outputs.length > 0 && !roundOpen && (!handoff || !clientCall)) flush()
      expanded.push(item)
      continue
    }
    // A later round's first call closes the round before it.
    if (replay.index === 0 && !roundOpen) flush()
    const { toolUse, toolResult } = replay
    expanded.push({
      type: "function_call",
      call_id: toolUse.id,
      name: toolUse.name,
      arguments: JSON.stringify(toolUse.input),
    })
    outputs.push({
      type: "function_call_output",
      call_id: toolUse.id,
      output:
        typeof toolResult.content === "string" ?
          toolResult.content
        : JSON.stringify(toolResult.content),
    })
    roundOpen = replay.index < replay.count - 1
    handoff = replay.handoff === true
  }
  flush()
  return expanded as T
}
