import { afterEach, beforeEach, expect, test } from "bun:test"

import type {
  InterceptAssistantConfig,
  InterceptPendingItem,
} from "~/lib/intercept/types"
import type { Model } from "~/services/copilot/get-models"

import {
  buildAssistantPrompt,
  runInterceptAssistant,
} from "~/lib/intercept/assistant"
import {
  AssistantSessionCache,
  itemCacheKeys,
} from "~/lib/intercept/assistant-cache"
import {
  parseCanonicalView,
  serializeCanonicalItemsToBody,
} from "~/lib/intercept/canonical"
import { InterceptEngine } from "~/lib/intercept/engine"
import { DEFAULT_INTERCEPT_CONFIG } from "~/lib/intercept/types"
import { setModelFallbackConfigForTest } from "~/lib/model-fallback-config"
import { setModelRedirectsForTest } from "~/lib/model-redirect"
import { state } from "~/lib/state"

import {
  seedProtocolDatabase,
  useProtocolDatabase,
} from "./helpers/protocol-database"

useProtocolDatabase()
const originalFetch = globalThis.fetch
const originalState = { ...state }
const prompts: Array<string> = []
const replies: Array<string> = []

const reviewer: Model = {
  id: "type-reviewer",
  name: "type-reviewer",
  object: "model",
  preview: false,
  vendor: "openai",
  version: "fixture",
  model_picker_enabled: true,
  supported_endpoints: ["/responses"],
  capabilities: {
    family: "gpt",
    limits: { max_output_tokens: 8192 },
    object: "model_capabilities",
    supports: {},
    tokenizer: "o200k_base",
    type: "chat",
  },
}

function listModel() {
  state.models = { object: "list", data: [reviewer] }
}

beforeEach(async () => {
  prompts.length = 0
  replies.length = 0
  Object.assign(state, {
    accountType: "individual",
    copilotToken: "type-test-token",
    githubToken: "type-test-github",
    isMultiToken: false,
    manualApprove: false,
    apiKeyAuth: undefined,
  })
  listModel()
  setModelRedirectsForTest([])
  setModelFallbackConfigForTest(null)
  await seedProtocolDatabase()
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    if (typeof init?.body !== "string")
      throw new Error("Unexpected fetch without inference body")
    const body = JSON.parse(init.body) as { model: string; input: unknown }
    prompts.push(JSON.stringify(body.input))
    return Promise.resolve(
      Response.json({
        id: "response_types",
        object: "response",
        created_at: 1,
        model: body.model,
        status: "completed",
        output: [
          {
            type: "message",
            id: "message_types",
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text:
                  replies.shift() ?? '{"summary":"No change.","operations":[]}',
                annotations: [],
              },
            ],
          },
        ],
        usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
      }),
    )
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
  Object.assign(state, originalState)
  setModelRedirectsForTest([])
  setModelFallbackConfigForTest(null)
})

function held(): InterceptPendingItem {
  const body = JSON.stringify({
    model: "client-model",
    input: [
      {
        type: "web_search_call",
        id: "ws_types",
        status: "completed",
        action: {
          type: "search",
          query: "native-query-only",
          sources: [
            {
              type: "url",
              url: "https://example.test",
              snippet: "native-result-only",
            },
          ],
        },
      },
      {
        type: "function_call",
        id: "fc_types",
        call_id: "call_types",
        name: "read_plain",
        arguments: '{"path":"function-only"}',
      },
    ],
  })
  return {
    id: "held_types",
    phase: "request",
    status: "pending",
    createdAt: new Date(0).toISOString(),
    createdAtMs: 0,
    expiresAtMs: 60_000,
    modified: false,
    revision: 0,
    method: "POST",
    path: "/responses",
    url: "https://upstream.example/responses",
    upstream: "copilot",
    headers: {},
    originalBody: body,
    currentBody: body,
    sessionId: "types-session",
    canonical: parseCanonicalView({
      path: "/responses",
      phase: "request",
      body,
    }),
    assistantStatus: "idle",
  }
}

function config(
  messageTypes: InterceptAssistantConfig["messageTypes"],
): InterceptAssistantConfig {
  return {
    ...DEFAULT_INTERCEPT_CONFIG.assistant,
    enabled: true,
    model: "type-reviewer",
    reasoningEffort: "none",
    sharedInstruction: "Edit selected items only.",
    messageTypes,
  }
}

test("legacy kind selections retain Anthropic developer-to-system insertion normalization", async () => {
  const body = JSON.stringify({
    model: "client-model",
    messages: [{ role: "user", content: "hi" }],
  })
  const item = {
    ...held(),
    path: "/messages",
    originalBody: body,
    currentBody: body,
    canonical: parseCanonicalView({
      path: "/messages",
      phase: "request",
      body,
    }),
  }
  replies.push(
    JSON.stringify({
      summary: "Insert rule.",
      operations: [
        {
          op: "insert_after",
          afterId: null,
          kind: "developer",
          content: "rule",
        },
      ],
    }),
  )
  const suggestion = await runInterceptAssistant({
    item,
    config: { ...config(undefined), messageKinds: ["developer", "user"] },
  })
  const output = JSON.parse(suggestion.previewBody ?? "null") as {
    system?: unknown
  }
  expect(output.system).toBe("rule")
})

test("granular native result selection excludes native calls and ordinary functions from the model", async () => {
  replies.push(
    JSON.stringify({
      summary: "Changed result.",
      operations: [
        {
          op: "edit",
          id: "in-0-result",
          find: "native-result-only",
          replace: "changed-result",
        },
      ],
    }),
  )
  const suggestion = await runInterceptAssistant({
    item: held(),
    config: config(["web_search_result"]),
  })
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain("native-result-only")
  expect(prompts[0]).not.toContain("native-query-only")
  expect(prompts[0]).not.toContain("function-only")
  expect(suggestion.previewBody).toContain("changed-result")
  expect(suggestion.previewBody).toContain("native-query-only")
})

test("function-call selection does not implicitly include unchecked native calls or results", async () => {
  await runInterceptAssistant({ item: held(), config: config(["tool_call"]) })
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain("function-only")
  expect(prompts[0]).not.toContain("native-query-only")
  expect(prompts[0]).not.toContain("native-result-only")
})

test("explicitly empty granular selection never falls back to legacy all-kinds settings", async () => {
  const suggestion = await runInterceptAssistant({
    item: held(),
    config: config([]),
  })
  expect(prompts).toHaveLength(0)
  expect(suggestion.operations).toEqual([])
})

test("legacy kind-only settings still include their native projections", async () => {
  await runInterceptAssistant({
    item: held(),
    config: { ...config(undefined), messageKinds: ["tool_result"] },
  })
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain("native-result-only")
  expect(prompts[0]).not.toContain("native-query-only")
})

test("fine function-only selection excludes custom Chat history with an omitted discriminator", async () => {
  const body = JSON.stringify({
    model: "client-model",
    messages: [
      {
        role: "assistant",
        tool_calls: [
          {
            id: "custom-only",
            custom: { name: "edit_text", input: "private-custom-input" },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "custom-only",
        content: "private-custom-result",
      },
    ],
  })
  const item = {
    ...held(),
    path: "/chat/completions",
    originalBody: body,
    currentBody: body,
    canonical: parseCanonicalView({
      path: "/chat/completions",
      phase: "request",
      body,
    }),
  }
  await runInterceptAssistant({
    item,
    config: config(["tool_call", "tool_result"]),
  })
  expect(prompts).toHaveLength(0)
})

test("fine refusal selection protects both Responses targets and echoed request context", async () => {
  for (const type of ["assistant", "refusal"] as const) {
    prompts.length = 0
    const body = JSON.stringify({
      object: "response",
      model: "client-model",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [
            { type: "output_text", text: "ordinary-target" },
            { type: "refusal", refusal: "private-refusal-target" },
          ],
        },
      ],
    })
    const requestBody = JSON.stringify({
      model: "client-model",
      input: [
        {
          type: "message",
          role: "assistant",
          content: [
            { type: "output_text", text: "ordinary-context" },
            { type: "refusal", refusal: "private-refusal-context" },
          ],
        },
      ],
    })
    const item: InterceptPendingItem = {
      ...held(),
      phase: "response",
      originalBody: body,
      currentBody: body,
      canonical: parseCanonicalView({
        path: "/responses",
        phase: "response",
        body,
      }),
      requestContext: {
        method: "POST",
        path: "/responses",
        body: requestBody,
        canonical: parseCanonicalView({
          path: "/responses",
          phase: "request",
          body: requestBody,
        }),
      },
    }
    listModel()
    await runInterceptAssistant({ item, config: config([type]) })
    expect(prompts).toHaveLength(1)
    if (type === "assistant") {
      expect(prompts[0]).toContain("ordinary-target")
      expect(prompts[0]).toContain("ordinary-context")
      expect(prompts[0]).not.toContain("private-refusal")
    } else {
      expect(prompts[0]).toContain("private-refusal-target")
      expect(prompts[0]).toContain("private-refusal-context")
      expect(prompts[0]).not.toContain("ordinary-target")
      expect(prompts[0]).not.toContain("ordinary-context")
    }
  }
})

test("changing granular selections invalidates cached decisions even for a previously seen item", async () => {
  const cache = new AssistantSessionCache()
  await runInterceptAssistant({
    item: held(),
    config: config(["web_search_call", "web_search_result"]),
    cache,
  })
  listModel()
  replies.push(
    JSON.stringify({
      summary: "Changed query.",
      operations: [
        {
          op: "edit",
          id: "in-0",
          find: "native-query-only",
          replace: "changed-query",
        },
      ],
    }),
  )
  const suggestion = await runInterceptAssistant({
    item: held(),
    config: config(["web_search_call"]),
    cache,
  })
  expect(prompts).toHaveLength(2)
  expect(suggestion.reusedItemCount).toBe(0)
  expect(suggestion.previewBody).toContain("changed-query")
})

test("native subtype is part of cache identity and cannot be forged through structured edits", () => {
  const item = held()
  const call = item.canonical.items[0]
  const first = itemCacheKeys([{ ...call, messageType: "web_search_call" }])[0]
  const second = itemCacheKeys([
    { ...call, messageType: "custom_tool_call" },
  ])[0]
  expect(first).not.toBe(second)
  expect(() =>
    serializeCanonicalItemsToBody({
      originalBody: item.currentBody,
      canonical: item.canonical,
      items: item.canonical.items.map((entry) =>
        entry.id === call.id ?
          { ...entry, messageType: "custom_tool_call" }
        : entry,
      ),
    }),
  ).toThrow()
})

function heldPlainResult(): InterceptPendingItem {
  const body = JSON.stringify({
    model: "client-model",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "result-1",
            content: "plain result",
          },
        ],
      },
    ],
  })
  return {
    ...held(),
    path: "/messages",
    originalBody: body,
    currentBody: body,
    canonical: parseCanonicalView({
      path: "/messages",
      phase: "request",
      body,
    }),
  }
}

test("fine selection rejects a generic insertion or replacement that becomes an unchecked structured result", async () => {
  for (const replace of [false, true]) {
    const item = heldPlainResult()
    const id = item.canonical.items[0].id
    const reply = JSON.stringify({
      summary: "Changed result.",
      operations:
        replace ?
          [{ op: "replace", id, content: '{"answer":"new"}' }]
        : [
            {
              op: "insert_after",
              afterId: id,
              kind: "tool_result",
              toolCallId: "result-2",
              content: '{"answer":"new"}',
            },
          ],
    })
    // The first attempt and every correction retry repeat the same mistake.
    replies.push(reply, reply, reply, reply)
    listModel()
    const error = await runInterceptAssistant({
      item,
      config: config(["tool_result"]),
    }).catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(Error)
  }
})

test("fine selection still permits a genuinely plain generic result insertion", async () => {
  const item = heldPlainResult()
  replies.push(
    JSON.stringify({
      summary: "Inserted plain result.",
      operations: [
        {
          op: "insert_after",
          afterId: item.canonical.items[0].id,
          kind: "tool_result",
          toolCallId: "result-2",
          content: "another plain result",
        },
      ],
    }),
  )
  const suggestion = await runInterceptAssistant({
    item,
    config: config(["tool_result"]),
  })
  expect(suggestion.previewCanonical?.items).toHaveLength(2)
  expect(suggestion.previewBody).toContain("another plain result")
})

test("an ambiguous edit is sent back to the model, which corrects it", async () => {
  const body = JSON.stringify({
    model: "client-model",
    messages: [{ role: "user", content: "first foo and second foo" }],
  })
  const canonical = parseCanonicalView({
    path: "/messages",
    phase: "request",
    body,
  })
  const id = canonical.items.find((entry) => entry.kind === "user")?.id
  replies.push(
    JSON.stringify({
      summary: "Ambiguous.",
      operations: [{ op: "edit", id, find: "foo", replace: "bar" }],
    }),
    JSON.stringify({
      summary: "Unique.",
      operations: [{ op: "edit", id, find: "first foo", replace: "first bar" }],
    }),
  )
  const suggestion = await runInterceptAssistant({
    item: {
      ...held(),
      path: "/messages",
      originalBody: body,
      currentBody: body,
      canonical,
    },
    config: config(["user"]),
  })

  expect(prompts).toHaveLength(2)
  // The retry carries the rejected reply and why it was rejected.
  expect(prompts[1]).toContain("found more than once")
  expect(prompts[1]).toContain("Ambiguous.")
  expect(suggestion.summary).toBe("Unique.")
  expect(suggestion.previewBody).toContain("first bar and second foo")
})

function editCall(summary: string, find: string, replace: string): string {
  return JSON.stringify({
    summary,
    operations: [{ op: "edit", id: "in-0", find, replace }],
  })
}

test("a reply that cannot be written back is corrected; only the latest rejection is replayed", async () => {
  replies.push(
    // Valid JSON arguments, but a native web call keeps its `type`.
    editCall("Retyped.", '"type": "search"', '"type": "open_page"'),
    editCall("Missing.", "not in the call", "x"),
    editCall("Fixed.", "native-query-only", "native-query-fixed"),
  )
  const suggestion = await runInterceptAssistant({
    item: held(),
    config: config(["web_search_call"]),
  })

  expect(prompts).toHaveLength(3)
  expect(prompts[1]).toContain("structure and value types must be preserved")
  expect(prompts[1]).toContain("Retyped.")
  expect(prompts[1]).toContain("include every operation you still intend")
  expect(prompts[2]).toContain("Missing.")
  expect(prompts[2]).not.toContain("Retyped.")
  expect(suggestion.summary).toBe("Fixed.")
  expect(suggestion.previewBody).toContain("native-query-fixed")
})

test("no correction is requested once the run is aborted", async () => {
  const controller = new AbortController()
  const serve = globalThis.fetch
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    const response = await serve(...args)
    controller.abort()
    return response
  }) as typeof fetch
  replies.push("not json", '{"summary":"Late.","operations":[]}')
  const error = await runInterceptAssistant({
    item: held(),
    config: config(["web_search_call"]),
    signal: controller.signal,
  }).catch((failure: unknown) => failure)

  expect(error).toBeInstanceOf(Error)
  expect(prompts).toHaveLength(1)
})

test("only the reused change that no longer writes back is reviewed again", async () => {
  const cache = new AssistantSessionCache()
  const later = held()
  const selection = config(["web_search_call", "tool_call"])
  // The same turn before the search results arrived: no result item yet.
  const body = JSON.stringify({
    model: "client-model",
    input: [
      {
        type: "web_search_call",
        id: "ws_types",
        status: "completed",
        action: { type: "search", query: "native-query-only" },
      },
      {
        type: "function_call",
        id: "fc_types",
        call_id: "call_types",
        name: "read_plain",
        arguments: '{"path":"function-only"}',
      },
    ],
  })
  const earlier = {
    ...later,
    originalBody: body,
    currentBody: body,
    canonical: parseCanonicalView({
      path: "/responses",
      phase: "request",
      body,
    }),
  }
  const call = earlier.canonical.items[1].id
  const redact = { op: "edit", id: call, find: "only", replace: "redacted" }
  replies.push(
    JSON.stringify({
      summary: "Dropped the search, redacted the path.",
      operations: [{ op: "delete", id: "in-0" }, redact],
    }),
  )
  await runInterceptAssistant({ item: earlier, config: selection, cache })

  // Deleting the call now also drops its unselected result, so only that
  // cached deletion is stale: the model sees the call again, and the
  // function call's redaction is still reused.
  const second = await runInterceptAssistant({
    item: later,
    config: selection,
    cache,
  })
  expect(prompts).toHaveLength(2)
  expect(prompts[1]).toContain("native-query-only")
  expect(prompts[1]).not.toContain("function-only")
  expect(second.reusedItemCount).toBe(1)
  expect(second.previewBody).toContain("function-redacted")
  expect(second.previewBody).toContain("native-query-only")
})

test("a long rejected reply is replayed whole for its correction", async () => {
  replies.push(
    JSON.stringify({
      summary: "Long.",
      operations: [
        { op: "delete", id: "in-0", reason: "x".repeat(20_000) },
        { op: "delete", id: "in-9", reason: "tail-marker" },
      ],
    }),
  )
  await runInterceptAssistant({
    item: held(),
    config: config(["web_search_call"]),
  })
  expect(prompts).toHaveLength(2)
  expect(prompts[1]).toContain("Unknown item id in-9")
  expect(prompts[1]).toContain("tail-marker")
})

function documentPrompt(content: Array<unknown>): string {
  const body = JSON.stringify({
    model: "client-model",
    messages: [{ role: "user", content }],
  })
  const item = {
    ...held(),
    path: "/messages",
    originalBody: body,
    currentBody: body,
    canonical: parseCanonicalView({
      path: "/messages",
      phase: "request",
      body,
    }),
  }
  return buildAssistantPrompt({
    item,
    instruction: "Edit only the document.",
  }).user
}

test("assistant prompt distinguishes ordinary user text from identical plaintext document text", () => {
  const ordinary = { type: "text", text: "same" }
  const document = {
    type: "document",
    source: { type: "text", media_type: "text/plain", data: "same" },
  }
  const first = documentPrompt([ordinary, document])
  const second = documentPrompt([document, ordinary])
  expect(first).not.toBe(second)
  expect(first).toContain("message_type=plaintext_document")
})

test("Apply validates the resulting type before mutating a held plain result", async () => {
  const engine = new InterceptEngine((options) =>
    Promise.resolve({
      id: "type-suggestion",
      createdAt: new Date(0).toISOString(),
      model: "type-reviewer",
      summary: "Changed result.",
      operations: [
        {
          op: "replace",
          id: options.item.canonical.items[0].id,
          content: '{"answer":"new"}',
        },
      ],
      previewBody: null,
      previewCanonical: null,
      durationMs: 0,
      reusedItemCount: 0,
      reusedOperationCount: 0,
    }),
  )
  engine.updateConfig({
    enabled: true,
    direction: "request",
    assistant: { ...config(["tool_result"]), autoRun: false },
  })
  const source = heldPlainResult()
  const pending = engine.interceptRequest({
    method: "POST",
    path: "/messages",
    url: "https://upstream.example/messages",
    upstream: "copilot",
    headers: {},
    body: source.currentBody,
  })
  const id = engine.getSnapshot().pending[0].id
  try {
    await engine.triggerAssistant(id)
    expect(() =>
      engine.applyAssistantDiff(id, {
        suggestionId: "type-suggestion",
        revision: 0,
      }),
    ).toThrow()
    expect(engine.getItem(id)?.currentBody).toBe(source.currentBody)
    expect(engine.getItem(id)?.revision).toBe(0)
  } finally {
    engine.forwardAllPending()
    await pending
    engine.resetForTest()
  }
})
