import { DEFAULT_ASSISTANT_SYSTEM_PROMPT } from "./assistant-prompt"

export type InterceptDirection = "both" | "request" | "response"

export type InterceptPhase = "request" | "response"

export type InterceptTimeoutAction = "forward" | "drop"

export type InterceptFilterField =
  | "sessionId"
  | "model"
  | "path"
  | "upstream"
  | "requestBody"
  | "responseBody"
  | "header"
  | "direction"

export type InterceptFilterOperator =
  | "equals"
  | "not_equals"
  | "contains"
  | "not_contains"
  | "regex"
  | "starts_with"

export interface InterceptFilterCondition {
  id: string
  enabled: boolean
  field: InterceptFilterField
  /** Used when field === "header" (case-insensitive header name). */
  headerName?: string
  operator: InterceptFilterOperator
  value: string
  caseSensitive?: boolean
}

export interface InterceptFilterConfig {
  enabled: boolean
  matchMode: "all" | "any"
  conditions: Array<InterceptFilterCondition>
}

export type InterceptInstructionMode = "shared" | "separate"

/** Directions in which Autopilot applies the assistant's changes and forwards. */
export type InterceptAutopilot = "off" | InterceptDirection

/** AI Assist reasoning effort; "default" sends none, so the model's default applies. */
export const INTERCEPT_ASSISTANT_EFFORTS = [
  "default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const

export type InterceptAssistantEffort =
  (typeof INTERCEPT_ASSISTANT_EFFORTS)[number]

/** Message types AI Assist can read and change, in prompt order. */
export const INTERCEPT_ASSISTANT_KINDS = [
  "system",
  "developer",
  "user",
  "assistant",
  "thinking",
  "tool_call",
  "tool_result",
] as const

export type InterceptAssistantKind = (typeof INTERCEPT_ASSISTANT_KINDS)[number]

/** Granular AI Assist targets; canonical operation kinds stay unchanged. */
export const INTERCEPT_ASSISTANT_MESSAGE_TYPES = [
  ...INTERCEPT_ASSISTANT_KINDS,
  "web_search_call",
  "web_search_result",
  "web_fetch_call",
  "web_fetch_result",
  "custom_tool_call",
  "custom_tool_result",
  "tool_search_call",
  "tool_search_result",
  "mcp_call",
  "mcp_result",
  "file_search_call",
  "file_search_result",
  "computer_call",
  "local_shell_call",
  "apply_patch_call",
  "structured_tool_result",
  "plaintext_document",
  "refusal",
] as const

export type InterceptAssistantMessageType =
  (typeof INTERCEPT_ASSISTANT_MESSAGE_TYPES)[number]

export interface InterceptAssistantConfig {
  enabled: boolean
  /** Auto-run assistant LLM as soon as an item is intercepted. */
  autoRun: boolean
  /**
   * Run the assistant on every held item in these directions, apply all of its
   * changes, and forward without operator review. Failed runs stay held.
   */
  autopilot: InterceptAutopilot
  model: string
  /** Clamped to the levels the model supports; ignored by models without any. */
  reasoningEffort: InterceptAssistantEffort
  /** Only items of these kinds are sent to the assistant and may be changed. */
  messageKinds: Array<InterceptAssistantKind>
  /** Takes precedence when present; omitted legacy settings keep kind-based behavior. */
  messageTypes?: Array<InterceptAssistantMessageType>
  /**
   * The assistant's system prompt: role and editing style. The reply format
   * contract is always appended to it.
   */
  systemPrompt: string
  instructionMode: InterceptInstructionMode
  sharedInstruction: string
  requestInstruction: string
  responseInstruction: string
}
/**
 * Saved AI Assist scenario preset. Stores only model, reasoning effort,
 * system prompt, and user prompt instructions — never autopilot, message
 * types, or enabled/autoRun toggles.
 */
export interface InterceptAssistantPreset {
  id: string
  name: string
  model: string
  reasoningEffort: InterceptAssistantEffort
  systemPrompt: string
  instructionMode: InterceptInstructionMode
  sharedInstruction: string
  requestInstruction: string
  responseInstruction: string
}

/**
 * Rule that automatically selects a saved AI Assist preset when a held item
 * matches its filter conditions. First enabled matching rule wins.
 */
export interface InterceptPresetRule {
  id: string
  name: string
  enabled: boolean
  matchMode: "all" | "any"
  conditions: Array<InterceptFilterCondition>
  presetId: string
}

export interface InterceptConfig {
  enabled: boolean
  direction: InterceptDirection
  /** Timeout in seconds before pending items auto-resolve (15–3600). */
  timeoutSeconds: number
  timeoutAction: InterceptTimeoutAction
  filters: InterceptFilterConfig
  assistant: InterceptAssistantConfig
  /** Saved AI Assist presets. */
  assistantPresets?: Array<InterceptAssistantPreset>
  /** Currently active preset ID (fallback when no preset rule matches). */
  activeAssistantPresetId?: string | null
  /** Ordered rules mapping filter conditions to an AI Assist preset. */
  presetRules?: Array<InterceptPresetRule>
}

export type CanonicalProtocol =
  | "chat_completions"
  | "responses"
  | "anthropic_messages"
  | "generic_json"
  | "raw_text"

export type CanonicalItemKind =
  | "system"
  | "developer"
  | "user"
  | "assistant"
  | "tool_call"
  | "tool_result"
  | "thinking"
  | "other"

export interface CanonicalItem {
  /** Stable addressable ID for diffs, e.g. "sys-0", "msg-3", "tc-1", "out-0". */
  id: string
  kind: CanonicalItemKind
  role?: string
  label: string
  content: string
  /** Tool name for tool_call / tool_result items. */
  toolName?: string
  /** Tool call ID for correlation. */
  toolCallId?: string
  /** JSON-formatted arguments for tool_call items. */
  toolArguments?: string
  /** Server-derived fine-grained type used by AI Assist's selection controls. */
  messageType?: InterceptAssistantMessageType
  /**
   * Read-only node (signed thinking, encrypted reasoning, images, documents,
   * unknown blocks). It is preserved verbatim and may be deleted, but its
   * content cannot be edited. `content` is a short placeholder, never the raw node.
   */
  opaque?: boolean
}

export interface CanonicalView {
  protocol: CanonicalProtocol
  phase: InterceptPhase
  model?: string
  stream?: boolean
  stopReason?: string
  items: Array<CanonicalItem>
  /** True if structured edits can be cleanly written back to the raw payload. */
  editable: boolean
  /** Why structured edits are unavailable when `editable` is false. */
  readOnlyReason?: string
  note?: string
}

export type AssistantDiffOp =
  | {
      /** Replace the single exact occurrence of `find` in the item's text. */
      op: "edit"
      id: string
      find: string
      replace: string
      reason?: string
    }
  | {
      op: "replace"
      id: string
      content?: string
      toolName?: string
      toolArguments?: string
      reason?: string
    }
  | {
      op: "delete"
      id: string
      reason?: string
    }
  | {
      op: "insert_after"
      afterId: string | null
      kind: Exclude<CanonicalItemKind, "other">
      content: string
      toolName?: string
      toolCallId?: string
      toolArguments?: string
      reason?: string
    }

export interface AssistantSuggestion {
  id: string
  createdAt: string
  model: string
  summary: string
  operations: Array<AssistantDiffOp>
  /** Raw preview of the resulting body if all operations are applied. */
  previewBody: string | null
  /** Resulting canonical items after applying operations. */
  previewCanonical: CanonicalView | null
  error?: string
  durationMs: number
  /** Item revision the assistant read; applying it to a newer revision is refused. */
  revision: number
  /**
   * Items whose earlier result in this Intercept session was reused instead of
   * sending them to the model again.
   */
  reusedItemCount: number
  /** The first this-many operations are those reused results. */
  reusedOperationCount: number
}

export type InterceptItemStatus =
  | "pending"
  | "forwarded"
  | "dropped"
  | "timed_out"
  | "aborted"

export interface InterceptPendingItem {
  id: string
  phase: InterceptPhase
  status: InterceptItemStatus
  createdAt: string
  createdAtMs: number
  expiresAtMs: number
  resolvedAt?: string
  modified: boolean
  /** Incremented on every server-side edit; suggestions are bound to it. */
  revision: number
  /** Upstream metadata */
  method: string
  path: string
  url: string
  upstream: "copilot" | "custom"
  providerId?: string
  model?: string
  sessionId?: string
  requestId?: string
  stream?: boolean
  /** Response metadata (only for phase === "response") */
  responseStatus?: number
  responseStatusText?: string
  responseContentType?: string
  /** Headers & bodies */
  headers: Record<string, string>
  originalBody: string
  currentBody: string
  /** For response phase: summary of the triggering request so assistant/user have full context */
  requestContext?: {
    method: string
    path: string
    model?: string
    body: string
    canonical: CanonicalView
  }
  /** Parsed structured view of currentBody */
  canonical: CanonicalView
  /** Assistant LLM suggestion state */
  assistantStatus: "idle" | "running" | "ready" | "error"
  assistantSuggestion?: AssistantSuggestion
  assistantError?: string
  /** New for every assistant run and reported problem, so each outcome is distinct. */
  assistantRunId?: string
  /** Preset selected for this item (by a matching preset rule or active preset). */
  assistantPresetName?: string
  /** Autopilot applied the assistant's changes and forwarded this item. */
  autopilot?: boolean
}

/**
 * An item as the dashboard loads it. Its original body and the payload of the
 * request that produced it can each be as large as the whole conversation, so
 * they stay on the server: the request loads when its tab opens, and Revert
 * runs on the server.
 */
export type InterceptItemDetail = Omit<
  InterceptPendingItem,
  "originalBody" | "requestContext"
> & {
  requestContext?: Omit<
    NonNullable<InterceptPendingItem["requestContext"]>,
    "body" | "canonical"
  >
}

export interface InterceptItemSummary {
  id: string
  phase: InterceptPhase
  status: InterceptItemStatus
  createdAt: string
  createdAtMs: number
  expiresAtMs: number
  modified: boolean
  method: string
  path: string
  upstream: "copilot" | "custom"
  providerId?: string
  model?: string
  sessionId?: string
  stream?: boolean
  responseStatus?: number
  bodyBytes: number
  itemCount: number
  preview: string
  assistantStatus: InterceptPendingItem["assistantStatus"]
  assistantOpCount: number
  assistantError?: string
  assistantRunId?: string
  assistantPresetName?: string
  autopilot: boolean
}

export interface InterceptSnapshot {
  config: InterceptConfig
  pending: Array<InterceptItemSummary>
  recent: Array<InterceptItemSummary>
  stats: {
    pendingCount: number
    forwardedCount: number
    droppedCount: number
    modifiedCount: number
  }
}

export const DEFAULT_INTERCEPT_CONFIG: InterceptConfig = {
  enabled: false,
  direction: "both",
  timeoutSeconds: 300,
  timeoutAction: "forward",
  filters: {
    enabled: false,
    matchMode: "all",
    conditions: [],
  },
  assistant: {
    enabled: false,
    autoRun: true,
    autopilot: "off",
    model: "",
    reasoningEffort: "low",
    messageKinds: [...INTERCEPT_ASSISTANT_KINDS],
    systemPrompt: DEFAULT_ASSISTANT_SYSTEM_PROMPT,
    instructionMode: "shared",
    sharedInstruction: "",
    requestInstruction: "",
    responseInstruction: "",
  },
  assistantPresets: [],
  activeAssistantPresetId: null,
  presetRules: [],
}
