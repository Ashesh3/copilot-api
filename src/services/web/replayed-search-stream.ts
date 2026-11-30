import type { PreparedManagedWebTools } from "./tool-context"
import type {
  ManagedWebDispatch,
  ManagedWebRequest,
  WebEvent,
  WebResponse,
} from "./tool-loop"
import type { CompletedWebCall } from "./tool-output"
import type { FinishedStreamRound } from "./tool-stream-events"
import type { ManagedWebUsage } from "./tool-usage"

import { lastRoundContextUsage, servesResponsesClient } from "./context-usage"
import { webToolError } from "./tool-context"
import {
  checkWebContinuationLimit,
  MAX_MANAGED_WEB_ROUNDS,
} from "./tool-limits"
import { completeWebCalls, isWebStream } from "./tool-loop"
import {
  continuationPayload,
  isUnsuccessfulWebResponse,
  records,
  responseCalls,
  responseOutputText,
  sumUsage,
  withoutUnexecutedManagedCalls,
} from "./tool-output"
import { placeEvents, type StreamPosition } from "./tool-stream-events"
import {
  type ApprovedWebCall,
  approvedCompletions,
  withReplayedSearches,
} from "./web-search-replay"

// A native Responses client keeps each search the gateway answers as a
// `web_search_call` whose state replays the call and its result (see
// web-search-replay.ts). Its history therefore stays complete when a round
// hands off to client tools, unlike the private loop in tool-stream.ts.

type JsonRecord = Record<string, unknown>

/** The parts of a finished stream round that replayed search drives. */
interface ReplayedStreamRoundState {
  readonly truncated: boolean
  visibleResponse: (
    response: JsonRecord,
    completed: ReadonlyArray<CompletedWebCall>,
  ) => JsonRecord
  pendingEvents: (
    replacements?: ReadonlyMap<number, JsonRecord>,
  ) => Iterable<WebEvent>
  visibleSize: (visible: JsonRecord) => number
  terminalEvents: (
    visible: JsonRecord,
    usage: unknown,
    output: Array<JsonRecord>,
  ) => Iterable<WebEvent>
}

/**
 * The items that replaced answered calls, by their upstream output index. A
 * call the operator removed has none, so its events are dropped.
 */
function replacedItems(
  response: JsonRecord,
  visible: JsonRecord,
): Map<number, JsonRecord> {
  const searches = new Map(
    records(visible.output)
      .filter((item) => item.type === "web_search_call")
      .map((item) => [String(item.id), item]),
  )
  const replaced = new Map<number, JsonRecord>()
  for (const [index, item] of records(response.output).entries()) {
    const search =
      item.type === "function_call" ?
        searches.get(`ws_${String(item.call_id)}`)
      : undefined
    if (search) replaced.set(index, search)
  }
  return replaced
}

function reportedUsage(
  prepared: PreparedManagedWebTools,
  round: { index: number; last: unknown; total: JsonRecord | undefined },
): JsonRecord | undefined {
  // Codex sizes its context by the reported input; accounting keeps totals.
  return round.index > 0 && servesResponsesClient(prepared) ?
      lastRoundContextUsage(round.last, round.total, "responses")
    : round.total
}

/** Whether the round returns client calls besides the answered searches. */
function handsOff(
  response: JsonRecord,
  completed: ReadonlyArray<CompletedWebCall>,
): boolean {
  const answered = new Set(completed.map(({ call }) => call.id))
  return responseCalls(response, "responses").some(
    (call) => !answered.has(call.id),
  )
}

/**
 * Send the round's continuation. Returns what came back and the searches as
 * the continuation carried them to the model, with any edit the operator
 * approved while Intercept held it, so the client replays what the model read.
 */
async function continueRound(
  dispatch: ManagedWebDispatch,
  response: JsonRecord,
  completed: ReadonlyArray<CompletedWebCall>,
): Promise<{ next: WebResponse; approved: Array<ApprovedWebCall> }> {
  const payload = continuationPayload(dispatch.processedPayload(), response, {
    completed,
    protocol: "responses",
  })
  const next = await dispatch.send(payload)
  return { next, approved: approvedCompletions(completed, dispatch.sentBody()) }
}

/** Stream a round's held items, the answered calls replaced in place. */
function* showRound(
  state: ReplayedStreamRoundState,
  round: {
    response: JsonRecord
    visible: JsonRecord
    position: StreamPosition
    output: Array<JsonRecord>
  },
): Generator<WebEvent> {
  const { response, visible, position, output } = round
  output.push(...records(visible.output))
  yield* placeEvents(
    state.pendingEvents(replacedItems(response, visible)),
    position,
  )
  position.offset += state.visibleSize(visible)
}

/**
 * Finish one streamed round. Answered calls reach the client in place as
 * replayable searches; client calls of the round end the response, since
 * the client's history keeps the searches. Returns the next upstream
 * stream, or nothing once the response is complete.
 */
export async function* finishReplayedStreamRound(
  options: ManagedWebRequest,
  prepared: PreparedManagedWebTools,
  round: FinishedStreamRound<ReplayedStreamRoundState>,
): AsyncGenerator<WebEvent, AsyncIterable<WebEvent> | undefined> {
  const { state, response, position, output } = round
  const completed =
    state.truncated ? [] : await completeWebCalls(options, prepared, response)
  if (completed.length > 0 && !handsOff(response, completed)) {
    checkWebContinuationLimit(round.index)
    round.observedUsage.nextRound()
    // The searches stream once the continuation is approved and sent.
    const { next, approved } = await continueRound(
      round.dispatch,
      response,
      completed,
    )
    yield* showRound(state, {
      response,
      visible: withReplayedSearches(response, approved),
      position,
      output,
    })
    if (!isWebStream(next))
      throw webToolError(
        "web_tool_protocol_error",
        "Expected streaming tool continuation.",
      )
    return next
  }
  const visible =
    completed.length > 0 ?
      withReplayedSearches(response, completed)
    : state.visibleResponse(response, [])
  yield* showRound(state, { response, visible, position, output })
  position.offset = 0
  const usage = reportedUsage(prepared, {
    index: round.index,
    last: response.usage,
    total: round.usage,
  })
  yield* placeEvents(state.terminalEvents(visible, usage, output), position)
  return undefined
}

function mergedResponse(
  visible: JsonRecord,
  shown: Array<JsonRecord>,
  usage: JsonRecord | undefined,
): JsonRecord {
  return {
    ...visible,
    output: shown,
    output_text: responseOutputText(shown),
    ...(usage ? { usage } : {}),
  }
}

/** The buffered counterpart of finishReplayedStreamRound. */
export async function completeReplayedBufferedRequest(
  options: ManagedWebRequest,
  prepared: PreparedManagedWebTools,
  input: {
    first: JsonRecord
    dispatch: ManagedWebDispatch
    observedUsage: ManagedWebUsage
  },
): Promise<WebResponse> {
  const shown: Array<JsonRecord> = []
  let response = input.first
  let usage: JsonRecord | undefined
  for (let round = 0; round < MAX_MANAGED_WEB_ROUNDS; round++) {
    const unsuccessful = isUnsuccessfulWebResponse(response, "responses")
    const owned = responseCalls(response, "responses").some(
      (call) => !call.clientOwned && prepared.managed.has(call.name),
    )
    // Like streaming, a round the gateway did not touch passes unchanged.
    if (round === 0 && !owned && !unsuccessful) {
      options.signal?.throwIfAborted()
      return response
    }
    input.observedUsage.observe(
      response.status === "failed" ? undefined : response.usage,
      owned,
    )
    options.signal?.throwIfAborted()
    usage = sumUsage(usage, response.usage)
    const reported = reportedUsage(prepared, {
      index: round,
      last: response.usage,
      total: usage,
    })
    if (unsuccessful) {
      const visible = withoutUnexecutedManagedCalls(
        response,
        prepared.managed,
        {
          protocol: "responses",
          callerNames: prepared.context?.callerNames,
        },
      )
      shown.push(...records(visible.output))
      return mergedResponse(visible, shown, reported)
    }
    const completed = await completeWebCalls(options, prepared, response)
    if (completed.length === 0 || handsOff(response, completed)) {
      const visible =
        completed.length > 0 ?
          withReplayedSearches(response, completed)
        : response
      shown.push(...records(visible.output))
      return mergedResponse(visible, shown, reported)
    }
    checkWebContinuationLimit(round)
    options.onRound?.({ response, completed })
    input.observedUsage.nextRound()
    const { next, approved } = await continueRound(
      input.dispatch,
      response,
      completed,
    )
    shown.push(...records(withReplayedSearches(response, approved).output))
    if (isWebStream(next))
      throw webToolError(
        "web_tool_protocol_error",
        "Unexpected streaming tool continuation.",
      )
    response = next
  }
  throw webToolError(
    "web_tool_limit_exceeded",
    "Web tool continuation limit exceeded.",
  )
}
