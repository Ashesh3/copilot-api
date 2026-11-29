import { afterEach, beforeEach, expect, test } from "bun:test"

import type { InterceptConfig } from "~/lib/intercept/types"

import { getConfig, setConfigForTest } from "~/lib/config"
import {
  followSavedInterceptSettings,
  saveInterceptSettings,
  storedInterceptSettings,
} from "~/lib/intercept/config-store"
import { InterceptEngine, interceptEngine } from "~/lib/intercept/engine"
import { DEFAULT_INTERCEPT_CONFIG } from "~/lib/intercept/types"
import {
  closeStorageRuntime,
  getStorageRuntime,
  initializeStorageRuntime,
} from "~/lib/storage/runtime"
import { server } from "~/server"

import {
  adminHeaders,
  createTestAdminSession,
  resetTestAdminSession,
  type TestAdminSession,
} from "./helpers/admin-session"

let admin: TestAdminSession

beforeEach(async () => {
  setConfigForTest(null)
  admin = await createTestAdminSession()
})

afterEach(async () => {
  interceptEngine.resetForTest()
  await resetTestAdminSession()
})

const { enabled: _off, ...DEFAULT_SETTINGS } = DEFAULT_INTERCEPT_CONFIG

const filters = {
  enabled: true,
  matchMode: "any" as const,
  conditions: [
    {
      id: "rule-1",
      enabled: true,
      field: "model" as const,
      operator: "contains" as const,
      value: "gpt",
      caseSensitive: false,
    },
  ],
}

const settings = {
  direction: "request" as const,
  timeoutSeconds: 90,
  timeoutAction: "drop" as const,
  filters,
  assistant: {
    ...DEFAULT_INTERCEPT_CONFIG.assistant,
    enabled: true,
    autoRun: false,
    autopilot: "request" as const,
    model: "gpt-6-luna",
    reasoningEffort: "high" as const,
    sharedInstruction: "Keep replies short.",
  },
}

async function putConfig(body: unknown): Promise<Response> {
  return await server.request("/dashboard/api/intercept/config", {
    method: "PUT",
    headers: adminHeaders(admin),
    body: JSON.stringify(body),
  })
}

test("saved settings survive a restart, but Intercept starts off", async () => {
  const response = await putConfig({ ...settings, enabled: true })
  expect(response.status).toBe(200)
  const { config } = (await response.json()) as { config: InterceptConfig }
  expect(config).toMatchObject({ ...settings, enabled: true })
  expect(Object.hasOwn(getConfig().intercept as object, "enabled")).toBe(false)

  const storageConfig = getStorageRuntime().config
  await closeStorageRuntime()
  await initializeStorageRuntime({ config: storageConfig })
  const restarted = new InterceptEngine()
  const stop = followSavedInterceptSettings(restarted)
  try {
    expect(restarted.getConfig()).toEqual({ ...config, enabled: false })
  } finally {
    stop()
    restarted.resetForTest()
  }
})

test("switching Intercept on or off saves nothing", async () => {
  const response = await putConfig({ enabled: true })

  expect(response.status).toBe(200)
  expect(interceptEngine.isEnabled()).toBe(true)
  expect(getConfig().intercept).toBeUndefined()
})

test("a running engine takes saved settings as storage publishes them", async () => {
  const engine = new InterceptEngine()
  const stop = followSavedInterceptSettings(engine)
  try {
    engine.updateConfig({ enabled: true })
    const published: Array<InterceptConfig> = []
    engine.subscribe((event) => {
      if (event.type === "config") published.push(event.config)
    })

    // Saved without being handed to the engine, as when a save committed
    // but its response failed: publishing the snapshot is enough.
    await saveInterceptSettings({ direction: "request", timeoutAction: "drop" })

    expect(published.at(-1)).toMatchObject({
      enabled: true,
      direction: "request",
      timeoutAction: "drop",
    })
  } finally {
    stop()
    engine.resetForTest()
  }
})

test("overlapping partial updates keep each other's changes", async () => {
  await Promise.all([
    saveInterceptSettings({ direction: "response" }),
    saveInterceptSettings({ timeoutSeconds: 120 }),
    saveInterceptSettings({ filters }),
  ])

  expect(storedInterceptSettings(getConfig().intercept)).toMatchObject({
    direction: "response",
    timeoutSeconds: 120,
    filters,
  })
})

test("the dashboard rejects a rule whose regex would never run", async () => {
  const response = await putConfig({
    filters: {
      ...filters,
      conditions: [{ field: "model", operator: "regex", value: "(" }],
    },
  })

  expect(response.status).toBe(400)
  const { error } = (await response.json()) as { error: string }
  expect(error).toContain('Invalid regex "("')
})

test("missing or invalid saved settings fall back to the defaults", () => {
  expect(storedInterceptSettings(undefined)).toEqual(DEFAULT_SETTINGS)
  expect(storedInterceptSettings({ direction: "sideways" })).toEqual(
    DEFAULT_SETTINGS,
  )
  expect(
    storedInterceptSettings({
      filters: {
        ...filters,
        conditions: [{ field: "model", operator: "regex", value: "(" }],
      },
    }),
  ).toEqual(DEFAULT_SETTINGS)
})

test("a saved on/off value is ignored, whatever it is", () => {
  expect(
    storedInterceptSettings({
      enabled: "on",
      direction: "response",
      timeoutAction: "drop",
    }),
  ).toEqual({
    ...DEFAULT_SETTINGS,
    direction: "response",
    timeoutAction: "drop",
  })
})

test("saved rules without a unique ID keep the same free one on every read", () => {
  const saved = {
    filters: {
      ...filters,
      conditions: [
        { field: "model", operator: "contains", value: "a" },
        { id: "rule-1", field: "model", operator: "contains", value: "b" },
        { id: "rule-1", field: "model", operator: "contains", value: "c" },
      ],
    },
  }

  const ids = () =>
    storedInterceptSettings(saved).filters.conditions.map((rule) => rule.id)
  expect(ids()).toEqual(["rule-2", "rule-1", "rule-3"])
  expect(ids()).toEqual(ids())
})
