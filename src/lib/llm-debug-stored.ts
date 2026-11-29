import type { LlmDebugLogEntry, LlmDebugLogSummary } from "~/lib/llm-debug-log"

import { unpackJson } from "~/lib/cache-database"

/**
 * Decoding of stored LLM Debug captures. A blob that does not decode into
 * the fields readers rely on throws, and the caller treats it as damaged.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

export function decodeStoredEntry(data: Uint8Array): LlmDebugLogEntry {
  const value = unpackJson(data)
  if (
    !isRecord(value)
    || typeof value.id !== "string"
    || typeof value.status !== "string"
    || typeof value.startedAtMs !== "number"
    || !isRecord(value.request)
    || (value.response !== undefined && !isRecord(value.response))
  )
    throw new Error("not an LLM debug capture entry")
  return value as unknown as LlmDebugLogEntry
}

export function decodeStoredSummary(data: Uint8Array): LlmDebugLogSummary {
  const value = unpackJson(data)
  if (
    !isRecord(value)
    || typeof value.id !== "string"
    || typeof value.status !== "string"
  )
    throw new Error("not an LLM debug capture summary")
  return value as unknown as LlmDebugLogSummary
}
