import { expect, test } from "bun:test"

import {
  applyCanonicalDiffOps,
  parseCanonicalView,
  parseSseEvents,
  serializeCanonicalItemsToBody,
} from "~/lib/intercept/canonical"

type Json = Record<string, unknown>

function sse(events: Array<Json>): string {
  return events
    .map(
      (event, index) =>
        `data: ${JSON.stringify({ ...event, sequence_number: 30 + index })}\n\n`,
    )
    .join("")
}
function view(body: string) {
  return parseCanonicalView({
    path: "/responses",
    phase: "response",
    body,
    contentType: "text/event-stream",
  })
}

const custom = {
  type: "custom_tool_call",
  id: "ct_guard",
  call_id: "call_guard",
  name: "exec",
  input: "",
  status: "completed",
}

test.each([
  {
    type: "response.custom_tool_call_input.delta",
    output_index: 0,
    item_id: "ct_guard",
    delta: { unknown: "payload" },
  },
  {
    type: "response.custom_tool_call_input.done",
    output_index: 0,
    item_id: "ct_guard",
    input: { unknown: "payload" },
  },
  {
    type: "response.custom_tool_call_input.delta",
    output_index: 99,
    item_id: "ct_guard",
    delta: "lost input",
  },
  {
    type: "response.custom_tool_call_input.done",
    output_index: 0,
    item_id: "unrelated",
    input: "lost input",
  },
  {
    type: "response.custom_tool_call_input.delta",
    delta: "uncorrelated input",
  },
  {
    type: "response.custom_tool_call_input.future",
    output_index: 0,
    item_id: "ct_guard",
    payload: "unknown input state",
  },
  {
    type: "response.custom_tool_call_input.delta",
    output_index: 0,
    item_id: "ct_guard",
    delta: "input",
    signature: "SIGNED_EVENT",
  },
  {
    type: "response.custom_tool_call_input.done",
    output_index: 0,
    item_id: "ct_guard",
    input: "input",
    vendor_metadata: { protected: true },
  },
])(
  "malformed or uncorrelated custom input event makes sparse structured stream read-only: %j",
  (event) => {
    const body = sse([
      { type: "response.created", response: { id: "resp_guard", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: custom },
      event,
      {
        type: "response.completed",
        response: { id: "resp_guard", status: "completed", output: [] },
      },
    ])
    const canonical = view(body)
    expect(canonical.editable).toBe(false)
    expect(canonical.readOnlyReason).toBeString()
  },
)

const mcp = {
  type: "mcp_call",
  id: "mcp_stream",
  call_id: "call_mcp",
  name: "lookup",
  server_label: "fixture",
  arguments: '{"query":"old query"}',
  output: "old result",
  error: null,
  status: "completed",
}
const file = {
  type: "file_search_call",
  id: "file_stream",
  status: "completed",
  queries: ["old query"],
  results: [{ file_id: "file_1", text: "old evidence" }],
}
const response = {
  id: "resp_native_events",
  status: "completed",
  output: [mcp, file],
  usage: { output_tokens: 8 },
}

function nativeEvents(extra?: Json): Array<Json> {
  return [
    {
      type: "response.created",
      response: { ...response, output: [], status: "in_progress" },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...mcp, status: "in_progress", arguments: "" },
    },
    {
      type: "response.mcp_call.in_progress",
      item_id: "mcp_stream",
      output_index: 0,
    },
    {
      type: "response.mcp_call_arguments.delta",
      item_id: "mcp_stream",
      output_index: 0,
      delta: '{"query":"old query"}',
    },
    {
      type: "response.mcp_call_arguments.done",
      item_id: "mcp_stream",
      output_index: 0,
      arguments: '{"query":"old query"}',
    },
    {
      type: "response.mcp_call.completed",
      item_id: "mcp_stream",
      output_index: 0,
    },
    { type: "response.output_item.done", output_index: 0, item: mcp },
    {
      type: "response.output_item.added",
      output_index: 1,
      item: { ...file, status: "in_progress" },
    },
    {
      type: "response.file_search_call.in_progress",
      item_id: "file_stream",
      output_index: 1,
    },
    {
      type: "response.file_search_call.searching",
      item_id: "file_stream",
      output_index: 1,
    },
    {
      type: "response.file_search_call.completed",
      item_id: "file_stream",
      output_index: 1,
    },
    { type: "response.output_item.done", output_index: 1, item: file },
    ...(extra ? [extra] : []),
    { type: "response.completed", response },
  ]
}

test("MCP and file-search typed SSE lifecycles survive edits with updated argument data", () => {
  const body = sse(nativeEvents())
  const canonical = view(body)
  expect(canonical.editable).toBe(true)
  const items = applyCanonicalDiffOps(canonical.items, [
    { op: "edit", id: "out-0", find: "old query", replace: "new query" },
    {
      op: "edit",
      id: "out-0-result",
      find: "old result",
      replace: "new result",
    },
    { op: "edit", id: "out-1", find: "old query", replace: "new query" },
    {
      op: "edit",
      id: "out-1-result",
      find: "old evidence",
      replace: "new evidence",
    },
  ])
  const changed = serializeCanonicalItemsToBody({
    originalBody: body,
    canonical,
    items,
    contentType: "text/event-stream",
  })
  const frames = parseSseEvents(changed).map(
    (event) => JSON.parse(event.data) as Json,
  )
  const types = frames.map((frame) => frame.type)
  for (const type of [
    "response.mcp_call.in_progress",
    "response.mcp_call_arguments.delta",
    "response.mcp_call_arguments.done",
    "response.mcp_call.completed",
    "response.file_search_call.in_progress",
    "response.file_search_call.searching",
    "response.file_search_call.completed",
  ])
    expect(types).toContain(type)
  expect(
    frames.find((frame) => frame.type === "response.mcp_call_arguments.delta")
      ?.delta,
  ).toBe('{"query":"new query"}')
  expect(
    frames.find((frame) => frame.type === "response.mcp_call_arguments.done")
      ?.arguments,
  ).toBe('{"query":"new query"}')
  expect(changed).not.toContain("old query")
  expect(changed).not.toContain("old result")
  expect(changed).not.toContain("old evidence")
  expect((frames.at(-1)?.response as Json).usage).toEqual({ output_tokens: 8 })
})

test.each([
  {
    type: "response.mcp_call.future",
    output_index: 0,
    item_id: "mcp_stream",
    payload: "future state",
  },
  {
    type: "response.file_search_call.future",
    output_index: 1,
    item_id: "file_stream",
    payload: "future state",
  },
  {
    type: "response.mcp_call_arguments.done",
    output_index: 0,
    item_id: "mcp_stream",
    arguments: '{"query":"old query"}',
    signature: "SIGNED_EVENT",
  },
])(
  "unsupported native stream frames are read-only rather than silently discarded: %j",
  (event) => {
    const canonical = view(sse(nativeEvents(event)))
    expect(canonical.editable).toBe(false)
    expect(canonical.readOnlyReason).toBeString()
  },
)

test.each(["failed", "incomplete"])(
  "file-search observed searching stage with %s terminal item is not silently discarded",
  (status) => {
    const item = { ...file, status }
    const body = sse([
      {
        type: "response.created",
        response: { id: "resp_failed_search", output: [] },
      },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...item, status: "in_progress" },
      },
      {
        type: "response.file_search_call.in_progress",
        item_id: "file_stream",
        output_index: 0,
      },
      {
        type: "response.file_search_call.searching",
        item_id: "file_stream",
        output_index: 0,
      },
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: {
          id: "resp_failed_search",
          status: "completed",
          output: [item],
        },
      },
    ])
    const canonical = view(body)
    expect(canonical.editable).toBe(false)
    expect(canonical.readOnlyReason).toBeString()
  },
)
