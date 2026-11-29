import { isDeepStrictEqual } from "node:util"

import { isRecord } from "~/lib/native-passthrough"

import type { NativeJsonOptions } from "./canonical-native-web-json"
import type { CanonicalItem, InterceptAssistantMessageType } from "./types"

import {
  nativeWebSigned,
  projectNativeWebJson,
  restoreNativeWebJson,
} from "./canonical-native-web-json"
import {
  asArray,
  asString,
  CanonicalEditError,
  type Entry,
  type JsonRecord,
  placeholderFor,
  validatedToolArguments,
} from "./canonical-shared"

const CONTENT_OPTIONS: NativeJsonOptions = {
  plaintextTypes: new Set(["input_text", "output_text"]),
}
const TEXT_PART_TYPES = new Set(["input_text", "output_text", "text"])
const STREAM_ADDRESS_FIELDS = new Set([
  "type",
  "sequence_number",
  "item_id",
  "output_index",
])
const SEARCHING_STATUSES = new Set(["searching", "completed"])

function unsupportedEventFields(
  event: JsonRecord,
  field: string | undefined,
  allowPadding = false,
): boolean {
  return Object.keys(event).some(
    (key) =>
      !STREAM_ADDRESS_FIELDS.has(key)
      && key !== field
      && (!allowPadding
        || key !== "obfuscation"
        || typeof event[key] !== "string"),
  )
}

export function responsesPartTextField(
  part: unknown,
): "text" | "refusal" | undefined {
  if (!isRecord(part)) return undefined
  if (TEXT_PART_TYPES.has(String(part.type)) && typeof part.text === "string")
    return "text"
  if (part.type === "refusal" && typeof part.refusal === "string")
    return "refusal"
  return undefined
}

export function responsesMessagePart(
  part: unknown,
  id: string,
  context: { kind: CanonicalItem["kind"]; role: string; label: string },
): CanonicalItem {
  const field = responsesPartTextField(part)
  const classification =
    isRecord(part) && part.type === "refusal" ?
      { messageType: "refusal" as const }
    : {}
  return field ?
      {
        id,
        ...context,
        ...classification,
        label:
          field === "refusal" ? `${context.label} (refusal)` : context.label,
        content: String((part as JsonRecord)[field]),
      }
    : {
        id,
        ...context,
        ...classification,
        content: placeholderFor(part),
        opaque: true,
      }
}
const DEFINITION_OPTIONS: NativeJsonOptions = {
  plaintextTypes: new Set(["function", "custom", "namespace"]),
}
const NATIVE_TYPES = new Set([
  "custom_tool_call",
  "custom_tool_call_output",
  "tool_search_call",
  "tool_search_output",
  "function_call_output",
  "local_shell_call",
  "apply_patch_call",
  "computer_call",
])
const MESSAGE_TYPES: Readonly<
  Partial<Record<string, InterceptAssistantMessageType>>
> = {
  custom_tool_call: "custom_tool_call",
  custom_tool_call_output: "custom_tool_result",
  tool_search_call: "tool_search_call",
  tool_search_output: "tool_search_result",
  computer_call: "computer_call",
  local_shell_call: "local_shell_call",
  apply_patch_call: "apply_patch_call",
}

/** Known opaque variants keep their selection type without becoming editable. */
export function responsesNativeMessageType(
  node: JsonRecord,
): InterceptAssistantMessageType | undefined {
  if (node.type === "function_call_output" && Array.isArray(node.output)) {
    return "structured_tool_result"
  }
  const type = String(node.type)
  return Object.hasOwn(MESSAGE_TYPES, type) ? MESSAGE_TYPES[type] : undefined
}

interface ToolBody {
  kind: "tool_call" | "tool_result"
  label: string
  toolName?: string
  field: "input" | "arguments" | "output" | "tools" | "action" | "operation"
  value: unknown
  encoding: "field_wrapper" | "json" | "text"
  options?: NativeJsonOptions
}

function outputBody(node: JsonRecord): ToolBody | undefined {
  const custom = node.type === "custom_tool_call_output"
  if (typeof node.output === "string") {
    return custom ?
        {
          kind: "tool_result",
          label: "Custom Tool Result",
          field: "output",
          value: node.output,
          encoding: "text",
        }
      : undefined
  }
  if (!custom && !Array.isArray(node.output)) return undefined
  if (!Array.isArray(node.output) && !isRecord(node.output)) return undefined
  return {
    kind: "tool_result",
    label: custom ? "Custom Tool Result" : "Tool Result",
    field: "output",
    value: node.output,
    encoding: "json",
    options: CONTENT_OPTIONS,
  }
}

function toolBody(node: JsonRecord): ToolBody | undefined {
  const action = clientActionBody(node)
  if (action) return action
  switch (node.type) {
    case "custom_tool_call": {
      if (typeof node.input !== "string" || typeof node.name !== "string")
        return undefined
      return {
        kind: "tool_call",
        label: `Custom Tool Call: ${node.name}`,
        toolName: node.name,
        field: "input",
        value: { input: node.input },
        encoding: "field_wrapper",
      }
    }
    case "custom_tool_call_output":
    case "function_call_output": {
      return outputBody(node)
    }
    case "tool_search_call": {
      if (node.execution !== "client" || !isRecord(node.arguments))
        return undefined
      return {
        kind: "tool_call",
        label: "Tool Search Call",
        toolName: "tool_search",
        field: "arguments",
        value: node.arguments,
        encoding: "json",
      }
    }
    case "tool_search_output": {
      if (node.execution !== "client" || !Array.isArray(node.tools))
        return undefined
      return {
        kind: "tool_result",
        label: "Tool Search Result",
        toolName: "tool_search",
        field: "tools",
        value: { tools: node.tools },
        encoding: "field_wrapper",
        options: DEFINITION_OPTIONS,
      }
    }
    default: {
      return undefined
    }
  }
}

/** Only source-backed native action variants are admitted. */
function clientActionBody(node: JsonRecord): ToolBody | undefined {
  const action = node.action
  if (
    node.type === "local_shell_call"
    && isRecord(action)
    && action.type === "exec"
    && Array.isArray(action.command)
    && action.command.every((part: unknown) => typeof part === "string")
  ) {
    return {
      kind: "tool_call",
      label: "Local Shell Call",
      toolName: "local_shell",
      field: "action",
      value: { action },
      encoding: "field_wrapper",
      options: { plaintextTypes: new Set(["exec"]) },
    }
  }
  const operation = node.operation
  if (
    node.type === "apply_patch_call"
    && isRecord(operation)
    && operation.type === "create_file"
    && typeof operation.path === "string"
    && typeof operation.diff === "string"
  ) {
    return {
      kind: "tool_call",
      label: "Apply Patch Call",
      toolName: "apply_patch",
      field: "operation",
      value: { operation },
      encoding: "field_wrapper",
      options: { plaintextTypes: new Set(["create_file"]) },
    }
  }
  if (
    node.type === "computer_call"
    && isRecord(action)
    && action.type === "click"
    && typeof action.x === "number"
    && typeof action.y === "number"
  ) {
    return {
      kind: "tool_call",
      label: "Computer Call",
      toolName: "computer",
      field: "action",
      value: { action },
      encoding: "field_wrapper",
      options: { plaintextTypes: new Set(["click"]) },
    }
  }
  return undefined
}

export function parseResponsesNativeTool(
  node: JsonRecord,
  id: string,
): CanonicalItem | undefined {
  const body = toolBody(node)
  if (!body) return undefined
  const projected =
    body.encoding === "text" ?
      { text: String(body.value), opaque: false }
    : projectNativeWebJson(body.value, body.options)
  const signed = nativeWebSigned(node)
  const encrypted =
    Array.isArray(node.encrypted_function_args)
    && node.encrypted_function_args.length > 0
  const opaque = signed || encrypted || projected.opaque
  const text =
    signed || encrypted ? "[protected native tool payload]" : projected.text
  return {
    id,
    kind: body.kind,
    messageType: responsesNativeMessageType(node),
    role: body.kind === "tool_call" ? "assistant" : "tool",
    label: body.label,
    content: text,
    toolName: body.toolName,
    toolCallId: asString(node.call_id) ?? asString(node.id),
    ...(body.kind === "tool_call" && !opaque ? { toolArguments: text } : {}),
    ...(opaque ? { opaque: true } : {}),
  }
}

/** Explicit native types cannot be retyped or recreated under a new ID. */
export function validateResponsesNativeTools(
  list: ReadonlyArray<unknown>,
  edited: ReadonlyArray<CanonicalItem>,
  options: { prefix: string; originalIds: ReadonlySet<string> },
): void {
  for (const [index, node] of list.entries()) {
    if (!isRecord(node) || !NATIVE_TYPES.has(String(node.type))) continue
    const id = `${options.prefix}-${index}`
    const before = parseResponsesNativeTool(node, id)
    const native = node.type !== "function_call_output"
    if (!native && !before) continue
    const invocation = asString(node.call_id) ?? asString(node.id)
    if (
      invocation
      && edited.some(
        (item) =>
          !options.originalIds.has(item.id)
          && item.toolCallId === invocation
          && (native || item.kind === before?.kind),
      )
    ) {
      throw new CanonicalEditError(
        "A native Responses tool item cannot be renamed into another wire type.",
      )
    }
    if (!before) continue
    const after = edited.find((item) => item.id === id)
    if (
      after
      && (after.kind !== before.kind
        || after.toolName !== before.toolName
        || after.toolCallId !== before.toolCallId)
    ) {
      throw new CanonicalEditError(
        "Native Responses tool kind, name, and invocation identity must be preserved.",
      )
    }
  }
}

export function patchResponsesNativeTool(
  node: JsonRecord,
  entry: Entry,
): JsonRecord | undefined {
  const body = toolBody(node)
  if (!body) return undefined
  const before = parseResponsesNativeTool(node, entry.item.id)
  if (before?.opaque)
    throw new CanonicalEditError(
      "Protected native tool payloads cannot be edited.",
    )
  const text =
    body.kind === "tool_call" ?
      validatedToolArguments(entry, true).text
    : entry.item.content
  if (body.encoding === "text") return { ...node, [body.field]: text }
  const value = restoreNativeWebJson(body.value, text, body.options)
  if (body.encoding === "field_wrapper") {
    return { ...node, [body.field]: (value as JsonRecord)[body.field] }
  }
  return { ...node, [body.field]: value }
}

export function emitResponsesCustomToolCall(
  emit: (type: string, data: JsonRecord) => void,
  item: JsonRecord,
  options: {
    at: JsonRecord
    added: (snapshot: unknown) => void
    inProgress: JsonRecord
  },
): void {
  const { at, added, inProgress } = options
  const native = parseResponsesNativeTool(item, "stream")
  if (!native || native.opaque) {
    added(item)
    return
  }
  added({ ...item, ...inProgress, input: "" })
  const input = asString(item.input) ?? ""
  if (input)
    emit("response.custom_tool_call_input.delta", { ...at, delta: input })
  emit("response.custom_tool_call_input.done", { ...at, input })
}

function correlatedStreamItem(
  items: ReadonlyMap<number, JsonRecord>,
  event: JsonRecord,
): JsonRecord | undefined {
  if (event.item_id !== undefined && typeof event.item_id !== "string")
    return undefined
  if (event.output_index !== undefined) {
    if (
      typeof event.output_index !== "number"
      || !Number.isSafeInteger(event.output_index)
      || event.output_index < 0
    )
      return undefined
    const item = items.get(event.output_index)
    return item && (event.item_id === undefined || item.id === event.item_id) ?
        item
      : undefined
  }
  if (typeof event.item_id !== "string") return undefined
  const found = [...items.values()].filter((item) => item.id === event.item_id)
  return found.length === 1 ? found[0] : undefined
}

interface CustomInputEvidence {
  alias?: string
  text: string
  hasDelta: boolean
  done: boolean
}

export type ResponsesCustomInputs = Map<number, CustomInputEvidence>

export function addResponsesCustomStreamItem(
  calls: Map<number, JsonRecord>,
  index: number,
  item: JsonRecord,
): string | undefined {
  if (!Number.isSafeInteger(index) || index < 0)
    return "The custom tool item has an invalid stream index; structured edits are disabled."
  if (calls.has(index))
    return "The stream repeats a custom tool item at an occupied index; structured edits are disabled."
  calls.set(index, { ...item })
  return undefined
}

export function recordResponsesDoneItem(
  items: Map<number, unknown>,
  event: JsonRecord,
): string | undefined {
  const index = event.output_index
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0)
    return "The completed item has an invalid stream index; structured edits are disabled."
  if (items.has(index) && !isDeepStrictEqual(items.get(index), event.item))
    return "The stream contains conflicting completed items; structured edits are disabled."
  items.set(index, event.item)
  return undefined
}

export function responsesTerminalOutputsDisagree(
  before: JsonRecord | undefined,
  after: JsonRecord,
): boolean {
  return Boolean(
    before
      && isRecord(before.response)
      && isRecord(after.response)
      && !isDeepStrictEqual(before.response.output, after.response.output),
  )
}

function customStreamEntry(
  calls: ReadonlyMap<number, JsonRecord>,
  event: JsonRecord,
): [number, JsonRecord] | undefined {
  const exact = correlatedStreamItem(calls, event)
  if (exact) return [...calls].find(([, item]) => item === exact)
  // Copilot may use a native ctc_ ID here and an opaque ID on the item.
  // This index-based association remains provisional until raw snapshots agree.
  if (
    typeof event.item_id !== "string"
    || !event.item_id
    || typeof event.output_index !== "number"
    || !Number.isSafeInteger(event.output_index)
    || event.output_index < 0
  )
    return undefined
  const call = calls.get(event.output_index)
  return call && asString(call.id) ? [event.output_index, call] : undefined
}

function appendCustomInput(
  evidence: CustomInputEvidence,
  value: string,
  done: boolean,
): string | undefined {
  if (done) {
    if ((evidence.hasDelta || evidence.done) && evidence.text !== value)
      return "Custom tool input snapshots disagree; structured edits are disabled."
    evidence.text = value
    evidence.done = true
  } else {
    if (evidence.done)
      return "Custom tool input continues after its done event; structured edits are disabled."
    evidence.text += value
    evidence.hasDelta = true
  }
  return undefined
}

/** Reconstruction consumes received raw strings even when their editor is opaque. */
export function accumulateResponsesCustomInput(
  calls: ReadonlyMap<number, JsonRecord>,
  event: JsonRecord,
  inputs: ResponsesCustomInputs,
): string | undefined {
  const entry = customStreamEntry(calls, event)
  if (!entry)
    return "The custom tool input event cannot be correlated to its native call; structured edits are disabled."
  const [index, call] = entry
  const done = event.type === "response.custom_tool_call_input.done"
  if (unsupportedEventFields(event, done ? "input" : "delta", true))
    return "The custom tool input event contains unsupported metadata; structured edits are disabled."
  const value = done ? event.input : event.delta
  if (typeof value !== "string")
    return "A custom tool input event contains a non-string payload; structured edits are disabled."
  if (call.input !== undefined && typeof call.input !== "string")
    return "Custom tool input events conflict with an unsupported payload type; structured edits are disabled."
  const evidence = inputs.get(index) ?? {
    text: asString(call.input) ?? "",
    hasDelta: false,
    done: false,
  }
  if (typeof event.item_id === "string" && event.item_id !== call.id) {
    if (evidence.alias && evidence.alias !== event.item_id)
      return "The custom tool input event changes its native alias; structured edits are disabled."
    evidence.alias = event.item_id
  }
  inputs.set(index, evidence)
  const error = appendCustomInput(evidence, value, done)
  if (error) return error
  call.input = evidence.text
  return undefined
}

function customSnapshotMatches(
  call: JsonRecord,
  evidence: CustomInputEvidence,
  snapshot: unknown,
): boolean {
  return (
    isRecord(snapshot)
    && snapshot.type === "custom_tool_call"
    && (call.id === undefined || snapshot.id === call.id)
    && typeof snapshot.input === "string"
    && snapshot.input === evidence.text
    && isDeepStrictEqual(
      customProtectedMetadata(call),
      customProtectedMetadata(snapshot),
    )
    && ["call_id", "name", "namespace"].every(
      (field) =>
        call[field] === snapshot[field]
        || (!evidence.alias && call[field] === undefined),
    )
  )
}

function customProtectedMetadata(item: JsonRecord): JsonRecord {
  return Object.fromEntries(
    Object.entries(item).filter(([key]) => {
      const normalized = key.replaceAll("_", "").toLowerCase()
      return (
        normalized.startsWith("encrypted") || normalized.endsWith("signature")
      )
    }),
  )
}

function customAliasCollides(
  alias: string,
  index: number,
  scope: {
    items: ReadonlyArray<[number, unknown]>
    inputs: ResponsesCustomInputs
  },
): boolean {
  const { items, inputs } = scope
  return (
    items.some(
      ([otherIndex, item]) =>
        otherIndex !== index
        && isRecord(item)
        && (item.id === alias || item.call_id === alias),
    )
    || [...inputs].some(
      ([otherIndex, input]) => otherIndex !== index && input.alias === alias,
    )
  )
}

/** An alternate ID needs independent complete payloads, never our fallback copy. */
export function validateResponsesCustomInputs(
  calls: ReadonlyMap<number, JsonRecord>,
  inputs: ResponsesCustomInputs,
  completed: {
    doneItems: ReadonlyMap<number, unknown>
    terminal: JsonRecord | undefined
  },
): string | undefined {
  const { doneItems, terminal } = completed
  const output = asArray(terminal?.output)
  const items: Array<[number, unknown]> = [
    ...calls,
    ...doneItems,
    ...output.entries(),
  ]
  for (const [index, evidence] of inputs) {
    const call = calls.get(index)
    const snapshots: Array<unknown> = []
    if (doneItems.has(index)) snapshots.push(doneItems.get(index))
    if (index < output.length) snapshots.push(output[index])
    if (
      !call
      || (output.length > 0 && index >= output.length)
      || snapshots.some(
        (snapshot) => !customSnapshotMatches(call, evidence, snapshot),
      )
    )
      return "Custom tool input and completed native snapshots disagree; structured edits are disabled."
    if (
      evidence.alias
      && (snapshots.length === 0
        || !asString(call.call_id)
        || !asString(call.name)
        || customAliasCollides(evidence.alias, index, { items, inputs }))
    )
      return "The custom tool input alias cannot be verified against its native call; structured edits are disabled."
  }
  return undefined
}

const NATIVE_STREAM_FIELDS = new Map<string, string | undefined>([
  ["response.mcp_call.in_progress", undefined],
  ["response.mcp_call.completed", undefined],
  ["response.mcp_call.failed", undefined],
  ["response.mcp_call_arguments.delta", "delta"],
  ["response.mcp_call_arguments.done", "arguments"],
  ["response.file_search_call.in_progress", undefined],
  ["response.file_search_call.searching", undefined],
  ["response.file_search_call.completed", undefined],
])
export function isResponsesBuiltinStreamEvent(type: string): boolean {
  return (
    type.startsWith("response.mcp_call")
    || type.startsWith("response.file_search_call")
  )
}

function nativeStreamPayloadError(
  event: JsonRecord,
  item: JsonRecord,
  field: string | undefined,
): string | undefined {
  const type = String(event.type)
  if (field && typeof event[field] !== "string")
    return "The native tool stream event has an unsupported payload type; structured edits are disabled."
  if (item.type === "mcp_call" && typeof item.arguments !== "string")
    return "The MCP stream has no reconstructable argument string; structured edits are disabled."
  if (field === "arguments" && event.arguments !== item.arguments)
    return "The MCP argument snapshots disagree; structured edits are disabled."
  if (type.endsWith(".completed") && item.status !== "completed")
    return "The native tool completion snapshots disagree; structured edits are disabled."
  if (type.endsWith(".failed") && item.status !== "failed")
    return "The native tool failure snapshots disagree; structured edits are disabled."
  if (
    type === "response.file_search_call.searching"
    && !SEARCHING_STATUSES.has(String(item.status))
  )
    return "The file-search stage cannot be faithfully reconstructed for this terminal status; structured edits are disabled."
  return undefined
}

/** Unknown native frames stay raw rather than disappearing during reconstruction. */
export function validateResponsesBuiltinStreamEvents(
  events: ReadonlyArray<JsonRecord>,
  final: JsonRecord,
): string | undefined {
  const items = new Map(
    asArray(final.output).flatMap((item, index) =>
      isRecord(item) ? [[index, item] as const] : [],
    ),
  )
  for (const event of events) {
    const type = String(event.type)
    const field = NATIVE_STREAM_FIELDS.get(type)
    if (!NATIVE_STREAM_FIELDS.has(type) || unsupportedEventFields(event, field))
      return "The stream contains an unsupported native tool event or metadata; structured edits are disabled."
    const item = correlatedStreamItem(items, event)
    const expected =
      type.startsWith("response.file_search_call") ? "file_search_call" : (
        "mcp_call"
      )
    if (!item || item.type !== expected || nativeWebSigned(item))
      return "The native tool stream event cannot be faithfully correlated or reconstructed; structured edits are disabled."
    const error = nativeStreamPayloadError(event, item, field)
    if (error) return error
  }
  return undefined
}

export function emitResponsesBuiltinStreamItem(
  emit: (type: string, data: JsonRecord) => void,
  item: JsonRecord,
  options: {
    at: JsonRecord
    added: (snapshot: unknown) => void
    inProgress: JsonRecord
  },
): void {
  const { at, added, inProgress } = options
  if (nativeWebSigned(item)) {
    added(item)
    return
  }
  if (item.type === "mcp_call") {
    if (typeof item.arguments !== "string") {
      added(item)
      return
    }
    added({ ...item, ...inProgress, arguments: "" })
    emit("response.mcp_call.in_progress", at)
    if (item.arguments)
      emit("response.mcp_call_arguments.delta", {
        ...at,
        delta: item.arguments,
      })
    emit("response.mcp_call_arguments.done", {
      ...at,
      arguments: item.arguments,
    })
    if (item.status === "completed") emit("response.mcp_call.completed", at)
    else if (item.status === "failed") emit("response.mcp_call.failed", at)
    return
  }
  added({ ...item, ...inProgress })
  emit("response.file_search_call.in_progress", at)
  if (item.status === "searching" || item.status === "completed")
    emit("response.file_search_call.searching", at)
  if (item.status === "completed")
    emit("response.file_search_call.completed", at)
}

/** The SDK's output_text omits refusals and concatenates assistant text parts. */
export function responsesOutputText(output: ReadonlyArray<unknown>): string {
  return output
    .filter((node) => isRecord(node) && node.type === "message")
    .flatMap((node) => asArray((node as JsonRecord).content))
    .map((part) =>
      isRecord(part) && part.type === "output_text" ?
        (asString(part.text) ?? "")
      : "",
    )
    .join("")
}
