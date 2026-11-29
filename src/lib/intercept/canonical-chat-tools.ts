import { isRecord } from "~/lib/native-passthrough"

import type { CanonicalItem } from "./types"

import { nativeWebSigned } from "./canonical-native-web-json"
import {
  asString,
  CanonicalEditError,
  type Entry,
  type JsonRecord,
  type ParsedItem,
  requireToolName,
  validatedToolArguments,
} from "./canonical-shared"

/** Chat may omit the discriminator when only the custom payload is present. */
export function isChatCustomCall(value: unknown): boolean {
  return (
    isRecord(value)
    && (value.type === "custom"
      || (value.type === undefined
        && isRecord(value.custom)
        && (value.function === undefined || value.function === null)))
  )
}

export function parseChatCustomCall(
  call: JsonRecord,
  id: string,
): CanonicalItem {
  const custom = isRecord(call.custom) ? call.custom : undefined
  const name = asString(custom?.name)
  const input = asString(custom?.input)
  const opaque =
    input === undefined
    || !name
    || !asString(call.id)
    || (call.function !== undefined && call.function !== null)
    || nativeWebSigned(call)
    || nativeWebSigned(custom)
  const text =
    opaque ? "[custom tool input unavailable]" : JSON.stringify({ input })
  return {
    id,
    kind: "tool_call",
    messageType: "custom_tool_call",
    role: "assistant",
    label: `Custom Tool Call: ${name ?? "custom"}`,
    content: text,
    toolName: name,
    toolCallId: asString(call.id),
    ...(opaque ? { opaque: true } : { toolArguments: text }),
  }
}

export function patchChatCustomCall(
  call: JsonRecord,
  entry: Entry,
): JsonRecord {
  const value = validatedToolArguments(entry, true).value
  if (
    !isRecord(value)
    || Object.keys(value).length !== 1
    || typeof value.input !== "string"
  ) {
    throw new CanonicalEditError(
      'Custom tool arguments must be exactly {"input":"..."}.',
    )
  }
  if (entry.item.toolCallId !== entry.orig?.item.toolCallId) {
    throw new CanonicalEditError(
      "A custom tool call's existing invocation ID cannot change.",
    )
  }
  return {
    ...call,
    custom: {
      ...(isRecord(call.custom) ? call.custom : {}),
      name: requireToolName(entry),
      input: value.input,
    },
  }
}

/** An edited canonical ID must not retype a native custom call as a function. */
export function validateChatCustomEntries(
  parsed: ReadonlyArray<ParsedItem>,
  edited: ReadonlyArray<CanonicalItem>,
): void {
  const native = parsed.filter(
    (entry) => entry.ref.t === "tc" && entry.ref.custom,
  )
  const byId = new Map(native.map((entry) => [entry.item.id, entry.item]))
  const originalIds = new Set(parsed.map((entry) => entry.item.id))
  const invocationIds = new Set(
    native.map((entry) => entry.item.toolCallId).filter(Boolean),
  )
  for (const item of edited) {
    const original = byId.get(item.id)
    if (original && item.kind !== original.kind) {
      throw new CanonicalEditError(
        "A native custom tool call's kind cannot change.",
      )
    }
    if (
      !originalIds.has(item.id)
      && item.toolCallId
      && invocationIds.has(item.toolCallId)
    ) {
      throw new CanonicalEditError(
        "A native custom tool call's canonical ID cannot change.",
      )
    }
  }
}

export interface ChatToolCallAcc {
  id?: string
  type?: string
  name: string
  arguments: string
  metadata: JsonRecord
  nestedMetadata: JsonRecord
}

const TOOL_METADATA_FIELDS = new Set([
  "index",
  "id",
  "type",
  "function",
  "custom",
])
const FUNCTION_FIELDS = new Set(["name", "arguments"])
const CUSTOM_FIELDS = new Set(["name", "input"])

function toolMetadata(
  target: JsonRecord,
  source: JsonRecord,
  exclude: ReadonlySet<string>,
): string | undefined {
  let reason: string | undefined
  for (const [key, value] of Object.entries(source)) {
    if (exclude.has(key)) continue
    if (
      Object.hasOwn(target, key)
      && JSON.stringify(target[key]) !== JSON.stringify(value)
    ) {
      reason ??=
        "The stream contains changing tool metadata that cannot be rebuilt faithfully."
    }
    target[key] = value
  }
  return reason
}

function toolIdentity(
  call: ChatToolCallAcc,
  delta: JsonRecord,
): string | undefined {
  if (
    [delta.id, delta.type].some(
      (value) => value !== undefined && typeof value !== "string",
    )
  ) {
    return "The stream contains a non-text tool-call identity."
  }
  let reason: string | undefined
  if (typeof delta.id === "string") {
    if (call.id && call.id !== delta.id)
      reason ??= "The stream changes a tool call's invocation ID."
    call.id = delta.id
  }
  if (typeof delta.type === "string") {
    if (call.type && call.type !== delta.type)
      reason ??= "The stream changes a tool call's native type."
    call.type = delta.type
  }
  return reason
}

function toolPayload(
  call: ChatToolCallAcc,
  delta: JsonRecord,
): {
  custom: boolean
  payload: JsonRecord
  reason?: string
} {
  if (
    [delta.custom, delta.function].some(
      (value) => value !== undefined && value !== null && !isRecord(value),
    )
  ) {
    return {
      custom: false,
      payload: {},
      reason: "The stream contains a non-object native tool-call payload.",
    }
  }
  const hasCustom = isRecord(delta.custom)
  const hasFunction = isRecord(delta.function)
  if (!call.type && hasCustom && !hasFunction) call.type = "custom"
  if (call.type && call.type !== "custom" && call.type !== "function") {
    return {
      custom: false,
      payload: {},
      reason: "The stream contains an unsupported native tool-call variant.",
    }
  }
  const custom = call.type === "custom"
  const nested = custom ? delta.custom : delta.function
  return {
    custom,
    payload: isRecord(nested) ? nested : {},
    reason:
      (
        custom ? hasFunction : hasCustom
      ) ?
        "The stream contains conflicting native tool-call payloads."
      : undefined,
  }
}

function appendToolText(
  call: ChatToolCallAcc,
  payload: JsonRecord,
  custom: boolean,
): string | undefined {
  let reason: string | undefined
  if (payload.name !== undefined && typeof payload.name !== "string") {
    reason = "The stream contains a non-text tool name."
  }
  const name = asString(payload.name)
  if (name && name !== call.name) call.name += name
  const input = custom ? payload.input : payload.arguments
  if (input !== undefined && typeof input !== "string") {
    reason ??=
      "The stream contains non-text tool input that cannot be rebuilt faithfully."
  }
  if (typeof input === "string") call.arguments += input
  return reason
}

export function accumulateChatToolCall(
  calls: Map<number, ChatToolCallAcc>,
  delta: unknown,
): string | undefined {
  if (!isRecord(delta))
    return "The stream contains a non-object tool-call delta."
  const index = typeof delta.index === "number" ? delta.index : 0
  const call = calls.get(index) ?? {
    name: "",
    arguments: "",
    metadata: {},
    nestedMetadata: {},
  }
  const identityReason = toolIdentity(call, delta)
  const { custom, payload, reason: payloadReason } = toolPayload(call, delta)
  const metadataReason = toolMetadata(
    call.metadata,
    delta,
    TOOL_METADATA_FIELDS,
  )
  const nestedReason = toolMetadata(
    call.nestedMetadata,
    payload,
    custom ? CUSTOM_FIELDS : FUNCTION_FIELDS,
  )
  const textReason = appendToolText(call, payload, custom)
  calls.set(index, call)
  return (
    identityReason
    ?? payloadReason
    ?? metadataReason
    ?? nestedReason
    ?? textReason
  )
}

export function finalChatToolCalls(
  calls: ReadonlyMap<number, ChatToolCallAcc>,
): Array<JsonRecord> {
  return [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, call]) => ({
      ...call.metadata,
      ...(call.id ? { id: call.id } : {}),
      type: call.type ?? "function",
      ...(call.type === "custom" ?
        {
          custom: {
            ...call.nestedMetadata,
            name: call.name,
            input: call.arguments,
          },
        }
      : {
          function: {
            ...call.nestedMetadata,
            name: call.name,
            arguments: call.arguments,
          },
        }),
    }))
}
