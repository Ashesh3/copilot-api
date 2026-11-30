import { afterEach, beforeEach, expect, mock, test } from "bun:test"

import type { InterceptFilterCondition } from "~/lib/intercept/types"

import { interceptEngine } from "~/lib/intercept/engine"
import {
  interceptMayHold,
  interceptUpstreamSend,
  withInterceptMatchSubject,
} from "~/lib/intercept/upstream"
import { state } from "~/lib/state"
import { tokenPool } from "~/lib/token-pool"
import {
  executeWebSearch,
  resetWebSearchSessionsForTest,
} from "~/services/copilot/mcp-web-search"
import { runWithWebTools } from "~/services/web/tool-context"
import { runManagedWebRequest } from "~/services/web/tool-loop"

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

async function sentBody(
  options: {
    ownsWebTools?: boolean
    body?: string
    edit?: (phase: string, body: string) => string
  } = {},
) {
  let sent: string | undefined
  const {
    edit = (_phase: string, body: string) => body,
    body: source = codexBody,
    ...send
  } = options
  const { unsubscribe } = operator(edit)
  try {
    await interceptUpstreamSend(
      {
        method: "POST",
        path: "/responses",
        url: "https://api.githubcopilot.com/responses",
        upstream: "copilot",
        headers: {},
        body: source,
        ...send,
      },
      (body) => {
        sent = body ?? source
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

function filterOn(condition: Omit<InterceptFilterCondition, "id" | "enabled">) {
  interceptEngine.updateConfig({
    enabled: true,
    direction: "both",
    filters: {
      enabled: true,
      matchMode: "all",
      conditions: [{ id: "only", enabled: true, ...condition }],
    },
  })
}

test("a request selected by its hosted search declaration is still held without it", async () => {
  filterOn({
    field: "requestBody",
    operator: "contains",
    value: '"type":"web_search"',
  })
  const held: Array<string> = []

  const body = await sentBody({
    edit: (phase, text) => {
      held.push(phase)
      return text
    },
  })

  expect(held).toContain("request")
  expect(JSON.stringify(body.tools)).not.toContain('"type":"web_search"')
})

test("a hosted search added by an operator's edit is removed before sending", async () => {
  interceptEngine.updateConfig({ enabled: true, direction: "request" })

  const body = await sentBody({
    edit: (_phase, text) => {
      const edited = JSON.parse(text) as Json
      edited.web_search_options = {}
      edited.tools = [{ type: "web_search_preview" }]
      return JSON.stringify(edited)
    },
  })

  expect(body).not.toHaveProperty("tools")
  expect(body).not.toHaveProperty("web_search_options")
})

test("a hosted search spelled with a JSON escape is still removed", async () => {
  interceptEngine.updateConfig({ enabled: true, direction: "request" })

  const body = await sentBody({
    edit: () =>
      String.raw`{"model":"gpt-fixture","tools":[{"type":"web_\u0073earch"}]}`,
  })

  expect(body).not.toHaveProperty("tools")
})

test("a hosted search declared inside an input item is removed", async () => {
  interceptEngine.updateConfig({ enabled: true, direction: "request" })
  const shell = { type: "function", name: "shell", parameters: {} }

  const body = await sentBody({
    body: JSON.stringify({
      model: "gpt-fixture",
      input: [
        {
          type: "additional_tools",
          role: "developer",
          tools: [{ type: "web_search" }, shell],
        },
      ],
    }),
  })

  expect((body.input as Array<Json>)[0].tools).toEqual([shell])
})

test("an edit that removes the filtered text cannot add a hosted search", async () => {
  filterOn({ field: "requestBody", operator: "contains", value: "SELECTED" })

  const body = await sentBody({
    body: JSON.stringify({ model: "gpt-fixture", input: "SELECTED request" }),
    edit: () =>
      JSON.stringify({
        model: "gpt-fixture",
        input: "plain request",
        tools: [{ type: "web_search" }],
      }),
  })

  expect(body.input).toBe("plain request")
  expect(body).not.toHaveProperty("tools")
})

test("a response-header filter keeps hosted search out of the request it may hold", async () => {
  filterOn({
    field: "header",
    headerName: "content-type",
    operator: "contains",
    value: "text/event-stream",
  })
  interceptEngine.updateConfig({ direction: "response" })

  const body = await sentBody()

  expect(JSON.stringify(body.tools)).not.toContain('"type":"web_search"')
})

test("before the wire body exists, header and body conditions count as matching", () => {
  filterOn({
    field: "header",
    headerName: "x-initiator",
    operator: "equals",
    value: "agent",
  })
  expect(interceptMayHold("/responses", { model: "gpt-fixture" })).toBe(true)

  filterOn({ field: "model", operator: "equals", value: "another-model" })
  expect(interceptMayHold("/responses", { model: "gpt-fixture" })).toBe(false)
})

test("dropping a gateway web search reaches the client as an Intercept error", async () => {
  interceptEngine.updateConfig({ enabled: true, direction: "request" })
  const unsubscribe = interceptEngine.subscribe((event) => {
    if (event.type === "queued")
      queueMicrotask(() => interceptEngine.dropItem(event.item.id))
  })
  try {
    const failure = await executeWebSearch("original query").then(
      () => undefined,
      (error: unknown) => error,
    )

    expect(failure).toHaveProperty("clientBody.error.code", "intercept_dropped")
  } finally {
    unsubscribe()
  }
})

test("a header filter sees the MCP search's own headers", async () => {
  filterOn({
    field: "header",
    headerName: "x-mcp-tools",
    operator: "equals",
    value: "web_search",
  })
  const { held, unsubscribe } = operator((_phase, body) => body)
  try {
    await executeWebSearch("original query")

    expect(held).toContain("request")
  } finally {
    unsubscribe()
  }
})

test("a search serving a client request its filters select is held too", async () => {
  filterOn({ field: "model", operator: "equals", value: "gpt-fixture" })
  interceptEngine.updateConfig({ direction: "response" })
  const { held, unsubscribe } = operator((_phase, body) => body)
  try {
    await withInterceptMatchSubject(
      { path: "/responses", model: "gpt-fixture", body: "{}" },
      async () => await executeWebSearch("original query"),
    )

    // The MCP search names no model; the client's request selects it.
    expect(held).toEqual(["response"])
  } finally {
    unsubscribe()
  }
})

function searchCall(id: string) {
  return {
    type: "function_call",
    id: `fc_${id}`,
    call_id: id,
    name: "web_search",
    arguments: JSON.stringify({ query: id }),
  }
}

/** Run two search rounds and an answer through Intercept, as Codex would. */
async function searchTwice(
  options: { afterSend?: (round: number) => void } = {},
) {
  const rounds = [
    [searchCall("call_1")],
    [searchCall("call_2")],
    [{ type: "message", role: "assistant", content: [] }],
  ]
  const source = {
    model: "gpt-fixture",
    input: "Search twice",
    tools: [{ type: "web_search" }],
  }
  const inputs: Array<string> = []
  const result = await runWithWebTools(source, () =>
    runManagedWebRequest({
      protocol: "responses",
      nativeResponses: true,
      gatewaySearch: true,
      payload: source,
      send: async (body) => {
        const response = await interceptUpstreamSend(
          {
            method: "POST",
            path: "/responses",
            url: "https://api.githubcopilot.com/responses",
            upstream: "copilot",
            headers: {},
            body: JSON.stringify(body),
          },
          (sent) => {
            inputs.push(sent ?? JSON.stringify(body))
            options.afterSend?.(inputs.length)
            const output = rounds[inputs.length - 1]
            return Promise.resolve(
              Response.json({ id: "resp", status: "completed", output }),
            )
          },
        )
        return (await response.json()) as Json
      },
      execute: (webCall) =>
        Promise.resolve({
          text: webCall.id === "call_1" ? "first result" : "second result",
          isError: false,
        }),
    }),
  )
  return { inputs, output: (result as Json).output as Array<Json> }
}

/** An operator who edits only the first request carrying the first result. */
function editFirstResult(edit: (body: Json) => void) {
  let edited = false
  return operator((_phase, body) => {
    if (edited || !body.includes("first result")) return body
    edited = true
    const parsed = JSON.parse(body) as Json
    edit(parsed)
    return JSON.stringify(parsed)
  })
}

function resultOf(body: Json, callId: string): Json {
  const output = (body.input as Array<Json>).find(
    (item) => item.type === "function_call_output" && item.call_id === callId,
  )
  if (!output) throw new Error(`No result for ${callId}`)
  return output
}

test("a later search round keeps the result an operator edited in the round before", async () => {
  interceptEngine.updateConfig({ enabled: true, direction: "request" })
  const { unsubscribe } = editFirstResult((body) => {
    resultOf(body, "call_1").output = "operator result"
  })
  try {
    // Turning Intercept off while the edited round is out does not undo it.
    const { inputs } = await searchTwice({
      afterSend: (round) => {
        if (round === 2) interceptEngine.updateConfig({ enabled: false })
      },
    })

    expect(inputs).toHaveLength(3)
    expect(inputs[2]).toContain("operator result")
    expect(inputs[2]).not.toContain("first result")
  } finally {
    unsubscribe()
  }
})

test("a search the operator removes is left out of the client's history", async () => {
  interceptEngine.updateConfig({ enabled: true, direction: "request" })
  const { unsubscribe } = editFirstResult((body) => {
    body.input = (body.input as Array<Json>).filter(
      (item) => item.call_id !== "call_1",
    )
  })
  try {
    const { output } = await searchTwice()

    const searches = output.filter((item) => item.type === "web_search_call")
    expect(searches.map((item) => item.id)).toEqual(["ws_call_2"])
  } finally {
    unsubscribe()
  }
})

test("an edit that makes a search result structured is refused before sending", async () => {
  interceptEngine.updateConfig({ enabled: true, direction: "request" })
  const { unsubscribe } = editFirstResult((body) => {
    resultOf(body, "call_1").output = [
      { type: "input_text", text: "operator result" },
    ]
  })
  try {
    const failure = await searchTwice().then(
      () => undefined,
      (error: unknown) => error,
    )

    expect(failure).toHaveProperty(
      "clientBody.error.code",
      "intercept_unreplayable_edit",
    )
  } finally {
    unsubscribe()
  }
})
