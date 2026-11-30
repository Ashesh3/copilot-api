import { afterEach, beforeEach, expect, test } from "bun:test"

import type {
  InterceptAssistantPreset,
  InterceptConfig,
  InterceptPresetRule,
} from "~/lib/intercept/types"

import { getConfig, setConfigForTest } from "~/lib/config"
import {
  followSavedInterceptSettings,
  storedInterceptSettings,
} from "~/lib/intercept/config-store"
import { InterceptEngine, interceptEngine } from "~/lib/intercept/engine"
import { resolveAssistantForItem } from "~/lib/intercept/filters"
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

const sandboxPreset: InterceptAssistantPreset = {
  id: "preset-sandbox",
  name: "Strict Sandbox",
  model: "gpt-5-mini",
  reasoningEffort: "low",
  systemPrompt: "Keep bash commands inside /sandbox.",
  instructionMode: "shared",
  sharedInstruction: "Rewrite paths outside /sandbox.",
  requestInstruction: "",
  responseInstruction: "",
}

const concisePreset: InterceptAssistantPreset = {
  id: "preset-concise",
  name: "Concise Replies",
  model: "claude-sonnet-4.6",
  reasoningEffort: "high",
  systemPrompt: "Make replies terse.",
  instructionMode: "separate",
  sharedInstruction: "",
  requestInstruction: "Trim filler from requests.",
  responseInstruction: "Shorten verbose replies.",
}

const presetRules: Array<InterceptPresetRule> = [
  {
    id: "pr-1",
    name: "Claude traffic",
    enabled: true,
    matchMode: "all",
    conditions: [
      {
        id: "c-1",
        enabled: true,
        field: "model",
        operator: "contains",
        value: "claude",
        caseSensitive: false,
      },
    ],
    presetId: concisePreset.id,
  },
  {
    id: "pr-2",
    name: "Disabled rule",
    enabled: false,
    matchMode: "all",
    conditions: [
      {
        id: "c-2",
        enabled: true,
        field: "model",
        operator: "contains",
        value: "gpt",
        caseSensitive: false,
      },
    ],
    presetId: concisePreset.id,
  },
]

async function putConfig(body: unknown): Promise<Response> {
  return await server.request("/dashboard/api/intercept/config", {
    method: "PUT",
    headers: adminHeaders(admin),
    body: JSON.stringify(body),
  })
}

test("presets and preset rules persist across a storage restart", async () => {
  const response = await putConfig({
    assistant: {
      ...DEFAULT_INTERCEPT_CONFIG.assistant,
      enabled: true,
      autopilot: "request",
    },
    assistantPresets: [sandboxPreset, concisePreset],
    activeAssistantPresetId: sandboxPreset.id,
    presetRules,
  })
  expect(response.status).toBe(200)
  const { config } = (await response.json()) as { config: InterceptConfig }
  expect(config.assistantPresets).toEqual([sandboxPreset, concisePreset])
  expect(config.activeAssistantPresetId).toBe(sandboxPreset.id)
  expect(config.presetRules).toEqual(presetRules)

  const storageConfig = getStorageRuntime().config
  await closeStorageRuntime()
  await initializeStorageRuntime({ config: storageConfig })
  const restarted = new InterceptEngine()
  const stop = followSavedInterceptSettings(restarted)
  try {
    const loaded = restarted.getConfig()
    expect(loaded.assistantPresets).toEqual([sandboxPreset, concisePreset])
    expect(loaded.activeAssistantPresetId).toBe(sandboxPreset.id)
    expect(loaded.presetRules).toEqual(presetRules)
    expect(loaded.assistant.autopilot).toBe("request")
  } finally {
    stop()
    restarted.resetForTest()
  }
})

test("resolveAssistantForItem picks first matching rule, falls back to active preset, and keeps global autopilot", () => {
  const config: InterceptConfig = {
    ...DEFAULT_INTERCEPT_CONFIG,
    assistant: {
      ...DEFAULT_INTERCEPT_CONFIG.assistant,
      enabled: true,
      autoRun: true,
      autopilot: "response",
      messageKinds: ["user", "assistant"],
    },
    assistantPresets: [sandboxPreset, concisePreset],
    activeAssistantPresetId: sandboxPreset.id,
    presetRules,
  }

  // Matches rule #1 (model contains "claude")
  const claudeMatch = resolveAssistantForItem(config, {
    phase: "request",
    path: "/v1/messages",
    upstream: "copilot",
    model: "claude-sonnet-4.6",
    headers: {},
    requestBody: "{}",
  })
  expect(claudeMatch.preset?.id).toBe(concisePreset.id)
  expect(claudeMatch.assistant.model).toBe(concisePreset.model)
  expect(claudeMatch.assistant.reasoningEffort).toBe(
    concisePreset.reasoningEffort,
  )
  expect(claudeMatch.assistant.systemPrompt).toBe(concisePreset.systemPrompt)
  expect(claudeMatch.assistant.requestInstruction).toBe(
    concisePreset.requestInstruction,
  )
  // Global autopilot and messageKinds are preserved, not preset-specific
  expect(claudeMatch.assistant.autopilot).toBe("response")
  expect(claudeMatch.assistant.messageKinds).toEqual(["user", "assistant"])

  // Rule #2 is disabled, so gpt traffic falls back to active preset
  const gptFallback = resolveAssistantForItem(config, {
    phase: "request",
    path: "/v1/chat/completions",
    upstream: "copilot",
    model: "gpt-4o",
    headers: {},
    requestBody: "{}",
  })
  expect(gptFallback.preset?.id).toBe(sandboxPreset.id)
  expect(gptFallback.assistant.model).toBe(sandboxPreset.model)
  expect(gptFallback.assistant.sharedInstruction).toBe(
    sandboxPreset.sharedInstruction,
  )
  expect(gptFallback.assistant.autopilot).toBe("response")
})

test("engine runs matched preset for held items and records assistantPresetName", async () => {
  const seenConfigs: Array<{ model: string; instruction: string }> = []
  const engine = new InterceptEngine((options) => {
    seenConfigs.push({
      model: options.config.model,
      instruction:
        options.config.instructionMode === "shared" ?
          options.config.sharedInstruction
        : options.config.requestInstruction,
    })
    return Promise.resolve({
      id: "sug-1",
      createdAt: new Date().toISOString(),
      model: options.config.model,
      summary: "ok",
      operations: [],
      previewBody: null,
      previewCanonical: null,
      durationMs: 1,
      revision: options.item.revision,
      reusedItemCount: 0,
      reusedOperationCount: 0,
    })
  })
  try {
    engine.updateConfig({
      enabled: true,
      direction: "request",
      assistant: {
        ...DEFAULT_INTERCEPT_CONFIG.assistant,
        enabled: true,
        autoRun: true,
      },
      assistantPresets: [sandboxPreset, concisePreset],
      activeAssistantPresetId: sandboxPreset.id,
      presetRules,
    })

    const queuedIds: Array<string> = []
    engine.subscribe((event) => {
      if (event.type === "queued") queuedIds.push(event.item.id)
    })

    const claudeReq = engine.interceptRequest({
      method: "POST",
      path: "/v1/chat/completions",
      url: "https://api.githubcopilot.com/chat/completions",
      upstream: "copilot",
      headers: {},
      body: JSON.stringify({
        model: "claude-sonnet-4.6",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    const gptReq = engine.interceptRequest({
      method: "POST",
      path: "/v1/chat/completions",
      url: "https://api.githubcopilot.com/chat/completions",
      upstream: "copilot",
      headers: {},
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "hi" }],
      }),
    })

    await Bun.sleep(20)
    expect(queuedIds).toHaveLength(2)
    expect(engine.getItem(queuedIds[0])?.assistantPresetName).toBe(
      "Concise Replies",
    )
    expect(engine.getItem(queuedIds[1])?.assistantPresetName).toBe(
      "Strict Sandbox",
    )
    expect(seenConfigs).toEqual([
      { model: "claude-sonnet-4.6", instruction: "Trim filler from requests." },
      { model: "gpt-5-mini", instruction: "Rewrite paths outside /sandbox." },
    ])

    engine.forwardAllPending()
    await Promise.all([claudeReq, gptReq])
  } finally {
    engine.resetForTest()
  }
})

test("rejects invalid regex inside preset rules", async () => {
  const response = await putConfig({
    assistantPresets: [sandboxPreset],
    presetRules: [
      {
        id: "bad-rule",
        name: "Broken regex",
        enabled: true,
        matchMode: "all",
        conditions: [{ field: "model", operator: "regex", value: "[" }],
        presetId: sandboxPreset.id,
      },
    ],
  })
  expect(response.status).toBe(400)
  const { error } = (await response.json()) as { error: string }
  expect(error).toContain('Invalid regex "["')
})

test("stored presets and preset rules get stable unique IDs when omitted", () => {
  const saved = {
    assistantPresets: [
      { ...sandboxPreset, id: "" },
      { ...concisePreset, id: "preset-1" },
    ],
    presetRules: [
      {
        ...presetRules[0],
        id: "",
        conditions: [{ field: "model", operator: "contains", value: "x" }],
      },
    ],
  }
  const parsed = storedInterceptSettings(saved)
  expect(parsed.assistantPresets?.map((p) => p.id)).toEqual([
    "preset-2",
    "preset-1",
  ])
  expect(parsed.presetRules?.[0]?.id).toBe("preset-rule-1")
  expect(parsed.presetRules?.[0]?.conditions[0]?.id).toBe("rule-1")
  expect(getConfig().intercept).toBeUndefined()
})
