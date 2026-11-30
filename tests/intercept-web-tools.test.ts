import { afterEach, beforeEach, expect, mock, test } from "bun:test"

import { interceptEngine } from "~/lib/intercept/engine"
import { interceptUpstreamSend } from "~/lib/intercept/upstream"
import { state } from "~/lib/state"
import { tokenPool } from "~/lib/token-pool"
import {
  executeWebSearch,
  resetWebSearchSessionsForTest,
} from "~/services/copilot/mcp-web-search"

import {
  seedProtocolDatabase,
  useProtocolDatabase,
} from "./helpers/protocol-database"

useProtocolDatabase()

type Json = Record<string, unknown>

const originalFetch = globalThis.fetch
const originalState = { ...state }
const mcpCalls: Array<Json> = []

function rpcResult(text: string): Response {
  const message = {
    jsonrpc: "2.0",
    id: "search",
    result: { content: [{ type: "text", text }] },
  }
  return new Response(`data: ${JSON.stringify(message)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
}

beforeEach(async () => {
  mcpCalls.length = 0
  resetWebSearchSessionsForTest()
  Object.assign(state, {
    accountType: "individual",
    githubToken: undefined,
    copilotToken: undefined,
    isMultiToken: false,
  })
  const account = tokenPool.addAccount("github-token", "individual", 0)
  account.copilotToken = "copilot-token"
  account.healthy = true
  await seedProtocolDatabase({ singleAccount: false })
  globalThis.fetch = mock((_url: string, init?: RequestInit) => {
    const body = JSON.parse(
      typeof init?.body === "string" ? init.body : "{}",
    ) as Json
    mcpCalls.push(body)
    if (body.method === "initialize")
      return Promise.resolve(
        new Response('data: {"jsonrpc":"2.0","id":"init","result":{}}\n\n', {
          headers: {
            "content-type": "text/event-stream",
            "Mcp-Session-Id": "intercept-session",
          },
        }),
      )
    const params = body.params as { arguments: { query: string } }
    return Promise.resolve(rpcResult(`Results for ${params.arguments.query}`))
  }) as unknown as typeof fetch
})

afterEach(() => {
  interceptEngine.resetForTest()
  globalThis.fetch = originalFetch
  for (const account of tokenPool.getAllAccounts())
    tokenPool.removeAccountForTest(account.id)
  Object.assign(state, originalState)
})

/** Forward each held item, rewriting its body with `edit`. */
function operator(edit: (phase: string, body: string) => string) {
  const held: Array<string> = []
  const unsubscribe = interceptEngine.subscribe((event) => {
    if (event.type !== "queued") return
    const item = interceptEngine.getItem(event.item.id)
    if (!item) return
    held.push(item.phase)
    const body = edit(item.phase, item.currentBody)
    queueMicrotask(() => interceptEngine.forwardItem(event.item.id, { body }))
  })
  return { held, unsubscribe }
}

test("a gateway web search is held: the operator edits its query and its results", async () => {
  interceptEngine.updateConfig({ enabled: true, direction: "both" })
  const { held, unsubscribe } = operator((phase, body) =>
    phase === "request" ?
      body.replace("original query", "edited query")
    : body.replace("Results for edited query", "Operator results"),
  )
  try {
    const text = await executeWebSearch("original query")

    // Session setup carries no search, so only the search call is held.
    expect(held).toEqual(["request", "response"])
    const call = mcpCalls.find((body) => body.method === "tools/call")
    expect(call?.params).toMatchObject({ arguments: { query: "edited query" } })
    expect(text).toContain("Operator results")
  } finally {
    unsubscribe()
  }
})

const codexBody = JSON.stringify({
  model: "gpt-fixture",
  input: "Check the page",
  tools: [
    { type: "function", name: "shell", parameters: {} },
    { type: "web_search", external_web_access: true },
  ],
  tool_choice: { type: "web_search" },
  include: ["web_search_call.action.sources", "reasoning.encrypted_content"],
})

async function sentBody(options: { ownsWebTools?: boolean } = {}) {
  let sent: string | undefined
  const { unsubscribe } = operator((_phase, body) => body)
  try {
    await interceptUpstreamSend(
      {
        method: "POST",
        path: "/responses",
        url: "https://api.githubcopilot.com/responses",
        upstream: "copilot",
        headers: {},
        body: codexBody,
        ...options,
      },
      (body) => {
        sent = body ?? codexBody
        return Promise.resolve(Response.json({ output: [] }))
      },
    )
  } finally {
    unsubscribe()
  }
  return JSON.parse(sent ?? "{}") as Json
}

test("traffic Intercept may hold never carries a web tool the upstream would run unseen", async () => {
  interceptEngine.updateConfig({ enabled: true, direction: "response" })

  const body = await sentBody()

  expect(body.tools).toEqual([
    { type: "function", name: "shell", parameters: {} },
  ])
  expect(body).not.toHaveProperty("tool_choice")
  expect(body.include).toEqual(["reasoning.encrypted_content"])
})

test("the gateway's page reader keeps its hosted search under Intercept", async () => {
  interceptEngine.updateConfig({ enabled: true, direction: "response" })

  const body = await sentBody({ ownsWebTools: true })

  expect(body.tools).toContainEqual({
    type: "web_search",
    external_web_access: true,
  })
})

test("traffic the filters exclude keeps its hosted search", async () => {
  interceptEngine.updateConfig({
    enabled: true,
    direction: "both",
    filters: {
      enabled: true,
      matchMode: "all",
      conditions: [
        {
          id: "model",
          enabled: true,
          field: "model",
          operator: "equals",
          value: "another-model",
        },
      ],
    },
  })

  const body = await sentBody()

  expect(body.tools).toContainEqual({
    type: "web_search",
    external_web_access: true,
  })
})
