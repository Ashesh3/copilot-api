import { isRecord } from "~/lib/native-passthrough"

import type { CanonicalItem } from "./types"

import {
  nativeWebSigned,
  projectNativeWebJson,
  restoreNativeWebJson,
} from "./canonical-native-web-json"
import {
  asString,
  CanonicalEditError,
  type Entry,
  type JsonRecord,
  stringifyLike,
  validatedToolArguments,
} from "./canonical-shared"

interface Payload {
  field: "queries" | "results" | "arguments" | "output"
  value: unknown
  format: "wrapper" | "json_string" | "text"
}
interface Builtin {
  name: string
  call?: Payload
  result?: Payload
}

function mcpArguments(value: unknown): JsonRecord | undefined {
  if (typeof value !== "string") return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function builtin(node: JsonRecord): Builtin | undefined {
  if (node.type === "file_search_call") {
    return {
      name: "file_search",
      ...(Array.isArray(node.queries) ?
        {
          call: {
            field: "queries" as const,
            value: { queries: node.queries },
            format: "wrapper" as const,
          },
        }
      : {}),
      ...(Array.isArray(node.results) ?
        {
          result: {
            field: "results" as const,
            value: { results: node.results },
            format: "wrapper" as const,
          },
        }
      : {}),
    }
  }
  if (node.type !== "mcp_call") return undefined
  const args = mcpArguments(node.arguments)
  return {
    name: asString(node.name) ?? "mcp",
    ...(args ?
      {
        call: {
          field: "arguments" as const,
          value: args,
          format: "json_string" as const,
        },
      }
    : {}),
    ...(typeof node.output === "string" ?
      {
        result: {
          field: "output" as const,
          value: node.output,
          format: "text" as const,
        },
      }
    : {}),
  }
}

function projection(
  payload: Payload | undefined,
  signed: boolean,
): { text: string; opaque: boolean } {
  if (signed || !payload)
    return { text: "[protected native tool payload]", opaque: true }
  if (payload.format === "text")
    return { text: String(payload.value), opaque: false }
  return projectNativeWebJson(payload.value)
}

export function parseResponsesBuiltinItems(
  node: JsonRecord,
  id: string,
): Array<CanonicalItem> | undefined {
  const data = builtin(node)
  if (!data) return undefined
  const signed = nativeWebSigned(node)
  const call = projection(data.call, signed)
  const identity = {
    toolName: data.name,
    toolCallId: asString(node.call_id) ?? asString(node.id),
  }
  const items: Array<CanonicalItem> = [
    {
      id,
      kind: "tool_call",
      messageType:
        node.type === "file_search_call" ? "file_search_call" : "mcp_call",
      role: "assistant",
      label: `Native Tool Call: ${data.name}`,
      content: call.text,
      ...identity,
      ...(call.opaque ? { opaque: true } : { toolArguments: call.text }),
    },
  ]
  if (data.result) {
    const result = projection(data.result, signed)
    items.push({
      id: `${id}-result`,
      kind: "tool_result",
      messageType:
        node.type === "file_search_call" ? "file_search_result" : "mcp_result",
      role: "tool",
      label: `Native Tool Result: ${data.name}`,
      content: result.text,
      ...identity,
      ...(result.opaque ? { opaque: true } : {}),
    })
  }
  return items
}

function validatePair(
  positions: ReadonlyArray<number>,
  node: JsonRecord,
): void {
  const [call] = positions
  const result = positions.length > 1 ? positions[1] : -1
  if (result >= 0 && (call < 0 || result !== call + 1)) {
    throw new CanonicalEditError(
      "Native tool call and result projections must remain together in their original order.",
    )
  }
  if (
    call >= 0
    && positions.length > 1
    && result < 0
    && nativeWebSigned(node)
  ) {
    throw new CanonicalEditError(
      "Signed native tool envelopes can only be deleted as a whole.",
    )
  }
}

export function validateResponsesBuiltinEntries(
  list: ReadonlyArray<unknown>,
  entries: ReadonlyArray<Entry>,
  options: { prefix: string; originalIds: ReadonlySet<string> },
): void {
  for (const [index, node] of list.entries()) {
    if (!isRecord(node)) continue
    const original = parseResponsesBuiltinItems(
      node,
      `${options.prefix}-${index}`,
    )
    if (!original) continue
    const invocation = original[0].toolCallId
    if (
      invocation
      && entries.some(
        (entry) =>
          !options.originalIds.has(entry.item.id)
          && entry.item.toolCallId === invocation,
      )
    ) {
      throw new CanonicalEditError(
        "Native tool projections cannot be renamed into another wire type.",
      )
    }
    const positions = original.map((item) =>
      entries.findIndex((entry) => entry.item.id === item.id),
    )
    validatePair(positions, node)
    for (const [i, position] of positions.entries()) {
      if (position < 0) continue
      const { item } = entries[position]
      const before = original[i]
      if (
        item.kind !== before.kind
        || item.toolName !== before.toolName
        || item.toolCallId !== before.toolCallId
      ) {
        throw new CanonicalEditError(
          "Native tool kind, name and invocation identity must be preserved.",
        )
      }
    }
  }
}

function writePayload(node: JsonRecord, payload: Payload, entry: Entry): void {
  if (!entry.changed) return
  const text =
    entry.item.kind === "tool_call" ?
      validatedToolArguments(entry, true).text
    : entry.item.content
  if (payload.format === "text") {
    node[payload.field] = text
    return
  }
  const value = restoreNativeWebJson(payload.value, text)
  node[payload.field] =
    payload.format === "wrapper" ?
      (value as JsonRecord)[payload.field]
    : stringifyLike(String(node[payload.field]), value)
}

export function patchResponsesBuiltinNode(
  node: JsonRecord,
  entries: ReadonlyArray<Entry>,
): JsonRecord | undefined {
  const data = builtin(node)
  if (!data) return undefined
  const next = { ...node }
  if (data.call) writePayload(next, data.call, entries[0])
  if (data.result) {
    if (entries[1]) writePayload(next, data.result, entries[1])
    else Reflect.deleteProperty(next, data.result.field)
  }
  return next
}
