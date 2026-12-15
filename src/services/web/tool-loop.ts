import { withSentBodies } from "~/lib/intercept/upstream"
import { captureRequestUsageObserver } from "~/lib/request-usage"

import type {
  ManagedWebTool,
  PreparedManagedWebTools,
  WebProtocol,
  WebToolsContext,
} from "./tool-context"
import type { ManagedToolResult, WebToolCall } from "./tool-executor"
import type { CompletedWebCall } from "./tool-output"

import { lastRoundContextUsage, servesResponsesClient } from "./context-usage"
import {
  completeDroidBufferedRequest,
  usesDroidCarriers,
} from "./droid-web-stream"
import {
  modelAllowsHostedWebSearch,
  modelAllowsWebTools,
} from "./model-capabilities"
import { completeReplayedBufferedRequest } from "./replayed-search-stream"
import { isRecord, prepareManagedWebTools, webToolError } from "./tool-context"
import { executeManagedWebCall } from "./tool-executor"
import {
  checkWebContinuationLimit,
  MAX_MANAGED_WEB_ROUNDS,
} from "./tool-limits"
import {
  assertNoClientWebCalls,
  continuationPayload,
  isUnsuccessfulWebResponse,
  responseCalls,
  sumUsage,
  withoutUnexecutedManagedCalls,
} from "./tool-output"
import { streamManagedWebRequest } from "./tool-stream"
import { ManagedWebUsage } from "./tool-usage"
import {
  approvedMessagesRounds,
  refuseUnreplayableResults,
} from "./web-search-replay"

export interface WebEvent {
  event?: string
  data?: string
  id?: string | number
  retry?: number
}
export type WebResponse = Record<string, unknown> | AsyncIterable<WebEvent>
/** A buffered round whose managed calls the loop answered before continuing. */
export interface ManagedWebRound {
  /** The upstream response that requested the managed calls. */
  readonly response: Record<string, unknown>
  /** Each managed call with the result sent back to the model. */
  readonly completed: ReadonlyArray<CompletedWebCall>
}
export interface ManagedWebRequest {
  protocol: WebProtocol
  payload: Record<string, unknown>
  signal?: AbortSignal
  disabled?: boolean
  nativeResponses?: boolean
  /**
   * Intercept may hold this traffic, so hosted search runs in the gateway, as
   * its own rounds, instead of inside one upstream call Intercept cannot
   * see. Native Responses clients keep each answer as a replayable
   * `web_search_call`.
   */
  gatewaySearch?: boolean
  accountId?: number
  /**
   * Receives every buffered round the loop answers privately, in order. The
   * request still resolves to the final round, whose usage covers them all;
   * a Responses client sees the last round's input instead (see
   * context-usage.ts).
   */
  onRound?: (round: ManagedWebRound) => void
  send: (
    payload: Record<string, unknown>,
    managed: ReadonlyMap<string, ManagedWebTool>,
    reportProcessedPayload: (payload: Record<string, unknown>) => void,
  ) => Promise<WebResponse>
  execute?: (
    call: WebToolCall,
    tool: ManagedWebTool,
    options: { context: WebToolsContext; signal?: AbortSignal },
  ) => Promise<ManagedToolResult>
}
export const isWebStream = (
  value: WebResponse,
): value is AsyncIterable<WebEvent> => Symbol.asyncIterator in value

export interface ManagedWebDispatch {
  send: (payload: Record<string, unknown>) => Promise<WebResponse>
  processedPayload: () => Record<string, unknown>
  /** The body the last send put on the wire, as Intercept approved it. */
  sentBody: () => string | undefined
  /** Whether any approved edit was carried into this history. */
  readonly hasEdits: boolean
}

function parsedRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** Retain the successful transport body, including compatibility recovery. */
function createManagedDispatch(
  options: ManagedWebRequest,
  prepared: PreparedManagedWebTools,
): ManagedWebDispatch {
  const { managed } = prepared
  let processedPayload = options.payload
  let hasEdits = false
  let sentBody: string | undefined
  return {
    get hasEdits() {
      return hasEdits
    },
    async send(payload) {
      processedPayload = payload
      const wire: { body?: string; edited?: boolean } = {}
      const response = await withSentBodies(
        (body, edited) => {
          if (edited && prepared.replayable)
            refuseUnreplayableResults(body, managed)
          wire.body = body
          wire.edited = edited
        },
        async () =>
          await options.send(payload, managed, (body) => {
            processedPayload = structuredClone(body)
          }),
      )
      sentBody = wire.body
      // Later rounds continue from an edit the operator approved for this
      // send, so the next round does not undo it, even if Intercept is
      // turned off meanwhile.
      const sent =
        wire.edited && wire.body !== undefined ?
          parsedRecord(wire.body)
        : undefined
      if (sent) {
        processedPayload = sent
        hasEdits = true
      }
      return response
    },
    processedPayload: () => processedPayload,
    sentBody: () => sentBody,
  }
}

export async function completeWebCalls(
  options: ManagedWebRequest,
  prepared: PreparedManagedWebTools,
  response: Record<string, unknown>,
): Promise<Array<CompletedWebCall>> {
  if (isUnsuccessfulWebResponse(response, options.protocol)) return []
  const calls = responseCalls(response, options.protocol)
  const owned = calls.filter(
    (call) => !call.clientOwned && prepared.managed.has(call.name),
  )
  // Only replayed searches survive a client-tool handoff in the client's history.
  if (!prepared.replayable)
    assertNoClientWebCalls(
      response,
      options.protocol,
      new Set(owned.map((call) => call.id)),
    )
  const completed: Array<CompletedWebCall> = []
  for (const call of owned) {
    options.signal?.throwIfAborted()
    const tool = prepared.managed.get(call.name)
    if (!tool || !prepared.context)
      throw new TypeError("Managed tool context is missing")
    const result = await (options.execute ?? executeManagedWebCall)(
      call,
      tool,
      { context: prepared.context, signal: options.signal },
    )
    options.signal?.throwIfAborted()
    completed.push({ call, result })
  }
  return completed
}

function transparentBufferedRound(
  response: Record<string, unknown>,
  protocol: WebProtocol,
  state: { round: number; intercepted: boolean },
): boolean {
  return (
    state.round === 0
    && !state.intercepted
    && !isUnsuccessfulWebResponse(response, protocol)
  )
}

function chargeableUsage(
  response: Record<string, unknown>,
  protocol: WebProtocol,
): unknown {
  return protocol === "responses" && response.status === "failed" ?
      undefined
    : response.usage
}

export async function runManagedWebRequest(
  options: ManagedWebRequest,
): Promise<WebResponse> {
  const prepared = prepareManagedWebTools(options.payload, options.protocol, {
    nativeResponses: options.nativeResponses,
    disabled:
      options.disabled
      || !modelAllowsWebTools(options.payload.model, options.accountId),
    hostedDefault: shouldUseHostedDefault(options),
    gatewaySearch: options.gatewaySearch,
  })
  if (prepared.managed.size === 0)
    return await options.send(prepared.payload, prepared.managed, () => {})
  const dispatch = createManagedDispatch(options, prepared)
  const observedUsage = new ManagedWebUsage(
    options.protocol,
    captureRequestUsageObserver(),
  )
  const response = await dispatch.send(prepared.payload)
  if (isWebStream(response))
    return streamManagedWebRequest(options, prepared, {
      first: response,
      observedUsage,
      dispatch,
    })
  const buffered = { first: response, dispatch, observedUsage }
  if (usesDroidCarriers(prepared))
    return await completeDroidBufferedRequest(options, prepared, buffered)
  if (prepared.replayable)
    return await completeReplayedBufferedRequest(options, prepared, buffered)
  return await completePrivateBufferedRequest(options, prepared, buffered)
}

async function completePrivateBufferedRequest(
  options: ManagedWebRequest,
  prepared: PreparedManagedWebTools,
  state: {
    first: Record<string, unknown>
    dispatch: ManagedWebDispatch
    observedUsage: ManagedWebUsage
  },
): Promise<WebResponse> {
  const { dispatch, observedUsage } = state
  let response = state.first
  let usage: Record<string, unknown> | undefined
  // A later Messages continuation can edit even an earlier round's results.
  const rounds: Array<ManagedWebRound> | undefined =
    options.protocol === "messages" && options.onRound ? [] : undefined
  const finish = (final: Record<string, unknown>, round: number) => {
    if (rounds?.length && options.onRound) {
      const approved =
        dispatch.hasEdits ?
          approvedMessagesRounds(rounds, dispatch.processedPayload().messages)
        : rounds
      for (const entry of approved) options.onRound(entry)
    }
    // Codex sizes its context by the reported input; accounting keeps totals.
    const reported =
      round > 0 && servesResponsesClient(prepared) ?
        lastRoundContextUsage(final.usage, usage, options.protocol)
      : usage
    return reported ? { ...final, usage: reported } : { ...final }
  }
  for (let round = 0; round < MAX_MANAGED_WEB_ROUNDS; round++) {
    const intercepted = responseCalls(response, options.protocol).some(
      (call) => !call.clientOwned && prepared.managed.has(call.name),
    )
    // Like streaming, do not rewrite a native result when no managed round ran.
    if (
      transparentBufferedRound(response, options.protocol, {
        round,
        intercepted,
      })
    ) {
      options.signal?.throwIfAborted()
      return response
    }
    observedUsage.observe(
      chargeableUsage(response, options.protocol),
      intercepted,
    )
    options.signal?.throwIfAborted()
    usage = sumUsage(usage, response.usage)
    if (round > 0)
      assertPrivateContinuation(response, prepared, options.protocol)
    if (isUnsuccessfulWebResponse(response, options.protocol))
      return finish(
        withoutUnexecutedManagedCalls(response, prepared.managed, {
          protocol: options.protocol,
          callerNames: prepared.context?.callerNames,
        }),
        round,
      )
    const completed = await completeWebCalls(options, prepared, response)
    if (completed.length === 0) return finish(response, round)
    checkWebContinuationLimit(round)
    if (rounds) rounds.push({ response, completed })
    else options.onRound?.({ response, completed })
    const payload = continuationPayload(dispatch.processedPayload(), response, {
      completed,
      protocol: options.protocol,
    })
    observedUsage.nextRound()
    const next = await dispatch.send(payload)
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

function shouldUseHostedDefault(options: ManagedWebRequest): boolean {
  return (
    options.nativeResponses === true
    && options.protocol === "responses"
    && modelAllowsHostedWebSearch(options.payload.model, options.accountId)
  )
}

function assertPrivateContinuation(
  response: Record<string, unknown>,
  prepared: PreparedManagedWebTools,
  protocol: WebProtocol,
): void {
  assertNoClientWebCalls(
    withoutUnexecutedManagedCalls(response, prepared.managed, {
      protocol,
      callerNames:
        isUnsuccessfulWebResponse(response, protocol) ?
          prepared.context?.callerNames
        : undefined,
    }),
    protocol,
    new Set(),
  )
}
