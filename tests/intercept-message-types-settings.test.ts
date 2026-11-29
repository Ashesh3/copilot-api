import { afterEach, beforeEach, expect, test } from "bun:test"
import { Hono } from "hono"

import type { InterceptAssistantConfig } from "~/lib/intercept/types"

import { setConfigForTest } from "~/lib/config"
import { interceptEngine } from "~/lib/intercept/engine"
import { cloneConfig, normalizeAssistant } from "~/lib/intercept/items"
import { DEFAULT_INTERCEPT_CONFIG } from "~/lib/intercept/types"
import {
  handleEditInterceptItem,
  handleUpdateInterceptConfig,
} from "~/routes/dashboard/intercept"

const app = new Hono()
app.put("/config", handleUpdateInterceptConfig)
app.put("/items/:id", handleEditInterceptItem)

// The config route saves Intercept settings in the app configuration.
beforeEach(() => {
  setConfigForTest({})
})

afterEach(() => {
  interceptEngine.resetForTest()
  setConfigForTest(null)
})

function assistant(
  overrides: Partial<InterceptAssistantConfig> = {},
): InterceptAssistantConfig {
  return {
    ...DEFAULT_INTERCEPT_CONFIG.assistant,
    messageKinds: ["tool_call"],
    ...overrides,
  }
}

test("granular settings normalize without enabling unspecified message types", () => {
  expect(
    normalizeAssistant(
      assistant({
        messageTypes: ["mcp_result", "web_search_call", "mcp_result"],
      }),
    ).messageTypes,
  ).toEqual(["web_search_call", "mcp_result"])
  expect(
    normalizeAssistant(assistant({ messageTypes: [] })).messageTypes,
  ).toEqual([])
  expect(Object.hasOwn(normalizeAssistant(assistant()), "messageTypes")).toBe(
    false,
  )
})

test("config snapshots do not share granular selection arrays", () => {
  const original = {
    ...DEFAULT_INTERCEPT_CONFIG,
    assistant: assistant({ messageTypes: ["mcp_result"] }),
  }
  const copy = cloneConfig(original)
  copy.assistant.messageTypes?.push("web_search_call")
  copy.assistant.messageKinds.push("assistant")
  expect(original.assistant.messageTypes).toEqual(["mcp_result"])
  expect(original.assistant.messageKinds).toEqual(["tool_call"])
})

test("config route persists granular types while retaining legacy settings", async () => {
  const response = await app.request("/config", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      assistant: assistant({ messageTypes: ["web_search_result"] }),
    }),
  })
  expect(response.status).toBe(200)
  expect(interceptEngine.getConfig().assistant.messageTypes).toEqual([
    "web_search_result",
  ])
  expect(interceptEngine.getConfig().assistant.messageKinds).toEqual([
    "tool_call",
  ])
  await response.body?.cancel()
})

test("empty granular selection persists as select-none without legacy fallback", async () => {
  const response = await app.request("/config", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ assistant: assistant({ messageTypes: [] }) }),
  })
  expect(response.status).toBe(200)
  expect(interceptEngine.getConfig().assistant.messageTypes).toEqual([])
  expect(interceptEngine.getConfig().assistant.messageKinds).toEqual([
    "tool_call",
  ])
  await response.body?.cancel()
})

test("nonempty granular selection takes precedence over empty legacy kinds", async () => {
  const response = await app.request("/config", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      assistant: assistant({
        messageKinds: [],
        messageTypes: ["web_fetch_call"],
      }),
    }),
  })
  expect(response.status).toBe(200)
  expect(interceptEngine.getConfig().assistant.messageTypes).toEqual([
    "web_fetch_call",
  ])
  await response.body?.cancel()
})

test("legacy config remains legacy and rejects an empty legacy selection", async () => {
  const valid = await app.request("/config", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ assistant: assistant() }),
  })
  expect(valid.status).toBe(200)
  expect(
    Object.hasOwn(interceptEngine.getConfig().assistant, "messageTypes"),
  ).toBe(false)
  await valid.body?.cancel()
  const invalid = await app.request("/config", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ assistant: assistant({ messageKinds: [] }) }),
  })
  expect(invalid.status).toBe(400)
  await invalid.body?.cancel()
})

test("unknown granular config and canonical item types are rejected", async () => {
  const configResponse = await app.request("/config", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      assistant: { ...assistant(), messageTypes: ["unknown_type"] },
    }),
  })
  expect(configResponse.status).toBe(400)
  await configResponse.body?.cancel()

  interceptEngine.updateConfig({ enabled: true, direction: "request" })
  const outcome = interceptEngine.interceptRequest({
    method: "POST",
    path: "/v1/messages",
    url: "https://example.test/v1/messages",
    upstream: "copilot",
    headers: {},
    body: JSON.stringify({
      model: "claude-test",
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "server_tool_use",
              id: "srv_1",
              name: "web_search",
              input: { query: "old" },
            },
          ],
        },
      ],
    }),
  })
  const held = interceptEngine.getSnapshot().pending.at(0)
  if (!held) throw new Error("No request held")
  const item = interceptEngine.getItem(held.id)
  if (!item) throw new Error("Missing held request")
  const response = await app.request(`/items/${held.id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      baseRevision: 0,
      canonicalItems: item.canonical.items.map((entry) => ({
        ...entry,
        messageType: "unknown_type",
      })),
    }),
  })
  expect(response.status).toBe(400)
  expect(interceptEngine.getItem(held.id)?.revision).toBe(0)
  await response.body?.cancel()
  const spoofed = await app.request(`/items/${held.id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      baseRevision: 0,
      canonicalItems: item.canonical.items.map((entry) => ({
        ...entry,
        messageType: "mcp_call",
      })),
    }),
  })
  expect(spoofed.status).toBe(422)
  expect(interceptEngine.getItem(held.id)?.revision).toBe(0)
  await spoofed.body?.cancel()
  const valid = await app.request(`/items/${held.id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      baseRevision: 0,
      canonicalItems: item.canonical.items.map((entry) => ({
        ...entry,
        toolArguments: '{"query":"new"}',
        content: '{"query":"new"}',
      })),
    }),
  })
  expect(valid.status).toBe(200)
  expect(interceptEngine.getItem(held.id)?.canonical.items[0].messageType).toBe(
    "web_search_call",
  )
  expect(interceptEngine.getItem(held.id)?.currentBody).toContain(
    '"query":"new"',
  )
  await valid.body?.cancel()
  interceptEngine.forwardAllPending()
  await outcome
})
