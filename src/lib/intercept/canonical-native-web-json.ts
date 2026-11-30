import { isRecord } from "~/lib/native-passthrough"

import { CanonicalEditError } from "./canonical-shared"

const PROTECTED_PREFIX = "[protected native content: "
const PROTECTED_TYPES = new Set([
  "thinking",
  "redacted_thinking",
  "reasoning",
  "image",
  "image_url",
  "input_image",
  "audio",
  "input_audio",
  "file",
  "input_file",
  "base64",
])
const PLAINTEXT_TYPES = new Set([
  "search",
  "open_page",
  "find",
  "find_in_page",
  "web_search_result",
  "web_fetch_result",
  "web_search_tool_result_error",
  "web_fetch_tool_result_error",
  "url",
  "text",
  "tool_reference",
  "document",
  "content",
])

type JsonPath = ReadonlyArray<string | number>

export interface NativeJsonOptions {
  /** Additional wire types recognized only by the calling adapter's schema. */
  plaintextTypes?: ReadonlySet<string>
}

function normalizedKey(key: string): string {
  return key.replaceAll("_", "").toLowerCase()
}

function isSignatureKey(key: string): boolean {
  return normalizedKey(key).endsWith("signature")
}

export function nativeWebSigned(value: unknown): boolean {
  return (
    isRecord(value) && Object.keys(value).some((key) => isSignatureKey(key))
  )
}

export function nativePlainDocumentSource(value: unknown): boolean {
  if (!isRecord(value) || nativeWebSigned(value)) return false
  if (value.type === "text") return typeof value.data === "string"
  if (value.type !== "content") return false
  if (typeof value.content === "string") return true
  return (
    Array.isArray(value.content)
    && value.content.length > 0
    && value.content.every(
      (block: unknown) =>
        isRecord(block)
        && block.type === "text"
        && typeof block.text === "string"
        && !nativeWebSigned(block),
    )
  )
}

function protectedKey(key: string): boolean {
  return normalizedKey(key).startsWith("encrypted") || isSignatureKey(key)
}

/** A signature covers its containing record, not just the signature string. */
export function nativeWebOpaqueNode(
  value: unknown,
  options: NativeJsonOptions = {},
): boolean {
  return (
    isRecord(value)
    && ((Object.hasOwn(value, "type")
      && (typeof value.type !== "string"
        || PROTECTED_TYPES.has(value.type)
        || (!PLAINTEXT_TYPES.has(value.type)
          && !options.plaintextTypes?.has(value.type))))
      || nativeWebSigned(value)
      || (value.type === "document" && !nativePlainDocumentSource(value.source))
      || (isRecord(value.source) && value.source.type === "base64"))
  )
}

function placeholder(path: JsonPath): string {
  return `${PROTECTED_PREFIX}${JSON.stringify(path)}]`
}

/** Project only available plaintext; protected values never enter the editor. */
export function projectNativeWebJson(
  value: unknown,
  options: NativeJsonOptions = {},
): {
  text: string
  opaque: boolean
} {
  const state = { protectedContent: false, plaintext: false }
  const project = (node: unknown, path: JsonPath): unknown => {
    if (nativeWebOpaqueNode(node, options)) {
      state.protectedContent = true
      return placeholder(path)
    }
    if (Array.isArray(node)) {
      return node.map((child, index) => project(child, [...path, index]))
    }
    if (isRecord(node)) {
      return Object.fromEntries(
        Object.entries(node).map(([key, child]) => {
          const next = [...path, key]
          if (protectedKey(key)) {
            state.protectedContent = true
            return [key, placeholder(next)]
          }
          return [key, project(child, next)]
        }),
      )
    }
    if (path.at(-1) !== "type" && node !== null && node !== "") {
      state.plaintext = true
    }
    return node
  }
  const projected = project(value, [])
  return {
    text: JSON.stringify(projected, null, 2),
    opaque: state.protectedContent && !state.plaintext,
  }
}

function rejectStructure(): never {
  throw new CanonicalEditError(
    "Native web JSON structure and value types must be preserved; edit its existing plaintext fields.",
  )
}

type PrimitiveKind = "string" | "number" | "boolean"

function plainPrimitiveOf(item: unknown, kind: PrimitiveKind): boolean {
  return (
    typeof item === kind
    && (typeof item !== "string" || !item.startsWith(PROTECTED_PREFIX))
  )
}

/**
 * The primitive type shared by every element of a non-empty, placeholder-free
 * array. Such arrays (e.g. `queries: string[]` in a web_search action) carry no
 * protected structure, so entries of that same type may be added or removed.
 * Empty, mixed, and object arrays return undefined and keep their length.
 */
function uniformPrimitiveKind(
  items: ReadonlyArray<unknown>,
): PrimitiveKind | undefined {
  const kind = typeof items[0]
  if (kind !== "string" && kind !== "number" && kind !== "boolean")
    return undefined
  return items.every((item) => plainPrimitiveOf(item, kind)) ? kind : undefined
}

/** Restore protected values only at their original paths and with exact markers. */
export function restoreNativeWebJson(
  original: unknown,
  text: string,
  options: NativeJsonOptions = {},
): unknown {
  let edited: unknown
  try {
    edited = JSON.parse(text)
  } catch {
    throw new CanonicalEditError(
      "Native web result or input is not valid JSON.",
    )
  }
  const restoreArray = (
    before: ReadonlyArray<unknown>,
    after: unknown,
    path: JsonPath,
  ): unknown => {
    if (!Array.isArray(after)) rejectStructure()
    const kind = uniformPrimitiveKind(before)
    if (kind) {
      if (!after.every((item) => plainPrimitiveOf(item, kind)))
        rejectStructure()
      return after
    }
    if (after.length !== before.length) rejectStructure()
    return before.map((child, index) =>
      restore(child, after[index], [...path, index]),
    )
  }
  const restore = (
    before: unknown,
    after: unknown,
    path: JsonPath,
  ): unknown => {
    if (nativeWebOpaqueNode(before, options)) {
      if (after !== placeholder(path)) {
        throw new CanonicalEditError(
          "Protected native web content cannot be changed or moved.",
        )
      }
      return before
    }
    if (Array.isArray(before)) return restoreArray(before, after, path)
    if (isRecord(before)) {
      if (
        !isRecord(after)
        || Object.keys(before).length !== Object.keys(after).length
        || Object.keys(before).some((key) => !Object.hasOwn(after, key))
      )
        rejectStructure()
      return Object.fromEntries(
        Object.entries(before).map(([key, child]) => {
          const next = [...path, key]
          if (protectedKey(key)) {
            if (after[key] !== placeholder(next)) {
              throw new CanonicalEditError(
                "Protected native web content cannot be changed or moved.",
              )
            }
            return [key, child]
          }
          if (key === "type" && after[key] !== child) rejectStructure()
          return [key, restore(child, after[key], next)]
        }),
      )
    }
    if (
      typeof before !== typeof after
      || (before === null) !== (after === null)
      || (typeof after === "string"
        && after.startsWith(PROTECTED_PREFIX)
        && after !== before)
    )
      rejectStructure()
    return after
  }
  return restore(original, edited, [])
}
