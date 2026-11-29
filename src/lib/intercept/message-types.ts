import type {
  CanonicalItem,
  InterceptAssistantConfig,
  InterceptAssistantKind,
  InterceptAssistantMessageType,
} from "./types"

import { INTERCEPT_ASSISTANT_KINDS } from "./types"

interface MessageTypeOption {
  id: InterceptAssistantMessageType
  label: string
  group: "Messages" | "Tool calls" | "Tool results" | "Other content"
  legacyKinds: ReadonlyArray<InterceptAssistantKind>
}

export const ASSISTANT_MESSAGE_TYPE_OPTIONS: ReadonlyArray<MessageTypeOption> =
  [
    {
      id: "system",
      label: "System",
      group: "Messages",
      legacyKinds: ["system"],
    },
    {
      id: "developer",
      label: "Developer",
      group: "Messages",
      legacyKinds: ["developer"],
    },
    { id: "user", label: "User", group: "Messages", legacyKinds: ["user"] },
    {
      id: "assistant",
      label: "Assistant",
      group: "Messages",
      legacyKinds: ["assistant"],
    },
    {
      id: "thinking",
      label: "Thinking",
      group: "Other content",
      legacyKinds: ["thinking"],
    },
    {
      id: "tool_call",
      label: "Function / other tool calls",
      group: "Tool calls",
      legacyKinds: ["tool_call"],
    },
    {
      id: "tool_result",
      label: "Function / unmatched results",
      group: "Tool results",
      legacyKinds: ["tool_result"],
    },
    {
      id: "web_search_call",
      label: "Web search calls",
      group: "Tool calls",
      legacyKinds: ["tool_call"],
    },
    {
      id: "web_search_result",
      label: "Web search results",
      group: "Tool results",
      legacyKinds: ["tool_result"],
    },
    {
      id: "web_fetch_call",
      label: "Web fetch calls",
      group: "Tool calls",
      legacyKinds: ["tool_call"],
    },
    {
      id: "web_fetch_result",
      label: "Web fetch results",
      group: "Tool results",
      legacyKinds: ["tool_result"],
    },
    {
      id: "custom_tool_call",
      label: "Custom tool calls",
      group: "Tool calls",
      legacyKinds: ["tool_call"],
    },
    {
      id: "custom_tool_result",
      label: "Custom tool results",
      group: "Tool results",
      legacyKinds: ["tool_result"],
    },
    {
      id: "tool_search_call",
      label: "Tool discovery calls",
      group: "Tool calls",
      legacyKinds: ["tool_call"],
    },
    {
      id: "tool_search_result",
      label: "Tool discovery results",
      group: "Tool results",
      legacyKinds: ["tool_result"],
    },
    {
      id: "mcp_call",
      label: "MCP calls",
      group: "Tool calls",
      legacyKinds: ["tool_call"],
    },
    {
      id: "mcp_result",
      label: "MCP results",
      group: "Tool results",
      legacyKinds: ["tool_result"],
    },
    {
      id: "file_search_call",
      label: "File search calls",
      group: "Tool calls",
      legacyKinds: ["tool_call"],
    },
    {
      id: "file_search_result",
      label: "File search results",
      group: "Tool results",
      legacyKinds: ["tool_result"],
    },
    {
      id: "computer_call",
      label: "Computer actions",
      group: "Tool calls",
      legacyKinds: ["tool_call"],
    },
    {
      id: "local_shell_call",
      label: "Local shell calls",
      group: "Tool calls",
      legacyKinds: ["tool_call"],
    },
    {
      id: "apply_patch_call",
      label: "Patch calls",
      group: "Tool calls",
      legacyKinds: ["tool_call"],
    },
    {
      id: "structured_tool_result",
      label: "Structured tool results",
      group: "Tool results",
      legacyKinds: ["tool_result"],
    },
    {
      id: "plaintext_document",
      label: "Plaintext documents",
      group: "Other content",
      legacyKinds: ["system", "user", "assistant"],
    },
    {
      id: "refusal",
      label: "Refusal text",
      group: "Other content",
      legacyKinds: ["assistant"],
    },
  ]

export function assistantMessageType(
  item: CanonicalItem,
): InterceptAssistantMessageType | "other" {
  return item.messageType ?? item.kind
}

export function selectedAssistantMessageTypes(
  config: Pick<InterceptAssistantConfig, "messageKinds" | "messageTypes">,
): Array<InterceptAssistantMessageType> {
  if (config.messageTypes !== undefined) return [...config.messageTypes]
  const kinds = new Set(config.messageKinds)
  return ASSISTANT_MESSAGE_TYPE_OPTIONS.filter((option) =>
    option.legacyKinds.some((kind) => kinds.has(kind)),
  ).map((option) => option.id)
}

export function isAssistantMessageTypeSelected(
  item: CanonicalItem,
  config: Pick<InterceptAssistantConfig, "messageKinds" | "messageTypes">,
): boolean {
  // Old settings preserve their exact role/kind behavior until granular choices are saved.
  if (config.messageTypes === undefined) {
    return item.kind !== "other" && config.messageKinds.includes(item.kind)
  }
  const type = assistantMessageType(item)
  return type !== "other" && config.messageTypes.includes(type)
}

export function selectedAssistantInsertionKinds(
  config: Pick<InterceptAssistantConfig, "messageKinds" | "messageTypes">,
): Array<InterceptAssistantKind> {
  const selected = new Set<string>(selectedAssistantMessageTypes(config))
  return INTERCEPT_ASSISTANT_KINDS.filter((kind) => selected.has(kind))
}
