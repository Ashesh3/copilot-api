/* eslint-disable max-lines -- one engine owns the hold lifecycle: queue, capture, edits, AI Assist and its session cache */
import consola from "consola"
import { randomUUID } from "node:crypto"

import { inspectHttpError, isHTTPError } from "~/lib/error"
import { getClientSessionId } from "~/lib/request-session"

import type {
  InterceptAssistantResult,
  InterceptAssistantRunner,
} from "./assistant"
import type {
  AssistantDiffOp,
  CanonicalItem,
  InterceptAssistantConfig,
  InterceptConfig,
  InterceptFilterField,
  InterceptItemStatus,
  InterceptItemSummary,
  InterceptPendingItem,
  InterceptPhase,
  InterceptSnapshot,
} from "./types"

import {
  assistantRunScope,
  previewAssistantChanges,
  resolveAssistantInstruction,
  runInterceptAssistant,
  validateDiffOps,
  validateAssistantMessageTypeOperations,
} from "./assistant"
import { AssistantSessionCache, itemCacheKeys } from "./assistant-cache"
import { isInterceptBypassed } from "./assistant-model"
import {
  CanonicalEditError,
  extractModelFromBody,
  parseCanonicalView,
  serializeCanonicalItemsToBody,
} from "./canonical"
import {
  filtersMayMatch,
  type InterceptMatchContext,
  resolveAssistantForItem,
  responseMatchConfirmed,
  responseMayMatch,
  shouldIntercept,
} from "./filters"
import { readResponseCopy } from "./held-body"
import { InterceptHistory } from "./history"
import {
  applyPresetToAssistant,
  buildItem,
  cloneConfig,
  type DropStatus,
  droppedError,
  mergeInterceptConfig,
  requestStreamFlag,
  summarizeItem,
} from "./items"
import {
  isAssistantMessageTypeSelected,
  selectedAssistantMessageTypes,
} from "./message-types"
import { DEFAULT_INTERCEPT_CONFIG } from "./types"
import { interceptWaitCancelSignal, signalInterceptWait } from "./wait-signal"

/** The request's signal, also aborted when its client cancels the early stream. */
function holdSignal(
  signal: AbortSignal | null | undefined,
): AbortSignal | undefined {
  const cancelled = interceptWaitCancelSignal()
  if (!cancelled) return signal ?? undefined
  return signal ? AbortSignal.any([signal, cancelled]) : cancelled
}

export interface InterceptRequestInput {
  method: string
  path: string
  url: string
  upstream: "copilot" | "custom"
  providerId?: string
  headers: Record<string, string>
  body: string
  signal?: AbortSignal | null
  /**
   * The client's own request when this send serves it (rewritten, or a step
   * such as a search); the filters match either.
   */
  alsoMatch?: InterceptMatchSubject
}

/**
 * A client's own request as the filters see it while the gateway sends for
 * it. Path and model, when given, replace the send's own.
 */
export interface InterceptMatchSubject {
  body: string
  path?: string
  model?: string
}

/** Request facts kept so a later response decision has the full context. */
export interface InterceptRequestSnapshot {
  method: string
  path: string
  model?: string
  body: string
  headers: Record<string, string>
  sessionId?: string
  /** As on `InterceptRequestInput`: the filters match either request. */
  alsoMatch?: InterceptMatchSubject
}

export interface InterceptRequestOutcome {
  /** The body to send upstream: the operator's final version, or the input. */
  body: string
  modified: boolean
  /** The request was held for a decision, as opposed to passed through. */
  held: boolean
  requestSnapshot: InterceptRequestSnapshot
}

export interface InterceptResponseInput {
  method: string
  path: string
  url: string
  upstream: "copilot" | "custom"
  providerId?: string
  response: Response
  requestSnapshot: InterceptRequestSnapshot
  signal?: AbortSignal | null
}

export interface InterceptItemEdit {
  body?: string
  canonicalItems?: Array<CanonicalItem>
  /** Revision the edit was written against; a mismatch is refused. */
  baseRevision?: number
}

/** The suggestion an operator reviewed; applying it to anything else is refused. */
export interface ReviewedSuggestion {
  suggestionId: string
  revision: number
}

/** The edit or suggestion was made for an earlier revision of the item. */
export class StaleRevisionError extends Error {}

type PendingResolution =
  | { action: "forward"; body: string }
  | { action: "drop"; reason: string; status: DropStatus }

interface AssistantRun {
  abort: AbortController
  /** Item revision the run reads; its result applies only to that revision. */
  revision: number
  /** The session cache and settings the run used. */
  memory: AssistantMemory
}

/** A suggestion's cache generation and the settings it was made under. */
interface AssistantMemory {
  cache: AssistantSessionCache
  config: InterceptAssistantConfig
}

type AssistantOutcome =
  | { suggestion: InterceptAssistantResult }
  | { error: string }

interface PendingSlot {
  item: InterceptPendingItem
  resolve: (result: PendingResolution) => void
  timer: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
  /** Autopilot covered this item's direction when it was held. */
  autopilotEligible: boolean
  assistantRun?: AssistantRun
  /** Where the current suggestion came from, for remembering what is accepted. */
  assistantMemory?: AssistantMemory
}

export type InterceptEvent =
  | { type: "snapshot"; snapshot: InterceptSnapshot }
  | { type: "config"; config: InterceptConfig }
  | { type: "queued"; item: InterceptItemSummary }
  | { type: "updated"; item: InterceptItemSummary }
  | { type: "resolved"; id: string; status: InterceptItemStatus }

type InterceptListener = (event: InterceptEvent) => void

const TEXT_CONTENT_TYPE = /^(?:text\/|application\/(?:json|[\w.+-]+\+json)\b)/i

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The contexts the filters match: the send itself, and the client's request. */
function subjectContexts<
  T extends { path: string; model?: string; requestBody: string },
>(context: T, alsoMatch: InterceptMatchSubject | undefined): Array<T> {
  if (!alsoMatch) return [context]
  const client = {
    ...context,
    requestBody: alsoMatch.body,
    path: alsoMatch.path ?? context.path,
    model: alsoMatch.model ?? context.model,
  }
  return (
      client.requestBody === context.requestBody
        && client.path === context.path
        && client.model === context.model
    ) ?
      [context]
    : [context, client]
}

const ERROR_BODY_EXCERPT = 600

/** A failed assistant run, with the upstream status and body when it has one. */
async function describeRunError(error: unknown): Promise<string> {
  if (!isHTTPError(error)) return errorText(error)
  const inspection = await inspectHttpError(error)
  const body =
    inspection.kind === "upstream" ? inspection.bodyText?.trim() : undefined
  const detail =
    body ?
      `: ${body.length > ERROR_BODY_EXCERPT ? `${body.slice(0, ERROR_BODY_EXCERPT)}…` : body}`
    : ""
  return `${error.message} (HTTP ${inspection.status})${detail}`
}

function itemLabel(item: InterceptPendingItem): string {
  return `${item.phase.toUpperCase()} ${item.id.slice(0, 8)}`
}

function completeScope(
  request: Parameters<typeof assistantRunScope>[0],
): string | undefined {
  try {
    return assistantRunScope(request)
  } catch {
    return undefined
  }
}

/**
 * An accepted response reaches the client and comes back in its next
 * request's history. Remember the items the changes produced as handled for
 * that conversation's request runs, so they are not sent again; unchanged
 * items keep their own results, and original histories are unaffected.
 */
function rememberAcceptedResponse(
  memory: AssistantMemory,
  before: ReadonlyArray<CanonicalItem>,
  after: InterceptPendingItem,
): void {
  if (after.phase !== "response") return
  const scope = completeScope({
    config: memory.config,
    item: { ...after, phase: "request" },
  })
  if (!scope) return
  const unchanged = new Set(itemCacheKeys(before))
  memory.cache.rememberSettled(
    scope,
    after.canonical.items,
    (entry, key) =>
      isAssistantMessageTypeSelected(entry, memory.config)
      && !entry.opaque
      && !unchanged.has(key),
  )
}

export class InterceptEngine {
  private config: InterceptConfig = cloneConfig(DEFAULT_INTERCEPT_CONFIG)
  private readonly pending = new Map<string, PendingSlot>()
  private readonly listeners = new Set<InterceptListener>()
  /** Resolved items, in the cache database until they expire. */
  private readonly history: InterceptHistory
  private stats = {
    forwardedCount: 0,
    droppedCount: 0,
    modifiedCount: 0,
  }
  /** Aborted when Intercept turns off, releasing responses still being read. */
  private captureAbort = new AbortController()
  private readonly runAssistant: InterceptAssistantRunner
  /** AI Assist results for this Intercept session; see AssistantSessionCache. */
  private assistantCache = new AssistantSessionCache()

  /** `runAssistant` is a test seam; production calls the configured model. */
  constructor(runAssistant: InterceptAssistantRunner = runInterceptAssistant) {
    this.runAssistant = runAssistant
    this.history = new InterceptHistory(() => {
      // Dashboards drop history items the cache removed.
      if (this.listeners.size > 0) {
        this.emit({ type: "snapshot", snapshot: this.getSnapshot() })
      }
    })
  }

  /**
   * Applies saved settings, as storage publishes them, when they differ from
   * the running ones. The on/off switch is not a saved setting and stays as
   * it is. Returns the running settings.
   */
  applySavedSettings(saved: Omit<InterceptConfig, "enabled">): InterceptConfig {
    const next = mergeInterceptConfig(this.config, saved)
    if (JSON.stringify(next) === JSON.stringify(this.config))
      return this.getConfig()
    return this.updateConfig(next)
  }

  /** Cheap gate so transports skip all intercept work while it is off. */
  isEnabled(): boolean {
    return this.config.enabled
  }

  /**
   * Whether the filters may hold this traffic's request or its response, so
   * work that would otherwise happen out of Intercept's sight must not. The
   * response's headers and body are not known yet, nor the request fields
   * named in `unknown`; those conditions count as matching.
   */
  mayHold(
    context: Omit<InterceptMatchContext, "phase">,
    options: {
      unknown?: ReadonlyArray<InterceptFilterField>
      alsoMatch?: InterceptMatchSubject
    } = {},
  ): boolean {
    if (isInterceptBypassed() || !this.config.enabled) return false
    const requestUnknown = new Set(options.unknown)
    const responseUnknown = new Set([
      ...requestUnknown,
      "header" as const,
      "responseBody" as const,
    ])
    return subjectContexts(context, options.alsoMatch).some(
      (subject) =>
        filtersMayMatch(
          this.config,
          { ...subject, phase: "request" },
          requestUnknown,
        )
        || filtersMayMatch(
          this.config,
          { ...subject, phase: "response" },
          responseUnknown,
        ),
    )
  }

  getConfig(): InterceptConfig {
    return cloneConfig(this.config)
  }

  updateConfig(patch: Partial<InterceptConfig>): InterceptConfig {
    const next = mergeInterceptConfig(this.config, patch)

    const wasEnabled = this.config.enabled
    const assistantChanged =
      JSON.stringify([
        next.assistant,
        next.assistantPresets,
        next.activeAssistantPresetId,
        next.presetRules,
      ])
      !== JSON.stringify([
        this.config.assistant,
        this.config.assistantPresets,
        this.config.activeAssistantPresetId,
        this.config.presetRules,
      ])
    const messageTypesChanged =
      JSON.stringify([next.assistant.messageKinds, next.assistant.messageTypes])
      !== JSON.stringify([
        this.config.assistant.messageKinds,
        this.config.assistant.messageTypes,
      ])
    this.config = next
    this.emit({ type: "config", config: this.getConfig() })

    // A session's results hold only for its settings and while it is on. A
    // new cache, not a cleared one, so runs still in flight cannot refill it.
    if (assistantChanged || (wasEnabled && !next.enabled)) {
      this.replaceAssistantCache()
    }
    if (messageTypesChanged) {
      for (const slot of this.pending.values()) {
        slot.assistantRun?.abort.abort()
        slot.assistantRun = undefined
        slot.assistantMemory = undefined
        slot.item.assistantSuggestion = undefined
        slot.item.assistantError = undefined
        slot.item.assistantStatus = "idle"
        this.emit({ type: "updated", item: summarizeItem(slot.item) })
      }
    }

    // Turning Intercept off releases everything it was holding or reading,
    // then ends the session: its history and stats go too. Items released
    // this way are not kept, as the history they would join is gone.
    if (wasEnabled && !next.enabled) {
      this.captureAbort.abort()
      this.captureAbort = new AbortController()
      this.forwardAllPending()
      this.history.reset()
      this.stats = { forwardedCount: 0, droppedCount: 0, modifiedCount: 0 }
      this.emit({ type: "snapshot", snapshot: this.getSnapshot() })
    }

    return this.getConfig()
  }

  getSnapshot(): InterceptSnapshot {
    const pendingList = [...this.pending.values()]
      .sort((a, b) => a.item.createdAtMs - b.item.createdAtMs)
      .map((slot) => summarizeItem(slot.item))
    return {
      config: this.getConfig(),
      pending: pendingList,
      recent: this.history.list(),
      stats: {
        pendingCount: pendingList.length,
        forwardedCount: this.stats.forwardedCount,
        droppedCount: this.stats.droppedCount,
        modifiedCount: this.stats.modifiedCount,
      },
    }
  }

  getItem(id: string): InterceptPendingItem | undefined {
    return this.pending.get(id)?.item ?? this.history.get(id)
  }

  subscribe(listener: InterceptListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(event: InterceptEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // One failing subscriber must not affect the others.
      }
    }
  }

  private replaceAssistantCache(): void {
    this.assistantCache.discard()
    this.assistantCache = new AssistantSessionCache()
  }

  private finalizeSlot(
    id: string,
    status: InterceptItemStatus,
    resolution: PendingResolution,
  ): boolean {
    const slot = this.pending.get(id)
    if (!slot) return false
    this.pending.delete(id)
    clearTimeout(slot.timer)
    slot.cleanupAbort?.()
    slot.assistantRun?.abort.abort()
    slot.assistantRun = undefined

    const { item } = slot
    item.status = status
    const resolvedAtMs = Date.now()
    item.resolvedAt = new Date(resolvedAtMs).toISOString()
    if (resolution.action === "forward") {
      item.modified = resolution.body !== item.originalBody
      this.stats.forwardedCount += 1
      if (item.modified) this.stats.modifiedCount += 1
    } else {
      this.stats.droppedCount += 1
    }

    // The waiting request goes on whatever happens to its history entry.
    slot.resolve(resolution)
    if (this.config.enabled) this.history.add(item, resolvedAtMs)
    this.emit({ type: "resolved", id, status })
    return true
  }

  /**
   * Replace the held payload. Throws `StaleRevisionError` when `baseRevision`
   * is not the current revision, and `CanonicalEditError` for edits that
   * cannot be written back faithfully or that change a request's `stream`
   * mode. Any suggestion or running assistant call was made for the previous
   * revision, so both are discarded.
   */
  editPendingItem(
    id: string,
    update: InterceptItemEdit,
  ): InterceptPendingItem | undefined {
    const slot = this.pending.get(id)
    if (!slot) return undefined
    const { item } = slot
    if (
      update.baseRevision !== undefined
      && update.baseRevision !== item.revision
    ) {
      throw new StaleRevisionError(
        "The held payload changed since this edit was started. Reload it and edit again.",
      )
    }

    let nextBody = item.currentBody
    if (update.canonicalItems) {
      nextBody = serializeCanonicalItemsToBody({
        originalBody: item.currentBody,
        canonical: item.canonical,
        items: update.canonicalItems,
        contentType: item.responseContentType,
      })
    } else if (update.body !== undefined) {
      nextBody = update.body
    }
    if (item.phase === "request") {
      // The client and the response parser expect the original format.
      const before = requestStreamFlag(item.originalBody)
      const after = requestStreamFlag(nextBody)
      if (before !== undefined && after !== undefined && before !== after) {
        throw new CanonicalEditError(
          `The client expects a ${before ? "streamed" : "buffered"} response, so \`stream\` cannot change.`,
        )
      }
    }
    slot.assistantRun?.abort.abort()
    slot.assistantRun = undefined
    item.currentBody = nextBody
    item.revision += 1
    item.modified = nextBody !== item.originalBody
    item.canonical = parseCanonicalView({
      path: item.path,
      phase: item.phase,
      body: nextBody,
      contentType: item.responseContentType,
    })
    item.assistantSuggestion = undefined
    item.assistantError = undefined
    item.assistantStatus = "idle"
    this.emit({ type: "updated", item: summarizeItem(item) })
    return item
  }

  /**
   * Apply the reviewed suggestion's operations, or the operator's selection
   * of them. Throws `StaleRevisionError` unless `reviewed` names the current
   * suggestion and the item is still at its revision, and `AssistantDiffError`
   * for operations that do not fit the item.
   */
  applyAssistantDiff(
    id: string,
    reviewed: ReviewedSuggestion,
    selectedOperations?: Array<AssistantDiffOp>,
  ): InterceptPendingItem | undefined {
    const slot = this.pending.get(id)
    if (!slot) return undefined
    const suggestion = slot.item.assistantSuggestion
    if (
      suggestion?.id !== reviewed.suggestionId
      || suggestion.revision !== reviewed.revision
      || slot.item.revision !== reviewed.revision
    ) {
      throw new StaleRevisionError(
        "This suggestion no longer matches the item. Review the current one or run AI Assist again.",
      )
    }
    const operations = selectedOperations ?? suggestion.operations
    if (operations.length === 0) return slot.item
    validateAssistantMessageTypeOperations(
      slot.item.canonical.items,
      operations,
      this.config.assistant,
    )
    validateDiffOps(slot.item.canonical.items, operations)
    const before = slot.item.canonical.items
    const preview = previewAssistantChanges(
      slot.item,
      operations,
      this.config.assistant,
    )
    if (preview.previewBody === null) return slot.item
    const updated = this.editPendingItem(id, {
      body: preview.previewBody,
      baseRevision: reviewed.revision,
    })
    if (updated && slot.assistantMemory) {
      rememberAcceptedResponse(slot.assistantMemory, before, updated)
    }
    return updated
  }

  rejectAssistantSuggestion(id: string): InterceptPendingItem | undefined {
    const slot = this.pending.get(id)
    if (!slot) return undefined
    slot.item.assistantSuggestion = undefined
    slot.item.assistantStatus = "idle"
    slot.item.assistantError = undefined
    this.emit({ type: "updated", item: summarizeItem(slot.item) })
    return slot.item
  }

  private matchContextFor(item: InterceptPendingItem): InterceptMatchContext {
    return {
      phase: item.phase,
      path: item.path,
      upstream: item.upstream,
      providerId: item.providerId,
      model: item.model,
      sessionId: item.sessionId,
      headers: item.headers,
      requestBody:
        item.phase === "request" ?
          item.currentBody
        : (item.requestContext?.body ?? ""),
      ...(item.phase === "response" ? { responseBody: item.currentBody } : {}),
    }
  }

  private resolveItemAssistant(
    item: InterceptPendingItem,
    presetIdOverride?: string,
  ) {
    if (presetIdOverride) {
      const preset = (this.config.assistantPresets ?? []).find(
        (entry) => entry.id === presetIdOverride,
      )
      if (preset) {
        return {
          assistant: applyPresetToAssistant(this.config.assistant, preset),
          preset,
        }
      }
    }
    return resolveAssistantForItem(this.config, this.matchContextFor(item))
  }

  async triggerAssistant(
    id: string,
    options?: {
      instruction?: string
      model?: string
      fresh?: boolean
      presetId?: string
    },
  ): Promise<InterceptPendingItem | undefined> {
    const slot = this.pending.get(id)
    if (!slot) return undefined
    const { item } = slot
    const resolved = this.resolveItemAssistant(item, options?.presetId)

    slot.assistantRun?.abort.abort()
    const run: AssistantRun = {
      abort: new AbortController(),
      revision: item.revision,
      memory: { cache: this.assistantCache, config: resolved.assistant },
    }
    slot.assistantRun = run
    item.assistantStatus = "running"
    item.assistantError = undefined
    item.assistantRunId = randomUUID()
    item.assistantPresetName = resolved.preset?.name
    this.emit({ type: "updated", item: summarizeItem(item) })
    const request = {
      item: { ...item },
      config: run.memory.config,
      instructionOverride: options?.instruction,
      modelOverride: options?.model,
    }
    let outcome: AssistantOutcome
    try {
      outcome = {
        suggestion: await this.runAssistant({
          ...request,
          signal: run.abort.signal,
          cache: run.memory.cache,
          fresh: options?.fresh,
        }),
      }
    } catch (error) {
      outcome = { error: await describeRunError(error) }
    }
    this.settleAssistantRun(slot, run, outcome)
    return item
  }

  /** Record a finished run unless its item resolved, changed, or ran again. */
  private settleAssistantRun(
    slot: PendingSlot,
    run: AssistantRun,
    outcome: AssistantOutcome,
  ): void {
    const { item } = slot
    if (
      this.pending.get(item.id) !== slot
      || slot.assistantRun !== run
      || item.revision !== run.revision
    ) {
      return
    }
    slot.assistantRun = undefined
    if ("error" in outcome) {
      item.assistantStatus = "error"
      item.assistantError = outcome.error
      consola.warn(
        `[Intercept] AI Assist failed for ${itemLabel(item)}: ${outcome.error}`,
      )
    } else {
      const suggestion = { ...outcome.suggestion, revision: run.revision }
      item.assistantStatus = "ready"
      item.assistantSuggestion = suggestion
      slot.assistantMemory = run.memory
      const reused =
        suggestion.reusedItemCount > 0 ?
          `, ${suggestion.reusedItemCount} items reused from this session`
        : ""
      consola.info(
        `[Intercept] AI Assist ${itemLabel(item)}: ${suggestion.operations.length} changes from ${suggestion.model} in ${(suggestion.durationMs / 1000).toFixed(1)}s${reused}`,
      )
    }
    this.emit({ type: "updated", item: summarizeItem(item) })
  }

  /** Tell the operator, on the item and in the log, why AI Assist did not help. */
  private reportAssistantProblem(slot: PendingSlot, message: string): void {
    slot.item.assistantStatus = "error"
    slot.item.assistantError = message
    slot.item.assistantRunId = randomUUID()
    consola.warn(`[Intercept] ${message} (${itemLabel(slot.item)})`)
    this.emit({ type: "updated", item: summarizeItem(slot.item) })
  }

  forwardItem(id: string, override?: InterceptItemEdit): boolean {
    const slot = this.pending.get(id)
    if (!slot) return false
    if (override?.body !== undefined || override?.canonicalItems) {
      this.editPendingItem(id, override)
    }
    return this.finalizeSlot(id, "forwarded", {
      action: "forward",
      body: slot.item.currentBody,
    })
  }

  dropItem(id: string, reason = "Dropped by operator"): boolean {
    return this.finalizeSlot(id, "dropped", {
      action: "drop",
      reason,
      status: 403,
    })
  }

  forwardAllPending(): number {
    let count = 0
    for (const id of this.pending.keys()) {
      if (this.forwardItem(id)) count += 1
    }
    return count
  }

  dropAllPending(reason = "Dropped all held items"): number {
    let count = 0
    for (const id of this.pending.keys()) {
      if (this.dropItem(id, reason)) count += 1
    }
    return count
  }

  clearRecent(): void {
    this.history.reset()
    this.emit({ type: "snapshot", snapshot: this.getSnapshot() })
  }

  private autopilotCovers(phase: InterceptPhase): boolean {
    const { autopilot, enabled } = this.config.assistant
    return enabled && (autopilot === "both" || autopilot === phase)
  }

  /** Why AI Assist cannot run on `item` with the current settings, if it cannot. */
  private assistantBlocker(
    item: InterceptPendingItem,
    cfg: InterceptAssistantConfig,
  ): string | undefined {
    if (!cfg.model.trim()) return "no assistant model is selected"
    if (selectedAssistantMessageTypes(cfg).length === 0)
      return "no message type is selected"
    if (!item.canonical.editable) {
      return (
        item.canonical.readOnlyReason
        ?? "the payload can only be edited as raw text"
      )
    }
    if (!resolveAssistantInstruction(cfg, item.phase)) {
      return `no user message is set for ${item.phase}s`
    }
    return undefined
  }

  private maybeAutoRunAssistant(slot: PendingSlot): void {
    const cfg = this.config.assistant
    if (!cfg.enabled) return
    if (!cfg.autoRun && !slot.autopilotEligible) return
    const resolved = this.resolveItemAssistant(slot.item)
    slot.item.assistantPresetName = resolved.preset?.name
    const blocker = this.assistantBlocker(slot.item, resolved.assistant)
    if (blocker) {
      this.reportAssistantProblem(slot, `AI Assist did not run: ${blocker}`)
      return
    }
    const { id } = slot.item
    void this.triggerAssistant(id).then(() => {
      this.completeAutopilot(id)
    })
  }

  /**
   * Apply every proposed change and forward. The item stays held when it was
   * not eligible when held, Autopilot was switched off, the assistant failed,
   * or its changes cannot be written back.
   */
  private completeAutopilot(id: string): void {
    const slot = this.pending.get(id)
    const suggestion = slot?.item.assistantSuggestion
    if (
      !slot?.autopilotEligible
      || !suggestion
      || slot.item.assistantStatus !== "ready"
      || !this.autopilotCovers(slot.item.phase)
    ) {
      return
    }
    try {
      this.applyAssistantDiff(id, {
        suggestionId: suggestion.id,
        revision: suggestion.revision,
      })
    } catch (error) {
      this.reportAssistantProblem(
        slot,
        `Autopilot could not apply the changes: ${errorText(error)}`,
      )
      return
    }
    slot.item.autopilot = true
    this.forwardItem(id)
  }

  private resolveOnTimeout(id: string): void {
    const slot = this.pending.get(id)
    if (!slot) return
    if (this.config.timeoutAction === "drop") {
      this.finalizeSlot(id, "timed_out", {
        action: "drop",
        reason: `no decision within ${this.config.timeoutSeconds}s`,
        status: 504,
      })
      return
    }
    this.finalizeSlot(id, "timed_out", {
      action: "forward",
      body: slot.item.currentBody,
    })
  }

  private enqueueItem(
    item: InterceptPendingItem,
    signal?: AbortSignal | null,
  ): Promise<PendingResolution> {
    const { promise, resolve } = Promise.withResolvers<PendingResolution>()
    if (signal?.aborted) {
      resolve({ action: "drop", reason: "client disconnected", status: 499 })
      return promise
    }

    // Operator-configured hold deadline for Intercept, not an upstream timeout.
    // A response's deadline started when its capture began.
    const holdMs = Math.max(0, item.expiresAtMs - Date.now())
    const timer = setTimeout(() => this.resolveOnTimeout(item.id), holdMs)
    const onAbort = () => {
      this.finalizeSlot(item.id, "aborted", {
        action: "drop",
        reason: "client disconnected",
        status: 499,
      })
    }
    signal?.addEventListener("abort", onAbort, { once: true })

    const slot: PendingSlot = {
      item,
      resolve,
      timer,
      autopilotEligible: this.autopilotCovers(item.phase),
      cleanupAbort: () => signal?.removeEventListener("abort", onAbort),
    }
    this.pending.set(item.id, slot)
    this.emit({ type: "queued", item: summarizeItem(item) })
    this.maybeAutoRunAssistant(slot)
    return promise
  }

  async interceptRequest(
    input: InterceptRequestInput,
  ): Promise<InterceptRequestOutcome> {
    const requestSnapshot: InterceptRequestSnapshot = {
      method: input.method,
      path: input.path,
      body: input.body,
      headers: { ...input.headers },
      ...(input.alsoMatch === undefined ? {} : { alsoMatch: input.alsoMatch }),
    }
    const unchanged = {
      body: input.body,
      modified: false,
      held: false,
      requestSnapshot,
    }
    if (isInterceptBypassed() || !this.config.enabled) return unchanged

    requestSnapshot.model = extractModelFromBody(input.body)
    requestSnapshot.sessionId = getClientSessionId()
    const matches = subjectContexts(
      {
        phase: "request" as const,
        path: input.path,
        upstream: input.upstream,
        providerId: input.providerId,
        model: requestSnapshot.model,
        sessionId: requestSnapshot.sessionId,
        headers: input.headers,
        requestBody: input.body,
      },
      input.alsoMatch,
    ).some((context) => shouldIntercept(this.config, context))
    if (!matches) return unchanged

    const canonical = parseCanonicalView({
      path: input.path,
      phase: "request",
      body: input.body,
    })
    const item = buildItem({
      ...input,
      phase: "request",
      model: requestSnapshot.model ?? canonical.model,
      sessionId: requestSnapshot.sessionId,
      canonical,
      expiresAtMs: Date.now() + this.config.timeoutSeconds * 1000,
    })

    consola.info(
      `[Intercept] Holding REQUEST ${item.id.slice(0, 8)} ${input.method} ${input.path} (model=${item.model ?? "unknown"})`,
    )

    signalInterceptWait()
    const resolution = await this.enqueueItem(item, holdSignal(input.signal))
    if (resolution.action === "drop") {
      throw droppedError(resolution.reason, resolution.status)
    }

    return {
      body: resolution.body,
      modified: resolution.body !== input.body,
      held: true,
      requestSnapshot: {
        ...requestSnapshot,
        body: resolution.body,
        model: extractModelFromBody(resolution.body) ?? requestSnapshot.model,
      },
    }
  }

  /**
   * Read a response that may be held. Undefined means pass it through: it
   * cannot be read as text, Intercept turned off, or the client left while
   * it was read. Reading counts against the same hold deadline as the
   * decision that follows; a read that outlasts it follows `timeoutAction`,
   * but only when the filters already match without the body: a response
   * whose body might not match is passed through rather than dropped.
   */
  private async captureResponse(
    input: InterceptResponseInput,
    hold: { expiresAtMs: number; matchConfirmed: () => boolean },
  ): Promise<string | undefined> {
    const turnedOff = this.captureAbort.signal
    // Operator-configured hold deadline for Intercept, not an upstream timeout.
    const deadline = new AbortController()
    const timer = setTimeout(
      () => {
        deadline.abort()
      },
      Math.max(0, hold.expiresAtMs - Date.now()),
    )
    let text: string | undefined
    try {
      text = await readResponseCopy(
        input.response,
        AbortSignal.any([
          turnedOff,
          deadline.signal,
          ...(input.signal ? [input.signal] : []),
        ]),
      )
    } finally {
      clearTimeout(timer)
    }
    if (
      text === undefined
      && deadline.signal.aborted
      && !turnedOff.aborted
      && !input.signal?.aborted
      && this.config.timeoutAction === "drop"
      && hold.matchConfirmed()
    ) {
      void input.response.body?.cancel().catch(() => undefined)
      throw droppedError(
        `the response did not finish within ${this.config.timeoutSeconds}s`,
        504,
      )
    }
    return text
  }

  /**
   * Returns the original response object unless the operator edited it, so
   * unheld and unchanged responses keep their identity, bytes, and
   * streaming. A dropped response throws the same local error as a dropped
   * request.
   */
  async interceptResponse(input: InterceptResponseInput): Promise<Response> {
    if (isInterceptBypassed() || !this.config.enabled) return input.response
    const contentType = input.response.headers.get("content-type") ?? undefined
    if (contentType && !TEXT_CONTENT_TYPE.test(contentType)) {
      return input.response
    }

    const snapshot = input.requestSnapshot
    const responseHeaders = Object.fromEntries(input.response.headers.entries())
    // The filters match the request as sent or the client's own request.
    const contexts = subjectContexts(
      {
        phase: "response" as const,
        path: input.path,
        upstream: input.upstream,
        providerId: input.providerId,
        model: snapshot.model,
        sessionId: snapshot.sessionId,
        headers: responseHeaders,
        requestBody: snapshot.body,
      },
      snapshot.alsoMatch,
    )
    const confirmed = () =>
      contexts.some((context) => responseMatchConfirmed(this.config, context))
    if (!contexts.some((context) => responseMayMatch(this.config, context)))
      return input.response

    const expiresAtMs = Date.now() + this.config.timeoutSeconds * 1000
    const confirmedAtStart = confirmed()
    // Reading the rest of the upstream stream can take as long as the hold.
    signalInterceptWait()
    const signal = holdSignal(input.signal)
    const text = await this.captureResponse(
      { ...input, signal },
      {
        expiresAtMs,
        // Both the rules the read began under and the current rules must
        // confirm the match before a timeout drops the response.
        matchConfirmed: () => confirmedAtStart && confirmed(),
      },
    )
    if (
      text === undefined
      || !contexts.some((context) =>
        shouldIntercept(this.config, { ...context, responseBody: text }),
      )
    ) {
      return input.response
    }

    const canonical = parseCanonicalView({
      path: input.path,
      phase: "response",
      body: text,
      contentType,
    })
    const item = buildItem({
      ...input,
      phase: "response",
      headers: responseHeaders,
      body: text,
      model: snapshot.model ?? canonical.model,
      sessionId: snapshot.sessionId,
      canonical,
      expiresAtMs,
    })
    item.responseStatus = input.response.status
    item.responseStatusText = input.response.statusText
    item.responseContentType = contentType
    item.requestContext = {
      method: snapshot.method,
      path: snapshot.path,
      model: snapshot.model,
      body: snapshot.body,
      canonical: parseCanonicalView({
        path: snapshot.path,
        phase: "request",
        body: snapshot.body,
      }),
    }

    consola.info(
      `[Intercept] Holding RESPONSE ${item.id.slice(0, 8)} ${input.response.status} ${input.path} (model=${item.model ?? "unknown"})`,
    )

    const resolution = await this.enqueueItem(item, signal)
    if (resolution.action === "forward" && resolution.body === text) {
      return input.response
    }
    // The original body will not be delivered; release its upstream stream.
    void input.response.body?.cancel().catch(() => undefined)
    if (resolution.action === "drop") {
      throw droppedError(resolution.reason, resolution.status)
    }
    const headers = new Headers(responseHeaders)
    // The body changed length and is no longer the upstream encoding.
    headers.delete("content-encoding")
    headers.delete("content-length")
    headers.delete("transfer-encoding")
    return new Response(resolution.body, {
      status: input.response.status,
      statusText: input.response.statusText,
      headers,
    })
  }

  /** Test helper to reset engine state between test cases. */
  resetForTest(): void {
    this.dropAllPending("Test reset")
    this.clearRecent()
    this.replaceAssistantCache()
    this.config = cloneConfig(DEFAULT_INTERCEPT_CONFIG)
    this.stats = { forwardedCount: 0, droppedCount: 0, modifiedCount: 0 }
  }
}

export const interceptEngine = new InterceptEngine()
