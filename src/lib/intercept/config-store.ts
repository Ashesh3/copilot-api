import consola from "consola"

import type { RuntimeSnapshot } from "~/lib/storage/types"

import { updateConfig } from "~/lib/config"
import { peekStorageRuntime } from "~/lib/storage/runtime"
import { onSnapshotPublished } from "~/lib/storage/snapshot"

import type { InterceptEngine } from "./engine"
import type { InterceptConfig, InterceptFilterCondition } from "./types"

import {
  interceptConfigPatchSchema,
  type InterceptConfigPatch,
} from "./config-schema"
import { mergeInterceptConfig } from "./items"
import { DEFAULT_INTERCEPT_CONFIG } from "./types"

/**
 * Intercept settings kept in the app configuration (the main database), so
 * they survive restarts: on or off, capture direction, hold time and timeout
 * action, rules, and AI Assist. Held items and History are not settings.
 */

/**
 * Gives rules saved without an ID, or with one an earlier rule already uses,
 * an unused `rule-<n>`: the same one on every read, so the dashboard keeps
 * addressing the right rule.
 */
function withRuleIds(
  conditions: ReadonlyArray<InterceptFilterCondition>,
): Array<InterceptFilterCondition> {
  const taken = new Set(conditions.map((condition) => condition.id))
  const seen = new Set<string>()
  let next = 1
  return conditions.map((condition) => {
    if (condition.id && !seen.has(condition.id)) {
      seen.add(condition.id)
      return condition
    }
    while (taken.has(`rule-${next}`)) next += 1
    const id = `rule-${next}`
    taken.add(id)
    seen.add(id)
    return { ...condition, id }
  })
}

/** Saved settings over the defaults; a value that does not parse is ignored. */
export function storedInterceptConfig(value: unknown): InterceptConfig {
  if (value === undefined)
    return mergeInterceptConfig(DEFAULT_INTERCEPT_CONFIG, {})
  const parsed = interceptConfigPatchSchema.safeParse(value)
  if (!parsed.success) {
    consola.warn("[Intercept] Saved settings are invalid; using the defaults")
    return mergeInterceptConfig(DEFAULT_INTERCEPT_CONFIG, {})
  }
  const { filters, ...rest } = parsed.data
  return mergeInterceptConfig(DEFAULT_INTERCEPT_CONFIG, {
    ...rest,
    ...(filters ?
      { filters: { ...filters, conditions: withRuleIds(filters.conditions) } }
    : {}),
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function savedSettingsIn(snapshot: RuntimeSnapshot): InterceptConfig {
  const value = snapshot.documents.get("app")?.value
  return storedInterceptConfig(isRecord(value) ? value.intercept : undefined)
}

/**
 * Keeps `engine` on the committed settings: now, and with every newer
 * snapshot as storage publishes it. A save whose confirmation failed after
 * it committed takes effect as soon as anything publishes it, before any
 * held item's timer can act on the old settings. Returns a function that
 * stops following.
 */
export function followSavedInterceptConfig(
  engine: InterceptEngine,
): () => void {
  const runtime = peekStorageRuntime()
  if (runtime)
    engine.applySavedSettings(savedSettingsIn(runtime.snapshot.get()))
  return onSnapshotPublished((snapshot) => {
    engine.applySavedSettings(savedSettingsIn(snapshot))
  })
}

/**
 * Saves `patch` over the saved settings and returns the result. The update
 * runs on the latest saved settings, so concurrent patches keep each
 * other's changes.
 */
export async function saveInterceptConfig(
  patch: InterceptConfigPatch,
): Promise<InterceptConfig> {
  const committed = await updateConfig((config) => ({
    ...config,
    intercept: mergeInterceptConfig(
      storedInterceptConfig(config.intercept),
      patch,
    ),
  }))
  return storedInterceptConfig(committed.intercept)
}
