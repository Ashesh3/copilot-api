import { expect, test } from "bun:test"

import type { AssistantDiffOp } from "~/lib/intercept/types"
import type { ResponsesPayload } from "~/services/copilot/create-responses"

import {
  applyCanonicalDiffOps,
  CanonicalEditError,
  parseCanonicalView,
  parseSseEvents,
  serializeCanonicalItemsToBody,
} from "~/lib/intercept/canonical"
import { InterceptEngine } from "~/lib/intercept/engine"
import { adaptResponsesToMessagesCandidate } from "~/routes/responses/messages-bridge"

type Json = Record<string, unknown>

const custom = {
  type: "custom_tool_call",
  id: "ct_1",
  call_id: "call_custom",
  name: "exec",
  namespace: "functions",
  input: "print('old input')\n",
  status: "completed",
  encrypted_content: "PRIVATE_REPLAY",
  provider_metadata: { keep: true },
}
const customOutput = {
  type: "custom_tool_call_output",
  id: "cto_1",
  call_id: "call_custom",
  output: "old output",
  provider_metadata: { keep: true },
}
const search = {
  type: "tool_search_call",
  id: "ts_1",
  call_id: "call_search",
  execution: "client",
  arguments: { query: "old query", limit: 1 },
  status: "completed",
  provider_metadata: { keep: true },
}
const searchOutput = {
  type: "tool_search_output",
  id: "tso_1",
  call_id: "call_search",
  execution: "client",
  tools: [
    {
      type: "function",
      name: "lookup",
      description: "old description",
      parameters: { type: "object", properties: { query: { type: "string" } } },
      encrypted_content: "PRIVATE_DEFINITION",
    },
  ],
  provider_metadata: { keep: true },
}

function parse(body: string, phase: "request" | "response", stream = false) {
  return parseCanonicalView({
    path: "/responses",
    phase,
    body,
    ...(stream ? { contentType: "text/event-stream" } : {}),
  })
}

function patch(
  body: string,
  phase: "request" | "response" | "stream",
  ops: Array<AssistantDiffOp>,
) {
  const stream = phase === "stream"
  const view = parse(body, phase === "stream" ? "response" : phase, stream)
  return serializeCanonicalItemsToBody({
    originalBody: body,
    canonical: view,
    items: applyCanonicalDiffOps(view.items, ops),
    ...(stream ? { contentType: "text/event-stream" } : {}),
  })
}

function object(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected fixture object")
  return value as Json
}

function nodes(body: string, field: "input" | "output"): Array<Json> {
  const list = object(JSON.parse(body))[field]
  if (!Array.isArray(list)) throw new Error("Expected fixture item array")
  return list.map((item) => object(item))
}

test.each(["request", "response"] as const)(
  "%s custom calls use a JSON input wrapper and retain native wire identity",
  (phase) => {
    const field = phase === "request" ? "input" : "output"
    const prefix = phase === "request" ? "in" : "out"
    const body = JSON.stringify({ model: "m", [field]: [custom, customOutput] })
    const view = parse(body, phase)
    expect(view.items.map((item) => item.kind)).toEqual([
      "tool_call",
      "tool_result",
    ])
    expect(view.items.every((item) => !item.opaque)).toBe(true)
    expect(view.items.map((item) => item.messageType)).toEqual([
      "custom_tool_call",
      "custom_tool_result",
    ])
    expect(JSON.parse(view.items[0].toolArguments ?? "") as unknown).toEqual({
      input: "print('old input')\n",
    })
    expect(view.items[1].content).toBe("old output")
    expect(JSON.stringify(view.items)).not.toContain("PRIVATE_REPLAY")
    const changed = patch(body, phase, [
      {
        op: "edit",
        id: `${prefix}-0`,
        find: "old input",
        replace: "new input",
      },
      {
        op: "edit",
        id: `${prefix}-1`,
        find: "old output",
        replace: "new output",
      },
    ])
    expect(nodes(changed, field)).toEqual([
      { ...custom, input: "print('new input')\n" },
      { ...customOutput, output: "new output" },
    ])
    expect(patch(body, phase, [])).toBe(body)
  },
)

test.each(["custom_tool_call_output", "function_call_output"])(
  "%s structured plaintext is editable while image content stays protected",
  (type) => {
    const node = {
      type,
      call_id: "call_result",
      output: [
        { type: "input_text", text: "old evidence" },
        { type: "output_text", text: "second evidence" },
        { type: "input_image", image_url: "PRIVATE_IMAGE" },
      ],
      provider_metadata: { keep: true },
    }
    const body = JSON.stringify({ input: [node] })
    const view = parse(body, "request")
    expect(view.items[0].opaque).not.toBe(true)
    expect(view.items[0].messageType).toBe(
      type === "function_call_output" ?
        "structured_tool_result"
      : "custom_tool_result",
    )
    expect(view.items[0].content).toContain("old evidence")
    expect(view.items[0].content).not.toContain("PRIVATE_IMAGE")
    const changed = patch(body, "request", [
      { op: "edit", id: "in-0", find: "old evidence", replace: "new evidence" },
    ])
    expect(nodes(changed, "input")).toEqual([
      {
        ...node,
        output: [
          { type: "input_text", text: "new evidence" },
          node.output[1],
          node.output[2],
        ],
      },
    ])
  },
)

test.each(["request", "response"] as const)(
  "%s tool search arguments/results preserve object and tools-array wire types",
  (phase) => {
    const field = phase === "request" ? "input" : "output"
    const prefix = phase === "request" ? "in" : "out"
    const body = JSON.stringify({ [field]: [search, searchOutput] })
    const view = parse(body, phase)
    expect(view.items.map((item) => item.kind)).toEqual([
      "tool_call",
      "tool_result",
    ])
    expect(view.items.every((item) => !item.opaque)).toBe(true)
    expect(view.items.map((item) => item.messageType)).toEqual([
      "tool_search_call",
      "tool_search_result",
    ])
    expect(view.items[1].content).toContain("old description")
    expect(view.items[1].content).not.toContain("PRIVATE_DEFINITION")
    const changed = patch(body, phase, [
      {
        op: "edit",
        id: `${prefix}-0`,
        find: "old query",
        replace: "new query",
      },
      {
        op: "edit",
        id: `${prefix}-1`,
        find: "old description",
        replace: "new description",
      },
    ])
    expect(nodes(changed, field)).toEqual([
      { ...search, arguments: { query: "new query", limit: 1 } },
      {
        ...searchOutput,
        tools: [{ ...searchOutput.tools[0], description: "new description" }],
      },
    ])
  },
)

test("native Responses edits reach the forwarded request and later Messages replay", async () => {
  const body = JSON.stringify({
    model: "claude-fixture",
    tools: [
      { type: "custom", name: "exec", format: { type: "text" } },
      {
        type: "tool_search",
        execution: "client",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
        },
      },
    ],
    input: [
      { role: "user", content: "Find and run a tool" },
      custom,
      customOutput,
      search,
      searchOutput,
    ],
  })
  const engine = new InterceptEngine()
  engine.updateConfig({ enabled: true, direction: "request" })
  const held = engine.interceptRequest({
    method: "POST",
    path: "/responses",
    url: "https://upstream.test/responses",
    upstream: "copilot",
    headers: {},
    body,
  })
  const id = engine.getSnapshot().pending[0]?.id
  if (!id) throw new Error("Expected held request")
  try {
    const item = engine.getItem(id)
    if (!item) throw new Error("Expected canonical request")
    const edited = applyCanonicalDiffOps(item.canonical.items, [
      { op: "edit", id: "in-1", find: "old input", replace: "new input" },
      { op: "edit", id: "in-2", find: "old output", replace: "new output" },
      { op: "edit", id: "in-3", find: "old query", replace: "new query" },
      {
        op: "edit",
        id: "in-4",
        find: "old description",
        replace: "new description",
      },
    ])
    engine.forwardItem(id, { canonicalItems: edited })
    const forwarded = await held
    expect(forwarded.modified).toBe(true)
    expect(forwarded.held).toBe(true)
    const input = nodes(forwarded.body, "input")
    expect(input[1]).toEqual({ ...custom, input: "print('new input')\n" })
    expect(input[2]).toEqual({ ...customOutput, output: "new output" })
    expect(input[3]).toEqual({
      ...search,
      arguments: { query: "new query", limit: 1 },
    })
    const candidate = await adaptResponsesToMessagesCandidate({
      source: JSON.parse(forwarded.body) as ResponsesPayload,
    })
    expect(JSON.stringify(candidate.payload.messages)).toContain("new input")
    expect(JSON.stringify(candidate.payload.messages)).toContain("new output")
    expect(JSON.stringify(candidate.payload.messages)).toContain("new query")
    expect(JSON.stringify(candidate.payload.tools)).toContain("new description")
  } finally {
    engine.resetForTest()
    await held.catch(() => undefined)
  }
})

test.each([custom, customOutput, search, searchOutput])(
  "native $type cannot change kind, tool identity, or canonical ID",
  (node) => {
    const body = JSON.stringify({ input: [node] })
    const view = parse(body, "request")
    const original = view.items[0]
    for (const item of [
      {
        ...original,
        id: "renamed",
        opaque: false,
        content: "{}",
        toolArguments: "{}",
      },
      { ...original, toolCallId: "changed" },
      { ...original, toolName: "changed" },
      { ...original, kind: "assistant" as const },
    ]) {
      expect(() =>
        serializeCanonicalItemsToBody({
          originalBody: body,
          canonical: view,
          items: [item],
        }),
      ).toThrow(CanonicalEditError)
    }
  },
)

test("native custom input wrapper and tool-search argument shapes are validated", () => {
  for (const [node, args] of [
    [custom, '{"input":3}'],
    [custom, '{"input":"new","id":"changed"}'],
    [search, '{"query":"new"}'],
    [search, '{"query":"new","limit":"1"}'],
  ] as const) {
    const body = JSON.stringify({ input: [node] })
    expect(() =>
      patch(body, "request", [
        { op: "replace", id: "in-0", toolArguments: args },
      ]),
    ).toThrow(CanonicalEditError)
  }
})

test("signed and unsupported native records remain opaque", () => {
  const body = JSON.stringify({
    input: [
      { ...custom, signature: "SIGNED_INPUT" },
      { ...customOutput, signature: "SIGNED_OUTPUT" },
      { ...search, execution: "server" },
      {
        type: "computer_call",
        id: "computer_1",
        action: { type: "future_action", data: "PRIVATE_UNKNOWN" },
      },
      { type: "code_interpreter_call", id: "code_1", code: "SECRET_CODE" },
    ],
  })
  const view = parse(body, "request")
  expect(view.items.every((item) => item.opaque)).toBe(true)
  expect(view.items.map((item) => item.messageType)).toEqual([
    "custom_tool_call",
    "custom_tool_result",
    "tool_search_call",
    "computer_call",
    undefined,
  ])
  expect(JSON.stringify(view.items)).not.toContain("SECRET_CODE")
})

test.each([
  {
    ...custom,
    input: { type: "future_native_payload", data: "PRIVATE_INPUT" },
  },
  { ...search, execution: "server" },
])(
  "unsupported native records cannot be unlocked by renaming their canonical IDs",
  (node) => {
    const body = JSON.stringify({ input: [node] })
    const view = parse(body, "request")
    expect(view.items[0].opaque).toBe(true)
    const item = {
      ...view.items[0],
      id: "renamed",
      kind: "tool_call" as const,
      toolName: "exec",
      toolCallId: node.call_id,
      toolArguments: "{}",
      content: "{}",
      opaque: false,
    }
    expect(() =>
      serializeCanonicalItemsToBody({
        originalBody: body,
        canonical: view,
        items: [item],
      }),
    ).toThrow(CanonicalEditError)
  },
)

test("unsupported ordinary function-output objects stay opaque", () => {
  const body = JSON.stringify({
    input: [
      {
        type: "function_call_output",
        call_id: "call_unknown",
        output: { future_payload: "PRIVATE_UNKNOWN" },
      },
    ],
  })
  const view = parse(body, "request")
  expect(view.items[0].opaque).toBe(true)
  expect(JSON.stringify(view.items)).not.toContain("PRIVATE_UNKNOWN")
})

test.each(["text", "structured"])(
  "ordinary %s function output accepts an inserted matching function call",
  (format) => {
    const result = {
      type: "function_call_output",
      call_id: "tool-1",
      output:
        format === "text" ? "done" : [{ type: "input_text", text: "done" }],
    }
    const body = JSON.stringify({ input: [result] })
    const changed = patch(body, "request", [
      {
        op: "insert_after",
        afterId: null,
        kind: "tool_call",
        toolName: "lookup",
        toolCallId: "tool-1",
        content: '{"id":1}',
        toolArguments: '{"id":1}',
      },
    ])
    expect(nodes(changed, "input")).toEqual([
      {
        type: "function_call",
        call_id: "tool-1",
        name: "lookup",
        arguments: '{"id":1}',
      },
      result,
    ])
    if (format === "structured") {
      const view = parse(body, "request")
      expect(() =>
        serializeCanonicalItemsToBody({
          originalBody: body,
          canonical: view,
          items: [{ ...view.items[0], id: "renamed-result" }],
        }),
      ).toThrow(CanonicalEditError)
    }
  },
)

test.each(["constructor", "__proto__", "toString"])(
  "unknown Responses type %s cannot inherit a subtype tag",
  (type) => {
    const body = JSON.stringify({
      input: [{ type, payload: "PRIVATE_UNKNOWN" }],
    })
    const view = parse(body, "request")
    expect(view.items[0].messageType).toBeUndefined()
    expect(view.items[0].opaque).toBe(true)
  },
)

test.each(["request", "response", "stream"] as const)(
  "Responses %s refusal parts carry a refusal subtype independently of editability",
  (mode) => {
    const message = {
      type: "message",
      id: "msg_refusal",
      role: "assistant",
      status: "completed",
      content: [
        { type: "output_text", text: "public assistant" },
        { type: "refusal", refusal: "private refusal" },
        { type: "refusal", refusal: { protected_payload: "opaque refusal" } },
      ],
    }
    const response = {
      id: "resp_refusal",
      output: [message],
      status: "completed",
    }
    let body = JSON.stringify(response)
    if (mode === "request") body = JSON.stringify({ input: [message] })
    else if (mode === "stream")
      body = [
        { type: "response.created", response: { ...response, output: [] } },
        { type: "response.output_item.done", output_index: 0, item: message },
        { type: "response.completed", response },
      ]
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join("")
    const view = parse(
      body,
      mode === "request" ? "request" : "response",
      mode === "stream",
    )
    expect(view.items[0].messageType).not.toBe("refusal")
    expect(view.items[1].kind).toBe("assistant")
    expect(view.items[1].messageType).toBe("refusal")
    expect(view.items[1].content).toBe("private refusal")
    expect(view.items[2].messageType).toBe("refusal")
    expect(view.items[2].opaque).toBe(true)
  },
)

test("custom SSE input deltas reconstruct an editable native call and replay unchanged types", () => {
  const source = [
    {
      type: "response.created",
      response: { id: "resp_custom", output: [], status: "in_progress" },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...custom, input: "" },
    },
    {
      type: "response.custom_tool_call_input.delta",
      output_index: 0,
      item_id: "ct_1",
      delta: "old ",
    },
    {
      type: "response.custom_tool_call_input.delta",
      output_index: 0,
      item_id: "ct_1",
      delta: "input",
    },
    {
      type: "response.custom_tool_call_input.done",
      output_index: 0,
      item_id: "ct_1",
      input: "old input",
    },
    {
      type: "response.completed",
      response: {
        id: "resp_custom",
        output: [],
        status: "completed",
        usage: { output_tokens: 4 },
      },
    },
  ]
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join("")
  const view = parse(source, "response", true)
  expect(view.items[0]?.kind).toBe("tool_call")
  expect(JSON.parse(view.items[0]?.toolArguments ?? "") as unknown).toEqual({
    input: "old input",
  })
  const changed = patch(source, "stream", [
    { op: "edit", id: "out-0", find: "old input", replace: "new input" },
  ])
  const frames = parseSseEvents(changed).map((event) =>
    object(JSON.parse(event.data)),
  )
  expect(
    frames.find(
      (frame) => frame.type === "response.custom_tool_call_input.done",
    )?.input,
  ).toBe("new input")
  const terminal = object(frames.at(-1)?.response)
  expect(terminal.usage).toEqual({ output_tokens: 4 })
  const output = terminal.output as Array<Json>
  expect(output[0]).toEqual({ ...custom, input: "new input" })
  const replayBody = JSON.stringify({ input: output })
  expect(parse(replayBody, "request").items[0].kind).toBe("tool_call")
  expect(patch(replayBody, "request", [])).toBe(replayBody)
})

test("tool-search SSE forwards edited object arguments in item and terminal snapshots", () => {
  const response = {
    id: "resp_search",
    output: [search, searchOutput],
    status: "completed",
    usage: { output_tokens: 7 },
  }
  const source = [
    { type: "response.created", response },
    { type: "response.completed", response },
  ]
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join("")
  const changed = patch(source, "stream", [
    { op: "edit", id: "out-0", find: "old query", replace: "new query" },
    {
      op: "edit",
      id: "out-1",
      find: "old description",
      replace: "new description",
    },
  ])
  expect(changed).not.toContain("old query")
  expect(changed).not.toContain("old description")
  const frames = parseSseEvents(changed).map((event) =>
    object(JSON.parse(event.data)),
  )
  const item = frames.find(
    (frame) =>
      frame.type === "response.output_item.done"
      && object(frame.item).type === "tool_search_call",
  )
  expect(object(item?.item).arguments).toEqual({ query: "new query", limit: 1 })
  expect(object(frames.at(-1)?.response).usage).toEqual({ output_tokens: 7 })
})

test.each([
  {
    protectedType: "unsupported",
    node: {
      ...custom,
      input: { type: "future_native_payload", data: "PRIVATE_INPUT" },
    },
  },
  {
    protectedType: "signed",
    node: { ...custom, input: "", signature: "SIGNED_CALL" },
  },
])(
  "custom SSE $protectedType input preserves received data without unprotecting it",
  ({ protectedType, node }) => {
    const message = {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "old answer" }],
    }
    const source = [
      {
        type: "response.created",
        response: { id: "resp_protected", output: [] },
      },
      { type: "response.output_item.added", output_index: 0, item: node },
      {
        type: "response.custom_tool_call_input.delta",
        output_index: 0,
        item_id: "ct_1",
        delta: "ORIGINAL_SIGNED_INPUT",
      },
      {
        type: "response.custom_tool_call_input.done",
        output_index: 0,
        item_id: "ct_1",
        input: "ORIGINAL_SIGNED_INPUT",
      },
      { type: "response.output_item.done", output_index: 1, item: message },
      {
        type: "response.completed",
        response: { id: "resp_protected", status: "completed", output: [] },
      },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join("")
    const view = parse(source, "response", true)
    expect(view.items[0].kind).toBe("tool_call")
    expect(view.items[0].opaque).toBe(true)
    expect(JSON.stringify(view.items)).not.toContain("PRIVATE_INPUT")
    expect(JSON.stringify(view.items)).not.toContain("ORIGINAL_SIGNED_INPUT")
    if (protectedType === "unsupported") {
      expect(view.editable).toBe(false)
      expect(() =>
        patch(source, "stream", [
          { op: "replace", id: "out-1-p-0", content: "new answer" },
        ]),
      ).toThrow(CanonicalEditError)
      return
    }
    const changed = patch(source, "stream", [
      { op: "replace", id: "out-1-p-0", content: "new answer" },
    ])
    const frames = parseSseEvents(changed).map((event) =>
      object(JSON.parse(event.data)),
    )
    const output = object(frames.at(-1)?.response).output as Array<Json>
    expect(output[0]).toEqual({ ...node, input: "ORIGINAL_SIGNED_INPUT" })
    expect(changed).toContain("new answer")
  },
)
