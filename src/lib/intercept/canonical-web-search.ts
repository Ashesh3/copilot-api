import type { ManagedWebSearchReplay } from "~/services/web/web-search-replay"

import { isRecord } from "~/lib/native-passthrough"
import {
  managedWebSearchAction,
  readManagedWebSearchReplay,
  writeManagedWebSearchReplay,
} from "~/services/web/web-search-replay"

import type { CanonicalItem } from "./types"

import {
  nativeWebOpaqueNode,
  nativeWebSigned,
  projectNativeWebJson,
  restoreNativeWebJson,
} from "./canonical-native-web-json"
import {
  asString,
  CanonicalEditError,
  type Entry,
  type JsonRecord,
  validatedToolArguments,
} from "./canonical-shared"

/** Result fields retain their native paths instead of becoming function output. */
function nativeResults(node: JsonRecord): JsonRecord | undefined {
  const result: JsonRecord = {}
  for (const key of ["results", "sources"]) {
    if (Object.hasOwn(node, key)) result[key] = node[key]
  }
  if (
    isRecord(node.action)
    && !nativeWebOpaqueNode(node.action)
    && Object.hasOwn(node.action, "sources")
  ) {
    result.action = { sources: node.action.sources }
  }
  return Object.keys(result).length > 0 ? result : undefined
}

function nativeAction(node: JsonRecord): JsonRecord | undefined {
  if (!isRecord(node.action)) return undefined
  const action = { ...node.action }
  if (!nativeWebOpaqueNode(action)) Reflect.deleteProperty(action, "sources")
  return action
}

function callProjection(
  node: JsonRecord,
  replay: ManagedWebSearchReplay | undefined,
): { text: string; opaque: boolean } {
  const action = replay?.toolUse.input ?? nativeAction(node)
  if (
    !action
    || nativeWebSigned(node)
    || replay?.signed
    || nativeWebOpaqueNode(node.action)
    || nativeWebSigned(replay?.toolUse)
  ) {
    return { text: "[protected web search action]", opaque: true }
  }
  const projection = projectNativeWebJson(action)
  return projection.opaque ?
      { text: "[protected web search action]", opaque: true }
    : projection
}

function resultProjection(
  node: JsonRecord,
  replay: ManagedWebSearchReplay | undefined,
  results: JsonRecord | undefined,
): { text: string; opaque: boolean } {
  if (
    nativeWebSigned(node)
    || replay?.signed
    || nativeWebSigned(replay?.toolResult)
  ) {
    return { text: "[protected web search result]", opaque: true }
  }
  if (replay) {
    return { text: asString(replay.toolResult.content) ?? "", opaque: false }
  }
  return projectNativeWebJson(results)
}

export function parseWebSearchItems(
  node: JsonRecord,
  id: string,
): Array<CanonicalItem> {
  const replay = readManagedWebSearchReplay(node.encrypted_content)
  const results = nativeResults(node)
  const toolName = replay?.toolUse.name ?? "web_search"
  const toolCallId =
    replay?.toolUse.id ?? asString(node.call_id) ?? asString(node.id)
  const projectedAction = callProjection(node, replay)
  const text = projectedAction.text
  const call: CanonicalItem = {
    id,
    kind: "tool_call",
    messageType: "web_search_call",
    role: "assistant",
    label: "Web Search Call",
    content: text,
    toolName,
    toolCallId,
    ...(projectedAction.opaque ? { opaque: true } : { toolArguments: text }),
  }
  if (!replay && !results) return [call]
  const projectedResult = resultProjection(node, replay, results)
  return [
    call,
    {
      id: `${id}-result`,
      kind: "tool_result",
      messageType: "web_search_result",
      role: "tool",
      label: "Web Search Result",
      content: projectedResult.text,
      toolName,
      toolCallId,
      ...(projectedResult.opaque ? { opaque: true } : {}),
    },
  ]
}

/** A native node's projections must remain a single ordered wire container. */
function rejectRenamedProjections(
  original: ReadonlyArray<CanonicalItem>,
  entries: ReadonlyArray<Entry>,
  originalIds: ReadonlySet<string>,
): void {
  const invocation = original[0].toolCallId
  if (
    invocation
    && entries.some(
      (entry) =>
        !originalIds.has(entry.item.id) && entry.item.toolCallId === invocation,
    )
  ) {
    throw new CanonicalEditError(
      "A native web search projection cannot be renamed into a different item.",
    )
  }
}

interface ManagedRound {
  count: number
  lastIndex: number
  members: Array<{ id: string; sourceIndex: number }>
}

function managedRounds(
  list: ReadonlyArray<unknown>,
  prefix: string,
): Array<ManagedRound> {
  const rounds: Array<ManagedRound> = []
  let current: ManagedRound | undefined
  for (const [sourceIndex, node] of list.entries()) {
    if (!isRecord(node) || node.type !== "web_search_call") continue
    const replay = readManagedWebSearchReplay(node.encrypted_content)
    if (!replay) continue
    if (
      !current
      || replay.index === 0
      || current.count !== replay.count
      || replay.index !== current.lastIndex + 1
    ) {
      current = { count: replay.count, lastIndex: -1, members: [] }
      rounds.push(current)
    }
    current.members.push({ id: `${prefix}-${sourceIndex}`, sourceIndex })
    current.lastIndex = replay.index
    if (replay.index === replay.count - 1) current = undefined
  }
  return rounds
}

/** Index/count replay metadata is valid only for the original complete round. */
function validateManagedRounds(
  list: ReadonlyArray<unknown>,
  entries: ReadonlyArray<Entry>,
  prefix: string,
): void {
  for (const round of managedRounds(list, prefix)) {
    const positions = round.members.map((member) =>
      entries.findIndex((entry) => entry.item.id === member.id),
    )
    if (positions.every((position) => position < 0)) continue
    if (
      positions.some((position) => position < 0)
      || positions.some(
        (position, index) => index > 0 && position <= positions[index - 1],
      )
    ) {
      throw new CanonicalEditError(
        "Managed web search rounds must retain all their pairs in original order, or be removed entirely.",
      )
    }
    const first = round.members[0].sourceIndex
    const lastMember = round.members.at(-1)
    const lastPosition = positions.at(-1)
    if (!lastMember || lastPosition === undefined) {
      throw new CanonicalEditError(
        "A managed web search round has no final member.",
      )
    }
    const last = lastMember.sourceIndex
    const containers = new Set(
      Array.from(
        { length: last - first + 1 },
        (_, index) => `i${first + index}`,
      ),
    )
    const span = entries.slice(positions[0], lastPosition + 2)
    if (
      span.some((entry) => !entry.orig || !containers.has(entry.orig.container))
    ) {
      throw new CanonicalEditError(
        "A managed web search round cannot be split by inserted or reordered items.",
      )
    }
  }
}

export function validateWebSearchEntries(
  list: ReadonlyArray<unknown>,
  entries: ReadonlyArray<Entry>,
  options: { prefix: string; originalIds: ReadonlySet<string> },
): void {
  const { prefix, originalIds } = options
  for (const [index, node] of list.entries()) {
    if (!isRecord(node) || node.type !== "web_search_call") continue
    const original = parseWebSearchItems(node, `${prefix}-${index}`)
    rejectRenamedProjections(original, entries, originalIds)
    const positions = original.map((item) =>
      entries.findIndex((entry) => entry.item.id === item.id),
    )
    const [call] = positions
    const result = original.length > 1 ? positions[1] : -1
    if (
      positions.some((position) => position >= 0 && !entries[position].orig)
    ) {
      throw new CanonicalEditError(
        "A native web search item's kind cannot change.",
      )
    }
    if (result >= 0 && call < 0) {
      throw new CanonicalEditError(
        "A web search result cannot remain without its call.",
      )
    }
    if (call < 0) continue
    if (result >= 0 && result !== call + 1) {
      throw new CanonicalEditError(
        "Web search call and result items must stay together in their original order.",
      )
    }
    if (
      original.length > 1
      && result < 0
      && (nativeWebSigned(node)
        || readManagedWebSearchReplay(node.encrypted_content))
    ) {
      throw new CanonicalEditError(
        "A managed or signed web search result cannot be deleted alone; remove both items or clear editable content.",
      )
    }
  }
  validateManagedRounds(list, entries, prefix)
}

function checkIdentity(entry: Entry): void {
  if (
    !entry.orig
    || entry.item.kind !== entry.orig.item.kind
    || entry.item.toolName !== entry.orig.item.toolName
    || entry.item.toolCallId !== entry.orig.item.toolCallId
  ) {
    throw new CanonicalEditError(
      "Native web search kind, tool name, and call identity cannot change.",
    )
  }
}

function patchNativeResults(
  next: JsonRecord,
  original: JsonRecord,
  result: Entry | undefined,
): void {
  const previous = nativeResults(original)
  if (!previous) return
  const value =
    result ?
      (restoreNativeWebJson(previous, result.item.content) as JsonRecord)
    : {}
  for (const key of ["results", "sources"]) {
    Reflect.deleteProperty(next, key)
    if (Object.hasOwn(value, key)) next[key] = value[key]
  }
  if (Object.hasOwn(previous, "action") && isRecord(next.action)) {
    Reflect.deleteProperty(next.action, "sources")
    if (isRecord(value.action) && Object.hasOwn(value.action, "sources")) {
      next.action.sources = value.action.sources
    }
  }
}

function patchManagedNode(
  next: JsonRecord,
  replay: ManagedWebSearchReplay,
  updates: { input: JsonRecord; call: Entry; result: Entry },
): void {
  if (replay.signed) {
    throw new CanonicalEditError(
      "A signed managed web search replay cannot be edited.",
    )
  }
  const toolUse =
    updates.call.changed && !updates.call.orig.item.opaque ?
      { ...replay.toolUse, input: updates.input }
    : replay.toolUse
  const toolResult =
    updates.result.changed && !updates.result.orig.item.opaque ?
      { ...replay.toolResult, content: updates.result.item.content }
    : replay.toolResult
  const state = writeManagedWebSearchReplay(String(next.encrypted_content), {
    ...replay,
    toolUse,
    toolResult,
  })
  if (!state) {
    throw new CanonicalEditError(
      "The edited managed web search replay is too large to preserve without truncation.",
    )
  }
  if (updates.call.changed) {
    const action = isRecord(next.action) ? { ...next.action } : {}
    for (const key of ["type", "query", "queries", "url"])
      Reflect.deleteProperty(action, key)
    next.action = { ...action, ...managedWebSearchAction(updates.input) }
  }
  // Discard stale derived links, but never alter a protected action.
  if (
    isRecord(next.action)
    && !nativeWebOpaqueNode(next.action)
    && (updates.result.changed || next.action.type !== "search")
  )
    Reflect.deleteProperty(next.action, "sources")
  next.encrypted_content = state
}

/** Rebuild both editable projections into the same original native item. */
export function patchWebSearchNode(
  node: JsonRecord,
  entries: ReadonlyArray<Entry>,
): JsonRecord {
  const [call, result] = entries
  for (const entry of entries) checkIdentity(entry)
  const replay = readManagedWebSearchReplay(node.encrypted_content)
  const hasResults = Boolean(replay || nativeResults(node))
  if (
    entries.every((entry) => !entry.changed)
    && Boolean(result) === hasResults
  ) {
    return node
  }
  const next = { ...node }
  if (isRecord(node.action)) next.action = { ...node.action }
  const args =
    call.orig?.item.opaque ?
      undefined
    : (restoreNativeWebJson(
        replay?.toolUse.input ?? nativeAction(node),
        validatedToolArguments(call, true).text,
      ) as JsonRecord)
  if (replay) {
    patchManagedNode(next, replay, {
      input: args ?? replay.toolUse.input,
      call,
      result,
    })
  } else {
    if (args) {
      if (Object.hasOwn(args, "sources")) {
        throw new CanonicalEditError(
          "Edit action.sources through the web search result item.",
        )
      }
      next.action = args
    }
    patchNativeResults(next, node, result)
  }
  return next
}
