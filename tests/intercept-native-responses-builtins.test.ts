import { expect, test } from "bun:test"

import type { AssistantDiffOp, CanonicalView } from "~/lib/intercept/types"

import {
  applyCanonicalDiffOps,
  CanonicalEditError,
  parseCanonicalView,
  parseSseEvents,
  serializeCanonicalItemsToBody,
} from "~/lib/intercept/canonical"

type Json = Record<string, unknown>

const shell = {
  type: "local_shell_call" as const,
  id: "shell_1",
  call_id: "call_shell",
  status: "completed",
  action: { type: "exec", command: ["echo", "old"] },
  provider_metadata: { keep: true },
}
const patchCall = {
  type: "apply_patch_call" as const,
  id: "patch_1",
  call_id: "call_patch",
  status: "completed",
  operation: { type: "create_file", path: "README", diff: "+old" },
  provider_metadata: { keep: true },
}
const computer = {
  type: "computer_call" as const,
  id: "computer_1",
  call_id: "call_computer",
  status: "completed",
  action: { type: "click", button: "left", x: 10, y: 20 },
  pending_safety_checks: [{ id: "check_1", code: "fixture", message: "keep" }],
  provider_metadata: { keep: true },
}
const file = {
  type: "file_search_call",
  id: "file_1",
  status: "completed",
  queries: ["old query"],
  results: [
    {
      file_id: "source_1",
      filename: "notes.txt",
      text: "old evidence",
      score: 0.9,
      encrypted_content: "PRIVATE_FILE_RESULT",
    },
  ],
  provider_metadata: { keep: true },
}
const mcp = {
  type: "mcp_call",
  id: "mcp_1",
  call_id: "call_mcp",
  name: "lookup",
  server_label: "inventory",
  arguments: '{"query":"old query","limit":1}',
  output: "old evidence",
  error: null,
  status: "completed",
  provider_metadata: { keep: true },
}

function parse(body: string, phase: "request" | "response" = "request") {
  return parseCanonicalView({ path: "/responses", phase, body })
}
function write(body: string, view: CanonicalView, ops: Array<AssistantDiffOp>) {
  return serializeCanonicalItemsToBody({
    originalBody: body,
    canonical: view,
    items: applyCanonicalDiffOps(view.items, ops),
  })
}
function first(body: string, field: "input" | "output" = "input"): Json {
  const parsed = JSON.parse(body) as Json
  return (parsed[field] as Array<Json>)[0]
}

test.each([
  {
    label: "local shell exec",
    node: shell,
    args: { action: { type: "exec", command: ["echo", "new"] } },
    expected: { ...shell, action: { type: "exec", command: ["echo", "new"] } },
  },
  {
    label: "apply-patch create file",
    node: patchCall,
    args: { operation: { type: "create_file", path: "README", diff: "+new" } },
    expected: {
      ...patchCall,
      operation: { type: "create_file", path: "README", diff: "+new" },
    },
  },
  {
    label: "computer click",
    node: computer,
    args: { action: { type: "click", button: "left", x: 30, y: 20 } },
    expected: {
      ...computer,
      action: { type: "click", button: "left", x: 30, y: 20 },
    },
  },
])(
  "source-backed $label actions edit JSON fields without changing native metadata",
  ({ node, args, expected }) => {
    for (const phase of ["request", "response"] as const) {
      const field = phase === "request" ? "input" : "output"
      const prefix = phase === "request" ? "in" : "out"
      const body = JSON.stringify({ [field]: [node] })
      const view = parse(body, phase)
      expect(view.items[0].kind).toBe("tool_call")
      expect(view.items[0].opaque).not.toBe(true)
      expect(view.items[0].messageType).toBe(node.type)
      expect(
        first(
          write(body, view, [
            {
              op: "replace",
              id: `${prefix}-0`,
              toolArguments: JSON.stringify(args),
            },
          ]),
          field,
        ),
      ).toEqual(expected)
    }
  },
)

test.each([file, mcp])(
  "$type call and result projections update their original shared node",
  (node) => {
    for (const phase of ["request", "response"] as const) {
      const field = phase === "request" ? "input" : "output"
      const prefix = phase === "request" ? "in" : "out"
      const body = JSON.stringify({ [field]: [node] })
      const view = parse(body, phase)
      expect(view.items.map((item) => item.kind)).toEqual([
        "tool_call",
        "tool_result",
      ])
      expect(view.items.every((item) => !item.opaque)).toBe(true)
      expect(view.items.map((item) => item.messageType)).toEqual(
        node.type === "file_search_call" ?
          ["file_search_call", "file_search_result"]
        : ["mcp_call", "mcp_result"],
      )
      expect(JSON.stringify(view.items)).not.toContain("PRIVATE_FILE_RESULT")
      const changed = first(
        write(body, view, [
          {
            op: "edit",
            id: `${prefix}-0`,
            find: "old query",
            replace: "new query",
          },
          {
            op: "edit",
            id: `${prefix}-0-result`,
            find: "old evidence",
            replace: "new evidence",
          },
        ]),
        field,
      )
      const expected =
        node.type === "file_search_call" ?
          {
            ...file,
            queries: ["new query"],
            results: [{ ...file.results[0], text: "new evidence" }],
          }
        : {
            ...mcp,
            arguments: '{"query":"new query","limit":1}',
            output: "new evidence",
          }
      expect(changed).toEqual(expected)
      expect(write(body, view, [])).toBe(body)
    }
  },
)

test("editing a file-search query preserves an opaque signed result instead of a placeholder", () => {
  const node = {
    ...file,
    results: [{ text: "SIGNED_RESULT", signature: "RESULT_SIGNATURE" }],
  }
  const body = JSON.stringify({ input: [node] })
  const view = parse(body)
  expect(view.items[1].opaque).toBe(true)
  const next = first(
    write(body, view, [
      { op: "edit", id: "in-0", find: "old query", replace: "new query" },
    ]),
  )
  expect(next).toEqual({ ...node, queries: ["new query"] })
})

test.each([file, mcp])(
  "$type pairs reject orphaned, split, retyped or renamed projections",
  (node) => {
    const body = JSON.stringify({
      input: [node, { role: "assistant", content: "keep" }],
    })
    const view = parse(body)
    expect(view.items[0].kind).toBe("tool_call")
    expect(() => write(body, view, [{ op: "delete", id: "in-0" }])).toThrow(
      CanonicalEditError,
    )
    const [call, result, text] = view.items
    for (const items of [
      [result, call, text],
      [call, text, result],
      [{ ...call, kind: "assistant" as const }, result, text],
      [
        { ...call, id: "renamed", opaque: false },
        { ...result, id: "renamed-result", opaque: false },
        text,
      ],
    ])
      expect(() =>
        serializeCanonicalItemsToBody({
          originalBody: body,
          canonical: view,
          items,
        }),
      ).toThrow(CanonicalEditError)
    const signedBody = JSON.stringify({
      input: [{ ...node, signature: "WHOLE_SIGNATURE" }],
    })
    expect(() =>
      write(signedBody, parse(signedBody), [
        { op: "delete", id: "in-0-result" },
      ]),
    ).toThrow(CanonicalEditError)
  },
)

test("computer screenshots and unknown operation variants stay opaque", () => {
  const body = JSON.stringify({
    input: [
      {
        type: "computer_call_output",
        call_id: "call_computer",
        output: {
          type: "computer_screenshot",
          image_url: "PRIVATE_SCREENSHOT",
        },
      },
      {
        ...computer,
        action: { type: "future_action", data: "PRIVATE_UNKNOWN" },
      },
      { ...shell, action: { type: "future_exec", data: "PRIVATE_UNKNOWN" } },
    ],
  })
  const view = parse(body)
  expect(view.items.every((item) => item.opaque)).toBe(true)
  expect(JSON.stringify(view.items)).not.toContain("PRIVATE_SCREENSHOT")
  expect(JSON.stringify(view.items)).not.toContain("PRIVATE_UNKNOWN")
})

test.each([shell, patchCall, computer])(
  "$type preserves its discriminator and invocation through edits",
  (node) => {
    const body = JSON.stringify({ input: [node] })
    const view = parse(body)
    const original = view.items[0]
    for (const item of [
      { ...original, id: "renamed" },
      { ...original, toolCallId: "changed" },
      { ...original, toolName: "changed" },
      { ...original, kind: "assistant" as const },
    ])
      expect(() =>
        serializeCanonicalItemsToBody({
          originalBody: body,
          canonical: view,
          items: [item],
        }),
      ).toThrow(CanonicalEditError)
    const signedBody = JSON.stringify({
      input: [{ ...node, signature: "SIGNED_NATIVE" }],
    })
    expect(parse(signedBody).items[0].opaque).toBe(true)
  },
)

test("builtin edits reach all reconstructed SSE snapshots without changing native types", () => {
  const response = {
    id: "resp_builtins",
    status: "completed",
    output: [shell, patchCall, computer, file, mcp],
    usage: { output_tokens: 9 },
  }
  const source = [
    { type: "response.created", response },
    { type: "response.completed", response },
  ]
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join("")
  const view = parseCanonicalView({
    path: "/responses",
    phase: "response",
    body: source,
    contentType: "text/event-stream",
  })
  const items = applyCanonicalDiffOps(view.items, [
    {
      op: "replace",
      id: "out-0",
      toolArguments: '{"action":{"type":"exec","command":["echo","new"]}}',
    },
    { op: "edit", id: "out-1", find: "+old", replace: "+new" },
    { op: "edit", id: "out-3", find: "old query", replace: "new query" },
    {
      op: "edit",
      id: "out-3-result",
      find: "old evidence",
      replace: "new evidence",
    },
    { op: "edit", id: "out-4", find: "old query", replace: "new query" },
    {
      op: "edit",
      id: "out-4-result",
      find: "old evidence",
      replace: "new evidence",
    },
  ])
  const changed = serializeCanonicalItemsToBody({
    originalBody: source,
    canonical: view,
    items,
    contentType: "text/event-stream",
  })
  expect(changed).not.toContain("old query")
  expect(changed).not.toContain("old evidence")
  const frames = parseSseEvents(changed).map(
    (event) => JSON.parse(event.data) as Json,
  )
  for (const frame of frames) {
    if (frame.response)
      expect((frame.response as Json).usage).toEqual({ output_tokens: 9 })
  }
  const output = (frames.at(-1)?.response as Json).output as Array<Json>
  expect(output.map((node) => node.type)).toEqual([
    "local_shell_call",
    "apply_patch_call",
    "computer_call",
    "file_search_call",
    "mcp_call",
  ])
  expect(output[0].action).toEqual({ type: "exec", command: ["echo", "new"] })
  expect(output[3].results).toEqual([
    { ...file.results[0], text: "new evidence" },
  ])
  expect(output[4].arguments).toBe('{"query":"new query","limit":1}')
  expect(output[4].output).toBe("new evidence")
})
