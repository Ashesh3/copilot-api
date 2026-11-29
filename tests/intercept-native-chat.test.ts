import { expect, test } from "bun:test"

import type { AssistantDiffOp, CanonicalView } from "~/lib/intercept/types"

import {
  applyCanonicalDiffOps,
  parseCanonicalView,
  parseSseEvents,
  serializeCanonicalItemsToBody,
} from "~/lib/intercept/canonical"

function parse(body: string, phase: "request" | "response" = "request") {
  return parseCanonicalView({ path: "/chat/completions", phase, body })
}

function change(
  body: string,
  view: CanonicalView,
  operations: Array<AssistantDiffOp>,
) {
  return serializeCanonicalItemsToBody({
    originalBody: body,
    canonical: view,
    items: applyCanonicalDiffOps(view.items, operations),
  })
}

function customRequest(extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    model: "fixture",
    messages: [
      {
        role: "assistant",
        content: "Keep the message.",
        tool_calls: [
          {
            id: "custom-1",
            type: "custom",
            custom: {
              name: "edit_text",
              input: "old raw text",
              namespace: "keep",
            },
            provider_trace: "unchanged",
            ...extra,
          },
        ],
      },
    ],
  })
}

test("Chat custom calls expose a JSON input projection and keep their native wire type", () => {
  const body = customRequest()
  const view = parse(body)
  const call = view.items.find((item) => item.kind === "tool_call")
  expect(call?.opaque).not.toBe(true)
  expect(JSON.parse(call?.toolArguments ?? "null")).toEqual({
    input: "old raw text",
  })
  const changed = change(body, view, [
    {
      op: "edit",
      id: "msg-0-tc-0",
      find: "old raw text",
      replace: "new raw text",
    },
  ])
  const output = JSON.parse(changed) as {
    messages: Array<{ tool_calls: Array<Record<string, unknown>> }>
  }
  expect(output.messages[0].tool_calls[0]).toEqual({
    id: "custom-1",
    type: "custom",
    custom: { name: "edit_text", input: "new raw text", namespace: "keep" },
    provider_trace: "unchanged",
  })
  expect(change(body, view, [])).toBe(body)
})

test("Chat custom names write back to custom.name rather than a function wrapper", () => {
  const body = customRequest()
  const output = JSON.parse(
    change(body, parse(body), [
      { op: "replace", id: "msg-0-tc-0", toolName: "edit_other" },
    ]),
  ) as {
    messages: Array<{
      tool_calls: Array<{
        type: string
        custom: { name: string; input: string }
        function?: unknown
      }>
    }>
  }
  expect(output.messages[0].tool_calls[0].custom.name).toBe("edit_other")
  expect(output.messages[0].tool_calls[0].custom.input).toBe("old raw text")
  expect(output.messages[0].tool_calls[0].function).toBeUndefined()
})

test("Chat custom results use the nearest preceding invocation type when IDs are reused", () => {
  const body = JSON.stringify({
    model: "fixture",
    messages: [
      {
        role: "assistant",
        tool_calls: [
          {
            id: "reused",
            type: "custom",
            custom: { name: "edit_text", input: "first" },
          },
        ],
      },
      { role: "tool", tool_call_id: "reused", content: "custom result" },
      {
        role: "assistant",
        tool_calls: [
          {
            id: "reused",
            type: "function",
            function: { name: "read", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "reused", content: "function result" },
    ],
  })
  const results = parse(body).items.filter(
    (item) => item.kind === "tool_result",
  )
  expect(results.map((item) => item.messageType)).toEqual([
    "custom_tool_result",
    undefined,
  ])
})

test("Chat JSON history recognizes an unambiguous custom payload without an optional discriminator", () => {
  const body = customRequest().replace('"type":"custom",', "")
  const original = JSON.parse(body) as {
    messages: Array<unknown>
    model: string
  }
  original.messages.push({
    role: "tool",
    tool_call_id: "custom-1",
    content: "custom-only result",
  })
  const source = JSON.stringify(original)
  const view = parse(source)
  expect(
    view.items.find((item) => item.kind === "tool_call")?.messageType,
  ).toBe("custom_tool_call")
  expect(
    view.items.find((item) => item.kind === "tool_result")?.messageType,
  ).toBe("custom_tool_result")
  const updated = JSON.parse(
    change(source, view, [
      {
        op: "edit",
        id: "msg-0-tc-0",
        find: "old raw text",
        replace: "new raw text",
      },
    ]),
  ) as {
    messages: Array<{
      tool_calls?: Array<{ custom: { input: string }; function?: unknown }>
    }>
  }
  expect(updated.messages[0].tool_calls?.[0].custom.input).toBe("new raw text")
  expect(updated.messages[0].tool_calls?.[0].function).toBeUndefined()
})

test("Chat custom input rejects non-string or invented wrapper fields", () => {
  const body = customRequest()
  const view = parse(body)
  for (const input of [
    '{"input":12}',
    '{"other":"text"}',
    '{"input":"text","extra":true}',
  ]) {
    expect(() =>
      change(body, view, [
        { op: "replace", id: "msg-0-tc-0", toolArguments: input },
      ]),
    ).toThrow()
  }
})

test("Chat signed custom calls remain protected while adjacent text can change", () => {
  const body = customRequest({ signature: "SIGNED" })
  const view = parse(body)
  expect(view.items.find((item) => item.kind === "tool_call")?.opaque).toBe(
    true,
  )
  expect(() =>
    change(body, view, [
      { op: "replace", id: "msg-0-tc-0", toolArguments: '{"input":"new"}' },
    ]),
  ).toThrow()
  const output = JSON.parse(
    change(body, view, [
      { op: "replace", id: "msg-0", content: "Edited message." },
    ]),
  ) as {
    messages: Array<{ tool_calls: Array<unknown> }>
  }
  expect(output.messages[0].tool_calls[0]).toEqual({
    id: "custom-1",
    type: "custom",
    signature: "SIGNED",
    custom: { name: "edit_text", input: "old raw text", namespace: "keep" },
    provider_trace: "unchanged",
  })
})

test("renaming a Chat custom canonical ID cannot silently convert it into a function call", () => {
  const body = customRequest()
  const view = parse(body)
  expect(() =>
    serializeCanonicalItemsToBody({
      originalBody: body,
      canonical: view,
      items: view.items.map((item) =>
        item.kind === "tool_call" ? { ...item, id: "renamed" } : item,
      ),
    }),
  ).toThrow()
})

function streamBody(type = "custom") {
  const firstCall =
    type === "custom" ?
      {
        index: 0,
        id: "custom-stream",
        type,
        custom: { name: "edit_text", input: "old ", namespace: "keep" },
        provider_trace: "unchanged",
      }
    : { index: 0, id: "unknown", type, payload: { secret: "keep" } }
  const chunks = [
    {
      index: 0,
      delta: { role: "assistant", tool_calls: [firstCall] },
      finish_reason: null,
    },
    {
      index: 0,
      delta: { tool_calls: [{ index: 0, custom: { input: "raw text" } }] },
      finish_reason: null,
    },
    { index: 0, delta: {}, finish_reason: "tool_calls" },
  ]
  return (
    chunks
      .map(
        (choice) =>
          `data: ${JSON.stringify({ id: "chat-stream", object: "chat.completion.chunk", model: "fixture", choices: [choice] })}\n\n`,
      )
      .join("") + "data: [DONE]\n\n"
  )
}

test("Chat custom streaming joins raw input deltas and forwards only the edited custom payload", () => {
  const body = streamBody()
  const view = parse(body, "response")
  expect(view.editable).toBe(true)
  expect(
    JSON.parse(
      view.items.find((item) => item.kind === "tool_call")?.toolArguments
        ?? "null",
    ),
  ).toEqual({ input: "old raw text" })
  const changed = change(body, view, [
    {
      op: "edit",
      id: "out-0-tc-0",
      find: "old raw text",
      replace: "new raw text",
    },
  ])
  const events = parseSseEvents(changed).filter(
    (event) => event.data !== "[DONE]",
  )
  const calls = events.flatMap((event) => {
    const data = JSON.parse(event.data) as {
      choices?: Array<{
        delta?: { tool_calls?: Array<Record<string, unknown>> }
      }>
    }
    return (
      data.choices?.flatMap((choice) => choice.delta?.tool_calls ?? []) ?? []
    )
  })
  expect(calls).toEqual([
    {
      index: 0,
      id: "custom-stream",
      type: "custom",
      custom: { name: "edit_text", input: "new raw text", namespace: "keep" },
      provider_trace: "unchanged",
    },
  ])
})

test("unrecognized Chat tool-call stream variants remain read-only rather than being rebuilt as functions", () => {
  const view = parse(streamBody("future_tool_call"), "response")
  expect(view.editable).toBe(false)
  expect(view.readOnlyReason).toBeString()
})

test("Chat custom stream payload identifies an omitted optional call type", () => {
  const body = streamBody().replace('"type":"custom",', "")
  const view = parse(body, "response")
  expect(view.editable).toBe(true)
  expect(
    view.items.find((item) => item.kind === "tool_call")?.toolArguments,
  ).toContain("old raw text")
  expect(
    JSON.parse(
      view.items.find((item) => item.kind === "tool_call")?.toolArguments
        ?? "null",
    ),
  ).toEqual({ input: "old raw text" })
  const changed = change(body, view, [
    {
      op: "edit",
      id: "out-0-tc-0",
      find: "old raw text",
      replace: "new raw text",
    },
  ])
  const updated = parse(changed, "response").items.find(
    (item) => item.kind === "tool_call",
  )
  expect(JSON.parse(updated?.toolArguments ?? "null")).toEqual({
    input: "new raw text",
  })
})

test("Chat conflicting native tool payloads and changing invocation IDs disable structured stream edits", () => {
  const original = streamBody()
  for (const body of [
    original.replace('"type":"custom"', '"type":"function"'),
    original.replace(
      '"custom":{"name":"edit_text"',
      '"function":{"name":"conflict"},"custom":{"name":"edit_text"',
    ),
    original.replace(
      '"index":0,"custom":{"input":"raw text"}',
      '"index":0,"id":"different-call","custom":{"input":"raw text"}',
    ),
  ]) {
    const view = parse(body, "response")
    expect(view.editable).toBe(false)
    expect(view.readOnlyReason).toBeString()
  }
})

test("Chat streams with unsupported binary delta fields stay read-only", () => {
  const chunks = [
    {
      index: 0,
      delta: {
        role: "assistant",
        content: "Keep text",
        audio: { data: "BINARY" },
      },
      finish_reason: null,
    },
    { index: 0, delta: {}, finish_reason: "stop" },
  ]
  const body =
    chunks
      .map(
        (choice) =>
          `data: ${JSON.stringify({ id: "audio-stream", choices: [choice] })}\n\n`,
      )
      .join("") + "data: [DONE]\n\n"
  expect(parse(body, "response").editable).toBe(false)
})

test("Chat malformed native tool containers and non-text fields cannot disappear during reconstruction", () => {
  const original = streamBody()
  for (const body of [
    original.replace('"custom":{"input":"raw text"}', '"custom":"raw text"'),
    original.replace('"custom":{"input":"raw text"}', '"custom":["raw text"]'),
    original.replace(
      '"custom":{"input":"raw text"}',
      '"custom":{"input":null}',
    ),
    original.replace('"name":"edit_text"', '"name":{"text":"edit_text"}'),
    original.replace('"id":"custom-stream"', '"id":42'),
    original.replace('"type":"custom"', '"type":42'),
  ]) {
    expect(parse(body, "response").editable).toBe(false)
  }
})

test("Chat non-string function argument deltas do not silently become empty strings", () => {
  const chunks = [
    {
      index: 0,
      delta: {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "function-1",
            type: "function",
            function: { name: "read", arguments: { path: "keep" } },
          },
        ],
      },
      finish_reason: null,
    },
    { index: 0, delta: {}, finish_reason: "tool_calls" },
  ]
  const body =
    chunks
      .map(
        (choice) =>
          `data: ${JSON.stringify({ id: "object-arguments", choices: [choice] })}\n\n`,
      )
      .join("") + "data: [DONE]\n\n"
  expect(parse(body, "response").editable).toBe(false)
})

test("Chat refusal-only replies edit the refusal field and do not fabricate normal content", () => {
  const body = JSON.stringify({
    id: "chat-refusal",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          refusal: "old refusal",
          metadata: { keep: true },
        },
        finish_reason: "stop",
      },
    ],
  })
  const view = parse(body, "response")
  expect(view.items.map((item) => item.content)).toEqual(["old refusal"])
  const changed = change(body, view, [
    { op: "replace", id: "out-0-refusal", content: "new refusal" },
  ])
  const output = JSON.parse(changed) as {
    choices: Array<{ message: Record<string, unknown> }>
  }
  expect(output.choices[0].message).toEqual({
    role: "assistant",
    content: null,
    refusal: "new refusal",
    metadata: { keep: true },
  })
  const removed = JSON.parse(
    change(body, view, [{ op: "delete", id: "out-0-refusal" }]),
  ) as typeof output
  expect(removed.choices[0].message.refusal).toBeUndefined()
})

test("Chat refusal streams keep edits in refusal deltas", () => {
  const parts = [
    {
      index: 0,
      delta: { role: "assistant", refusal: "old " },
      finish_reason: null,
    },
    { index: 0, delta: { refusal: "refusal" }, finish_reason: null },
    { index: 0, delta: {}, finish_reason: "stop" },
  ]
  const body =
    parts
      .map(
        (choice) =>
          `data: ${JSON.stringify({ id: "chat-refusal-stream", choices: [choice] })}\n\n`,
      )
      .join("") + "data: [DONE]\n\n"
  const view = parse(body, "response")
  const changed = change(body, view, [
    { op: "replace", id: "out-0-refusal", content: "new refusal" },
  ])
  expect(changed).toContain('"refusal":"new refusal"')
  expect(changed).not.toContain('"content":"new refusal"')
  expect(parse(changed, "response").items[0].content).toBe("new refusal")
})
