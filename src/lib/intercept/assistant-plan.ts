import type {
  AssistantDiffOp,
  AssistantSuggestion,
  CanonicalItem,
  InterceptAssistantConfig,
  InterceptPendingItem,
} from "./types"

import {
  type AssistantSessionCache,
  itemCacheKeys,
  START_KEY,
} from "./assistant-cache"
import {
  isAssistantMessageTypeSelected,
  selectedAssistantInsertionKinds,
  selectedAssistantMessageTypes,
} from "./message-types"
import { INTERCEPT_ASSISTANT_KINDS } from "./types"

/** A suggestion's written result; both null when nothing changes. */
export type AssistantPreview = Pick<
  AssistantSuggestion,
  "previewBody" | "previewCanonical"
>

/** Previews `operations` on the held item; undefined when they do not apply. */
export type PreviewOperations = (
  operations: ReadonlyArray<AssistantDiffOp>,
) => AssistantPreview | undefined

export interface AssistantPlanInput {
  item: InterceptPendingItem
  config: InterceptAssistantConfig
  /** This Intercept session's earlier results; without it nothing is reused. */
  cache?: AssistantSessionCache
  /** Send every item to the model, ignoring `cache`. */
  fresh?: boolean
}

export interface AssistantPlan {
  /** Cache key per item id. */
  keys: Map<string, string>
  /** Earlier results for items handled before, addressed to this item. */
  reused: Array<AssistantDiffOp>
  /** Of those, the items inserted at the very start. */
  reusedStart: Array<AssistantDiffOp>
  /** Whether the start insertions of this conversation are known. */
  startKnown: boolean
  reusedItemCount: number
  /** The reused changes alone, previewed; undefined when they do not apply together. */
  preview: AssistantPreview | undefined
  /** Items whose earlier result no longer applies; the model must review them again. */
  redo: Array<string>
  /** Items of the selected types the model has not handled yet. */
  fresh: Array<CanonicalItem>
  /** Items left out because their type is not selected. */
  otherKinds: number
  /** Read-only request items to show a response's model. */
  context: Array<CanonicalItem>
  /** Cache key per context item id. */
  contextKeys: Map<string, string>
}

function planContext(
  plan: AssistantPlan,
  options: AssistantPlanInput,
  memory: { cache?: AssistantSessionCache; scope?: string },
): void {
  const context = options.item.requestContext?.canonical.items ?? []
  const keys = itemCacheKeys(context)
  const { cache, scope } = memory
  for (const [index, entry] of context.entries()) {
    if (!isAssistantMessageTypeSelected(entry, options.config)) continue
    const key = keys[index]
    const seen =
      cache && scope && !entry.opaque ?
        cache.wasShown(scope, key)
        || cache.lookup(scope, key, null) !== undefined
      : false
    if (seen) continue
    plan.context.push(entry)
    plan.contextKeys.set(entry.id, key)
  }
}

/** Reused item results, after the start insertions when any item is reused. */
function combineReuse(
  start: ReadonlyArray<AssistantDiffOp>,
  reusable: ReadonlyArray<ReadonlyArray<AssistantDiffOp> | undefined>,
): Array<AssistantDiffOp> {
  const reused = reusable.filter((operations) => operations !== undefined)
  return reused.length > 0 ? [...start, ...reused.flat()] : []
}

/**
 * The model never sees reused changes, so it could not correct them. When
 * they no longer apply together, drop each one that fails on its own: its
 * item goes back to the model (`redo`), and a failing start record is
 * forgotten. Every result that still applies is kept.
 */
function dropStaleReuse(
  plan: AssistantPlan,
  reuse: {
    selected: ReadonlyArray<CanonicalItem>
    reusable: Array<ReadonlyArray<AssistantDiffOp> | undefined>
    start: ReadonlyArray<AssistantDiffOp>
  },
  preview: PreviewOperations,
): ReadonlyArray<AssistantDiffOp> {
  let { start } = reuse
  if (!preview(start)) {
    start = []
    plan.startKnown = false
  }
  for (const [index, operations] of reuse.reusable.entries()) {
    if (operations?.length && !preview(operations)) {
      reuse.reusable[index] = undefined
      plan.redo.push(reuse.selected[index].id)
    }
  }
  plan.preview = preview(combineReuse(start, reuse.reusable))
  return start
}

/**
 * Split the selected items into those reusing this session's earlier results
 * and those the model reviews. `preview` checks that reused results still
 * apply to the item.
 */
export function planAssistantRun(
  options: AssistantPlanInput,
  scope: string | undefined,
  preview: PreviewOperations,
): AssistantPlan {
  const { item } = options
  const cache = options.fresh || !scope ? undefined : options.cache
  const items = item.canonical.items
  const keys = itemCacheKeys(items)
  const plan: AssistantPlan = {
    keys: new Map(items.map((entry, index) => [entry.id, keys[index]])),
    reused: [],
    reusedStart: [],
    startKnown: false,
    reusedItemCount: 0,
    preview: undefined,
    redo: [],
    fresh: [],
    otherKinds: 0,
    context: [],
    contextKeys: new Map(),
  }
  // Read-only nodes show only a placeholder, so two different images would
  // share a key: they are always reviewed afresh.
  const selected = items.flatMap((entry, index) => {
    if (isAssistantMessageTypeSelected(entry, options.config))
      return [{ entry, key: keys[index] }]
    plan.otherKinds += 1
    return []
  })
  // A model-run result is reused only with the start insertions decided
  // alongside it: without that record (since removed, or its write failed)
  // the item is reviewed again. Results seeded from accepted responses had
  // no start insertions decided with them, so they are always kept.
  const start = scope ? cache?.lookup(scope, START_KEY, null) : undefined
  plan.startKnown = start !== undefined
  const reusable = selected.map(({ entry, key }) => {
    const decision =
      scope && !entry.opaque ? cache?.lookup(scope, key, entry.id) : undefined
    return decision && (decision.seeded || start) ?
        decision.operations
      : undefined
  })
  let startOperations: ReadonlyArray<AssistantDiffOp> = start?.operations ?? []
  plan.preview = preview(combineReuse(startOperations, reusable))
  if (!plan.preview) {
    startOperations = dropStaleReuse(
      plan,
      {
        selected: selected.map(({ entry }) => entry),
        reusable,
        start: startOperations,
      },
      preview,
    )
  }
  for (const [index, { entry }] of selected.entries()) {
    const operations = reusable[index]
    if (!operations) {
      plan.fresh.push(entry)
      continue
    }
    plan.reusedItemCount += 1
    plan.reused.push(...operations)
  }
  if (plan.reusedItemCount > 0) {
    plan.reusedStart = [...startOperations]
    plan.reused.unshift(...startOperations)
  }
  planContext(plan, options, { cache, scope })
  return plan
}

export function planNotes(
  plan: AssistantPlan,
  config: InterceptAssistantConfig,
): Array<string> {
  const notes: Array<string> = []
  if (plan.reusedItemCount > 0) {
    // Without known start insertions the model may still add some.
    const start =
      plan.startKnown ? " Do not insert at the very start again." : ""
    notes.push(
      `(${plan.reusedItemCount} items handled earlier in this session are not shown; their changes are kept.${start})`,
    )
  }
  if (plan.otherKinds > 0) {
    notes.push(`(${plan.otherKinds} items of other kinds are not shown.)`)
  }
  const kinds = selectedAssistantInsertionKinds(config)
  if (config.messageTypes !== undefined) {
    notes.push(
      `Only the selected message types are targeted: ${selectedAssistantMessageTypes(config).join(", ")}. Native projections keep their listed canonical kind.`,
    )
  }
  if (kinds.length < INTERCEPT_ASSISTANT_KINDS.length) {
    notes.push(
      kinds.length > 0 ?
        `New insertions may only use these generic kinds: ${kinds.join(", ")}. Edits and deletions address the selected TARGET ITEMS.`
      : "Edit or delete selected existing TARGET ITEMS only; no new insertions are permitted for the current selection.",
    )
  }
  return notes
}
