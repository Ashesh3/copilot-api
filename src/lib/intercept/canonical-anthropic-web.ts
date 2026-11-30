import { isRecord } from "~/lib/native-passthrough"

import type { CanonicalItem, InterceptAssistantMessageType } from "./types"

import {
  nativeWebOpaqueNode,
  nativeWebSigned,
  projectNativeWebJson,
  restoreNativeWebJson,
} from "./canonical-native-web-json"
import {
  CanonicalEditError,
  type JsonRecord,
  type ParsedItem,
  placeholderFor,
} from "./canonical-shared"

export interface AnthropicParsedItem extends ParsedItem {
  fixedToolIdentity?: boolean
  nativeInvocation?: boolean
}

const NATIVE_MESSAGE_TYPES: ReadonlyMap<string, InterceptAssistantMessageType> =
  new Map([
    ["mcp_tool_use", "mcp_call"],
    ["mcp_tool_result", "mcp_result"],
    ["web_search_tool_result", "web_search_result"],
    ["web_fetch_tool_result", "web_fetch_result"],
  ])

/** Category follows the wire format even when its data must remain opaque. */
export function anthropicMessageType(
  block: unknown,
): InterceptAssistantMessageType | undefined {
  if (!isRecord(block)) return undefined
  const native =
    typeof block.type === "string" ?
      NATIVE_MESSAGE_TYPES.get(block.type)
    : undefined
  if (native) return native
  if (block.type === "server_tool_use") {
    if (block.name === "web_search") return "web_search_call"
    if (block.name === "web_fetch") return "web_fetch_call"
  }
  if (
    block.type === "document"
    && isRecord(block.source)
    && (block.source.type === "text" || block.source.type === "content")
  )
    return "plaintext_document"
  return structuredToolResult(block) ? "structured_tool_result" : undefined
}

export function validateNativeWebIdentity(
  parsed: ReadonlyArray<AnthropicParsedItem>,
  edited: ReadonlyArray<CanonicalItem>,
): void {
  const native = new Map(
    parsed
      .filter((entry) => entry.fixedToolIdentity)
      .map((entry) => [entry.item.id, entry.item]),
  )
  const invocations = new Map(
    [...native.values()]
      .filter((item) => item.toolCallId !== undefined)
      .map((item) => [JSON.stringify([item.kind, item.toolCallId]), item]),
  )
  const nativeInvocations = new Map(
    parsed
      .filter(
        (entry) =>
          entry.nativeInvocation && entry.item.toolCallId !== undefined,
      )
      .map((entry) => [entry.item.toolCallId, entry.item]),
  )
  const originalIds = new Set(parsed.map((entry) => entry.item.id))
  for (const item of edited) {
    if (!native.has(item.id) && originalIds.has(item.id)) continue
    const before =
      native.get(item.id)
      ?? nativeInvocations.get(item.toolCallId)
      ?? invocations.get(JSON.stringify([item.kind, item.toolCallId]))
    if (
      before
      && (item.id !== before.id
        || item.kind !== before.kind
        || item.role !== before.role
        || item.toolName !== before.toolName
        || item.toolCallId !== before.toolCallId)
    ) {
      throw new CanonicalEditError(
        `Structured tool item ${item.id} must retain its item ID, kind, role, tool name and invocation ID.`,
      )
    }
  }
}

/** Only known native server tools have a faithful editable representation. */
export function nativeWebKind(block: unknown): "call" | "result" | undefined {
  if (!isRecord(block)) return undefined
  if (
    (block.type === "server_tool_use"
      && (block.name === "web_search" || block.name === "web_fetch"))
    || block.type === "mcp_tool_use"
  ) {
    return "call"
  }
  if (
    block.type === "web_search_tool_result"
    || block.type === "web_fetch_tool_result"
    || block.type === "mcp_tool_result"
  ) {
    return "result"
  }
  return undefined
}

function plainResultBlock(
  content: unknown,
): Record<string, unknown> | undefined {
  if (!Array.isArray(content) || content.length !== 1) return undefined
  const [block] = content as Array<unknown>
  return (
      isRecord(block)
        && block.type === "text"
        && typeof block.text === "string"
        && !nativeWebSigned(block)
    ) ?
      block
    : undefined
}

/** Ordinary results retain the familiar string/single-text editing surface. */
export function toolResultProjection(content: unknown): {
  text: string
  editable: boolean
  json: boolean
} {
  if (content === undefined || typeof content === "string") {
    return { text: content ?? "", editable: true, json: false }
  }
  const single = plainResultBlock(content)
  if (single)
    return { text: single.text as string, editable: true, json: false }
  if (!Array.isArray(content)) {
    return { text: placeholderFor(content), editable: false, json: false }
  }
  const projected = projectNativeWebJson(content)
  return {
    text: projected.text,
    editable: content.length > 0 && !projected.opaque,
    json: true,
  }
}

export function nativeResultProjection(block: Record<string, unknown>): {
  text: string
  editable: boolean
} {
  if (block.type === "mcp_tool_result")
    return toolResultProjection(block.content)
  if (!isRecord(block.content) && !Array.isArray(block.content)) {
    return { text: placeholderFor(block.content), editable: false }
  }
  const projected = projectNativeWebJson(block.content)
  return { text: projected.text, editable: !projected.opaque }
}

export function structuredToolResult(block: unknown): boolean {
  if (!isRecord(block) || block.type !== "tool_result") return false
  let text: unknown = block.content
  if (Array.isArray(block.content)) {
    const single: unknown = block.content[0]
    if (
      block.content.length !== 1
      || !isRecord(single)
      || single.type !== "text"
    )
      return true
    text = single.text
  }
  if (typeof text !== "string") return false
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) || Array.isArray(parsed)
  } catch {
    return false
  }
}

export function toolResultContentFor(content: unknown, text: string): unknown {
  if (toolResultProjection(content).json)
    return restoreNativeWebJson(content, text)
  const single = plainResultBlock(content)
  return single ? [{ ...single, text }] : text
}

interface PlainDocumentProjection {
  text: string
  source: JsonRecord
  field: "data" | "content"
  blocks?: ReadonlyArray<JsonRecord>
}

export function plainDocumentProjection(
  block: unknown,
): PlainDocumentProjection | undefined {
  if (
    !isRecord(block)
    || block.type !== "document"
    || nativeWebOpaqueNode(block)
    || !isRecord(block.source)
  )
    return undefined
  const source = block.source
  if (source.type === "text") {
    return { text: source.data as string, source, field: "data" }
  }
  if (typeof source.content === "string") {
    return { text: source.content, source, field: "content" }
  }
  const blocks = source.content as Array<JsonRecord>
  const texts = blocks.map((part) => part.text as string)
  return {
    text: texts.length === 1 ? texts[0] : JSON.stringify(texts, null, 2),
    source,
    field: "content",
    blocks,
  }
}

export function plainDocumentFor(block: JsonRecord, text: string): JsonRecord {
  const projection = plainDocumentProjection(block)
  if (!projection)
    throw new CanonicalEditError(
      "This document has no editable plaintext source.",
    )
  const { source, field, blocks } = projection
  if (!blocks) return { ...block, source: { ...source, [field]: text } }
  const values: unknown =
    blocks.length === 1 ?
      [text]
    : restoreNativeWebJson(
        blocks.map((part) => part.text),
        text,
      )
  if (!Array.isArray(values))
    throw new CanonicalEditError(
      "Document text blocks must remain a JSON array.",
    )
  if (values.length !== blocks.length)
    throw new CanonicalEditError(
      "Document text blocks cannot be added or removed; edit the existing blocks.",
    )
  const content = blocks.map((part, index) => {
    const value: unknown = values[index]
    if (typeof value !== "string")
      throw new CanonicalEditError("Document text blocks must remain strings.")
    return { ...part, text: value }
  })
  return { ...block, source: { ...source, content } }
}
