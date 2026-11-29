import { afterEach, expect, test } from "bun:test"

import type { InterceptAssistantResult } from "~/lib/intercept/assistant"
import type { CanonicalItem, InterceptPendingItem } from "~/lib/intercept/types"

import { buildAssistantPrompt } from "~/lib/intercept/assistant"
import { parseSseEvents } from "~/lib/intercept/canonical"
import { InterceptEngine } from "~/lib/intercept/engine"
import { DEFAULT_INTERCEPT_CONFIG } from "~/lib/intercept/types"

const engines: Array<InterceptEngine> = []

afterEach(() => {
  for (const engine of engines.splice(0)) engine.resetForTest()
})

function webItem() {
  return {
    id: "ws_fixture",
    type: "web_search_call",
    status: "completed",
    action: {
      type: "search",
      query: "old query",
      sources: [
        {
          type: "url",
          url: "https://example.test/source",
          title: "Fixture source",
          snippet: "old snippet",
        },
      ],
    },
    provider_metadata: { trace: "keep-me" },
  }
}

function toolItem(
  items: Array<CanonicalItem>,
  kind: "tool_call" | "tool_result",
) {
  const found = items.find((item) => item.kind === kind)
  if (!found) throw new Error(`Missing editable native ${kind}`)
  expect(found.opaque).not.toBe(true)
  return found
}

function suggestion(item: InterceptPendingItem): InterceptAssistantResult {
  const call = toolItem(item.canonical.items, "tool_call")
  const result = toolItem(item.canonical.items, "tool_result")
  const prompt = buildAssistantPrompt({
    item,
    instruction: "Update the search query and its result snippet.",
  })
  expect(prompt.targets.has(call.id)).toBe(true)
  expect(prompt.targets.has(result.id)).toBe(true)
  expect(prompt.user).toContain("old query")
  expect(prompt.user).toContain("old snippet")
  expect(prompt.user).not.toContain("[web_search_call]")
  return {
    id: "web-suggestion",
    createdAt: new Date(0).toISOString(),
    model: "fixture",
    summary: "Updated search query and result.",
    operations: [
      { op: "edit", id: call.id, find: "old query", replace: "new query" },
      {
        op: "edit",
        id: result.id,
        find: "old snippet",
        replace: "new snippet",
      },
    ],
    previewBody: null,
    previewCanonical: null,
    durationMs: 0,
    reusedItemCount: 0,
    reusedOperationCount: 0,
  }
}

function configuredEngine(autopilot: "off" | "response" = "off") {
  const engine = new InterceptEngine((options) =>
    Promise.resolve(suggestion(options.item)),
  )
  engines.push(engine)
  engine.updateConfig({
    enabled: true,
    direction: "both",
    assistant: {
      ...DEFAULT_INTERCEPT_CONFIG.assistant,
      enabled: true,
      autoRun: autopilot !== "off",
      autopilot,
      model: "fixture",
      messageKinds: ["tool_call", "tool_result"],
      sharedInstruction: "Update native search and result text.",
    },
  })
  return engine
}

function queuedId(engine: InterceptEngine): string {
  const id = engine.getSnapshot().pending[0]?.id
  if (!id) throw new Error("Request was not held")
  return id
}

test("AI Assist native web edits reach the forwarded Responses request", async () => {
  const engine = configuredEngine()
  const body = JSON.stringify({ model: "fixture", input: [webItem()] })
  const pending = engine.interceptRequest({
    method: "POST",
    path: "/responses",
    url: "https://upstream.example/responses",
    upstream: "copilot",
    headers: {},
    body,
  })
  const id = queuedId(engine)
  try {
    await engine.triggerAssistant(id)
    expect(engine.getItem(id)?.assistantError).toBeUndefined()
    engine.applyAssistantDiff(id, {
      suggestionId: "web-suggestion",
      revision: 0,
    })
    expect(engine.getItem(id)?.currentBody).toContain("new snippet")
    expect(engine.forwardItem(id)).toBe(true)
    const forwarded = await pending
    expect(forwarded.modified).toBe(true)
    expect(JSON.parse(forwarded.body)).toEqual({
      model: "fixture",
      input: [
        {
          ...webItem(),
          action: {
            ...webItem().action,
            query: "new query",
            sources: [
              {
                type: "url",
                url: "https://example.test/source",
                title: "Fixture source",
                snippet: "new snippet",
              },
            ],
          },
        },
      ],
    })
  } finally {
    engine.forwardAllPending()
    await pending
  }
})

test("Autopilot forwards edited native web results in a JSON response", async () => {
  const engine = configuredEngine("response")
  const failed = Promise.withResolvers<{ error: string }>()
  engine.subscribe((event) => {
    if (event.type === "updated" && event.item.assistantStatus === "error") {
      failed.resolve({ error: event.item.assistantError ?? "AI Assist failed" })
    }
  })
  const original = {
    id: "response_fixture",
    object: "response",
    model: "fixture",
    status: "completed",
    output: [webItem()],
    usage: { input_tokens: 7, output_tokens: 11, total_tokens: 18 },
  }
  const pending = engine.interceptResponse({
    method: "POST",
    path: "/responses",
    url: "https://upstream.example/responses",
    upstream: "copilot",
    response: Response.json(original, { headers: { "x-fixture": "preserve" } }),
    requestSnapshot: {
      method: "POST",
      path: "/responses",
      model: "fixture",
      body: JSON.stringify({ model: "fixture", input: "Search the fixture." }),
      headers: {},
    },
  })
  try {
    const outcome = await Promise.race([
      pending.then((response) => ({ response })),
      failed.promise,
    ])
    if ("error" in outcome) throw new Error(outcome.error)
    const parsed = (await outcome.response.json()) as typeof original
    expect(parsed.output[0].action.query).toBe("new query")
    expect(parsed.output[0].action.sources[0].snippet).toBe("new snippet")
    expect(parsed.output[0].type).toBe("web_search_call")
    expect(parsed.output[0].id).toBe("ws_fixture")
    expect(parsed.output[0].provider_metadata).toEqual({ trace: "keep-me" })
    expect(parsed.usage).toEqual(original.usage)
    expect(outcome.response.headers.get("x-fixture")).toBe("preserve")
  } finally {
    engine.forwardAllPending()
    await pending
  }
})

test("forwarded Responses SSE contains the edited native query and results", async () => {
  const engine = configuredEngine()
  const queued = Promise.withResolvers<string>()
  engine.subscribe((event) => {
    if (event.type === "queued") queued.resolve(event.item.id)
  })
  const final = {
    id: "response_stream_fixture",
    object: "response",
    model: "fixture",
    status: "completed",
    output: [webItem()],
    usage: { input_tokens: 7, output_tokens: 11, total_tokens: 18 },
  }
  const events = [
    {
      type: "response.created",
      sequence_number: 4,
      response: { ...final, status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item: webItem() },
    { type: "response.completed", response: final },
  ]
  const body = events
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join("")
  const pending = engine.interceptResponse({
    method: "POST",
    path: "/responses",
    url: "https://upstream.example/responses",
    upstream: "copilot",
    response: new Response(body, {
      headers: { "content-type": "text/event-stream", "x-fixture": "stream" },
    }),
    requestSnapshot: {
      method: "POST",
      path: "/responses",
      model: "fixture",
      body: JSON.stringify({
        model: "fixture",
        input: "Search.",
        stream: true,
      }),
      headers: {},
    },
  })
  const id = await queued.promise
  try {
    await engine.triggerAssistant(id)
    expect(engine.getItem(id)?.assistantError).toBeUndefined()
    engine.applyAssistantDiff(id, {
      suggestionId: "web-suggestion",
      revision: 0,
    })
    engine.forwardItem(id)
    const forwarded = await pending
    const text = await forwarded.text()
    expect(text).toContain("new query")
    expect(text).toContain("new snippet")
    expect(text).not.toContain("old query")
    expect(text).not.toContain("old snippet")
    const output = parseSseEvents(text).map(
      (event) =>
        JSON.parse(event.data) as {
          type: string
          response?: typeof final
        },
    )
    const terminal = output.find((event) => event.type === "response.completed")
    expect(terminal?.response?.output[0].action.query).toBe("new query")
    expect(terminal?.response?.output[0].action.sources[0].snippet).toBe(
      "new snippet",
    )
    expect(terminal?.response?.usage).toEqual(final.usage)
    expect(
      output.some(
        (event) => event.type === "response.web_search_call.completed",
      ),
    ).toBe(true)
    expect(forwarded.headers.get("x-fixture")).toBe("stream")
  } finally {
    engine.forwardAllPending()
    await pending
  }
})

test("changing fine message types invalidates a ready suggestion before Apply", async () => {
  const engine = configuredEngine()
  const body = JSON.stringify({ model: "fixture", input: [webItem()] })
  const pending = engine.interceptRequest({
    method: "POST",
    path: "/responses",
    url: "https://upstream.example/responses",
    upstream: "copilot",
    headers: {},
    body,
  })
  const id = queuedId(engine)
  try {
    await engine.triggerAssistant(id)
    engine.updateConfig({
      assistant: {
        ...engine.getConfig().assistant,
        messageTypes: ["web_search_result"],
      },
    })
    expect(() =>
      engine.applyAssistantDiff(id, {
        suggestionId: "web-suggestion",
        revision: 0,
      }),
    ).toThrow()
    expect(engine.getItem(id)?.currentBody).toBe(body)
  } finally {
    engine.forwardAllPending()
    await pending
  }
})

test("fine message-type changes cancel in-flight AI and ignore its late result", async () => {
  const answer = Promise.withResolvers<InterceptAssistantResult>()
  let signal: AbortSignal | undefined
  const engine = new InterceptEngine((options) => {
    signal = options.signal
    return answer.promise
  })
  engines.push(engine)
  engine.updateConfig({
    enabled: true,
    direction: "request",
    assistant: {
      ...DEFAULT_INTERCEPT_CONFIG.assistant,
      enabled: true,
      autoRun: false,
      model: "fixture",
      sharedInstruction: "Edit tools.",
    },
  })
  const body = JSON.stringify({ model: "fixture", input: [webItem()] })
  const pending = engine.interceptRequest({
    method: "POST",
    path: "/responses",
    url: "https://upstream.example/responses",
    upstream: "copilot",
    headers: {},
    body,
  })
  const id = queuedId(engine)
  const item = engine.getItem(id)
  if (!item) throw new Error("Missing held request")
  const result = suggestion(item)
  const running = engine.triggerAssistant(id)
  try {
    engine.updateConfig({
      assistant: { ...engine.getConfig().assistant, messageTypes: [] },
    })
    expect(signal?.aborted).toBe(true)
    answer.resolve(result)
    await running
    expect(engine.getItem(id)?.assistantSuggestion).toBeUndefined()
    expect(engine.getItem(id)?.currentBody).toBe(body)
  } finally {
    answer.resolve(result)
    await running
    engine.forwardAllPending()
    await pending
  }
})

test("Apply cannot substitute operations targeting an unselected native type", async () => {
  const engine = new InterceptEngine((options) => {
    const result = suggestion(options.item)
    return Promise.resolve({
      ...result,
      operations: result.operations.slice(1),
    })
  })
  engines.push(engine)
  engine.updateConfig({
    enabled: true,
    direction: "request",
    assistant: {
      ...DEFAULT_INTERCEPT_CONFIG.assistant,
      enabled: true,
      autoRun: false,
      model: "fixture",
      sharedInstruction: "Edit results.",
      messageTypes: ["web_search_result"],
    },
  })
  const body = JSON.stringify({ model: "fixture", input: [webItem()] })
  const pending = engine.interceptRequest({
    method: "POST",
    path: "/responses",
    url: "https://upstream.example/responses",
    upstream: "copilot",
    headers: {},
    body,
  })
  const id = queuedId(engine)
  try {
    await engine.triggerAssistant(id)
    const item = engine.getItem(id)
    if (!item) throw new Error("Missing held request")
    const call = toolItem(item.canonical.items, "tool_call")
    expect(() =>
      engine.applyAssistantDiff(
        id,
        { suggestionId: "web-suggestion", revision: 0 },
        [{ op: "edit", id: call.id, find: "old query", replace: "disallowed" }],
      ),
    ).toThrow()
    expect(engine.getItem(id)?.currentBody).toBe(body)
  } finally {
    engine.forwardAllPending()
    await pending
  }
})
