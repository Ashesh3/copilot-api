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
 * they survive restarts: capture direction, hold time and timeout action,
 * rules, and AI Assist. The on/off switch is not a saved setting: Intercept
 * always starts off. Held items and History are not settings either.
 */
export type InterceptSettings = Omit<InterceptConfig, "enabled">

/** A dashboard change to the saved settings. */
export type InterceptSettingsPatch = Omit<InterceptConfigPatch, "enabled">

function settingsOf(config: InterceptConfig): InterceptSettings {
  const { enabled: _notSaved, ...settings } = config
  return settings
}

const DEFAULT_SETTINGS = settingsOf(
  mergeInterceptConfig(DEFAULT_INTERCEPT_CONFIG, {}),
)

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

/** The saved settings document: everything but the on/off switch, ignored. */
const storedSettingsSchema = interceptConfigPatchSchema.omit({ enabled: true })

/** Saved settings over the defaults; a value that does not parse is ignored. */
export function storedInterceptSettings(value: unknown): InterceptSettings {
  if (value === undefined) return DEFAULT_SETTINGS
  const parsed = storedSettingsSchema.safeParse(value)
  if (!parsed.success) {
    consola.warn("[Intercept] Saved settings are invalid; using the defaults")
    return DEFAULT_SETTINGS
  }
  const { filters, ...rest } = parsed.data
  return settingsOf(
    mergeInterceptConfig(DEFAULT_INTERCEPT_CONFIG, {
      ...rest,
      ...(filters ?
        { filters: { ...filters, conditions: withRuleIds(filters.conditions) } }
      : {}),
    }),
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function savedSettingsIn(snapshot: RuntimeSnapshot): InterceptSettings {
  const value = snapshot.documents.get("app")?.value
  return storedInterceptSettings(isRecord(value) ? value.intercept : undefined)
}

/**
 * Keeps `engine` on the committed settings: now, and with every newer
 * snapshot as storage publishes it. A save whose confirmation failed after
 * it committed takes effect when the snapshot is next published, which the
 * next admitted request or readiness probe does; until then the running
 * settings stay as they were. Returns a function that stops following.
 */
export function followSavedInterceptSettings(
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
 * Saves `patch` over the saved settings. The update runs on the latest saved
 * settings, so concurrent patches keep each other's changes. Returns the
 * newest committed settings, which can already include a later writer's
 * change, never an older state than storage publishes.
 */
export async function saveInterceptSettings(
  patch: InterceptSettingsPatch,
): Promise<InterceptSettings> {
  const committed = await updateConfig((config) => ({
    ...config,
    intercept: settingsOf(
      mergeInterceptConfig(
        { ...storedInterceptSettings(config.intercept), enabled: false },
        patch,
      ),
    ),
  }))
  const runtime = peekStorageRuntime()
  return runtime ?
      savedSettingsIn(runtime.snapshot.get())
    : storedInterceptSettings(committed.intercept)
}
