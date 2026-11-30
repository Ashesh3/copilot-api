import consola from "consola"

import type { RuntimeSnapshot } from "~/lib/storage/types"

import { updateConfig } from "~/lib/config"
import { peekStorageRuntime } from "~/lib/storage/runtime"
import { onSnapshotPublished } from "~/lib/storage/snapshot"

import type { InterceptEngine } from "./engine"
import type { InterceptConfig } from "./types"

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
function withStableIds<T extends { id: string }>(
  items: ReadonlyArray<T>,
  prefix: string,
): Array<T> {
  const taken = new Set(items.map((item) => item.id))
  const seen = new Set<string>()
  let next = 1
  return items.map((item) => {
    if (item.id && !seen.has(item.id)) {
      seen.add(item.id)
      return item
    }
    while (taken.has(`${prefix}-${next}`)) next += 1
    const id = `${prefix}-${next}`
    taken.add(id)
    seen.add(id)
    return { ...item, id }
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
  const { filters, assistantPresets, presetRules, ...rest } = parsed.data
  return settingsOf(
    mergeInterceptConfig(DEFAULT_INTERCEPT_CONFIG, {
      ...rest,
      ...(filters ?
        {
          filters: {
            ...filters,
            conditions: withStableIds(filters.conditions, "rule"),
          },
        }
      : {}),
      ...(assistantPresets ?
        { assistantPresets: withStableIds(assistantPresets, "preset") }
      : {}),
      ...(presetRules ?
        {
          presetRules: withStableIds(presetRules, "preset-rule").map(
            (rule) => ({
              ...rule,
              conditions: withStableIds(rule.conditions, "rule"),
            }),
          ),
        }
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
