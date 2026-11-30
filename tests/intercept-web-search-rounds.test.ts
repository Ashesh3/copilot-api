import { afterEach, beforeEach, expect, test } from "bun:test"

import { setConfigForTest } from "~/lib/config"
import { interceptEngine } from "~/lib/intercept/engine"
import { setModelFallbackConfigForTest } from "~/lib/model-fallback-config"
import { setModelRedirectsForTest } from "~/lib/model-redirect"
import { setModelSettingsForTest } from "~/lib/model-settings"
import { state } from "~/lib/state"
import { tokenPool } from "~/lib/token-pool"
import { server } from "~/server"
import { readManagedWebSearchReplay } from "~/services/web/web-search-replay"

import {
  PROTOCOL_GATEWAY_KEY,
  seedProtocolDatabase,
  useProtocolDatabase,
} from "./helpers/protocol-database"

useProtocolDatabase()

type Json = Record<string, unknown>

const originalFetch = globalThis.fetch
const originalState = { ...state }
const MODEL = "gpt-fixture"
const PAGE = "https://example.test/report"
const PAGE_TEXT = "The program lists no scanner."
const upstream: Array<Json> = []

function completed(output: Array<Json>): Response {
  return Response.json({
    id: `resp_${upstream.length}`,
    object: "response",
    created_at: 1,
    status: "completed",
    model: MODEL,
    output,
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
  })
}

function message(id: string, text: string): Json {
  return {
    type: "message",
    id,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  }
}

/** Copilot: the page reader opens the page; the model searches, then answers. */
function copilotReply(body: Json): Response {
  if (String(body.instructions).includes("GitHub-hosted webpage reader"))
    return completed([
      {
        type: "web_search_call",
        id: "ws_reader",
        status: "completed",
        action: { type: "open_page", url: PAGE },
      },
      message(
        "msg_reader",
        JSON.stringify({ status: "ok", content: PAGE_TEXT, sources: [PAGE] }),
      ),
    ])
  const input = body.input as Array<Json>
  const result = input.find((item) => item.type === "function_call_output")
  if (!result)
    return completed([
      {
        type: "function_call",
        id: "fc_1",
        status: "completed",
        call_id: "call_ws",
        name: "web_search",
        arguments: JSON.stringify({ query: "scanner rules", url: PAGE }),
      },
    ])
  return completed([message("msg_1", `Read: ${String(result.output)}`)])
}

beforeEach(async () => {
  upstream.length = 0
  setConfigForTest({})
  setModelFallbackConfigForTest(null)
  setModelRedirectsForTest([])
  setModelSettingsForTest([])
  state.apiKeyAuth = PROTOCOL_GATEWAY_KEY
  state.copilotToken = "fixture-copilot"
  state.githubToken = "fixture-github"
  state.isMultiToken = false
  state.manualApprove = false
  state.models = {
    object: "list",
    data: [
      {
        id: MODEL,
        name: MODEL,
        object: "model",
        version: "1",
        vendor: "openai",
        supported_endpoints: ["/responses"],
        capabilities: {
          family: "gpt",
          object: "model_capabilities",
          supports: { tool_calls: true, web_search: true },
          limits: { max_output_tokens: 4096 },
          tokenizer: "o200k_base",
          type: "chat",
        },
      },
    ],
  }
  await seedProtocolDatabase()
  globalThis.fetch = Object.assign(
    (url: string | URL | Request, init?: RequestInit) => {
      const target = new URL(url instanceof Request ? url.url : String(url))
      if (
        !target.pathname.endsWith("/responses")
        || typeof init?.body !== "string"
      )
        return Promise.resolve(new Response("unexpected", { status: 404 }))
      const body = JSON.parse(init.body) as Json
      upstream.push(body)
      return Promise.resolve(copilotReply(body))
    },
    { preconnect: originalFetch.preconnect },
  )
})

afterEach(() => {
  interceptEngine.resetForTest()
  // The seeded account would outlive this file's database.
  for (const account of tokenPool.getAllAccounts())
    tokenPool.removeAccountForTest(account.id)
  globalThis.fetch = originalFetch
  Object.assign(state, originalState)
  setConfigForTest(null)
  setModelFallbackConfigForTest(null)
  setModelRedirectsForTest([])
  setModelSettingsForTest([])
})

test("Intercept holds each step of a hosted web search, including the page text the model reads", async () => {
  interceptEngine.updateConfig({ enabled: true, direction: "both" })
  const held: Array<{ phase: string; body: string }> = []
  const unsubscribe = interceptEngine.subscribe((event) => {
    if (event.type !== "queued") return
    const item = interceptEngine.getItem(event.item.id)
    if (!item) return
    held.push({ phase: item.phase, body: item.currentBody })
    // The operator rewrites the page text before the model reads it.
    const edited =
      item.phase === "request" && item.currentBody.includes(PAGE_TEXT) ?
        item.currentBody.replace(
          "lists no scanner",
          "lists the Overwatch scanner",
        )
      : undefined
    queueMicrotask(() => {
      interceptEngine.forwardItem(
        event.item.id,
        edited === undefined ? undefined : { body: edited },
      )
    })
  })
  try {
    const response = await server.request("/v1/responses", {
      method: "POST",
      headers: {
        authorization: `Bearer ${PROTOCOL_GATEWAY_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        input: [
          { type: "message", role: "user", content: "Check the report page" },
        ],
        tools: [
          {
            type: "function",
            name: "shell",
            parameters: { type: "object", properties: {} },
          },
          { type: "web_search" },
        ],
      }),
    })
    const result = (await response.json()) as Json
    expect(response.status).toBe(200)

    // Copilot gets a function to call, not its hosted search.
    const tools = upstream[0].tools as Array<Json>
    expect(tools.map((tool) => [tool.type, tool.name])).toEqual([
      ["function", "shell"],
      ["function", "web_search"],
    ])
    // Each step was held: the search call, the page read, and the request
    // carrying the page text to the model.
    expect(
      held.some(
        (item) =>
          item.phase === "response"
          && item.body.includes('"name":"web_search"'),
      ),
    ).toBe(true)
    expect(
      held.some(
        (item) =>
          item.phase === "request"
          && item.body.includes("GitHub-hosted webpage reader"),
      ),
    ).toBe(true)
    expect(
      held.some(
        (item) =>
          item.phase === "request"
          && item.body.includes("function_call_output")
          && item.body.includes(PAGE_TEXT),
      ),
    ).toBe(true)

    // The model answered from the edited page text.
    const items = result.output as Array<Json>
    expect(items.map((item) => item.type)).toEqual([
      "web_search_call",
      "message",
    ])
    expect(JSON.stringify(items[1])).toContain("lists the Overwatch scanner")
    expect(items[0].action).toEqual({ type: "open_page", url: PAGE })
    // The client's history replays the page text the model actually read.
    const replay = readManagedWebSearchReplay(items[0].encrypted_content)
    expect(replay?.toolUse.input).toEqual({ query: "scanner rules", url: PAGE })
    expect(replay?.toolResult.content).toContain("lists the Overwatch scanner")
  } finally {
    unsubscribe()
  }
})
