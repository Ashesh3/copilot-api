/* eslint-disable max-lines, max-lines-per-function */
import type { Context } from "hono"

import * as Sentry from "@sentry/bun"
import { streamSSE } from "hono/streaming"
import { randomUUID } from "node:crypto"

import type { Model } from "~/services/copilot/get-models"

import {
  getLastUsedAccountId,
  runWithRoutedModelSelection,
  selectCatalogRoutedModel,
} from "~/lib/account-router"
import { awaitApproval } from "~/lib/approval"
import { getConfig } from "~/lib/config"
import {
  recordCopilotEndpointRoute,
  recordCopilotMessagesBeta,
  recordCopilotRequestNormalization,
  recordCopilotTranslationFindings,
} from "~/lib/copilot-contract-observability"
import { sessionTokenMatchesModel } from "~/lib/copilot-session-token"
import {
  createCustomProviderChatCompletions,
  resolveCustomProviderModel,
  type CustomProviderModelReference,
} from "~/lib/custom-providers"
import { isDroidRequest } from "~/lib/droid-client"
import {
  type EndpointRouteDecision,
  type EndpointRouteFailure,
  getModelEndpointSupport,
  selectCopilotEndpoint,
} from "~/lib/endpoint-routing"
import {
  assertEndpointTranslationSupported,
  createEndpointTranslationError,
  createInvalidJsonBodyError,
  isAbortError,
  isHTTPError,
  inspectHttpError,
  reportHttpError,
} from "~/lib/error"
import { forceResponsesSystemPrompt } from "~/lib/forced-system-prompt"
import { markStreamingClient } from "~/lib/intercept/wait-signal"
import { createHandlerLogger } from "~/lib/logger"
import {
  applyModelFallbackToPayload,
  getModelFallbackRedirect,
  captureModelFallbackNotice,
  runWithModelFallback,
} from "~/lib/model-fallback"
import { applyResponsesModelFallbackNotice } from "~/lib/model-fallback-notice"
import {
  applyModelRedirect,
  formatModelRedirectResult,
  type ModelRedirectVerbosity,
} from "~/lib/model-redirect"
import { normalizeModelName } from "~/lib/model-resolver"
import {
  getModelReasoningConfig,
  type ReasoningEffort,
  normalizeReasoningEffortForModel,
  parseReasoningEffort,
  parseModelSuffix,
  usesImplicitReasoningDefault,
} from "~/lib/model-suffix"
import {
  normalizePermissionReviewTarget,
  resolvePermissionReviewRedirect,
  shouldAllowAllCodexPermissionReviews,
} from "~/lib/permission-review"
import {
  hasNonNullStreamError,
  parseRecoverableStreamJson,
} from "~/lib/recoverable-stream-json"
import {
  recordNonDefaultBehavior,
  setRequestContext,
} from "~/lib/request-logger"
import {
  installResponsesRoutingAffinity,
  resolveDroidRoutingAffinity,
} from "~/lib/routing-affinity"
import {
  createSentryChatSpanOptions,
  createSentryInvokeAgentSpanOptions,
  setSentryOutputMessages,
  setSentryConversationIdFromRequest,
} from "~/lib/sentry"
import {
  raceSsePreflush,
  type SseHeartbeatSink,
  unwrapSsePreflushSettlement,
  withHeartbeatWhilePending,
  withSseHeartbeat,
} from "~/lib/sse-lifecycle"
import { state } from "~/lib/state"
import { normalizeUsageTokenCount } from "~/lib/storage/usage-counters"
import { tokenPool } from "~/lib/token-pool"
import { emitResponsesToolSpans } from "~/lib/tool-spans"
import { allowResponsesPermissionReview } from "~/routes/permission-review"
import { isResponsesCompactionRequest } from "~/services/copilot/compaction-payload"
import {
  createChatCompletionsWithProcessedPayload,
  type ChatCompletionChunk,
  type ChatCompletionResponse,
  type ChatCompletionsPayload,
  type ContentPart,
} from "~/services/copilot/create-chat-completions"
import {
  createResponses,
  normalizeResponsesAttachments,
  type FunctionTool,
  type ResponseInputItem,
  type ResponseOutputFunctionCall,
  type ResponseOutputItem,
  type ResponseOutputMessage,
  type ResponseOutputReasoning,
  type ResponseOutputText,
  type ResponsesPayload,
  type ResponsesResult,
  type ResponseUsage,
} from "~/services/copilot/create-responses"
import {
  createWebSearchResponsesTool,
  isResponsesWebSearchFunctionTool,
} from "~/services/copilot/mcp-web-search"
import { canonicalizeAnthropicBeta } from "~/services/copilot/messages-contract"
import { normalizeResponsesAttachmentsFailClosed } from "~/services/copilot/responses-attachments"
import {
  finalizeNativeResponsesRequest,
  type PreparedResponsesSource,
  prepareResponsesRequest,
} from "~/services/copilot/responses-contract"

import { type NativeMessagesRequestOptions } from "../messages/native-handler"
import {
  emitResponsesResultAsStream,
  resolveResponsesWebSearchCalls,
} from "../messages/web-search-helpers"
import {
  type PreparedResponsesChatCompletion,
  resolvePreparedResponsesWebSearchCalls,
  type ResponsesChatCompletionFactory,
} from "./chat-fallback-completion"
import { encodeChatReasoningEnvelope } from "./chat-reasoning-provenance"
import { chatCompactionSummary } from "./compact-summary"
import {
  hasCompactionTrigger,
  toRemoteCompactionResult,
} from "./compaction-trigger"
import {
  createContextOverflowErrorBody,
  createContextOverflowFailedEvent,
  isCodexResponsesRequest,
  readUpstreamContextOverflow,
} from "./context-overflow-response"
import {
  prepareResponsesCandidates,
  selectResponsesCandidate,
} from "./fallback-candidates"
import { executePreparedResponsesMessagesBridge } from "./messages-bridge"
import {
  type ResponsesChatToolMap,
  type RestoredChatToolCall,
} from "./messages-tool-map"
import { PendingResponseProgress } from "./pending-response"
import { readResponsesRequestJson } from "./request-json"
import { adaptResponsesToChatCandidate } from "./responses-chat-adapter"
import { getResponsesChatWebSearchMaxUses } from "./responses-chat-adapter"
import { applyResponsesServiceTierRouting } from "./service-tier"
import { createStreamIdTracker, fixStreamIds } from "./stream-id-sync"
import {
  classifyResponsesTerminal,
  createPartialTextOutput,
  createResponsesStreamFailureState,
  createResponsesTerminalLifecycle,
  RECEIVED_RESPONSES_FAILURE,
  type ResponsesStreamChunk,
  updateResponsesFailureState,
} from "./stream-lifecycle"
import {
  checkResponsesToChatTranslation,
  checkResponsesToMessagesTranslation,
} from "./translation-fidelity"
import {
  expandCompactionItems,
  getResponsesRequestOptions,
  getResponsesVerbosity,
} from "./utils"

const logger = createHandlerLogger("responses-handler")

/**
 * Extracts detailed token counts from a Responses API usage object,
 * avoiding optional-chain branches in the caller.
 */
const extractDetailedUsage = (
  usage: ResponseUsage | null | undefined,
): {
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  reasoningTokens: number
} => ({
  inputTokens: usage?.input_tokens ?? 0,
  outputTokens: usage?.output_tokens ?? 0,
  cachedTokens: usage?.input_tokens_details?.cached_tokens ?? 0,
  reasoningTokens: usage?.output_tokens_details?.reasoning_tokens ?? 0,
})

/**
 * Extracts usage from a ChatCompletionChunk usage object into the CCStreamState
 * format, keeping optional-chain branches out of the caller.
 */
const extractCCUsage = (usage: {
  prompt_tokens: number
  completion_tokens: number
  prompt_tokens_details?: { cached_tokens: number }
}): { inputTokens: number; outputTokens: number; cachedTokens: number } => ({
  inputTokens: usage.prompt_tokens,
  outputTokens: usage.completion_tokens,
  cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
})

/**
 * Sets optional cached input tokens and reasoning output tokens attributes on a
 * Sentry span.  Extracting this avoids adding `if`-branches to already-complex
 * handler functions.
 */
const setDetailedTokenAttributes = (
  span: Sentry.Span,
  opts: { cachedTokens?: number; reasoningTokens?: number },
): void => {
  if (opts.cachedTokens && opts.cachedTokens > 0) {
    span.setAttribute("gen_ai.usage.input_tokens.cached", opts.cachedTokens)
  }
  if (opts.reasoningTokens && opts.reasoningTokens > 0) {
    span.setAttribute(
      "gen_ai.usage.output_tokens.reasoning",
      opts.reasoningTokens,
    )
  }
}

const getCompletedBufferedResponse = (chunkData: {
  event?: string
  data?: string
}): ResponsesResult | null => {
  if (
    !chunkData.data
    || (chunkData.event !== "response.completed"
      && chunkData.event !== "response.incomplete")
  ) {
    return null
  }

  try {
    const parsed = JSON.parse(chunkData.data) as {
      response?: ResponsesResult
    }
    return parsed.response ?? null
  } catch {
    return null
  }
}

interface NativeResponsesStreamWriter extends SseHeartbeatSink {
  writeSSE: (data: {
    id?: string
    event?: string
    data: string
  }) => Promise<void>
}

interface NativeResponsesStreamOptions {
  c: Context
  copilotSessionToken?: string
  finishSpan: () => void
  initiator: "agent" | "user"
  preparedPayload: ResponsesPayload
  requestedModel: string
  response: AsyncIterable<ResponsesStreamChunk>
  streamSpan: Sentry.Span
  vision: boolean
}

async function streamImmediateNativeResponses(
  stream: NativeResponsesStreamWriter,
  options: NativeResponsesStreamOptions,
): Promise<void> {
  const failureState = createResponsesStreamFailureState(options.requestedModel)
  const lifecycle = createResponsesTerminalLifecycle({
    c: options.c,
    stream,
    state: failureState,
  })
  const idTracker = createStreamIdTracker()
  const writeContext = {
    stream,
    requestedModel: options.requestedModel,
    idTracker,
  }
  stream.onAbort?.(() => {
    lifecycle.abort()
  })
  try {
    for await (const chunk of withSseHeartbeat(options.response, stream)) {
      if (lifecycle.state !== "open") break
      const normalized = normalizeResponsesStreamChunk(chunk)
      const outbound = processNativeResponsesChunk(normalized, writeContext)
      if (outbound === undefined) continue
      updateResponsesFailureState(failureState, outbound)
      const result = getCompletedBufferedResponse(outbound)
      updateNativeResponsesUsage(options.c, result)
      await writeNativeResponsesChunk(outbound, stream)
      if (await commitReceivedResponsesTerminal(lifecycle, normalized.event)) {
        updateNativeResponsesSpan(options.streamSpan, result)
      }
    }
    await lifecycle.finishSource()
  } catch (error) {
    await failResponsesLifecycle(lifecycle, stream, error)
  } finally {
    options.finishSpan()
  }
}

async function streamBufferedNativeResponses(
  stream: NativeResponsesStreamWriter,
  options: NativeResponsesStreamOptions,
): Promise<void> {
  const failureState = createResponsesStreamFailureState(options.requestedModel)
  const lifecycle = createResponsesTerminalLifecycle({
    c: options.c,
    stream,
    state: failureState,
  })
  const bufferedChunks: Array<ResponsesStreamChunk> = []
  const idTracker = createStreamIdTracker()
  const writeContext = {
    stream,
    requestedModel: options.requestedModel,
    idTracker,
  }
  let completedResult: ResponsesResult | null = null
  stream.onAbort?.(() => {
    lifecycle.abort()
  })
  try {
    for await (const chunk of withSseHeartbeat(options.response, stream)) {
      if (lifecycle.state !== "open") break
      const normalized = normalizeResponsesStreamChunk(chunk)
      const outbound = processNativeResponsesChunk(normalized, writeContext)
      if (outbound === undefined) continue
      bufferedChunks.push(outbound)
      updateResponsesFailureState(failureState, outbound)
      completedResult =
        getCompletedBufferedResponse(outbound) ?? completedResult
      const terminal = classifyResponsesTerminal(normalized.event)
      if (!terminal) continue
      if (terminal === "response.failed" || terminal === "error") {
        await writeBufferedNativeResponsesChunks(bufferedChunks, stream)
        await lifecycle.fail({
          kind: "thrown",
          error: RECEIVED_RESPONSES_FAILURE,
        })
      }
      break
    }
    updateNativeResponsesSpan(options.streamSpan, completedResult)
    if (lifecycle.state !== "open") return
    if (!completedResult) {
      await lifecycle.finishSource()
      return
    }
    const terminalResult = completedResult
    options.finishSpan()
    const resolved = await withHeartbeatWhilePending(
      Sentry.withActiveSpan(null, () =>
        resolveResponsesWebSearchCalls(
          terminalResult,
          options.preparedPayload,
          {
            copilotSessionToken: options.copilotSessionToken,
            vision: options.vision,
            initiator: options.initiator,
            signal: options.c.req.raw.signal,
          },
        ),
      ),
      stream,
    )
    updateNativeResponsesUsage(options.c, resolved)
    await emitResponsesResultAsStream(
      stream,
      withRequestedResponseModel(resolved, options.requestedModel),
    )
    await lifecycle.succeed("synthetic")
  } catch (error) {
    await failResponsesLifecycle(lifecycle, stream, error)
  } finally {
    options.finishSpan()
  }
}

function normalizeResponsesStreamChunk(
  chunk: ResponsesStreamChunk,
): ResponsesStreamChunk {
  return {
    id: chunk.id,
    event: chunk.event,
    data: chunk.data ?? "",
  }
}

interface NativeResponsesWriteContext {
  stream: NativeResponsesStreamWriter
  requestedModel: string
  idTracker: ReturnType<typeof createStreamIdTracker>
}

function processNativeResponsesChunk(
  chunk: ResponsesStreamChunk,
  context: NativeResponsesWriteContext,
): ResponsesStreamChunk | undefined {
  const restoredData = rewriteResponseModelInEvent(
    chunk.data ?? "",
    context.requestedModel,
  )
  const data = fixStreamIds(restoredData, chunk.event, context.idTracker)
  if (data === undefined) return undefined
  return {
    ...(typeof chunk.id === "string" ? { id: chunk.id } : {}),
    event: chunk.event,
    data,
  }
}

async function writeNativeResponsesChunk(
  chunk: ResponsesStreamChunk,
  stream: NativeResponsesStreamWriter,
): Promise<void> {
  await stream.writeSSE({
    ...(typeof chunk.id === "string" ? { id: chunk.id } : {}),
    event: chunk.event,
    data: chunk.data ?? "",
  })
}

async function writeBufferedNativeResponsesChunks(
  chunks: ReadonlyArray<ResponsesStreamChunk>,
  stream: NativeResponsesStreamWriter,
): Promise<void> {
  for (const chunk of chunks) {
    await writeNativeResponsesChunk(chunk, stream)
  }
}

async function commitReceivedResponsesTerminal(
  lifecycle: ReturnType<typeof createResponsesTerminalLifecycle>,
  event: string | undefined,
): Promise<boolean> {
  const terminal = classifyResponsesTerminal(event)
  if (terminal === "response.completed" || terminal === "response.incomplete") {
    return await lifecycle.succeed(terminal)
  }
  if (terminal === "response.failed" || terminal === "error") {
    await lifecycle.fail({
      kind: "thrown",
      error: RECEIVED_RESPONSES_FAILURE,
    })
  }
  return false
}

async function failResponsesLifecycle(
  lifecycle: ReturnType<typeof createResponsesTerminalLifecycle>,
  stream: NativeResponsesStreamWriter,
  error: unknown,
): Promise<void> {
  if (isAbortError(error) || stream.aborted || stream.closed) {
    lifecycle.abort()
    return
  }
  const inspection =
    isHTTPError(error) ? await inspectHttpError(error) : undefined
  if (inspection?.status === 499) {
    lifecycle.abort()
    return
  }
  await lifecycle.fail({ kind: "thrown", error, inspection })
}

function updateNativeResponsesSpan(
  streamSpan: Sentry.Span,
  result: ResponsesResult | null,
): void {
  const usage = extractDetailedUsage(result?.usage)
  streamSpan.setAttribute("gen_ai.usage.input_tokens", usage.inputTokens)
  streamSpan.setAttribute("gen_ai.usage.output_tokens", usage.outputTokens)
  setDetailedTokenAttributes(streamSpan, {
    cachedTokens: usage.cachedTokens,
    reasoningTokens: usage.reasoningTokens,
  })
  setSentryOutputMessages(streamSpan, result?.output_text ?? "")
}

function updateNativeResponsesUsage(
  c: Context,
  result: ResponsesResult | null,
): void {
  if (!result?.usage || result.status === "failed") return
  setRequestContext(c, {
    inputTokens: result.usage.input_tokens,
    outputTokens: result.usage.output_tokens,
  })
}

type ResponsesReasoningEffort = ReasoningEffort | number

function isResponsesReasoningEffort(
  value: unknown,
): value is ResponsesReasoningEffort {
  return (
    Number.isInteger(value)
    || value === "none"
    || value === "minimal"
    || value === "low"
    || value === "medium"
    || value === "high"
    || value === "xhigh"
    || value === "max"
  )
}

export function normalizeResponsesReasoning(
  payload: ResponsesPayload,
  suffixEffort?: ReasoningEffort,
): ResponsesReasoningEffort | undefined {
  // Accept OpenAI-compatible top-level aliases and normalize to reasoning.effort
  const topLevelEffortRaw = payload.reasoningEffort ?? payload.reasoning_effort
  const topLevelEffort =
    isResponsesReasoningEffort(topLevelEffortRaw) ? topLevelEffortRaw : (
      undefined
    )

  if (topLevelEffort !== undefined) {
    payload.reasoning =
      payload.reasoning ?
        {
          ...payload.reasoning,
          effort: payload.reasoning.effort ?? topLevelEffort,
        }
      : { effort: topLevelEffort }
  }
  delete payload.reasoningEffort
  delete payload.reasoning_effort

  if (suffixEffort && typeof payload.reasoning?.effort !== "number") {
    payload.reasoning =
      payload.reasoning ?
        {
          ...payload.reasoning,
          effort: suffixEffort,
        }
      : { effort: suffixEffort }
  }

  const effort = payload.reasoning?.effort
  return isResponsesReasoningEffort(effort) ? effort : undefined
}

function getRedirectReasoningEffort(
  effort: ResponsesReasoningEffort | undefined,
): ReasoningEffort | undefined {
  return typeof effort === "string" ? parseReasoningEffort(effort) : undefined
}

function applyRedirectedResponsesEffort(options: {
  c: Context
  payload: ResponsesPayload
  model: string
  effort: ReasoningEffort | undefined
  preserveNumericEffort: boolean
}): void {
  if (!options.effort) {
    if (options.preserveNumericEffort) return
    if (
      usesImplicitReasoningDefault(options.model)
      && options.payload.reasoning
    ) {
      recordNonDefaultBehavior(options.c, {
        kind: "reasoning_effort_implicit_default",
        message: `${options.model} is configured for implicit reasoning defaults; removing explicit reasoning config`,
        data: {
          model: options.model,
        },
      })
      delete options.payload.reasoning
    }
    return
  }
  options.payload.reasoning =
    options.payload.reasoning ?
      { ...options.payload.reasoning, effort: options.effort }
    : { effort: options.effort }
}

async function resolveResponsesRedirect(
  c: Context,
  request: {
    model: string
    effectiveEffort?: ResponsesReasoningEffort
    verbosity?: ModelRedirectVerbosity
  },
): Promise<Awaited<ReturnType<typeof applyModelRedirect>>> {
  const redirectRawEffort = getRedirectReasoningEffort(request.effectiveEffort)
  const requestedEffort = normalizeReasoningEffortForModel(
    request.model,
    redirectRawEffort,
  )
  reportClampedResponsesEffort(c, {
    model: request.model,
    requestedEffort: redirectRawEffort,
    effectiveEffort: requestedEffort,
  })

  const redirect = resolvePermissionReviewRedirect(
    await applyModelRedirect({
      model: request.model,
      effort: requestedEffort,
      verbosity: request.verbosity,
      modelOnly: typeof request.effectiveEffort === "number",
    }),
    request.model === "codex-auto-review" ? "codex" : undefined,
  )
  if (redirect.redirected) {
    const numericEffort = typeof request.effectiveEffort === "number"
    recordNonDefaultBehavior(c, {
      kind: "model_redirect",
      message: `Model redirect chain: ${formatModelRedirectResult(redirect)}`,
      data: {
        sourceModel: request.model,
        sourceEffort: numericEffort ? undefined : requestedEffort,
        targetModel: redirect.model,
        targetEffort: numericEffort ? undefined : redirect.effort,
        targetVerbosity: redirect.verbosity,
        ruleId: redirect.ruleId,
        ruleIds: redirect.ruleIds?.join(","),
      },
    })
  }
  return redirect
}

function reportClampedResponsesEffort(
  c: Context,
  options: {
    model: string
    requestedEffort?: ReasoningEffort
    effectiveEffort?: ReasoningEffort
    redirected?: boolean
  },
): void {
  if (
    !options.requestedEffort
    || options.effectiveEffort === options.requestedEffort
  ) {
    return
  }
  const prefix = options.redirected ? "Requested redirected" : "Requested"
  recordNonDefaultBehavior(c, {
    kind: "reasoning_effort_clamped",
    message: `${prefix} effort ${options.requestedEffort} for ${options.model} was clamped to ${options.effectiveEffort}`,
    data: {
      model: options.model,
      requestedEffort: options.requestedEffort,
      effectiveEffort: options.effectiveEffort,
    },
  })
}

function applyResponsesModelFallback(
  c: Context,
  payload: ResponsesPayload,
): boolean {
  if (
    payload.model.endsWith("-1m")
    || tokenPool.hasEnabledAccountForKnownModel(payload.model) !== undefined
  ) {
    return false
  }

  const candidate = `${payload.model}-1m`
  if (!state.models?.data.some((m) => m.id === candidate)) return false

  recordNonDefaultBehavior(c, {
    kind: "model_fallback",
    message: `No enabled account can serve ${payload.model}; falling back to ${candidate}`,
    data: {
      sourceModel: payload.model,
      targetModel: candidate,
      reason: "no routable account for known model",
    },
  })
  payload.model = candidate
  return true
}

function reportResponsesEndpointFallback(
  c: Context,
  model: string,
  decision: EndpointRouteDecision,
): void {
  const targetName =
    decision.target === "/v1/messages" ?
      "native /v1/messages"
    : "ChatCompletions"
  const targetEndpoint =
    decision.target === "/v1/messages" ? "AnthropicMessages" : "ChatCompletions"
  recordNonDefaultBehavior(c, {
    kind: "endpoint_fallback",
    message: `Model ${model} does not support /responses; falling back to ${targetName}`,
    data: {
      model,
      sourceEndpoint: "Responses",
      targetEndpoint,
    },
  })
}

export function selectResponsesUpstreamEndpoint(options: {
  payload: ResponsesPayload
  selectedModel: Model | undefined
}): EndpointRouteDecision | EndpointRouteFailure {
  const support = getModelEndpointSupport(options.selectedModel)
  const chatCheck = getResponsesChatRouteCheck(options.payload)
  return selectCopilotEndpoint({
    source: "responses",
    support,
    candidates: [
      {
        endpoint: "/responses",
        reason: "endpoint_unavailable",
        check: { supported: true, blockers: [] },
      },
      {
        endpoint: "/v1/messages",
        reason: "endpoint_unavailable",
        check: getResponsesMessagesRouteCheck(
          options.payload,
          options.selectedModel,
        ),
      },
      {
        endpoint: "/chat/completions",
        reason: "endpoint_unavailable",
        check: chatCheck,
      },
    ],
  })
}

function getResponsesChatRouteCheck(payload: ResponsesPayload): {
  blockers: Array<string>
  supported: boolean
} {
  const check = checkResponsesToChatTranslation(payload)
  if (!isResponsesCompactionRequest(payload)) return check
  const blockers = check.blockers.filter(
    (blocker) =>
      blocker !== "tool_semantics:custom_tool_call"
      && blocker !== "tool_semantics:custom_tool_call_output"
      && blocker !== "tool_semantics:computer_call_output"
      && blocker !== "client_metadata",
  )
  return { supported: blockers.length === 0, blockers }
}

function withRequestedResponseModel(
  result: ResponsesResult,
  requestedModel: string,
): ResponsesResult {
  return { ...result, model: requestedModel }
}

export function rewriteResponseModelInEvent(
  data: string,
  requestedModel: string,
): string {
  try {
    const parsed = JSON.parse(data) as unknown
    if (!isPlainResponseEventRecord(parsed)) return data
    const response = readResponseEventDataProperty(parsed, "response")
    if (!isPlainResponseEventRecord(response)) return data
    const model = readResponseEventDataProperty(response, "model")
    if (typeof model !== "string" || model.length === 0) return data
    return JSON.stringify({
      ...parsed,
      response: { ...response, model: requestedModel },
    })
  } catch {
    return data
  }
  return data
}

function isPlainResponseEventRecord(
  value: unknown,
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false
  }
  try {
    const prototype = Object.getPrototypeOf(value) as unknown
    return prototype === Object.prototype || prototype === null
  } catch {
    return false
  }
}

function readResponseEventDataProperty(
  value: Record<string, unknown>,
  key: string,
): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  return descriptor && "value" in descriptor ? descriptor.value : undefined
}

export const handleResponses = async (c: Context) => {
  const payload = await parseResponsesRequestBody(c)
  const preparedSource = prepareResponsesRequest(payload)
  const sourcePayload = preparedSource.source
  if (sourcePayload.stream === true) {
    markStreamingClient("responses", sourcePayload.model)
  }
  if (shouldAllowAllCodexPermissionReviews(sourcePayload.model))
    return allowResponsesPermissionReview(c, sourcePayload)
  const nativeOptions: NativeMessagesRequestOptions = {
    anthropicBeta: c.req.header("anthropic-beta"),
    anthropicVersion: c.req.header("anthropic-version"),
    modelProviderPreference: c.req.header("x-model-provider-preference"),
  }
  installResponsesRoutingAffinity(
    (sourcePayload as Record<string, unknown>).client_metadata,
    resolveDroidRoutingAffinity(
      c.req.raw.headers,
      sourcePayload.prompt_cache_key,
    ),
  )
  const conversationId = setSentryConversationIdFromRequest(c, sourcePayload)

  const model = parseModelSuffix(sourcePayload.model).baseModel

  try {
    return await Sentry.startSpan(
      createSentryInvokeAgentSpanOptions(model, conversationId),
      async () => {
        return await runWithModelFallback(
          {
            headers: c.req.raw.headers,
            payload: sourcePayload,
            signal: c.req.raw.signal,
          },
          async () => {
            const response = await handleResponsesInner(c, {
              legacyPayload: structuredClone(payload),
              nativeOptions,
              preparedSource: structuredClone(preparedSource),
            })
            return applyResponsesModelFallbackNotice(
              response,
              captureModelFallbackNotice(),
            )
          },
        )
      },
    )
  } catch (error) {
    const codex =
      sourcePayload.stream === true && isCodexResponsesRequest(sourcePayload)
    const overflow =
      codex || isDroidRequest(c.req.raw.headers) ?
        await readUpstreamContextOverflow(error)
      : undefined
    if (!overflow) throw error
    reportHttpError(c, overflow.inspection)
    if (!codex)
      return c.json(createContextOverflowErrorBody(overflow.message), 400)
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({
        event: "response.failed",
        data: JSON.stringify(
          createContextOverflowFailedEvent({
            message: overflow.message,
            model: sourcePayload.model,
          }),
        ),
      })
    })
  }
}

async function parseResponsesRequestBody(c: Context): Promise<unknown> {
  try {
    return await readResponsesRequestJson(c.req.raw)
  } catch (error) {
    if (isHTTPError(error) || isAbortError(error)) throw error
    throw createInvalidJsonBodyError()
  }
}

// eslint-disable-next-line complexity -- native, custom, and fallback routes share preparation state
const handleResponsesInner = async (
  c: Context,
  options: {
    legacyPayload: unknown
    nativeOptions: NativeMessagesRequestOptions
    preparedSource: PreparedResponsesSource
  },
) => {
  const payload = structuredClone(
    options.preparedSource.source,
  ) as ResponsesPayload
  const legacyPayload = options.legacyPayload as ResponsesPayload
  const nativeOptions = options.nativeOptions
  // Emit synthetic tool execution spans from tool results in input history
  emitResponsesToolSpans(payload.input)

  // Capture the originally requested model before any manipulation
  const requestedModel = payload.model
  // Native, translated, and custom-provider routes all start from this payload.
  const forcedSystemPrompt = forceResponsesSystemPrompt(payload, requestedModel)
  if (forcedSystemPrompt) recordNonDefaultBehavior(c, forcedSystemPrompt)

  // Parse model suffix and apply reasoning effort override (e.g. "gpt-5.3-codex:high")
  const { baseModel, reasoningEffort: suffixEffort } = parseModelSuffix(
    payload.model,
  )

  const customReferenceBeforeRedirect = resolveCustomResponsesModel(
    baseModel,
    payload,
  )
  payload.model =
    customReferenceBeforeRedirect ? baseModel : normalizeModelName(baseModel)
  const effectiveEffort = normalizeResponsesReasoning(payload, suffixEffort)
  syncLegacyResponsesRouteState(legacyPayload, payload)
  let directCustomReference = getDirectCustomResponsesReference(
    customReferenceBeforeRedirect,
    payload,
  )
  if (directCustomReference) {
    applyResponsesServiceTierRouting(c, payload)
    applyModelFallbackToPayload(payload)
    directCustomReference = resolveCustomResponsesModel(payload.model, payload)
  }
  if (directCustomReference) {
    syncLegacyResponsesRouteState(legacyPayload, payload)
    return await dispatchCustomResponsesRequest(c, {
      finalEffort:
        typeof effectiveEffort === "number" ? effectiveEffort : (
          (getModelFallbackRedirect()?.effort ?? effectiveEffort)
        ),
      payload,
      reference: directCustomReference,
      requestedModel,
    })
  }
  const redirect = await resolveResponsesRedirect(c, {
    model: payload.model,
    effectiveEffort,
    verbosity: getResponsesVerbosity(payload),
  })
  // eslint-disable-next-line require-atomic-updates
  payload.model =
    baseModel === "codex-auto-review" ?
      normalizePermissionReviewTarget(redirect.model)
    : normalizeModelName(redirect.model)
  const redirectedEffort =
    typeof effectiveEffort === "number" ? undefined : (
      normalizeReasoningEffortForModel(payload.model, redirect.effort)
    )
  if (typeof effectiveEffort !== "number") {
    reportClampedResponsesEffort(c, {
      model: payload.model,
      requestedEffort: redirect.effort,
      effectiveEffort: redirectedEffort,
      redirected: true,
    })
  }
  applyRedirectedResponsesEffort({
    c,
    payload,
    model: payload.model,
    effort: redirectedEffort,
    preserveNumericEffort: typeof effectiveEffort === "number",
  })
  syncLegacyResponsesRouteState(legacyPayload, payload)
  const serviceTierRouting = applyResponsesServiceTierRouting(c, payload, {
    allowCustomProvider: !isResponsesCompactionRequest(payload),
    customReference: resolveCustomResponsesModel(payload.model, payload),
  })
  applyResponsesServiceTierRouting(undefined, legacyPayload)
  const normalVariantRedirected =
    !resolveRoutedCustomResponsesModel(
      serviceTierRouting.customReference,
      payload,
    ) && applyResponsesModelFallback(c, payload)
  const beforeModelFallback = payload.model
  applyModelFallbackToPayload(payload, {
    effort: redirectedEffort,
    verbosity: redirect.verbosity,
    modelOnly: typeof effectiveEffort === "number",
  })
  const finalEffort =
    typeof effectiveEffort === "number" ? effectiveEffort : (
      normalizeReasoningEffortForModel(
        payload.model,
        getModelFallbackRedirect()?.effort
          ?? redirectedEffort
          ?? effectiveEffort,
      )
    )
  if (
    (beforeModelFallback !== payload.model || getModelFallbackRedirect())
    && typeof finalEffort !== "number"
  ) {
    applyRedirectedResponsesEffort({
      c,
      payload,
      model: payload.model,
      effort: finalEffort,
      preserveNumericEffort: false,
    })
  }
  syncLegacyResponsesRouteState(legacyPayload, payload)

  const customReference = resolveRoutedCustomResponsesModel(
    beforeModelFallback === payload.model ?
      serviceTierRouting.customReference
    : undefined,
    payload,
  )
  if (customReference) {
    return await dispatchCustomResponsesRequest(c, {
      finalEffort,
      payload,
      reference: customReference,
      requestedModel,
    })
  }

  const copilotSessionToken = resolveResponsesSessionToken(c, {
    payload,
    redirectOccurred: [
      beforeModelFallback !== payload.model,
      normalVariantRedirected,
      redirect.redirected,
      serviceTierRouting.redirected,
    ].includes(true),
    requestedModel: baseModel,
  })
  legacyPayload.model = payload.model

  setRequestContext(c, {
    requestedModel,
    provider: "Responses",
    model: payload.model,
    reasoningEffort: typeof finalEffort === "string" ? finalEffort : undefined,
  })
  logger.debug("Received Responses request", {
    inputKind: Array.isArray(payload.input) ? "items" : typeof payload.input,
    stream: Boolean(payload.stream),
    toolCount: payload.tools?.length ?? 0,
  })

  // Expand compaction items back into regular messages
  expandCompactionItems(payload)
  expandCompactionItems(legacyPayload)

  const routedModel = await selectCatalogRoutedModel(payload.model, {
    copilotSessionToken,
  })
  const selectedModel = routedModel.model
  const nativeFinalized = finalizeNativeResponsesRequest(
    {
      source: payload,
      normalizationClasses: options.preparedSource.normalizationClasses,
    },
    {
      model: payload.model,
      defaultEffort: getModelReasoningConfig(payload.model)?.defaultEffort,
      implicitDefault: usesImplicitReasoningDefault(payload.model),
    },
  )
  const nativeBody = {
    ...nativeFinalized,
    body: stripResponsesWarmupControl(nativeFinalized.body),
  }
  disableParallelWebSearch(nativeBody.body)
  const candidates = await prepareResponsesCandidates({
    adaptationSource: payload,
    finalReasoningEffort: finalEffort,
    nativeBody,
    preservedSource: options.preparedSource,
    responsesVerbosity:
      getModelFallbackRedirect()?.verbosity ?? redirect.verbosity,
    selectedModel,
    signal: c.req.raw.signal,
  })
  const selection = selectResponsesCandidate({ candidates, selectedModel })
  if ("code" in selection) throw createEndpointTranslationError(selection)
  const { candidate, decision } = selection
  recordCopilotRequestNormalization("responses", [
    ...nativeFinalized.normalizationClasses,
  ])
  if (candidate.check.findings.length > 0) {
    recordCopilotTranslationFindings(
      "responses",
      candidate.endpoint,
      candidate.check,
    )
  }
  recordCopilotEndpointRoute(decision)
  if (decision.target === "/v1/messages") {
    recordCopilotMessagesBeta(
      canonicalizeAnthropicBeta(nativeOptions.anthropicBeta),
    )
  }

  if (state.manualApprove) await awaitApproval()

  const sourceInitiator = getResponsesRequestOptions(payload).initiator
  return await runWithRoutedModelSelection(routedModel, async () => {
    if (candidate.endpoint === "/v1/messages") {
      reportResponsesEndpointFallback(c, payload.model, decision)
      return await handleWithAnthropicMessages({
        c,
        preparedPayload: candidate.payload,
        responseContext: payload,
        nativeOptions: {
          ...nativeOptions,
          requestedModel,
          copilotSessionToken,
          initiatorOverride:
            nativeOptions.initiatorOverride
            ?? (sourceInitiator === "agent" ? "agent" : undefined),
        },
      })
    }

    if (candidate.endpoint === "/chat/completions") {
      reportResponsesEndpointFallback(c, candidate.payload.model, decision)
      setRequestContext(c, { provider: "Responses→ChatCompletions" })
      return await handleWithChatCompletions(c, candidate.payload, {
        compaction: isResponsesCompactionRequest(payload),
        compactionTrigger: hasCompactionTrigger(payload),
        requestedModel,
        copilotSessionToken,
        initiator: sourceInitiator,
        toolMap: candidate.toolMap,
        webSearchMaxUses: getResponsesChatWebSearchMaxUses(payload),
      })
    }

    await candidate.prepareForDispatch()
    const preparedPayload = candidate.payload

    const { vision, initiator } = getResponsesRequestOptions(preparedPayload)

    // Extract messages for Sentry span attribute
    const inputMessages =
      typeof preparedPayload.input === "string" ?
        preparedPayload.input
      : JSON.stringify(preparedPayload.input)

    if (isStreamingRequested(preparedPayload)) {
      logger.debug("Forwarding native Responses stream")
      return await Sentry.startSpanManual(
        createSentryChatSpanOptions({
          inputMessages,
          model: preparedPayload.model,
          streaming: true,
        }),
        async (streamSpan, finish) => {
          let spanFinished = false
          const finishSpan = () => {
            if (spanFinished) return
            spanFinished = true
            finish()
          }

          try {
            const response = await createResponses(preparedPayload, {
              nativeResponses: true,
              copilotSessionToken,
              vision,
              initiator,
              prepared: true,
              signal: c.req.raw.signal,
            })

            const accountId = getLastUsedAccountId()
            if (accountId !== undefined) {
              setRequestContext(c, { accountId })
            }

            if (!isAsyncIterable(response)) {
              const hadWebSearch = response.output.some(
                (item: ResponseOutputItem) =>
                  item.type === "function_call" && item.name === "web_search",
              )
              const du = extractDetailedUsage(response.usage)
              streamSpan.setAttribute(
                "gen_ai.usage.input_tokens",
                du.inputTokens,
              )
              streamSpan.setAttribute(
                "gen_ai.usage.output_tokens",
                du.outputTokens,
              )
              setDetailedTokenAttributes(streamSpan, {
                cachedTokens: du.cachedTokens,
                reasoningTokens: du.reasoningTokens,
              })
              setSentryOutputMessages(streamSpan, response.output_text)
              finishSpan()

              const resolved =
                hadWebSearch ?
                  await resolveResponsesWebSearchCalls(
                    response,
                    preparedPayload,
                    {
                      copilotSessionToken,
                      vision,
                      initiator,
                      signal: c.req.raw.signal,
                    },
                  )
                : response

              logger.debug("Forwarding native Responses result", {
                model: resolved.model,
                outputCount: resolved.output.length,
                status: resolved.status,
              })
              updateNativeResponsesUsage(c, resolved)
              return c.json(
                withRequestedResponseModel(resolved, requestedModel),
              )
            }

            const nativeStreamOptions = {
              c,
              copilotSessionToken,
              finishSpan,
              initiator,
              preparedPayload,
              requestedModel,
              response,
              streamSpan,
              vision,
            }
            const emulatesWebSearch =
              preparedPayload.tools?.some((tool) =>
                isResponsesWebSearchFunctionTool(tool),
              ) ?? false
            return streamSSE(c, async (stream) => {
              if (emulatesWebSearch) {
                await streamBufferedNativeResponses(stream, nativeStreamOptions)
                return
              }
              await streamImmediateNativeResponses(stream, nativeStreamOptions)
            })
          } catch (error) {
            finishSpan()
            throw error
          }
        },
      )
    }

    const { initialResult, hadWebSearch } = await Sentry.startSpan(
      createSentryChatSpanOptions({
        inputMessages,
        model: preparedPayload.model,
      }),
      async (span) => {
        const result = (await createResponses(preparedPayload, {
          nativeResponses: true,
          copilotSessionToken,
          vision,
          initiator,
          prepared: true,
          signal: c.req.raw.signal,
        })) as ResponsesResult

        const accountId = getLastUsedAccountId()
        if (accountId !== undefined) {
          setRequestContext(c, { accountId })
        }

        const hadWebSearch = result.output.some(
          (item: ResponseOutputItem) =>
            item.type === "function_call" && item.name === "web_search",
        )
        const inputTokens = result.usage?.input_tokens ?? 0
        const outputTokens = result.usage?.output_tokens ?? 0
        span.setAttribute("gen_ai.usage.input_tokens", inputTokens)
        span.setAttribute("gen_ai.usage.output_tokens", outputTokens)
        const cachedTokens =
          result.usage?.input_tokens_details?.cached_tokens ?? 0
        const reasoningTokens =
          result.usage?.output_tokens_details?.reasoning_tokens ?? 0
        setDetailedTokenAttributes(span, { cachedTokens, reasoningTokens })
        setSentryOutputMessages(span, result.output_text)

        return { initialResult: result, hadWebSearch }
      },
    )

    const resolved =
      hadWebSearch ?
        await resolveResponsesWebSearchCalls(initialResult, preparedPayload, {
          copilotSessionToken,
          vision,
          initiator,
          signal: c.req.raw.signal,
        })
      : initialResult

    logger.debug("Forwarding native Responses result", {
      model: resolved.model,
      outputCount: resolved.output.length,
      status: resolved.status,
    })

    updateNativeResponsesUsage(c, resolved)
    return c.json(withRequestedResponseModel(resolved, requestedModel))
  })
}

function getResponsesCopilotModelIds(): Set<string> {
  return new Set(state.models?.data.map((model) => model.id) ?? [])
}

/** Resolve a custom-provider chat model by configured id or alias. */
export function resolveCustomResponsesModel(
  model: string,
  payload?: ResponsesPayload,
): CustomProviderModelReference | undefined {
  if (payload && isResponsesCompactionRequest(payload)) return undefined
  return resolveCustomProviderModel({
    model,
    kind: "chat",
    copilotModelIds: getResponsesCopilotModelIds(),
  })
}

function getDirectCustomResponsesReference(
  reference: CustomProviderModelReference | undefined,
  payload: ResponsesPayload,
): CustomProviderModelReference | undefined {
  return payload.service_tier === "priority" ? undefined : reference
}

function resolveRoutedCustomResponsesModel(
  serviceTierReference: CustomProviderModelReference | undefined,
  payload: ResponsesPayload,
): CustomProviderModelReference | undefined {
  return (
    serviceTierReference ?? resolveCustomResponsesModel(payload.model, payload)
  )
}

async function dispatchCustomResponsesRequest(
  c: Context,
  options: {
    finalEffort?: ResponsesReasoningEffort
    payload: ResponsesPayload
    reference: CustomProviderModelReference
    requestedModel: string
  },
): Promise<Response> {
  expandCompactionItems(options.payload)
  const candidate = await adaptResponsesToChatCandidate({
    source: options.payload,
    finalModel: options.payload.model,
    finalReasoningEffort: options.finalEffort,
    signal: c.req.raw.signal,
  })
  if (!candidate.check.supported) {
    throw createEndpointTranslationError({
      blockers: candidate.check.findings
        .filter((finding) => finding.severity === "fatal")
        .map((finding) => finding.class),
      code: "endpoint_translation_unsupported",
      source: "responses",
    })
  }
  recordCopilotTranslationFindings(
    "responses",
    candidate.endpoint,
    candidate.check,
  )
  setRequestContext(c, {
    requestedModel: options.requestedModel,
    provider: options.reference.provider.name,
    model: options.reference.upstreamModel,
    reasoningEffort:
      typeof options.finalEffort === "string" ? options.finalEffort : undefined,
  })
  if (state.manualApprove) await awaitApproval()
  const completionFactory: ResponsesChatCompletionFactory = async (
    payload,
    factoryOptions,
  ) => ({
    processedPayload: structuredClone(payload),
    response: await createCustomProviderChatCompletions(
      options.reference,
      payload,
      {
        signal: factoryOptions.signal,
        reasoningEffort:
          typeof options.finalEffort === "string" ?
            options.finalEffort
          : undefined,
      },
    ),
  })
  return await handleWithChatCompletions(c, candidate.payload, {
    bufferResponse: options.reference.model.supportsStreaming === false,
    compactionTrigger: hasCompactionTrigger(options.payload),
    completionFactory,
    requestedModel: options.requestedModel,
    toolMap: candidate.toolMap,
    webSearchMaxUses: getResponsesChatWebSearchMaxUses(options.payload),
  })
}

function syncLegacyResponsesRouteState(
  legacyPayload: ResponsesPayload,
  routedPayload: ResponsesPayload,
): void {
  legacyPayload.model = routedPayload.model
  delete legacyPayload.reasoningEffort
  delete legacyPayload.reasoning_effort
  if (routedPayload.reasoning === undefined) {
    delete legacyPayload.reasoning
  } else {
    legacyPayload.reasoning = structuredClone(routedPayload.reasoning)
  }
}

function resolveResponsesSessionToken(
  c: Context,
  options: {
    payload: ResponsesPayload
    redirectOccurred: boolean
    requestedModel: string
  },
): string | undefined {
  const modelWasRedirected = options.redirectOccurred
  const token = c.req.header("copilot-session-token")
  return (
      sessionTokenMatchesModel({
        token,
        requestedModel: options.requestedModel,
        finalModel: options.payload.model,
        modelWasRedirected,
      })
    ) ?
      token
    : undefined
}

export async function prepareResponsesRouteForTransport(options: {
  payload: ResponsesPayload
  selectedModel: Model | undefined
  signal?: AbortSignal
}): Promise<{
  decision: EndpointRouteDecision
  preparedPayload: ResponsesPayload
}> {
  const preparedSource = prepareResponsesRequest(options.payload)
  const prepared = finalizeNativeResponsesRequest(preparedSource, {
    model: options.payload.model,
    defaultEffort: getModelReasoningConfig(options.payload.model)
      ?.defaultEffort,
    implicitDefault: usesImplicitReasoningDefault(options.payload.model),
  })
  const preparedPayload = prepared.body
  const support = getModelEndpointSupport(options.selectedModel)
  if (!support.responses && !isResponsesWarmupPayload(preparedPayload)) {
    await (support.messages ?
      normalizeResponsesAttachmentsFailClosed(preparedPayload, options.signal)
    : normalizeResponsesAttachments(preparedPayload, options.signal))
  }
  const routePayload = stripResponsesWarmupControl(preparedPayload)
  let decision = selectResponsesUpstreamEndpoint({
    payload: routePayload,
    selectedModel: options.selectedModel,
  })
  if (
    "code" in decision
    && support.chat
    && payloadHasChatFallbackToolRewrite(routePayload)
  ) {
    const chatPayload = structuredClone(routePayload)
    convertWebSearchTool(chatPayload)
    useFunctionApplyPatch(chatPayload)
    if (getResponsesChatRouteCheck(chatPayload).supported) {
      preparedPayload.tools = chatPayload.tools
      decision = {
        reason: "endpoint_unavailable",
        source: "responses",
        target: "/chat/completions",
        translated: true,
      }
    }
  }
  if ("code" in decision) throw createEndpointTranslationError(decision)
  recordCopilotRequestNormalization("responses", [
    ...prepared.normalizationClasses,
  ])
  recordCopilotEndpointRoute(decision)
  return { decision, preparedPayload }
}

function isResponsesWarmupPayload(payload: ResponsesPayload): boolean {
  return (payload as Record<string, unknown>).generate === false
}

function stripResponsesWarmupControl(
  payload: ResponsesPayload,
): ResponsesPayload {
  if (!isResponsesWarmupPayload(payload)) return payload
  const routePayload = structuredClone(payload)
  delete (routePayload as Record<string, unknown>).generate
  return routePayload
}

function payloadHasChatFallbackToolRewrite(payload: ResponsesPayload): boolean {
  return (
    Array.isArray(payload.tools)
    && payload.tools.some((tool) => {
      const type = (tool as { type?: unknown }).type
      return (
        (type === "custom" && tool.name === "apply_patch")
        || (typeof type === "string"
          && (type === "web_search" || type.startsWith("web_search_")))
      )
    })
  )
}

function getResponsesMessagesRouteCheck(
  payload: ResponsesPayload,
  selectedModel: Model | undefined,
): { blockers: Array<string>; supported: boolean } {
  const check = checkResponsesToMessagesTranslation(payload)
  const effort = payload.reasoning?.effort
  if (typeof effort !== "string") return check
  const supportedEfforts = selectedModel?.capabilities.supports.reasoning_effort
  if (!supportedEfforts) return check
  if (supportedEfforts.includes(effort)) return check
  return {
    supported: false,
    blockers:
      check.blockers.includes("reasoning_effort") ?
        check.blockers
      : [...check.blockers, "reasoning_effort"],
  }
}

const isAsyncIterable = <T>(value: unknown): value is AsyncIterable<T> =>
  Boolean(value)
  && typeof (value as AsyncIterable<T>)[Symbol.asyncIterator] === "function"

type ResponsesChatCompletionResult = PreparedResponsesChatCompletion["response"]

const isNonStreaming = (
  response: ResponsesChatCompletionResult,
): response is ChatCompletionResponse => Object.hasOwn(response, "choices")

const isStreamingRequested = (payload: ResponsesPayload): boolean =>
  Boolean(payload.stream)

export const useFunctionApplyPatch = (payload: ResponsesPayload): void => {
  const config = getConfig()
  const useFunctionApplyPatch = config.useFunctionApplyPatch ?? true
  if (useFunctionApplyPatch) {
    logger.debug("Using function tool apply_patch for responses")
    if (Array.isArray(payload.tools)) {
      const toolsArr = payload.tools
      for (let i = 0; i < toolsArr.length; i++) {
        const t = toolsArr[i]
        if (t.type !== "custom" || typeof t.name !== "string") {
          continue
        }

        if (t.name === "apply_patch") {
          toolsArr[i] = {
            type: "function",
            name: t.name,
            description: "Use the `apply_patch` tool to edit files",
            parameters: {
              type: "object",
              properties: {
                input: {
                  type: "string",
                  description: "The entire contents of the apply_patch command",
                },
              },
              required: ["input"],
            },
            strict: false,
          }
        }
      }
    }
  }
}

export const assertResponsesChatFallbackTranslation = (
  payload: ResponsesPayload,
  preserveCustomToolContext: boolean | undefined,
): void => {
  const check = checkResponsesToChatTranslation(payload)
  const blockers =
    preserveCustomToolContext ?
      check.blockers.filter(
        (blocker) =>
          blocker !== "tool_semantics:custom_tool_call"
          && blocker !== "tool_semantics:custom_tool_call_output"
          && blocker !== "tool_semantics:computer_call_output"
          && blocker !== "client_metadata",
      )
    : check.blockers
  assertEndpointTranslationSupported(
    {
      blockers: [],
      code: "endpoint_translation_unsupported",
      source: "responses",
    },
    { supported: blockers.length === 0, blockers },
  )
}

export const convertWebSearchTool = (payload: ResponsesPayload): void => {
  if (!Array.isArray(payload.tools) || payload.tools.length === 0) return

  payload.tools = payload.tools.map((t) => {
    const type = (t as { type?: string }).type
    if (
      typeof type === "string"
      && (type === "web_search" || type.startsWith("web_search_"))
    ) {
      return createWebSearchResponsesTool(t)
    }
    return t
  })
  payload.parallel_tool_calls = false

  const choice = payload.tool_choice as { type?: string } | undefined
  if (
    choice
    && typeof choice.type === "string"
    && (choice.type === "web_search" || choice.type.startsWith("web_search_"))
  ) {
    payload.tool_choice = { type: "function", name: "web_search" }
  }
}

export const disableParallelWebSearch = (payload: ResponsesPayload): void => {
  if (payload.tools?.some((tool) => isResponsesWebSearchFunctionTool(tool))) {
    payload.parallel_tool_calls = false
  }
}

// ─── ChatCompletions fallback for models without /responses support ───

interface CCFunctionCallState {
  itemId: string
  callId: string
  name: string
  arguments: string
  outputIndex: number
  /** The client has seen `response.output_item.added` for this call. */
  announced: boolean
  /** Freeform and tool-search calls are emitted once their input is complete. */
  buffered: boolean
}

interface CCStreamState {
  seqNum: number
  responseId: string
  createdAt: number
  resolvedModel: string
  accumulatedText: string
  textItemAdded: boolean
  /** Output position of the text item, fixed when its first delta arrives. */
  textOutputIndex?: number
  messageItemId: string
  functionCalls: Map<number, CCFunctionCallState>
  nextOutputIndex: number
  usage: { inputTokens?: number; outputTokens?: number; cachedTokens?: number }
  responseCreated: boolean
  pendingFinishReason?: string
  /**
   * A message or tool call was announced. Clients apply text and summary
   * deltas to the item added last, so reasoning that arrives afterwards is
   * held for its item's final event.
   */
  outputStarted: boolean
  /** Present once the upstream model reasons. */
  reasoning?: CCReasoningState
  /** The upstream Chat model, which binds the reasoning state it returns. */
  reasoningModel: string
  toolMap?: ResponsesChatToolMap
}

interface CCReasoningState {
  /** Set once the client has seen `response.output_item.added`. */
  announced?: { readonly itemId: string; readonly outputIndex: number }
  text: string
  /** The client has seen `response.reasoning_summary_part.added`. */
  summaryPartAdded: boolean
  opaque?: string
  encryptedContent?: string
}

type WriteEventFn = (event: string, data: unknown) => Promise<void>

const createCCStreamState = (options: {
  readonly model: string
  readonly reasoningModel: string
  readonly toolMap?: ResponsesChatToolMap
}): CCStreamState => {
  // Chat chunks carry an ID; without one, each response still gets its own.
  const responseId = `resp_cc_${randomUUID().replaceAll("-", "")}`
  return {
    seqNum: 0,
    responseId,
    createdAt: Math.floor(Date.now() / 1000),
    resolvedModel: options.model,
    accumulatedText: "",
    textItemAdded: false,
    messageItemId: ccMessageItemId(responseId),
    functionCalls: new Map(),
    nextOutputIndex: 0,
    usage: {},
    responseCreated: false,
    outputStarted: false,
    reasoningModel: options.reasoningModel,
    ...(options.toolMap ? { toolMap: options.toolMap } : {}),
  }
}

/**
 * Like the buffered `msg_<chat id>`: a message ID that repeated on every turn
 * would replay as duplicate input IDs once a thread moves to native Responses.
 */
function ccMessageItemId(responseId: string): string {
  return `msg_${responseId.replace(/^resp_/u, "")}`
}

/** Restore a translated Chat tool call to the identity the client declared. */
function restoreCCToolCall(
  state: CCStreamState,
  call: CCFunctionCallState,
  status: "completed" | "in_progress",
): RestoredChatToolCall {
  const restored: RestoredChatToolCall =
    state.toolMap ?
      state.toolMap.restoreToolCall(
        {
          id: call.callId,
          function: { name: call.name, arguments: call.arguments },
        },
        call.callId,
      )
    : {
        id: call.itemId,
        type: "function_call",
        call_id: call.callId,
        name: call.name,
        arguments: call.arguments,
      }
  return { ...restored, status }
}

function ccFailureOutput(state: CCStreamState): Array<ResponseOutputItem> {
  const output = createPartialTextOutput(
    state.accumulatedText,
    state.messageItemId,
  ).map((item) => ({ index: state.textOutputIndex ?? 0, item }))
  for (const [, call] of state.functionCalls) {
    output.push({
      index: call.outputIndex,
      item: restoreCCToolCall(state, call, "in_progress"),
    })
  }
  return inOutputOrder(output)
}

/** Items stream in arrival order; their output indexes fix the final order. */
function inOutputOrder(
  entries: Array<{ index: number; item: ResponseOutputItem }>,
): Array<ResponseOutputItem> {
  return entries
    .sort((left, right) => left.index - right.index)
    .map((entry) => entry.item)
}

const convertInputToMessages = (
  input: ResponsesPayload["input"],
  preserveCustomToolContext: boolean,
): ChatCompletionsPayload["messages"] => {
  const messages: ChatCompletionsPayload["messages"] = []

  if (typeof input === "string") {
    messages.push({ role: "user", content: input })
    return messages
  }

  if (!Array.isArray(input)) return messages

  let pendingToolCalls: Array<{
    id: string
    type: "function"
    function: { name: string; arguments: string }
  }> = []

  const flushToolCalls = () => {
    if (pendingToolCalls.length > 0) {
      messages.push({
        role: "assistant",
        content: null,
        tool_calls: [...pendingToolCalls],
      })
      pendingToolCalls = []
    }
  }

  const convertCustomItem = (
    itemType: unknown,
    item: ResponseInputItem,
  ): boolean => {
    if (!preserveCustomToolContext) return false
    if (itemType === "custom_tool_call") {
      const call = item as {
        call_id: string
        input?: string
        name: string
      }
      flushToolCalls()
      messages.push({
        role: "assistant",
        content:
          `[Custom tool call ${call.call_id}: `
          + `${call.name}(${call.input ?? ""})]`,
      })
      return true
    }
    if (itemType === "custom_tool_call_output") {
      const output = item as { call_id: string; output: unknown }
      messages.push({
        role: "user",
        content:
          `[Custom tool result ${output.call_id}: `
          + `${stringifyResponsesToolOutput(output.output)}]`,
      })
      return true
    }
    if (itemType === "computer_call_output") {
      const output = item as { call_id?: string; output: unknown }
      messages.push({
        role: "user",
        content:
          `[Computer tool result ${output.call_id ?? "unknown"}: `
          + `${stringifyResponsesToolOutput(output.output)}]`,
      })
      return true
    }
    return false
  }

  for (const item of input) {
    const itemType = (item as { type?: string }).type
    if (itemType === "reasoning") continue
    if (itemType === "function_call") {
      const fc = item as { call_id: string; name: string; arguments: string }
      pendingToolCalls.push({
        id: fc.call_id,
        type: "function",
        function: { name: fc.name, arguments: fc.arguments },
      })
      continue
    }
    if (convertCustomItem(itemType, item)) continue
    flushToolCalls()
    if (itemType === "function_call_output") {
      const fco = item as { call_id: string; output: unknown }
      messages.push({
        role: "tool",
        content: convertFunctionCallOutputToCC(fco.output),
        tool_call_id: fco.call_id,
      })
      continue
    }
    if (!itemType || itemType === "message") {
      convertMessageItem(item, messages)
    }
  }

  flushToolCalls()
  return messages
}

const convertResponsesContentToCC = (
  content: Array<Record<string, unknown>>,
): Array<ContentPart> => {
  const parts: Array<ContentPart> = []
  for (const part of content) {
    if (part.type === "input_image" && typeof part.image_url === "string") {
      parts.push({ type: "image_url", image_url: { url: part.image_url } })
      continue
    }
    if (part.type === "input_file") {
      parts.push({
        type: "file",
        file: {
          ...(typeof part.filename === "string" ?
            { filename: part.filename }
          : {}),
          ...(typeof part.file_data === "string" ?
            { file_data: part.file_data }
          : {}),
          ...(typeof part.file_id === "string" ?
            { file_id: part.file_id }
          : {}),
        },
      })
      continue
    }
    if (typeof part.text === "string") {
      parts.push({ type: "text", text: part.text })
    }
  }
  return parts
}

const flattenTextParts = (
  parts: Array<ContentPart>,
): string | Array<ContentPart> =>
  parts.every((part) => part.type === "text") ?
    parts.map((part) => (part as { text: string }).text).join("")
  : parts

const convertFunctionCallOutputToCC = (
  output: unknown,
): string | Array<ContentPart> => {
  if (typeof output === "string") return output
  if (Array.isArray(output)) {
    const parts = convertResponsesContentToCC(
      output as Array<Record<string, unknown>>,
    )
    if (parts.length > 0) return flattenTextParts(parts)
  }
  return JSON.stringify(output)
}

const stringifyResponsesToolOutput = (output: unknown): string =>
  typeof output === "string" ? output : JSON.stringify(output)

const convertMessageItem = (
  item: unknown,
  messages: ChatCompletionsPayload["messages"],
): void => {
  const msg = item as {
    role: "user" | "assistant" | "system" | "developer"
    content?: string | Array<Record<string, unknown>>
  }
  const role = msg.role === "developer" ? "developer" : msg.role
  let content: string | Array<ContentPart>

  if (typeof msg.content === "string") {
    content = msg.content
  } else if (Array.isArray(msg.content)) {
    content = flattenTextParts(convertResponsesContentToCC(msg.content))
  } else {
    content = ""
  }

  messages.push({ role, content })
}

const convertToolsForCC = (
  tools: ResponsesPayload["tools"],
): ChatCompletionsPayload["tools"] => {
  if (!Array.isArray(tools) || tools.length === 0) return undefined

  const converted = tools
    .filter((t): t is FunctionTool => "name" in t && "parameters" in t)
    .map((t) => ({
      type: "function" as const,
      function: {
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        parameters: t.parameters ?? {},
      },
    }))

  return converted.length > 0 ? converted : undefined
}

const convertToolChoiceForCC = (
  toolChoice: ResponsesPayload["tool_choice"],
): ChatCompletionsPayload["tool_choice"] => {
  if (!toolChoice) return undefined

  if (typeof toolChoice === "string") {
    return toolChoice as "none" | "auto" | "required"
  }

  if (typeof toolChoice === "object" && "name" in toolChoice) {
    return {
      type: "function",
      function: { name: (toolChoice as { name: string }).name },
    }
  }

  return undefined
}

export const responsesToChatCompletions = (
  payload: ResponsesPayload,
  options: { preserveCustomToolContext?: boolean } = {},
): ChatCompletionsPayload => {
  assertResponsesChatFallbackTranslation(
    payload,
    options.preserveCustomToolContext,
  )

  const messages = convertInputToMessages(
    payload.input,
    options.preserveCustomToolContext ?? false,
  )

  if (payload.instructions) {
    messages.unshift({ role: "system", content: payload.instructions })
  }

  const tools = convertToolsForCC(payload.tools)
  const toolChoice = convertToolChoiceForCC(payload.tool_choice)
  const mappedControls = mapResponsesControlsToChat(payload)

  // Map structured output (text.format) to response_format
  // Preserve json_schema details so normalizePayload can stash the schema
  // before downgrading to json_object
  const textFormat = (payload as Record<string, unknown>).text as
    | { format?: { type: string; schema?: unknown; [key: string]: unknown } }
    | undefined
  let responseFormat:
    | {
        type: string
        json_schema?: { schema: unknown }
        [key: string]: unknown
      }
    | undefined
  if (textFormat?.format?.type === "json_schema") {
    responseFormat = {
      type: "json_schema",
      json_schema: { schema: textFormat.format.schema },
    }
  } else if (textFormat?.format?.type === "json_object") {
    responseFormat = { type: "json_object" }
  }

  return {
    model: payload.model,
    messages,
    ...mappedControls,
    stream: payload.stream ?? false,
    ...(tools ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(payload.stream ? { stream_options: { include_usage: true } } : {}),
    ...(responseFormat ? { response_format: responseFormat } : {}),
  }
}

function mapResponsesControlsToChat(
  payload: ResponsesPayload,
): Pick<
  ChatCompletionsPayload,
  | "max_tokens"
  | "parallel_tool_calls"
  | "reasoning_effort"
  | "temperature"
  | "top_p"
  | "user"
> {
  return {
    temperature: payload.temperature,
    top_p: payload.top_p,
    max_tokens: payload.max_output_tokens,
    parallel_tool_calls: payload.parallel_tool_calls,
    reasoning_effort:
      typeof payload.reasoning?.effort === "string" ?
        payload.reasoning.effort
      : undefined,
    user: payload.user,
  }
}

/**
 * A Chat turn's reasoning. Its Chat state travels in `encrypted_content`,
 * bound to the upstream model, never in the item ID: clients drop IDs they
 * cannot replay.
 */
function createChatReasoningOutput(options: {
  readonly id: string
  readonly model: string
  readonly text: string | null | undefined
  readonly opaque: string | null | undefined
  readonly encryptedContent: string | null | undefined
}): ResponseOutputReasoning | undefined {
  const { encryptedContent, opaque, text } = options
  if (!text && !opaque && !encryptedContent) return undefined
  const envelope = encodeChatReasoningEnvelope(options.model, {
    ...(opaque ? { reasoning_opaque: opaque } : {}),
    ...(encryptedContent ? { encrypted_content: encryptedContent } : {}),
  })
  return {
    id: options.id,
    type: "reasoning",
    summary: text ? [{ type: "summary_text", text }] : [],
    status: "completed",
    ...(envelope ? { encrypted_content: envelope } : {}),
  }
}

const chatCompletionToResponsesResult = (
  response: ChatCompletionResponse,
  options: {
    readonly model: string
    /** The upstream Chat model, which binds the reasoning state it returned. */
    readonly reasoningModel: string
    readonly toolMap?: ResponsesChatToolMap
  },
): ResponsesResult => {
  const { model, toolMap } = options
  const choice = response.choices[0]
  const output: Array<ResponseOutputItem> = []
  let outputText = ""

  const reasoning = createChatReasoningOutput({
    id: `rs_${response.id}`,
    model: options.reasoningModel,
    text: choice.message.reasoning_text,
    opaque: choice.message.reasoning_opaque,
    encryptedContent: choice.message.encrypted_content,
  })
  if (reasoning) output.push(reasoning)

  // Map text content
  if (choice.message.content) {
    outputText = choice.message.content
    output.push({
      id: `msg_${response.id}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [
        {
          type: "output_text",
          text: choice.message.content,
          annotations: [],
        } satisfies ResponseOutputText,
      ],
    } satisfies ResponseOutputMessage)
  }

  // Map tool calls
  if (choice.message.tool_calls) {
    for (const [index, tc] of choice.message.tool_calls.entries()) {
      output.push(
        toolMap ?
          toolMap.restoreToolCall(tc, `call_cc_${index}`)
        : ({
            id: `fc_${tc.id}`,
            type: "function_call",
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
            status: "completed",
          } satisfies ResponseOutputFunctionCall),
      )
    }
  }

  // Map finish_reason to status
  let status = "completed"
  let incompleteDetails: ResponsesResult["incomplete_details"] = null
  if (choice.finish_reason === "length") {
    status = "incomplete"
    incompleteDetails = { reason: "max_output_tokens" }
  }

  return {
    id: `resp_${response.id}`,
    object: "response",
    created_at: response.created,
    model,
    output,
    output_text: outputText,
    status,
    usage: mapCCUsage(response.usage),
    error: null,
    incomplete_details: incompleteDetails,
    instructions: null,
    metadata: null,
    parallel_tool_calls: true,
    temperature: null,
    tool_choice: "auto",
    tools: [],
    top_p: null,
  }
}

const mapCCUsage = (
  usage: ChatCompletionResponse["usage"],
): ResponseUsage | null => {
  if (!usage) return null
  return {
    input_tokens: usage.prompt_tokens,
    output_tokens: usage.completion_tokens,
    total_tokens: usage.total_tokens,
    ...(usage.prompt_tokens_details ?
      {
        input_tokens_details: {
          cached_tokens: usage.prompt_tokens_details.cached_tokens,
        },
      }
    : {}),
  }
}

function mapCCStreamUsage(usage: CCStreamState["usage"]): ResponseUsage | null {
  if (usage.inputTokens === undefined && usage.outputTokens === undefined) {
    return null
  }
  const inputTokens =
    usage.inputTokens === undefined ?
      0
    : (normalizeUsageTokenCount(usage.inputTokens) ?? Number.NaN)
  const outputTokens =
    usage.outputTokens === undefined ?
      0
    : (normalizeUsageTokenCount(usage.outputTokens) ?? Number.NaN)
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens:
      normalizeUsageTokenCount(inputTokens + outputTokens) ?? Number.NaN,
    ...(usage.cachedTokens === undefined ?
      {}
    : {
        input_tokens_details: { cached_tokens: usage.cachedTokens },
      }),
  }
}

const buildCCResponseResult = (
  state: CCStreamState,
  outputItems: Array<ResponseOutputItem>,
  resultOpts: { status: string; outputText: string },
): ResponsesResult => ({
  id: state.responseId,
  object: "response",
  created_at: state.createdAt,
  model: state.resolvedModel,
  output: outputItems,
  output_text: resultOpts.outputText,
  status: resultOpts.status,
  usage: mapCCStreamUsage(state.usage),
  error: null,
  incomplete_details: null,
  instructions: null,
  metadata: null,
  parallel_tool_calls: true,
  temperature: null,
  tool_choice: "auto",
  tools: [],
  top_p: null,
})

const emitTextDelta = async (
  s: CCStreamState,
  content: string,
  writeEvent: WriteEventFn,
): Promise<void> => {
  if (!s.textItemAdded) {
    s.textItemAdded = true
    s.outputStarted = true
    s.messageItemId = ccMessageItemId(s.responseId)
    s.textOutputIndex = s.nextOutputIndex++
    await writeEvent("response.output_item.added", {
      item: {
        id: s.messageItemId,
        type: "message",
        role: "assistant",
        status: "in_progress",
        content: [],
      },
      output_index: s.textOutputIndex,
      sequence_number: s.seqNum++,
      type: "response.output_item.added",
    })
    // Clients that index content parts need the part before its first delta.
    await writeEvent("response.content_part.added", {
      content_index: 0,
      item_id: s.messageItemId,
      output_index: s.textOutputIndex,
      part: { type: "output_text", text: "", annotations: [] },
      sequence_number: s.seqNum++,
      type: "response.content_part.added",
    })
  }

  s.accumulatedText += content
  await writeEvent("response.output_text.delta", {
    content_index: 0,
    delta: content,
    item_id: s.messageItemId,
    output_index: s.textOutputIndex ?? 0,
    sequence_number: s.seqNum++,
    type: "response.output_text.delta",
  })
}

const emitToolCallDelta = async (
  s: CCStreamState,
  tc: NonNullable<ChatCompletionChunk["choices"][0]["delta"]["tool_calls"]>[0],
  writeEvent: WriteEventFn,
): Promise<void> => {
  const tcIndex = tc.index
  let fcState = s.functionCalls.get(tcIndex)

  if (!fcState) {
    const callId = tc.id ?? `call_cc_${tcIndex}`
    fcState = {
      itemId: `fc_${callId}`,
      callId,
      name: "",
      arguments: "",
      outputIndex: s.nextOutputIndex++,
      announced: false,
      buffered: false,
    }
    s.functionCalls.set(tcIndex, fcState)
  }

  if (tc.function?.name && !fcState.name) {
    fcState.name = tc.function.name
  }

  const argumentsDelta = tc.function?.arguments ?? ""
  fcState.arguments += argumentsDelta
  if (!fcState.announced) {
    // Announce only once the tool name identifies the client tool.
    if (fcState.name) await announceToolCall(s, fcState, writeEvent)
    return
  }
  if (!argumentsDelta || fcState.buffered) return
  await writeEvent("response.function_call_arguments.delta", {
    delta: argumentsDelta,
    item_id: fcState.itemId,
    output_index: fcState.outputIndex,
    sequence_number: s.seqNum++,
    type: "response.function_call_arguments.delta",
  })
}

async function announceToolCall(
  s: CCStreamState,
  fcState: CCFunctionCallState,
  writeEvent: WriteEventFn,
): Promise<void> {
  fcState.announced = true
  const item = restoreCCToolCall(s, fcState, "in_progress")
  if (item.type !== "function_call") {
    fcState.buffered = true
    return
  }
  fcState.itemId = item.id ?? fcState.itemId
  s.outputStarted = true
  await writeEvent("response.output_item.added", {
    item: { ...item, id: fcState.itemId, arguments: "" },
    output_index: fcState.outputIndex,
    sequence_number: s.seqNum++,
    type: "response.output_item.added",
  })
  if (!fcState.arguments) return
  await writeEvent("response.function_call_arguments.delta", {
    delta: fcState.arguments,
    item_id: fcState.itemId,
    output_index: fcState.outputIndex,
    sequence_number: s.seqNum++,
    type: "response.function_call_arguments.delta",
  })
}

const emitDoneEvents = async (
  s: CCStreamState,
  finishReason: string,
  writeEvent: WriteEventFn,
): Promise<"response.completed" | "response.incomplete"> => {
  // Clients record items in the order they complete. Reasoning comes before
  // the text and calls it produced, even when its state arrived after them.
  await emitReasoningDoneEvents(s, writeEvent)
  const pending: Array<{ index: number; emit: () => Promise<void> }> = []
  if (s.accumulatedText) {
    pending.push({
      index: s.textOutputIndex ?? 0,
      emit: () => emitTextDoneEvents(s, writeEvent),
    })
  }
  for (const [, fcState] of s.functionCalls) {
    pending.push({
      index: fcState.outputIndex,
      emit: () => emitFunctionCallDoneEvents(s, fcState, writeEvent),
    })
  }
  pending.sort((left, right) => left.index - right.index)
  for (const entry of pending) await entry.emit()

  return await emitResponseCompleted(s, finishReason, writeEvent)
}

async function emitReasoningDoneEvents(
  s: CCStreamState,
  writeEvent: WriteEventFn,
): Promise<void> {
  const { reasoning } = s
  if (!reasoning) return
  // Reasoning first seen after the output started is added only now.
  const announced =
    reasoning.announced ?? (await announceReasoning(s, reasoning, writeEvent))
  const item = ccReasoningOutput(s)
  if (!item) return
  if (reasoning.summaryPartAdded) {
    await writeEvent("response.reasoning_summary_text.done", {
      item_id: announced.itemId,
      output_index: announced.outputIndex,
      sequence_number: s.seqNum++,
      summary_index: 0,
      text: reasoning.text,
      type: "response.reasoning_summary_text.done",
    })
    await writeEvent("response.reasoning_summary_part.done", {
      item_id: announced.itemId,
      output_index: announced.outputIndex,
      part: { type: "summary_text", text: reasoning.text },
      sequence_number: s.seqNum++,
      summary_index: 0,
      type: "response.reasoning_summary_part.done",
    })
  }
  await writeEvent("response.output_item.done", {
    item,
    output_index: announced.outputIndex,
    sequence_number: s.seqNum++,
    type: "response.output_item.done",
  })
}

const emitTextDoneEvents = async (
  s: CCStreamState,
  writeEvent: WriteEventFn,
): Promise<void> => {
  await writeEvent("response.output_text.done", {
    content_index: 0,
    item_id: s.messageItemId,
    output_index: s.textOutputIndex ?? 0,
    sequence_number: s.seqNum++,
    text: s.accumulatedText,
    type: "response.output_text.done",
  })

  await writeEvent("response.content_part.done", {
    content_index: 0,
    item_id: s.messageItemId,
    output_index: s.textOutputIndex ?? 0,
    part: { type: "output_text", text: s.accumulatedText, annotations: [] },
    sequence_number: s.seqNum++,
    type: "response.content_part.done",
  })

  await writeEvent("response.output_item.done", {
    item: {
      id: s.messageItemId,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [
        {
          type: "output_text",
          text: s.accumulatedText,
          annotations: [],
        } satisfies ResponseOutputText,
      ],
    } satisfies ResponseOutputMessage,
    output_index: s.textOutputIndex ?? 0,
    sequence_number: s.seqNum++,
    type: "response.output_item.done",
  })
}

const emitFunctionCallDoneEvents = async (
  s: CCStreamState,
  fcState: CCFunctionCallState,
  writeEvent: WriteEventFn,
): Promise<void> => {
  const item = restoreCCToolCall(s, fcState, "completed")
  const itemId = fcState.buffered ? (item.id ?? fcState.itemId) : fcState.itemId
  if (!fcState.announced || fcState.buffered) {
    // Calls held until completion still get the full added/input/done sequence.
    fcState.announced = true
    await writeEvent("response.output_item.added", {
      item: {
        ...item,
        id: itemId,
        status: "in_progress",
        ...(item.type === "function_call" ? { arguments: "" } : {}),
        ...(item.type === "custom_tool_call" ? { input: "" } : {}),
      },
      output_index: fcState.outputIndex,
      sequence_number: s.seqNum++,
      type: "response.output_item.added",
    })
    if (item.type === "function_call" && item.arguments) {
      await writeEvent("response.function_call_arguments.delta", {
        delta: item.arguments,
        item_id: itemId,
        output_index: fcState.outputIndex,
        sequence_number: s.seqNum++,
        type: "response.function_call_arguments.delta",
      })
    }
    if (item.type === "custom_tool_call") {
      await writeEvent("response.custom_tool_call_input.delta", {
        delta: item.input,
        item_id: itemId,
        output_index: fcState.outputIndex,
        sequence_number: s.seqNum++,
        type: "response.custom_tool_call_input.delta",
      })
    }
  }
  if (item.type === "function_call") {
    await writeEvent("response.function_call_arguments.done", {
      arguments: item.arguments,
      item_id: itemId,
      name: item.name,
      output_index: fcState.outputIndex,
      sequence_number: s.seqNum++,
      type: "response.function_call_arguments.done",
    })
  } else if (item.type === "custom_tool_call") {
    await writeEvent("response.custom_tool_call_input.done", {
      input: item.input,
      item_id: itemId,
      output_index: fcState.outputIndex,
      sequence_number: s.seqNum++,
      type: "response.custom_tool_call_input.done",
    })
  }

  await writeEvent("response.output_item.done", {
    item: { ...item, id: itemId },
    output_index: fcState.outputIndex,
    sequence_number: s.seqNum++,
    type: "response.output_item.done",
  })
}

const emitResponseCompleted = async (
  s: CCStreamState,
  finishReason: string,
  writeEvent: WriteEventFn,
): Promise<"response.completed" | "response.incomplete"> => {
  const indexed: Array<{ index: number; item: ResponseOutputItem }> = []

  if (s.accumulatedText) {
    indexed.push({
      index: s.textOutputIndex ?? 0,
      item: {
        id: s.messageItemId,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [
          {
            type: "output_text",
            text: s.accumulatedText,
            annotations: [],
          } satisfies ResponseOutputText,
        ],
      } satisfies ResponseOutputMessage,
    })
  }

  for (const [, fcState] of s.functionCalls) {
    const item = restoreCCToolCall(s, fcState, "completed")
    indexed.push({
      index: fcState.outputIndex,
      item: fcState.buffered ? item : { ...item, id: fcState.itemId },
    })
  }

  const reasoning = ccReasoningOutput(s)
  const finalOutput = [
    ...(reasoning ? [reasoning] : []),
    ...inOutputOrder(indexed),
  ]

  let finalStatus = "completed"
  let incompleteDetails: ResponsesResult["incomplete_details"] = null
  if (finishReason === "length") {
    finalStatus = "incomplete"
    incompleteDetails = { reason: "max_output_tokens" }
  }

  const finalResult = buildCCResponseResult(s, finalOutput, {
    status: finalStatus,
    outputText: s.accumulatedText,
  })
  finalResult.incomplete_details = incompleteDetails

  const terminalEvent =
    finishReason === "length" ? "response.incomplete" : "response.completed"
  await writeEvent(terminalEvent, {
    response: finalResult,
    sequence_number: s.seqNum++,
    type: terminalEvent,
  })
  return terminalEvent
}

export interface ChatResponsesStreamTarget {
  readonly model: string
  /**
   * The upstream Chat model, which binds the reasoning state it returns.
   * Defaults to `model`.
   */
  readonly reasoningModel?: string
  /** Restores client tool identities on translated tool calls. */
  readonly toolMap?: ResponsesChatToolMap
  /** Receives reported usage even if the stream stalls before its terminal. */
  readonly onUsage?: (usage: ResponseUsage | null) => void
}

export const streamChatCompletionsAsResponses = async (
  stream: {
    writeSSE: (data: { event?: string; data: string }) => Promise<void>
  },
  ccStream: AsyncIterable<{ data?: string; event?: string }>,
  target: string | ChatResponsesStreamTarget,
): Promise<{
  state: CCStreamState
  terminal?: "response.completed" | "response.incomplete"
}> => {
  const { model, reasoningModel, toolMap, onUsage } =
    typeof target === "string" ? { model: target } : target
  return await streamChatCompletionsAsResponsesWithState({
    stream,
    ccStream,
    state: createCCStreamState({
      model,
      reasoningModel: reasoningModel ?? model,
      toolMap,
    }),
    onUsage: (usage) => onUsage?.(mapCCStreamUsage(usage)),
  })
}

const streamChatCompletionsAsResponsesWithState = async (options: {
  stream: {
    writeSSE: (data: { event?: string; data: string }) => Promise<void>
  }
  ccStream: AsyncIterable<{ data?: string; event?: string }>
  state: CCStreamState
  onUsage?: (usage: CCStreamState["usage"]) => void
}): Promise<{
  state: CCStreamState
  terminal?: "response.completed" | "response.incomplete"
}> => {
  const s = options.state
  let terminal: "response.completed" | "response.incomplete" | undefined

  const writeEvent: WriteEventFn = async (event, data) => {
    await options.stream.writeSSE({ event, data: JSON.stringify(data) })
  }

  for await (const rawEvent of options.ccStream) {
    if (terminal) break
    if (rawEvent.data === "[DONE]") break
    if (!rawEvent.data) continue

    const chunk = parseRecoverableStreamJson({
      data: rawEvent.data,
      event: rawEvent.event,
      protocol: "Chat-to-Responses",
      terminal: false,
    }) as ChatCompletionChunk | undefined
    if (chunk === undefined) continue
    if (hasNonNullStreamError(chunk)) {
      throw chunk.error
    }
    if (chunk.usage) {
      s.usage = extractCCUsage(chunk.usage)
      options.onUsage?.(s.usage)
    }
    if (s.pendingFinishReason) continue
    await processChatCompletionsChunk(s, chunk, writeEvent)
  }

  if (!terminal && s.pendingFinishReason) {
    terminal = await emitDoneEvents(s, s.pendingFinishReason, writeEvent)
  }

  return { state: s, terminal }
}

async function processChatCompletionsChunk(
  state: CCStreamState,
  chunk: ChatCompletionChunk,
  writeEvent: WriteEventFn,
): Promise<void> {
  // The state is request-local and processed serially by the owning iterator.

  if (chunk.id) state.responseId = `resp_${chunk.id}`
  if (chunk.created) state.createdAt = chunk.created
  const shouldCreateResponse = !state.responseCreated
  if (shouldCreateResponse) {
    state.responseCreated = true
    const skeleton = buildCCResponseResult(state, [], {
      status: "in_progress",
      outputText: "",
    })
    await writeEvent("response.created", {
      response: skeleton,
      sequence_number: state.seqNum++,
      type: "response.created",
    })
  }
  const choice = chunk.choices.at(0)
  if (choice?.delta) {
    // Reasoning precedes the output a chunk carries with it.
    await emitReasoningDelta(state, choice.delta, writeEvent)
    const content = choice.delta.content as string | undefined
    if (content) await emitTextDelta(state, content, writeEvent)
    for (const toolCall of choice.delta.tool_calls ?? []) {
      await emitToolCallDelta(state, toolCall, writeEvent)
    }
  }
  const finishReason = choice?.finish_reason
  // eslint-disable-next-line require-atomic-updates
  if (finishReason) state.pendingFinishReason = finishReason
}

/**
 * Stream the summary live until the output starts; the state is complete
 * only when the turn is. Clients apply text and summary deltas to the item
 * they saw added last, so later reasoning goes out with the item's final
 * event instead, and none of it is dropped.
 */
async function emitReasoningDelta(
  s: CCStreamState,
  delta: ChatCompletionChunk["choices"][number]["delta"],
  writeEvent: WriteEventFn,
): Promise<void> {
  const text = delta.reasoning_text ?? ""
  if (!text && !delta.reasoning_opaque && !delta.encrypted_content) return
  s.reasoning ??= { text: "", summaryPartAdded: false }
  const reasoning = s.reasoning
  // Each chunk's state supersedes the previous one.
  if (delta.reasoning_opaque) reasoning.opaque = delta.reasoning_opaque
  if (delta.encrypted_content)
    reasoning.encryptedContent = delta.encrypted_content
  reasoning.text += text
  if (s.outputStarted) return
  const announced =
    reasoning.announced ?? (await announceReasoning(s, reasoning, writeEvent))
  if (!text) return
  if (!reasoning.summaryPartAdded) {
    reasoning.summaryPartAdded = true
    await writeEvent("response.reasoning_summary_part.added", {
      item_id: announced.itemId,
      output_index: announced.outputIndex,
      part: { type: "summary_text", text: "" },
      sequence_number: s.seqNum++,
      summary_index: 0,
      type: "response.reasoning_summary_part.added",
    })
  }
  await writeEvent("response.reasoning_summary_text.delta", {
    delta: text,
    item_id: announced.itemId,
    output_index: announced.outputIndex,
    sequence_number: s.seqNum++,
    summary_index: 0,
    type: "response.reasoning_summary_text.delta",
  })
}

async function announceReasoning(
  s: CCStreamState,
  reasoning: CCReasoningState,
  writeEvent: WriteEventFn,
): Promise<NonNullable<CCReasoningState["announced"]>> {
  const announced = {
    itemId: `rs_${s.responseId}`,
    outputIndex: s.nextOutputIndex++,
  }
  reasoning.announced = announced
  await writeEvent("response.output_item.added", {
    item: {
      id: announced.itemId,
      type: "reasoning",
      summary: [],
      status: "in_progress",
    },
    output_index: announced.outputIndex,
    sequence_number: s.seqNum++,
    type: "response.output_item.added",
  })
  return announced
}

function ccReasoningOutput(
  state: CCStreamState,
): ResponseOutputReasoning | undefined {
  const { reasoning } = state
  if (!reasoning?.announced) return undefined
  return createChatReasoningOutput({
    id: reasoning.announced.itemId,
    model: state.reasoningModel,
    text: reasoning.text,
    opaque: reasoning.opaque,
    encryptedContent: reasoning.encryptedContent,
  })
}

const handleWithAnthropicMessages = async (options: {
  c: Context
  nativeOptions: NativeMessagesRequestOptions
  preparedPayload: import("../messages/anthropic-types").AnthropicMessagesPayload
  responseContext: ResponsesPayload
}) => {
  const { c, nativeOptions, preparedPayload, responseContext } = options
  const requestedModel = nativeOptions.requestedModel ?? responseContext.model
  setRequestContext(c, { provider: "Responses→AnthropicMessages" })
  const compaction = isResponsesCompactionRequest(responseContext)
  return await respondWithBufferedResponsesResult(c, {
    requestedModel,
    stream: Boolean(responseContext.stream),
    execute: async (signal) =>
      await executePreparedResponsesMessagesBridge({
        compaction,
        nativeOptions,
        payload: preparedPayload,
        responseContext,
        signal,
      }),
  })
}

/**
 * Answer with a Responses result produced by one buffered upstream call:
 * JSON for non-streaming clients, or a synthesized SSE stream that sends
 * heartbeats while the upstream call is pending.
 */
async function respondWithBufferedResponsesResult(
  c: Context,
  options: {
    execute: (signal: AbortSignal) => Promise<ResponsesResult>
    requestedModel: string
    stream: boolean
  },
): Promise<Response> {
  const { execute, requestedModel } = options
  if (!options.stream) {
    const result = await execute(c.req.raw.signal)
    setResponsesResultContext(c, result)
    return c.json(result)
  }

  const upstreamController = new AbortController()
  const signal = AbortSignal.any([c.req.raw.signal, upstreamController.signal])
  const pendingResult = execute(signal)
  const preflush = await raceSsePreflush(pendingResult)

  return streamSSE(c, async (stream) => {
    stream.onAbort(() => upstreamController.abort())
    const failureState = createResponsesStreamFailureState(requestedModel)
    failureState.responseId = "resp_messages_failed"
    const lifecycle = createResponsesTerminalLifecycle({
      c,
      stream,
      state: failureState,
    })
    stream.onAbort(() => {
      lifecycle.abort()
    })
    const progress = new PendingResponseProgress(stream, failureState)
    try {
      if (preflush.kind === "pending") await progress.announce()
      const result =
        preflush.kind === "settled" ?
          preflush.value
        : unwrapSsePreflushSettlement(await progress.wait(preflush.pending))
      if (stream.aborted || stream.closed) return
      setResponsesResultContext(c, result)
      await progress.emit(result)
      await lifecycle.succeed("synthetic")
    } catch (error) {
      if (isAbortError(error) || stream.aborted || stream.closed) {
        lifecycle.abort()
        return
      }
      const inspection =
        isHTTPError(error) ? await inspectHttpError(error) : undefined
      if (inspection?.status === 499) {
        lifecycle.abort()
        return
      }
      await lifecycle.fail({ kind: "thrown", error, inspection })
    }
  })
}

function setResponsesResultContext(c: Context, result: ResponsesResult): void {
  const nativeAccountId = getLastUsedAccountId()
  if (nativeAccountId !== undefined) {
    setRequestContext(c, { accountId: nativeAccountId })
  }
  if (!result.usage || result.status === "failed") return
  setRequestContext(c, {
    inputTokens: result.usage.input_tokens,
    outputTokens: result.usage.output_tokens,
  })
}

export const handleWithChatCompletions = async (
  c: Context,
  ccPayload: ChatCompletionsPayload,
  options: {
    /** Buffer upstream while preserving the client's JSON or SSE response. */
    bufferResponse?: boolean
    /** Preserve Codex compaction fitting on ChatCompletions fallback. */
    compaction?: boolean
    /** Answer a Codex `compaction_trigger` with one compaction item. */
    compactionTrigger?: boolean
    completionFactory?: ResponsesChatCompletionFactory
    requestedModel?: string
    copilotSessionToken?: string
    initiator?: "agent" | "user"
    /** Restores client tool identities on translated tool calls. */
    toolMap?: ResponsesChatToolMap
    webSearchMaxUses?: number
  } = {},
) => {
  const responseModel = options.requestedModel ?? ccPayload.model
  const completionFactory: ResponsesChatCompletionFactory =
    options.completionFactory
    ?? (async (payload, factoryOptions) => {
      const result = await createChatCompletionsWithProcessedPayload(payload, {
        allowCompatibilityRetry: factoryOptions.allowCompatibilityRetry,
        candidatePrepared: true,
        compaction: options.compaction,
        copilotSessionToken: options.copilotSessionToken,
        // Keep translated agent tasks agent-originated; ordinary user requests
        // still auto-detect agent-origin tool-result followups after web search.
        initiator: options.initiator === "agent" ? "agent" : undefined,
        signal: factoryOptions.signal,
      })
      return {
        ...result,
        accountId: getLastUsedAccountId(),
      }
    })
  if (
    options.compactionTrigger
    || (options.bufferResponse && ccPayload.stream)
  ) {
    return await respondWithBufferedResponsesResult(c, {
      requestedModel: responseModel,
      stream: Boolean(ccPayload.stream),
      execute: async (signal) =>
        await completeBufferedChatResponse(c, {
          ccPayload,
          compactionTrigger: options.compactionTrigger,
          completionFactory,
          responseModel,
          signal,
          toolMap: options.toolMap,
          webSearchMaxUses: options.webSearchMaxUses,
        }),
    })
  }
  const needsWebSearch =
    ccPayload.tools?.some((tool) => tool.function.name === "web_search")
    ?? false
  logger.debug("Prepared Chat fallback request", {
    messageCount: ccPayload.messages.length,
    model: ccPayload.model,
    stream: Boolean(ccPayload.stream),
    toolCount: ccPayload.tools?.length ?? 0,
  })

  // Non-streaming: span wraps the entire call + response processing
  if (!ccPayload.stream) {
    return await Sentry.startSpan(
      createSentryChatSpanOptions({
        inputMessages: ccPayload.messages,
        model: ccPayload.model,
      }),
      async (span) => {
        const initial = await completionFactory(ccPayload, {
          signal: c.req.raw.signal,
        })
        const response = initial.response

        // Track which account handled this request (multi-token mode)
        if (initial.accountId !== undefined) {
          setRequestContext(c, { accountId: initial.accountId })
        }

        const ccResponse =
          needsWebSearch ?
            await resolvePreparedResponsesWebSearchCalls({
              completionFactory,
              initial,
              maxUses: options.webSearchMaxUses,
              signal: c.req.raw.signal,
            })
          : (response as ChatCompletionResponse)
        logger.debug("Received Chat fallback response", {
          choiceCount: ccResponse.choices.length,
          model: ccResponse.model,
        })

        if (ccResponse.usage) {
          setRequestContext(c, {
            inputTokens: ccResponse.usage.prompt_tokens,
            outputTokens: ccResponse.usage.completion_tokens,
          })
        }

        const inputTokens = ccResponse.usage?.prompt_tokens ?? 0
        const outputTokens = ccResponse.usage?.completion_tokens ?? 0
        span.setAttribute("gen_ai.usage.input_tokens", inputTokens)
        span.setAttribute("gen_ai.usage.output_tokens", outputTokens)
        const cachedTokens =
          ccResponse.usage?.prompt_tokens_details?.cached_tokens ?? 0
        setDetailedTokenAttributes(span, { cachedTokens })
        setSentryOutputMessages(
          span,
          ccResponse.choices[0]?.message?.content ?? "",
        )

        const result = chatCompletionToResponsesResult(ccResponse, {
          model: responseModel,
          reasoningModel: ccPayload.model,
          toolMap: options.toolMap,
        })
        return c.json(result)
      },
    )
  }

  logger.debug("ChatCompletions fallback streaming")

  if (needsWebSearch) {
    return handleStreamingChatFallbackWebSearch(c, {
      ccPayload,
      completionFactory,
      responseModel,
      toolMap: options.toolMap,
      webSearchMaxUses: options.webSearchMaxUses,
    })
  }

  return await Sentry.startSpanManual(
    createSentryChatSpanOptions({
      inputMessages: ccPayload.messages,
      model: ccPayload.model,
      streaming: true,
    }),
    async (streamSpan, finish) => {
      let spanFinished = false
      const finishSpan = () => {
        if (spanFinished) return
        spanFinished = true
        finish()
      }

      try {
        const initial = await completionFactory(ccPayload, {
          signal: c.req.raw.signal,
        })
        const response = initial.response

        if (initial.accountId !== undefined) {
          setRequestContext(c, { accountId: initial.accountId })
        }

        if (isNonStreaming(response)) {
          if (response.usage) {
            setRequestContext(c, {
              inputTokens: response.usage.prompt_tokens,
              outputTokens: response.usage.completion_tokens,
            })
          }

          streamSpan.setAttribute(
            "gen_ai.usage.input_tokens",
            response.usage?.prompt_tokens ?? 0,
          )
          streamSpan.setAttribute(
            "gen_ai.usage.output_tokens",
            response.usage?.completion_tokens ?? 0,
          )
          const cachedTokens =
            response.usage?.prompt_tokens_details?.cached_tokens ?? 0
          setDetailedTokenAttributes(streamSpan, { cachedTokens })
          setSentryOutputMessages(
            streamSpan,
            response.choices[0]?.message?.content ?? "",
          )
          finishSpan()

          const result = chatCompletionToResponsesResult(response, {
            model: responseModel,
            reasoningModel: ccPayload.model,
            toolMap: options.toolMap,
          })
          return c.json(result)
        }

        return streamSSE(c, async (sseStream) => {
          const chatState = createCCStreamState({
            model: responseModel,
            reasoningModel: ccPayload.model,
            toolMap: options.toolMap,
          })
          const failureState = createResponsesStreamFailureState(responseModel)
          const lifecycle = createResponsesTerminalLifecycle({
            c,
            stream: sseStream,
            state: failureState,
          })
          sseStream.onAbort(() => {
            lifecycle.abort()
          })
          try {
            const ccStream = response as AsyncIterable<{
              data?: string
              event?: string
            }>
            const outcome = await streamChatCompletionsAsResponsesWithState({
              stream: sseStream,
              ccStream: withSseHeartbeat(ccStream, sseStream),
              state: chatState,
              onUsage: (usage) => setRequestContext(c, usage),
            })
            failureState.responseId = outcome.state.responseId
            failureState.model = outcome.state.resolvedModel
            failureState.createdAt = outcome.state.createdAt
            failureState.sequenceNumber = outcome.state.seqNum
            failureState.outputText = outcome.state.accumulatedText
            failureState.output = ccFailureOutput(outcome.state)
            failureState.usage =
              buildCCResponseResult(outcome.state, [], {
                status: "in_progress",
                outputText: outcome.state.accumulatedText,
              }).usage ?? null
            await (outcome.terminal ?
              lifecycle.succeed(outcome.terminal)
            : lifecycle.finishSource())

            streamSpan.setAttribute(
              "gen_ai.usage.input_tokens",
              outcome.state.usage.inputTokens ?? 0,
            )
            streamSpan.setAttribute(
              "gen_ai.usage.output_tokens",
              outcome.state.usage.outputTokens ?? 0,
            )
            const cachedTokens = outcome.state.usage.cachedTokens ?? 0
            setDetailedTokenAttributes(streamSpan, { cachedTokens })
            setSentryOutputMessages(streamSpan, outcome.state.accumulatedText)
          } catch (error) {
            failureState.responseId = chatState.responseId
            failureState.model = chatState.resolvedModel
            failureState.createdAt = chatState.createdAt
            failureState.sequenceNumber = chatState.seqNum
            failureState.outputText = chatState.accumulatedText
            failureState.output = ccFailureOutput(chatState)
            failureState.usage =
              buildCCResponseResult(chatState, [], {
                status: "in_progress",
                outputText: chatState.accumulatedText,
              }).usage ?? null
            if (isAbortError(error) || sseStream.aborted || sseStream.closed) {
              lifecycle.abort()
              return
            }
            const inspection =
              isHTTPError(error) ? await inspectHttpError(error) : undefined
            if (inspection?.status === 499) {
              lifecycle.abort()
              return
            }
            await lifecycle.fail({ kind: "thrown", error, inspection })
          } finally {
            finishSpan()
          }
        })
      } catch (error) {
        finishSpan()
        throw error
      }
    },
  )
}

async function completeBufferedChatResponse(
  c: Context,
  options: {
    ccPayload: ChatCompletionsPayload
    compactionTrigger?: boolean
    completionFactory: ResponsesChatCompletionFactory
    responseModel: string
    signal: AbortSignal
    toolMap?: ResponsesChatToolMap
    webSearchMaxUses?: number
  },
): Promise<ResponsesResult> {
  const execute = async (span?: Sentry.Span): Promise<ResponsesResult> => {
    const { stream_options: _streamOptions, ...request } = options.ccPayload
    const initial = await options.completionFactory(
      { ...request, stream: false },
      { signal: options.signal },
    )
    if (initial.accountId !== undefined) {
      setRequestContext(c, { accountId: initial.accountId })
    }
    if (!isNonStreaming(initial.response)) {
      throw new TypeError(
        "Buffered Chat responses require a complete upstream result",
      )
    }
    if (options.compactionTrigger) {
      return chatCompactionTriggerResult(
        initial.response,
        options.responseModel,
      )
    }
    const needsWebSearch = options.ccPayload.tools?.some(
      (tool) => tool.function.name === "web_search",
    )
    const response =
      needsWebSearch ?
        await resolvePreparedResponsesWebSearchCalls({
          completionFactory: options.completionFactory,
          initial,
          maxUses: options.webSearchMaxUses,
          signal: options.signal,
        })
      : initial.response
    if (span) {
      options.signal.throwIfAborted()
      span.setAttribute(
        "gen_ai.usage.input_tokens",
        response.usage?.prompt_tokens ?? 0,
      )
      span.setAttribute(
        "gen_ai.usage.output_tokens",
        response.usage?.completion_tokens ?? 0,
      )
      setDetailedTokenAttributes(span, {
        cachedTokens: response.usage?.prompt_tokens_details?.cached_tokens ?? 0,
      })
      setSentryOutputMessages(span, response.choices[0]?.message.content ?? "")
    }
    return chatCompletionToResponsesResult(response, {
      model: options.responseModel,
      reasoningModel: options.ccPayload.model,
      toolMap: options.toolMap,
    })
  }
  // Compaction keeps its existing tracing. Only buffered client SSE needs the
  // Chat span otherwise provided by the streaming fallback branch.
  if (options.compactionTrigger) return await execute()
  return await Sentry.startSpanManual(
    createSentryChatSpanOptions({
      inputMessages: options.ccPayload.messages,
      model: options.ccPayload.model,
      streaming: true,
    }),
    async (span, finish) => {
      let finished = false
      const finishSpan = (status?: "cancelled" | "internal_error") => {
        if (finished) return
        finished = true
        if (status) span.setStatus({ code: 2, message: status })
        finish()
      }
      const onAbort = () => finishSpan("cancelled")
      options.signal.addEventListener("abort", onAbort, { once: true })
      try {
        if (options.signal.aborted) onAbort()
        options.signal.throwIfAborted()
        return await execute(span)
      } catch (error) {
        finishSpan(isAbortError(error) ? "cancelled" : "internal_error")
        throw error
      } finally {
        options.signal.removeEventListener("abort", onAbort)
        finishSpan()
      }
    },
  )
}

/** Convert a Chat summary turn into the compaction item Codex expects. */
export function chatCompactionTriggerResult(
  response: ChatCompletionResponse,
  model: string,
): ResponsesResult {
  return toRemoteCompactionResult(
    chatCompletionToResponsesResult(response, { model, reasoningModel: model }),
    chatCompactionSummary(response),
  )
}

function handleStreamingChatFallbackWebSearch(
  c: Context,
  options: {
    ccPayload: ChatCompletionsPayload
    completionFactory: ResponsesChatCompletionFactory
    responseModel: string
    toolMap?: ResponsesChatToolMap
    webSearchMaxUses?: number
  },
): Response {
  return streamSSE(c, async (stream) => {
    const failureState = createResponsesStreamFailureState(
      options.responseModel,
    )
    const lifecycle = createResponsesTerminalLifecycle({
      c,
      stream,
      state: failureState,
    })
    stream.onAbort(() => {
      lifecycle.abort()
    })
    const progress = new PendingResponseProgress(stream, failureState)
    try {
      const result = await progress.wait(
        (async () => {
          const payload = {
            ...options.ccPayload,
            stream: false,
            stream_options: null,
          }
          const initialCompletion = await options.completionFactory(payload, {
            signal: c.req.raw.signal,
          })
          const response = await resolvePreparedResponsesWebSearchCalls({
            completionFactory: options.completionFactory,
            initial: initialCompletion,
            maxUses: options.webSearchMaxUses,
            signal: c.req.raw.signal,
          })
          return chatCompletionToResponsesResult(response, {
            model: options.responseModel,
            reasoningModel: options.ccPayload.model,
            toolMap: options.toolMap,
          })
        })(),
      )
      if (stream.aborted || stream.closed) {
        lifecycle.abort()
        return
      }
      setResponsesResultContext(c, result)
      await progress.emit(result)
      await lifecycle.succeed("synthetic")
    } catch (error) {
      if (isAbortError(error) || stream.aborted || stream.closed) {
        lifecycle.abort()
        return
      }
      const inspection =
        isHTTPError(error) ? await inspectHttpError(error) : undefined
      if (inspection?.status === 499) {
        lifecycle.abort()
        return
      }
      await lifecycle.fail({ kind: "thrown", error, inspection })
    }
  })
}
