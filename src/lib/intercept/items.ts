import { randomUUID } from "node:crypto"

import { LocalHTTPError } from "~/lib/error"
import { getRequestId } from "~/lib/request-session"

import type {
  CanonicalView,
  InterceptAssistantConfig,
  InterceptAssistantPreset,
  InterceptConfig,
  InterceptFilterCondition,
  InterceptFilterConfig,
  InterceptItemSummary,
  InterceptPendingItem,
  InterceptPhase,
  InterceptPresetRule,
} from "./types"

import { redactHeaders } from "./held-body"
import {
  INTERCEPT_ASSISTANT_KINDS,
  INTERCEPT_ASSISTANT_MESSAGE_TYPES,
} from "./types"

/** 403: dropped by the operator. 504: no decision in time. 499: client gone. */
export type DropStatus = 403 | 499 | 504

export function cloneConfig(config: InterceptConfig): InterceptConfig {
  return {
    ...config,
    filters: {
      ...config.filters,
      conditions: config.filters.conditions.map((c) => ({ ...c })),
    },
    assistant: {
      ...config.assistant,
      messageKinds: [...config.assistant.messageKinds],
      ...(config.assistant.messageTypes !== undefined ?
        { messageTypes: [...config.assistant.messageTypes] }
      : {}),
    },
    assistantPresets: (config.assistantPresets ?? []).map((preset) => ({
      ...preset,
    })),
    activeAssistantPresetId: config.activeAssistantPresetId ?? null,
    presetRules: (config.presetRules ?? []).map((rule) => ({
      ...rule,
      conditions: rule.conditions.map((c) => ({ ...c })),
    })),
  }
}

function normalizeCondition(
  c: InterceptFilterCondition,
): InterceptFilterCondition {
  return {
    id: c.id || randomUUID(),
    enabled: c.enabled,
    field: c.field,
    ...(c.headerName ? { headerName: c.headerName } : {}),
    operator: c.operator,
    value: c.value,
    caseSensitive: Boolean(c.caseSensitive),
  }
}

export function normalizeFilters(
  filters: InterceptFilterConfig,
): InterceptFilterConfig {
  return {
    enabled: filters.enabled,
    matchMode: filters.matchMode === "any" ? "any" : "all",
    conditions: filters.conditions.map((c) => normalizeCondition(c)),
  }
}

export function normalizeAssistantPresets(
  presets: ReadonlyArray<InterceptAssistantPreset>,
): Array<InterceptAssistantPreset> {
  return presets.map((preset) => ({
    id: preset.id.trim() || randomUUID(),
    name: preset.name.trim(),
    model: preset.model.trim(),
    reasoningEffort: preset.reasoningEffort,
    systemPrompt: preset.systemPrompt,
    instructionMode:
      preset.instructionMode === "separate" ? "separate" : "shared",
    sharedInstruction: preset.sharedInstruction,
    requestInstruction: preset.requestInstruction,
    responseInstruction: preset.responseInstruction,
  }))
}

export function normalizePresetRules(
  rules: ReadonlyArray<InterceptPresetRule>,
): Array<InterceptPresetRule> {
  return rules.map((rule) => ({
    id: rule.id.trim() || randomUUID(),
    name: rule.name.trim(),
    enabled: rule.enabled,
    matchMode: rule.matchMode === "any" ? "any" : "all",
    conditions: rule.conditions.map((c) => normalizeCondition(c)),
    presetId: rule.presetId.trim(),
  }))
}

export function normalizeAssistant(
  assistant: InterceptAssistantConfig,
): InterceptAssistantConfig {
  return {
    enabled: assistant.enabled,
    autoRun: assistant.autoRun,
    autopilot: assistant.autopilot,
    model: assistant.model.trim(),
    reasoningEffort: assistant.reasoningEffort,
    // Canonical order, without repeats, so equal choices compare equal.
    messageKinds: INTERCEPT_ASSISTANT_KINDS.filter((kind) =>
      assistant.messageKinds.includes(kind),
    ),
    ...(assistant.messageTypes !== undefined ?
      {
        messageTypes: INTERCEPT_ASSISTANT_MESSAGE_TYPES.filter((type) =>
          assistant.messageTypes?.includes(type),
        ),
      }
    : {}),
    systemPrompt: assistant.systemPrompt,
    instructionMode:
      assistant.instructionMode === "separate" ? "separate" : "shared",
    sharedInstruction: assistant.sharedInstruction,
    requestInstruction: assistant.requestInstruction,
    responseInstruction: assistant.responseInstruction,
  }
}

/** Overlay a preset's model/effort/prompts onto `assistant`, keeping toggles & message types. */
export function applyPresetToAssistant(
  assistant: InterceptAssistantConfig,
  preset: InterceptAssistantPreset,
): InterceptAssistantConfig {
  return {
    ...assistant,
    model: preset.model,
    reasoningEffort: preset.reasoningEffort,
    systemPrompt: preset.systemPrompt,
    instructionMode: preset.instructionMode,
    sharedInstruction: preset.sharedInstruction,
    requestInstruction: preset.requestInstruction,
    responseInstruction: preset.responseInstruction,
  }
}

/** `current` with the fields `patch` sets, normalized as the engine runs them. */
export function mergeInterceptConfig(
  current: InterceptConfig,
  patch: Partial<InterceptConfig>,
): InterceptConfig {
  const presets =
    patch.assistantPresets !== undefined ?
      normalizeAssistantPresets(patch.assistantPresets)
    : (current.assistantPresets ?? [])
  const presetIds = new Set(presets.map((preset) => preset.id))
  const rawActiveId =
    patch.activeAssistantPresetId !== undefined ?
      patch.activeAssistantPresetId
    : (current.activeAssistantPresetId ?? null)
  const activeAssistantPresetId =
    rawActiveId && presetIds.has(rawActiveId) ? rawActiveId : null
  const presetRules =
    patch.presetRules !== undefined ?
      normalizePresetRules(patch.presetRules)
    : (current.presetRules ?? [])
  return cloneConfig({
    ...current,
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(patch.direction !== undefined ? { direction: patch.direction } : {}),
    ...(patch.timeoutSeconds !== undefined ?
      {
        timeoutSeconds: Math.min(
          3600,
          Math.max(15, Math.round(patch.timeoutSeconds)),
        ),
      }
    : {}),
    ...(patch.timeoutAction !== undefined ?
      { timeoutAction: patch.timeoutAction }
    : {}),
    filters: patch.filters ? normalizeFilters(patch.filters) : current.filters,
    assistant:
      patch.assistant ? normalizeAssistant(patch.assistant) : current.assistant,
    assistantPresets: presets,
    activeAssistantPresetId,
    presetRules,
  })
}

export function summarizeItem(
  item: InterceptPendingItem,
): InterceptItemSummary {
  const firstMeaningful =
    item.canonical.items.find(
      (entry) => entry.kind !== "system" && !entry.opaque && entry.content,
    ) ?? item.canonical.items.at(0)
  const rawPreview =
    firstMeaningful ? firstMeaningful.content : item.currentBody
  const preview = rawPreview.replaceAll(/\s+/g, " ").trim().slice(0, 140)
  return {
    id: item.id,
    phase: item.phase,
    status: item.status,
    createdAt: item.createdAt,
    createdAtMs: item.createdAtMs,
    expiresAtMs: item.expiresAtMs,
    modified: item.modified,
    method: item.method,
    path: item.path,
    upstream: item.upstream,
    providerId: item.providerId,
    model: item.model,
    sessionId: item.sessionId,
    stream: item.stream,
    responseStatus: item.responseStatus,
    bodyBytes: Buffer.byteLength(item.currentBody, "utf8"),
    itemCount: item.canonical.items.length,
    preview,
    assistantStatus: item.assistantStatus,
    assistantOpCount: item.assistantSuggestion?.operations.length ?? 0,
    ...(item.assistantError ? { assistantError: item.assistantError } : {}),
    ...(item.assistantRunId ? { assistantRunId: item.assistantRunId } : {}),
    ...(item.assistantPresetName ?
      { assistantPresetName: item.assistantPresetName }
    : {}),
    autopilot: item.autopilot === true,
  }
}

/**
 * A dropped request or response is a local error, never a fake upstream
 * response, so transport status handling (account rejection, provider
 * failure, retries) never sees it.
 */
export function droppedError(
  reason: string,
  status: DropStatus,
): LocalHTTPError {
  const body = {
    error: {
      code: "intercept_dropped",
      type: status === 403 ? "permission_error" : "api_error",
      message: `Dropped by Intercept: ${reason}`,
    },
  }
  return new LocalHTTPError(
    body.error.message,
    Response.json(body, { status }),
    body,
  )
}

/**
 * A retry of an approved request differs where the operator edited it, and
 * Intercept is off, so it cannot be reviewed again. Sending it would discard
 * the approved edits, so it is not sent.
 */
export function replayConflictError(): LocalHTTPError {
  const body = {
    error: {
      code: "intercept_replay_conflict",
      type: "api_error",
      message:
        "A retry changed the request approved in Intercept, and Intercept is off, so the retry was not sent.",
    },
  }
  return new LocalHTTPError(
    body.error.message,
    Response.json(body, { status: 409 }),
    body,
  )
}

/**
 * An approved edit sends a gateway web search's result as structured
 * content. The client replays that result as text in later turns, so the
 * request is not sent rather than diverge from what the model read.
 */
export function unreplayableEditError(): LocalHTTPError {
  const body = {
    error: {
      code: "intercept_unreplayable_edit",
      type: "api_error",
      message:
        "An edit approved in Intercept sends a web search result as structured content, which the client's history cannot replay, so the request was not sent. Edit the result as text.",
    },
  }
  return new LocalHTTPError(
    body.error.message,
    Response.json(body, { status: 409 }),
    body,
  )
}

const INTERCEPT_CONTROL_CODES = new Set([
  "intercept_dropped",
  "intercept_replay_conflict",
  "intercept_unreplayable_edit",
])

/**
 * An operator's drop or a refused replay: the client receives it as is, so
 * work that catches transport failures must let it through.
 */
export function isInterceptControlError(error: unknown): boolean {
  if (!(error instanceof LocalHTTPError)) return false
  const detail = error.clientBody.error
  return (
    detail !== null
    && typeof detail === "object"
    && "code" in detail
    && INTERCEPT_CONTROL_CODES.has(String(detail.code))
  )
}

/** The `stream` flag of a JSON request body, or undefined when it is not JSON. */
export function requestStreamFlag(body: string): boolean | undefined {
  try {
    const parsed: unknown = JSON.parse(body)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ?
        "stream" in parsed && parsed.stream === true
      : undefined
  } catch {
    return undefined
  }
}

export function buildItem(options: {
  phase: InterceptPhase
  method: string
  path: string
  url: string
  upstream: "copilot" | "custom"
  providerId?: string
  headers: Record<string, string>
  body: string
  model?: string
  sessionId?: string
  canonical: CanonicalView
  /** Absolute hold deadline; a response's began when its capture started. */
  expiresAtMs: number
}): InterceptPendingItem {
  const now = Date.now()
  return {
    id: randomUUID(),
    phase: options.phase,
    status: "pending",
    createdAt: new Date(now).toISOString(),
    createdAtMs: now,
    expiresAtMs: options.expiresAtMs,
    modified: false,
    revision: 0,
    method: options.method,
    path: options.path,
    url: options.url,
    upstream: options.upstream,
    providerId: options.providerId,
    model: options.model,
    sessionId: options.sessionId,
    requestId: getRequestId(),
    stream: options.canonical.stream,
    headers: redactHeaders(options.headers),
    originalBody: options.body,
    currentBody: options.body,
    canonical: options.canonical,
    assistantStatus: "idle",
  }
}
