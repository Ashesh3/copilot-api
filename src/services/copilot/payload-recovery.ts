import {
  isDataUri,
  isLikelyBase64,
  parseDataUri,
  toDataUri,
} from "~/lib/attachments"
import { LocalHTTPError } from "~/lib/error"

import {
  resizeResponsesImage,
  type ResponsesImageResizer,
} from "./responses-payload-recovery"

export const CAPI_CHAT_COMPLETIONS_MAX_REQUEST_BYTES = 5 * 1024 * 1024
export const CAPI_MESSAGES_MAX_REQUEST_BYTES = 32 * 1024 * 1024
export const CAPI_MESSAGES_PARTNER_LIMITS: ReadonlyArray<number> = [
  30_000_000,
  20_000_000,
  12 * 1024 * 1024,
]
export const PAYLOAD_RECOVERY_MARGIN_BYTES = 64 * 1024

export interface PayloadRecoveryResult<T> {
  payload: T
  originalBytes: number
  finalBytes: number
  downscaledImages: number
  removedHistoricalBinaries: number
  reduced: boolean
}

export interface PayloadRecoveryOptions {
  maxBytes?: number
  recoveryMarginBytes?: number
  resizeImage?: ResponsesImageResizer
  signal?: AbortSignal
}

interface ImageSlot {
  current: boolean
  dataUri: string
  mediaType: string
  replace: () => void
  setDataUri: (dataUri: string, mediaType: string) => void
}

interface BinarySlot {
  current: boolean
  replace: () => void
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export const serializedJsonBytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), "utf8")

const findCurrentUserTurnIndex = (messages: ReadonlyArray<unknown>): number => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (isRecord(message) && message.role === "user") return index
  }
  return messages.length
}

const chatOmissionNote = (kind: "file" | "image") => ({
  type: "text",
  text: `[inline ${kind} omitted to fit the CAPI Chat Completions request-size limit]`,
})

const messagesOmissionNote = (kind: "document" | "image") => ({
  type: "text",
  text: `[inline ${kind} omitted to fit the CAPI Messages request-size limit]`,
})

const createPayloadTooLargeError = (options: {
  code: "chat_payload_too_large" | "messages_payload_too_large"
  label: "Chat Completions" | "Messages"
  maxBytes: number
  payloadBytes: number
  recoveryMarginBytes: number
}): LocalHTTPError => {
  const clientBody = {
    error: {
      code: options.code,
      message: `Preserved ordinary ${options.label} content exceeds the safe CAPI request-size budget`,
      type: "request_too_large",
      max_bytes: options.maxBytes,
      recovery_margin_bytes: options.recoveryMarginBytes,
      payload_bytes: options.payloadBytes,
    },
  }
  return new LocalHTTPError(
    `${options.label} payload exceeds the CAPI request-size budget after binary recovery`,
    Response.json(clientBody, { status: 413 }),
    clientBody,
  )
}

const collectChatPartSlot = (options: {
  binarySlots: Array<BinarySlot>
  current: boolean
  imageSlots: Array<ImageSlot>
  partIndex: number
  parts: Array<unknown>
}): void => {
  const { binarySlots, current, imageSlots, partIndex, parts } = options
  const part: unknown = parts[partIndex]
  if (!isRecord(part)) return

  if (
    part.type === "image_url"
    && isRecord(part.image_url)
    && typeof part.image_url.url === "string"
    && isDataUri(part.image_url.url)
  ) {
    const imageUrl = part.image_url
    const originalUrl = part.image_url.url
    const parsed = parseDataUri(originalUrl)
    const replace = () => {
      parts[partIndex] = chatOmissionNote("image")
    }
    imageSlots.push({
      current,
      dataUri: originalUrl,
      mediaType: parsed?.mediaType ?? "",
      replace,
      setDataUri(dataUri) {
        imageUrl.url = dataUri
      },
    })
    binarySlots.push({ current, replace })
    return
  }

  if (
    part.type === "file"
    && isRecord(part.file)
    && typeof part.file.file_data === "string"
    && (isDataUri(part.file.file_data) || isLikelyBase64(part.file.file_data))
  ) {
    binarySlots.push({
      current,
      replace: () => {
        parts[partIndex] = chatOmissionNote("file")
      },
    })
  }
}

const collectChatSlots = (
  messages: Array<unknown>,
): { imageSlots: Array<ImageSlot>; binarySlots: Array<BinarySlot> } => {
  const currentStart = findCurrentUserTurnIndex(messages)
  const imageSlots: Array<ImageSlot> = []
  const binarySlots: Array<BinarySlot> = []

  for (const [messageIndex, message] of messages.entries()) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue
    const current = messageIndex >= currentStart
    const parts = message.content
    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      collectChatPartSlot({
        binarySlots,
        current,
        imageSlots,
        partIndex,
        parts,
      })
    }
  }

  return { imageSlots, binarySlots }
}

const collectAnthropicBlockSlots = (options: {
  binarySlots: Array<BinarySlot>
  blocks: Array<unknown>
  current: boolean
  imageSlots: Array<ImageSlot>
}): void => {
  const { binarySlots, blocks, current, imageSlots } = options
  for (let index = 0; index < blocks.length; index += 1) {
    const block: unknown = blocks[index]
    if (!isRecord(block)) continue

    if (
      block.type === "image"
      && isRecord(block.source)
      && block.source.type === "base64"
      && typeof block.source.media_type === "string"
      && typeof block.source.data === "string"
    ) {
      const source = block.source
      const mediaType = block.source.media_type
      const base64Data = block.source.data
      const dataUri = toDataUri(mediaType, base64Data)
      const replace = () => {
        blocks[index] = messagesOmissionNote("image")
      }
      imageSlots.push({
        current,
        dataUri,
        mediaType,
        replace,
        setDataUri(nextDataUri, nextMediaType) {
          const parsed = parseDataUri(nextDataUri)
          if (!parsed) return
          source.media_type = nextMediaType
          source.data = parsed.data
        },
      })
      binarySlots.push({ current, replace })
      continue
    }

    if (
      block.type === "document"
      && isRecord(block.source)
      && block.source.type === "base64"
      && typeof block.source.data === "string"
    ) {
      binarySlots.push({
        current,
        replace: () => {
          blocks[index] = messagesOmissionNote("document")
        },
      })
      continue
    }

    if (block.type === "tool_result" && Array.isArray(block.content)) {
      collectAnthropicBlockSlots({
        binarySlots,
        blocks: block.content,
        current,
        imageSlots,
      })
    }
  }
}

const collectAnthropicSlots = (
  messages: Array<unknown>,
): { imageSlots: Array<ImageSlot>; binarySlots: Array<BinarySlot> } => {
  const currentStart = findCurrentUserTurnIndex(messages)
  const imageSlots: Array<ImageSlot> = []
  const binarySlots: Array<BinarySlot> = []

  for (const [messageIndex, message] of messages.entries()) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue
    collectAnthropicBlockSlots({
      binarySlots,
      blocks: message.content,
      current: messageIndex >= currentStart,
      imageSlots,
    })
  }

  return { imageSlots, binarySlots }
}

const omitHistoricalBinariesToFit = (options: {
  binarySlots: Array<BinarySlot>
  invalidHistoricalSlots: Array<ImageSlot>
  recoveredPayload: unknown
  targetBytes: number
}): number => {
  let removedHistoricalBinaries = 0
  const replacedHistorical = new Set<() => void>()
  for (const slot of options.invalidHistoricalSlots) {
    slot.replace()
    replacedHistorical.add(slot.replace)
    removedHistoricalBinaries += 1
  }

  let currentBytes = serializedJsonBytes(options.recoveredPayload)
  if (currentBytes <= options.targetBytes) return removedHistoricalBinaries

  // Drop historical binaries oldest-first; never silently strip current-turn attachments.
  for (const slot of options.binarySlots) {
    if (currentBytes <= options.targetBytes) break
    if (slot.current || replacedHistorical.has(slot.replace)) continue
    slot.replace()
    replacedHistorical.add(slot.replace)
    removedHistoricalBinaries += 1
    currentBytes = serializedJsonBytes(options.recoveredPayload)
  }
  return removedHistoricalBinaries
}

const downscaleImageSlots = async (options: {
  imageSlots: Array<ImageSlot>
  originalBytes: number
  payloadTargetBytes: number
  resizeImage: ResponsesImageResizer
  signal?: AbortSignal
}): Promise<{
  downscaledImages: number
  invalidHistoricalSlots: Array<ImageSlot>
}> => {
  const totalImageBytes = options.imageSlots.reduce(
    (total, slot) => total + Buffer.byteLength(slot.dataUri, "utf8"),
    0,
  )
  const nonImageBytes = Math.max(0, options.originalBytes - totalImageBytes)
  const imageBudget = Math.max(0, options.payloadTargetBytes - nonImageBytes)
  const targetDataUriBytes =
    options.imageSlots.length > 0 ?
      Math.floor(imageBudget / options.imageSlots.length)
    : 0
  const invalidHistoricalSlots: Array<ImageSlot> = []
  let downscaledImages = 0

  for (const slot of options.imageSlots) {
    options.signal?.throwIfAborted()
    if (targetDataUriBytes <= 0) break
    const resized = await options.resizeImage({
      allowJpegFallbackForPng: true,
      dataUri: slot.dataUri,
      mediaType: slot.mediaType,
      signal: options.signal,
      targetDataUriBytes,
    })
    options.signal?.throwIfAborted()
    if (resized.outcome === "invalid") {
      if (!slot.current) invalidHistoricalSlots.push(slot)
      continue
    }
    if (
      resized.outcome === "resized"
      && Buffer.byteLength(resized.dataUri, "utf8")
        < Buffer.byteLength(slot.dataUri, "utf8")
    ) {
      const parsed = parseDataUri(resized.dataUri)
      slot.setDataUri(resized.dataUri, parsed?.mediaType ?? slot.mediaType)
      downscaledImages += 1
    }
  }

  return { downscaledImages, invalidHistoricalSlots }
}

async function recoverMessagesListPayload<T extends object>(options: {
  code: "chat_payload_too_large" | "messages_payload_too_large"
  collectSlots: (messages: Array<unknown>) => {
    imageSlots: Array<ImageSlot>
    binarySlots: Array<BinarySlot>
  }
  defaultMaxBytes: number
  label: "Chat Completions" | "Messages"
  payload: T
  recovery?: PayloadRecoveryOptions
}): Promise<PayloadRecoveryResult<T>> {
  const maxBytes = options.recovery?.maxBytes ?? options.defaultMaxBytes
  const recoveryMarginBytes =
    options.recovery?.recoveryMarginBytes ?? PAYLOAD_RECOVERY_MARGIN_BYTES
  const originalBytes = serializedJsonBytes(options.payload)
  if (originalBytes < maxBytes) {
    return {
      payload: options.payload,
      originalBytes,
      finalBytes: originalBytes,
      downscaledImages: 0,
      removedHistoricalBinaries: 0,
      reduced: false,
    }
  }

  const recoveredPayload = structuredClone(options.payload)
  const record = recoveredPayload as Record<string, unknown>
  const messages = Array.isArray(record.messages) ? record.messages : []
  const targetBytes = Math.max(0, maxBytes - recoveryMarginBytes)
  const { imageSlots, binarySlots } = options.collectSlots(messages)

  const { downscaledImages, invalidHistoricalSlots } =
    await downscaleImageSlots({
      imageSlots,
      originalBytes,
      payloadTargetBytes: targetBytes,
      resizeImage: options.recovery?.resizeImage ?? resizeResponsesImage,
      signal: options.recovery?.signal,
    })

  const removedHistoricalBinaries = omitHistoricalBinariesToFit({
    binarySlots,
    invalidHistoricalSlots,
    recoveredPayload,
    targetBytes,
  })

  const finalBytes = serializedJsonBytes(recoveredPayload)
  if (finalBytes > targetBytes) {
    throw createPayloadTooLargeError({
      code: options.code,
      label: options.label,
      maxBytes,
      payloadBytes: finalBytes,
      recoveryMarginBytes,
    })
  }

  return {
    payload: recoveredPayload,
    originalBytes,
    finalBytes,
    downscaledImages,
    removedHistoricalBinaries,
    reduced: true,
  }
}

export async function recoverChatCompletionsPayload<T extends object>(
  payload: T,
  options?: PayloadRecoveryOptions,
): Promise<PayloadRecoveryResult<T>> {
  return await recoverMessagesListPayload({
    code: "chat_payload_too_large",
    collectSlots: collectChatSlots,
    defaultMaxBytes: CAPI_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
    label: "Chat Completions",
    payload,
    recovery: options,
  })
}

export async function recoverAnthropicMessagesPayload<T extends object>(
  payload: T,
  options?: PayloadRecoveryOptions,
): Promise<PayloadRecoveryResult<T>> {
  return await recoverMessagesListPayload({
    code: "messages_payload_too_large",
    collectSlots: collectAnthropicSlots,
    defaultMaxBytes: CAPI_MESSAGES_MAX_REQUEST_BYTES,
    label: "Messages",
    payload,
    recovery: options,
  })
}

export function hasAnthropicInlineBinary(
  payload: Record<string, unknown>,
): boolean {
  const messages = Array.isArray(payload.messages) ? payload.messages : []
  const { binarySlots } = collectAnthropicSlots(messages)
  return binarySlots.length > 0
}

export function nextAnthropicPartnerLimit(
  requestBytes: number,
  currentLimitBytes: number,
): number | undefined {
  return CAPI_MESSAGES_PARTNER_LIMITS.find(
    (limit) => requestBytes > limit && currentLimitBytes > limit,
  )
}
