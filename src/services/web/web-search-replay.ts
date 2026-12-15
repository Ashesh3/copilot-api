import type {
  AnthropicToolResultBlock,
  AnthropicToolUseBlock,
} from "~/routes/messages/anthropic-types"
import type { ResponseOutputWebSearchCall } from "~/services/copilot/create-responses"

import { unreplayableEditError } from "~/lib/intercept/items"

import type { ManagedToolResult } from "./tool-executor"
import type { ManagedWebRound } from "./tool-loop"
import type { CompletedWebCall } from "./tool-output"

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
   * On a round's last search: how many items the model returned after it in
   * that round (reasoning, text, client calls). A replay keeps them before
   * the round's results.
   */
  readonly after?: number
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
    ...(replay.after ? { after: replay.after } : {}),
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
    ...(isCount(parsed.after) ? { after: parsed.after } : {}),
  }
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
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
  position: { index: number; count: number; after?: number },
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
  const action = managedWebSearchAction(toolUse.input)
  return {
    id: `ws_${toolUse.id}`,
    type: "web_search_call",
    status: "completed",
    action:
      action.type === "search" && result.sources ?
        { ...action, sources: result.sources }
      : action,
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

/** A gateway search as the continuation sent it, or removed from it. */
export type ApprovedWebCall = CompletedWebCall & {
  /** The operator removed the call and its result before the model read them. */
  readonly removed?: true
}

/**
 * A finished native Responses round with each answered function call
 * replaced, in place, by the replayable `web_search_call` the client keeps,
 * and each call the operator removed left out. The last search records the
 * items after it, so a replay keeps the round whole before its results.
 */
export function withReplayedSearches(
  response: JsonRecord,
  completed: ReadonlyArray<ApprovedWebCall>,
): JsonRecord {
  const removed = new Set(
    completed.filter((entry) => entry.removed).map(({ call }) => call.id),
  )
  const kept = completed.filter((entry) => !entry.removed)
  const items = records(response.output).filter(
    (item) => !isAnsweredCall(item) || !removed.has(String(item.call_id)),
  )
  const lastCall = kept.at(-1)?.call.id
  const output = items.map((item, position): JsonRecord => {
    if (!isAnsweredCall(item)) return item
    const index = kept.findIndex(({ call }) => call.id === item.call_id)
    if (index === -1) return item
    const { call, result } = kept[index]
    const after = call.id === lastCall ? items.length - 1 - position : 0
    return {
      ...managedWebSearchCall(
        {
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: callInput(call.input),
        },
        result,
        { index, count: kept.length, ...(after > 0 ? { after } : {}) },
      ),
    }
  })
  return { ...response, output, output_text: responseOutputText(output) }
}

function isAnsweredCall(item: JsonRecord): boolean {
  return item.type === "function_call" && !item.namespace
}

/**
 * A replay state recording that `after` items follow its search in the
 * round, for a round whose items are known only once all are converted.
 */
export function withRoundEnd(
  call: ResponseOutputWebSearchCall,
  after: number,
): ResponseOutputWebSearchCall {
  const replay = readManagedWebSearchReplay(call.encrypted_content)
  const state = replay && after > 0 && encodeReplay({ ...replay, after })
  return state ? { ...call, encrypted_content: state } : call
}

/**
 * Reconcile managed pairs against the final approved Messages history. Drop
 * a removed call from the assistant content too, or the bridge would expose
 * it as a client function call. The bridge numbers only the surviving pairs.
 */
export function approvedMessagesRounds(
  rounds: ReadonlyArray<ManagedWebRound>,
  messages: unknown,
): Array<ManagedWebRound> {
  const calls = new Map<string, AnthropicToolUseBlock>()
  const results = new Map<string, JsonRecord>()
  for (const message of records(messages)) {
    for (const block of records(message.content)) {
      if (message.role === "assistant" && isReplayToolUse(block))
        calls.set(block.id, block)
      if (
        message.role === "user"
        && block.type === "tool_result"
        && typeof block.tool_use_id === "string"
      )
        results.set(block.tool_use_id, block)
    }
  }
  return rounds.map(({ response, completed }) => {
    const approved: Array<CompletedWebCall> = []
    const content: Array<JsonRecord> = []
    for (const block of records(response.content)) {
      const done =
        block.type === "tool_use" ?
          completed.find(({ call }) => call.id === block.id)
        : undefined
      if (!done) {
        content.push(block)
        continue
      }
      const sent = calls.get(done.call.id)
      const result = results.get(done.call.id)
      if (!sent || typeof result?.content !== "string") continue
      const text = result.content
      const isError = result.is_error === true
      approved.push({
        call: { id: sent.id, name: sent.name, input: sent.input },
        result:
          text === done.result.text && isError === done.result.isError ?
            done.result
          : { text, isError },
      })
      content.push(sent)
    }
    return { response: { ...response, content }, completed: approved }
  })
}

/** The `input` items of a sent Responses body, or undefined when unknown. */
function sentInput(
  sentBody: string | undefined,
): Array<JsonRecord> | undefined {
  if (!sentBody) return undefined
  try {
    const sent: unknown = JSON.parse(sentBody)
    return isRecord(sent) && Array.isArray(sent.input) ?
        records(sent.input)
      : undefined
  } catch {
    return undefined
  }
}

/**
 * The calls and results as the continuation the model read carries them:
 * an operator may have edited either, or removed both, while Intercept held
 * that request. `sentBody` is the continuation body actually sent upstream.
 */
export function approvedCompletions(
  completed: ReadonlyArray<CompletedWebCall>,
  sentBody: string | undefined,
): Array<ApprovedWebCall> {
  const input = sentInput(sentBody)
  if (!input) return [...completed]
  return completed.map(({ call, result }) => {
    const sentCall = input.find(
      (item) => item.type === "function_call" && item.call_id === call.id,
    )
    const sentOutput = input.find(
      (item) =>
        item.type === "function_call_output" && item.call_id === call.id,
    )
    if (!sentCall || !sentOutput) return { call, result, removed: true }
    return {
      call:
        typeof sentCall.arguments === "string" ?
          { ...call, input: sentCall.arguments }
        : call,
      result:
        (
          typeof sentOutput.output === "string"
          && sentOutput.output !== result.text
        ) ?
          { text: sentOutput.output, isError: result.isError }
        : result,
    }
  })
}

/**
 * A client replays a gateway search's result as the text the model read, so
 * an edit that sends one as structured content is refused before it goes.
 */
export function refuseUnreplayableResults(
  body: string,
  managed: ReadonlyMap<string, unknown>,
): void {
  const input = sentInput(body)
  if (!input) return
  const searches = new Set(
    input
      .filter((item) => isAnsweredCall(item) && managed.has(String(item.name)))
      .map((item) => item.call_id),
  )
  if (
    input.some(
      (item) =>
        item.type === "function_call_output"
        && searches.has(item.call_id)
        && typeof item.output !== "string",
    )
  )
    throw unreplayableEditError()
}

function replayOf(item: unknown): ManagedWebSearchReplay | undefined {
  return isRecord(item) && item.type === "web_search_call" ?
      readManagedWebSearchReplay(item.encrypted_content)
    : undefined
}

/** A client input in history (its own message or a tool's output), never model output. */
function isInputItem(item: unknown): boolean {
  if (!isRecord(item)) return true
  if (item.type === undefined || item.type === "message")
    return item.role !== "assistant"
  return (
    typeof item.type !== "string"
    || item.type.endsWith("_output")
    || item.type === "mcp_approval_response"
    || item.type === "compaction"
  )
}

/**
 * Where a replayed round ends in client history. The model read the round's
 * results after every item it returned in that round: those between its
 * searches and, after the last, the `after` items the replay recorded. An
 * input, or the next round's first search, ends it sooner.
 */
export class ReplayedRound {
  /** The round has searches still to come. */
  private open = false
  /** Items of the round, after its last search, still to come. */
  private trailing = 0

  /** Whether the round's results go before `item` (its replay, if any). */
  endsBefore(
    item: unknown,
    replay: ManagedWebSearchReplay | undefined,
  ): boolean {
    const ends =
      replay ?
        replay.index === 0
      : isInputItem(item) || (!this.open && this.trailing === 0)
    if (ends) {
      this.open = false
      this.trailing = 0
    } else if (!replay && !this.open) this.trailing -= 1
    return ends
  }

  /** Record a replayed search; true when its round's results go right after it. */
  add(replay: ManagedWebSearchReplay): boolean {
    this.open = replay.index < replay.count - 1
    this.trailing = this.open ? 0 : (replay.after ?? 0)
    return !this.open && this.trailing === 0
  }
}

/**
 * Restore the function call and output each replayed search holds, for a
 * native Responses upstream, in the order the model saw them: a round's
 * results follow all of its items, the text and client calls between and
 * after its searches included.
 */
export function expandReplayedSearches<T>(input: T): T {
  if (!Array.isArray(input) || !input.some((item) => replayOf(item)))
    return input
  const expanded: Array<unknown> = []
  let outputs: Array<JsonRecord> = []
  const round = new ReplayedRound()
  const flush = () => {
    expanded.push(...outputs)
    outputs = []
  }
  for (const item of input as Array<unknown>) {
    const replay = replayOf(item)
    if (round.endsBefore(item, replay)) flush()
    if (!replay) {
      expanded.push(item)
      continue
    }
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
    if (round.add(replay)) flush()
  }
  flush()
  return expanded as T
}
