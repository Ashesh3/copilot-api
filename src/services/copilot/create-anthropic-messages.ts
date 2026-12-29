/* eslint-disable no-nested-ternary -- prepared and compatibility transport branches remain explicit */
import consola from "consola"
import { events } from "fetch-event-stream"

import type { RoutedAccountPin } from "~/lib/account-router"
import type {
  AnthropicMessage,
  AnthropicMessagesPayload,
  AnthropicResponse,
} from "~/routes/messages/anthropic-types"
import type { RetryBudget } from "~/services/copilot/transport-retry"
import type { ManagedWebRound } from "~/services/web/tool-loop"

import { getSelectedRoutedAccountId, routedFetch } from "~/lib/account-router"
import { getModelEndpointSupport } from "~/lib/endpoint-routing"
import { HTTPError } from "~/lib/error"
import { interceptLogicalSend } from "~/lib/intercept/upstream"
import { omitConfiguredReasoningEffort } from "~/lib/reasoning-effort-omission"
import { state } from "~/lib/state"
import {
  claimCompatibilityRetry,
  consumeExtraSend,
  createRetryBudget,
  PRE_HEADER_MAX_DELAY_SECONDS,
} from "~/services/copilot/transport-retry"
import { runManagedWebRequest } from "~/services/web/tool-loop"

import { copilotAccountScope } from "./account-scope"
import { fitAnthropicCompactionPayload } from "./compaction-payload"
import {
  classifyCompatibilityRetry,
  omitUnsupportedDisabledThinking,
} from "./compatibility-retry"
import { hasVisionContent } from "./copilot-client"
import {
  rejectsDisabledThinking,
  rememberDisabledThinkingRejection,
} from "./disabled-thinking-support"
import {
  hasExtendedCacheTtl,
  refusesExtendedCacheTtl,
  rememberExtendedCacheTtlRefusal,
  removeExtendedCacheTtl,
} from "./extended-cache-ttl"
import {
  createMissingAnthropicMessagesMaxTokensError,
  normalizeAnthropicMessagesRequest,
  prepareAnthropicMessagesRequest,
  serializeAnthropicMessagesRequest,
  validateAnthropicRequestHeaderOptions,
} from "./messages-contract"
import {
  CAPI_MESSAGES_MAX_REQUEST_BYTES,
  hasAnthropicInlineBinary,
  nextAnthropicPartnerLimit,
  recoverAnthropicMessagesPayload,
  serializedJsonBytes,
} from "./payload-recovery"
import {
  createThinkingStreamRecorder,
  foreignThinkingProducers,
  recordResponseThinking,
  rememberRejectedThinkingProducers,
  rewriteLearnedForeignThinking,
  rewriteRejectedThinking,
  type ThinkingSource,
} from "./thinking-provenance"

/**
 * Native Anthropic Messages endpoint on the Copilot API.
 *
 * Claude models advertise "/v1/messages" in supported_endpoints. This path
 * accepts the Anthropic dialect natively — including base64 `document`
 * (PDF) blocks, which /chat/completions cannot carry at all. Empirically
 * verified (2026-07-03): streaming, system blocks, tools, tool_choice,
 * thinking, cache_control, tool_result image blocks and document
 * title/context/citations all work. Not accepted: text/url document
 * sources, url image sources (inlined by the caller beforehand),
 * temperature+top_p together, output_config.effort on non-effort models.
 */

export const ANTHROPIC_MESSAGES_ENDPOINT = "/v1/messages"
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01"

export function modelSupportsNativeMessages(
  model: { supported_endpoints?: Array<string> } | undefined,
): boolean {
  return getModelEndpointSupport(model).messages
}

export interface AnthropicStreamChunk {
  event?: string
  data?: string
}

export type CreateAnthropicMessagesReturn =
  | AnthropicResponse
  | AsyncIterable<AnthropicStreamChunk>

export function detectAnthropicInitiator(
  messages: Array<AnthropicMessage>,
): "agent" | "user" {
  const last = messages.findLast(
    (message) => message.role !== "system" && message.role !== "developer",
  )
  if (!last) return "user"
  if (last.role === "assistant") return "agent"
  if (
    Array.isArray(last.content)
    && last.content.some((block) => block.type === "tool_result")
  ) {
    return "agent"
  }
  return "user"
}

function getPositiveModelOutputLimit(modelId: string): number | undefined {
  const limit = state.models?.data.find((model) => model.id === modelId)
    ?.capabilities.limits?.max_output_tokens
  return Number.isInteger(limit) && Number(limit) > 0 ? limit : undefined
}

// eslint-disable-next-line complexity -- Existing request normalization plus managed tool dispatch.
export const createAnthropicMessages = async (
  payload: AnthropicMessagesPayload,
  options?: {
    allowCompatibilityRetry?: boolean
    anthropicBeta?: string
    anthropicVersion?: string
    compaction?: boolean
    copilotSessionToken?: string
    initiator?: "agent" | "user"
    modelProviderPreference?: string
    alreadyAdapted?: boolean
    /** Receives each gateway-managed web round answered before the result. */
    onManagedWebRound?: (round: ManagedWebRound) => void
    preserveValidatedControls?: boolean
    routedAccountPin?: RoutedAccountPin
    retryBudget?: RetryBudget
    signal?: AbortSignal
  },
): Promise<CreateAnthropicMessagesReturn> => {
  const prepared =
    options?.alreadyAdapted ?
      (() => {
        const sanitizedHeaders = validateAnthropicRequestHeaderOptions({
          anthropicBeta: options.anthropicBeta,
          anthropicVersion: options.anthropicVersion,
          modelProviderPreference: options.modelProviderPreference,
        })
        return {
          body: structuredClone(payload),
          headers: {
            ...sanitizedHeaders,
            anthropicVersion:
              sanitizedHeaders.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION,
          },
        }
      })()
    : options?.preserveValidatedControls ?
      (() => {
        const preservedOptions = options
        const sanitizedHeaders = validateAnthropicRequestHeaderOptions({
          anthropicBeta: preservedOptions.anthropicBeta,
          anthropicVersion: preservedOptions.anthropicVersion,
          modelProviderPreference: preservedOptions.modelProviderPreference,
        })
        return {
          body: normalizeAnthropicMessagesRequest(
            payload,
          ) as AnthropicMessagesPayload,
          headers: {
            ...sanitizedHeaders,
            anthropicVersion:
              sanitizedHeaders.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION,
          },
        }
      })()
    : prepareAnthropicMessagesRequest({
        anthropicBeta: options?.anthropicBeta,
        anthropicVersion: options?.anthropicVersion,
        modelProviderPreference: options?.modelProviderPreference,
        payload,
      })
  const snapshot = ensureTransportMaxTokens(prepared.body)
  const vision = hasVisionContent(snapshot.messages)
  const initiator =
    options?.initiator ?? detectAnthropicInitiator(snapshot.messages)
  const operationOptions = {
    ...options,
    routedAccountPin: options?.routedAccountPin ?? {},
    retryBudget: options?.retryBudget ?? createRetryBudget(),
  }

  const dispatchOptions: AnthropicDispatchOptions = {
    initiator,
    options: operationOptions,
    modelId: snapshot.model,
    preparedBody:
      options?.alreadyAdapted ?
        structuredClone(prepared.body)
      : normalizeAnthropicMessagesRequest(prepared.body),
    preparedHeaders: prepared.headers,
    stream: Boolean(snapshot.stream),
    vision,
  }
  return (await runManagedWebRequest({
    protocol: "messages",
    payload: dispatchOptions.preparedBody,
    disabled: options?.compaction,
    accountId: operationOptions.routedAccountPin.accountId,
    signal: options?.signal,
    onRound: options?.onManagedWebRound,
    send: async (body, _managed, reportProcessedPayload) =>
      await dispatchAnthropicMessages(
        { ...dispatchOptions, preparedBody: body },
        reportProcessedPayload,
      ),
  })) as CreateAnthropicMessagesReturn
}

function ensureTransportMaxTokens(
  payload: AnthropicMessagesPayload,
): AnthropicMessagesPayload {
  if (payload.max_tokens !== undefined && payload.max_tokens !== null) {
    return payload
  }
  const maxTokens = getPositiveModelOutputLimit(payload.model)
  if (maxTokens === undefined) {
    throw createMissingAnthropicMessagesMaxTokensError()
  }
  payload.max_tokens = maxTokens
  return payload
}

interface AnthropicDispatchOptions {
  initiator: "agent" | "user"
  options:
    | {
        allowCompatibilityRetry?: boolean
        compaction?: boolean
        copilotSessionToken?: string
        routedAccountPin?: RoutedAccountPin
        retryBudget?: RetryBudget
        signal?: AbortSignal
      }
    | undefined
  modelId: string
  preparedBody: Record<string, unknown>
  preparedHeaders: {
    anthropicBeta?: string
    anthropicVersion: string
    modelProviderPreference?: string
  }
  stream: boolean
  vision: boolean
}

interface AnthropicAttempt {
  /** The account that answered, as the router reports it. */
  accountId: number | undefined
  body: Record<string, unknown>
  response: Response
}

async function dispatchAnthropicAttempt(
  options: AnthropicDispatchOptions,
  body: Record<string, unknown>,
  retry: boolean,
): Promise<Omit<AnthropicAttempt, "body">> {
  const { account, response } = await routedFetch(
    ANTHROPIC_MESSAGES_ENDPOINT,
    {
      method: "POST",
      body: serializeAnthropicMessagesRequest(body),
      signal: options.options?.signal,
    },
    {
      modelId: options.modelId,
      headerOptions: {
        copilotSessionToken: options.options?.copilotSessionToken,
        vision: options.vision,
        initiator: options.initiator,
        ...options.preparedHeaders,
      },
      maxHttpRetryDelaySeconds:
        options.stream ? PRE_HEADER_MAX_DELAY_SECONDS : undefined,
      ...(retry ? { reason: "compatibility_retry" as const } : {}),
      ...(retry ? { recordSelection: false } : {}),
      routedAccountPin: options.options?.routedAccountPin,
      retryBudget: options.options?.retryBudget,
    },
  )
  return { accountId: account?.id, response }
}

async function retryAnthropicCompatibility(
  options: AnthropicDispatchOptions,
  attempt: AnthropicAttempt,
): Promise<AnthropicAttempt> {
  const decision = await classifyCompatibilityRetry({
    body: attempt.body,
    endpoint: ANTHROPIC_MESSAGES_ENDPOINT,
    response: attempt.response,
  })
  // Remember the model even when this call may not resend, so later requests
  // (including later web-search iterations) avoid the rejected control.
  if (decision.kind === "unsupported_disabled_thinking") {
    rememberDisabledThinkingRejection(options.modelId)
  }
  // The refusal names the control, so the refusing account is remembered
  // even when this call may not resend.
  if (decision.kind === "unsupported_extended_cache_ttl") {
    rememberExtendedCacheTtlRefusal(copilotAccountScope(attempt.accountId))
  }
  if (
    decision.kind === "none"
    || options.options?.allowCompatibilityRetry === false
  ) {
    return attempt
  }
  const retryBody = structuredClone(attempt.body)
  // Thinking from the account that answered stays signed on its retry.
  const normalize =
    decision.kind === "invalid_thinking_signature" ?
      (body: Record<string, unknown>) =>
        rewriteRejectedThinking(body, attempt.accountId)
    : decision.normalize
  if (
    !normalize(retryBody)
    || !options.options?.retryBudget
    || !claimCompatibilityRetry(options.options.retryBudget)
  ) {
    return attempt
  }
  // Thinking that this model rejected stays readable on later turns.
  const rejectedProducers =
    decision.kind === "invalid_thinking_signature" ?
      foreignThinkingProducers(attempt.body)
    : undefined
  const retry = {
    body: retryBody,
    ...(await dispatchAnthropicAttempt(options, retryBody, true)),
  }
  if (rejectedProducers && retry.response.ok) {
    rememberRejectedThinkingProducers(rejectedProducers, options.modelId)
  }
  return retry
}

function omitLearnedDisabledThinking(
  body: Record<string, unknown>,
  modelId: string,
): Record<string, unknown> {
  const thinking = body.thinking as { type?: unknown } | undefined
  if (thinking?.type !== "disabled" || !rejectsDisabledThinking(modelId)) {
    return body
  }
  const adapted = structuredClone(body)
  omitUnsupportedDisabledThinking(adapted)
  consola.debug("Omitted disabled thinking for a model that rejects it", {
    model: modelId,
  })
  return adapted
}

function omitRefusedExtendedCacheTtl(
  body: Record<string, unknown>,
  accountScope: string,
): Record<string, unknown> {
  if (!refusesExtendedCacheTtl(accountScope) || !hasExtendedCacheTtl(body)) {
    return body
  }
  const adapted = structuredClone(body)
  removeExtendedCacheTtl(adapted)
  consola.debug("Sent the default prompt cache lifetime after a refusal")
  return adapted
}

async function dispatchAnthropicWithSizeRecovery(
  options: AnthropicDispatchOptions,
  initialBody: Record<string, unknown>,
): Promise<AnthropicAttempt> {
  let activeBody = initialBody
  let currentLimit = CAPI_MESSAGES_MAX_REQUEST_BYTES
  let attempt: AnthropicAttempt = {
    body: activeBody,
    ...(await dispatchAnthropicAttempt(options, activeBody, false)),
  }

  while (
    attempt.response.status === 413
    && !options.options?.compaction
    && hasAnthropicInlineBinary(activeBody)
  ) {
    const requestBytes = serializedJsonBytes(activeBody)
    const nextLimit = nextAnthropicPartnerLimit(requestBytes, currentLimit)
    if (
      nextLimit === undefined
      || !options.options?.retryBudget
      || !consumeExtraSend(options.options.retryBudget)
    ) {
      break
    }
    const recovered = await recoverAnthropicMessagesPayload(activeBody, {
      maxBytes: nextLimit,
      signal: options.options.signal,
    })
    if (!recovered.reduced) break
    consola.warn("Recovered oversized native Messages payload after 413", {
      originalBytes: recovered.originalBytes,
      finalBytes: recovered.finalBytes,
      targetLimitBytes: nextLimit,
      downscaledImages: recovered.downscaledImages,
      removedHistoricalBinaries: recovered.removedHistoricalBinaries,
    })
    void attempt.response.body?.cancel().catch(() => undefined)
    activeBody = recovered.payload
    currentLimit = nextLimit
    attempt = {
      body: activeBody,
      ...(await dispatchAnthropicAttempt(options, activeBody, true)),
    }
  }

  return await retryAnthropicCompatibility(options, attempt)
}

async function prepareAnthropicDispatchBody(
  options: AnthropicDispatchOptions,
): Promise<Record<string, unknown>> {
  const { preparedBody } = options
  let baseBody: Record<string, unknown>

  if (options.options?.compaction) {
    const fitted = fitAnthropicCompactionPayload(preparedBody)
    if (fitted.reduced) {
      consola.warn("Reduced oversized native Messages compaction payload", {
        originalBytes: fitted.originalBytes,
        finalBytes: fitted.finalBytes,
        omittedBinaryBlocks: fitted.omittedBinaryBlocks,
        truncatedToolOutputBytes: fitted.truncatedToolOutputBytes,
      })
    }
    baseBody = fitted.payload
  } else {
    const recovered = await recoverAnthropicMessagesPayload(preparedBody, {
      signal: options.options?.signal,
    })
    if (recovered.reduced) {
      consola.warn("Recovered oversized ordinary native Messages payload", {
        originalBytes: recovered.originalBytes,
        finalBytes: recovered.finalBytes,
        downscaledImages: recovered.downscaledImages,
        removedHistoricalBinaries: recovered.removedHistoricalBinaries,
      })
    }
    baseBody = recovered.payload
  }

  const body = rewriteLearnedForeignThinking(
    omitRefusedExtendedCacheTtl(
      omitLearnedDisabledThinking(baseBody, options.modelId),
      copilotAccountScope(
        options.options?.routedAccountPin?.accountId
          ?? getSelectedRoutedAccountId(),
      ),
    ),
  )
  omitConfiguredReasoningEffort("messages", body, [options.modelId])
  return body
}

async function dispatchAnthropicMessages(
  options: AnthropicDispatchOptions,
  reportProcessedPayload: (payload: Record<string, unknown>) => void,
): Promise<CreateAnthropicMessagesReturn> {
  const { stream } = options
  const body = await prepareAnthropicDispatchBody(options)

  // A compatibility resend carries the same logical request: Intercept
  // replays the operator's approval and holds only the settled response.
  const attempt = await interceptLogicalSend(
    async () => await dispatchAnthropicWithSizeRecovery(options, body),
  )
  const { body: activeBody, response } = attempt
  const source: ThinkingSource = {
    model: options.modelId,
    account: attempt.accountId,
  }

  if (!response.ok) {
    consola.error(
      "Failed to create native Anthropic messages",
      `Status: ${response.status}`,
    )
    throw new HTTPError(
      "Failed to create native Anthropic messages",
      response,
      activeBody,
    )
  }

  // Serialization normalizes an owned clone. Keep the continuation aligned
  // with that accepted request, including compatibility removals.
  reportProcessedPayload(normalizeAnthropicMessagesRequest(activeBody))
  if (stream) {
    return recordStreamedThinking(
      events(response) as AsyncIterable<AnthropicStreamChunk>,
      source,
    )
  }

  const result = (await response.json()) as AnthropicResponse
  recordResponseThinking(result, source)
  return result
}

/** Relay upstream events while recording which model signed their thinking. */
async function* recordStreamedThinking(
  chunks: AsyncIterable<AnthropicStreamChunk>,
  source: ThinkingSource,
): AsyncIterable<AnthropicStreamChunk> {
  const record = createThinkingStreamRecorder(source)
  for await (const chunk of chunks) {
    record(chunk)
    yield chunk
  }
}
