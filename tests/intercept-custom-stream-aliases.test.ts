import { expect, test } from "bun:test"

import {
  applyCanonicalDiffOps,
  CanonicalEditError,
  parseCanonicalView,
  parseSseEvents,
  serializeCanonicalItemsToBody,
} from "~/lib/intercept/canonical"

type Json = Record<string, unknown>
const SSE = "text/event-stream"
const OPAQUE_ID = "opaque_fixture_call"
const ALIAS_ID = "ctc_fixture_alias"

function record(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a synthetic JSON record")
  }
  return value as Json
}

function frames(
  options: { alias?: boolean; padding?: boolean } = {},
): Array<Json> {
  const reasoning = {
    id: "fixture_reasoning",
    type: "reasoning",
    summary: [],
    encrypted_content: "FIXTURE_CIPHERTEXT",
  }
  const message = {
    id: "fixture_message",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [
      { type: "output_text", text: "Synthetic lead-in.", annotations: [] },
    ],
  }
  const custom = {
    id: OPAQUE_ID,
    type: "custom_tool_call",
    call_id: "fixture_invocation",
    name: "fixture_action",
    status: "completed",
    input: "first second",
  }
  const inputId = options.alias === false ? OPAQUE_ID : ALIAS_ID
  const padding =
    options.padding === false ? {} : { obfuscation: "synthetic-padding" }
  return [
    {
      type: "response.created",
      response: {
        id: "fixture_response",
        object: "response",
        status: "in_progress",
        output: [],
      },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...reasoning },
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { ...reasoning },
    },
    {
      type: "response.output_item.added",
      output_index: 1,
      item: { ...message, status: "in_progress", content: [] },
    },
    {
      type: "response.content_part.added",
      item_id: "fixture_message",
      output_index: 1,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    {
      type: "response.output_text.delta",
      item_id: "fixture_message",
      output_index: 1,
      content_index: 0,
      delta: "Synthetic lead-in.",
    },
    {
      type: "response.output_text.done",
      item_id: "fixture_message",
      output_index: 1,
      content_index: 0,
      text: "Synthetic lead-in.",
    },
    {
      type: "response.content_part.done",
      item_id: "fixture_message",
      output_index: 1,
      content_index: 0,
      part: {
        type: "output_text",
        text: "Synthetic lead-in.",
        annotations: [],
      },
    },
    {
      type: "response.output_item.done",
      output_index: 1,
      item: { ...message },
    },
    {
      type: "response.output_item.added",
      output_index: 2,
      item: { ...custom, status: "in_progress", input: "" },
    },
    {
      type: "response.custom_tool_call_input.delta",
      output_index: 2,
      item_id: inputId,
      delta: "first ",
      ...padding,
    },
    {
      type: "response.custom_tool_call_input.delta",
      output_index: 2,
      item_id: inputId,
      delta: "second",
      ...padding,
    },
    {
      type: "response.custom_tool_call_input.done",
      output_index: 2,
      item_id: inputId,
      input: "first second",
    },
    { type: "response.output_item.done", output_index: 2, item: { ...custom } },
    {
      type: "response.completed",
      response: {
        id: "fixture_response",
        object: "response",
        status: "completed",
        output: [{ ...reasoning }, { ...message }, { ...custom }],
        usage: { input_tokens: 4, output_tokens: 8, total_tokens: 12 },
      },
    },
  ]
}

function event(events: Array<Json>, type: string, occurrence = 0): Json {
  const found = events.filter((frame) => frame.type === type).at(occurrence)
  if (!found) throw new Error(`Missing synthetic frame ${type}`)
  return found
}

function terminalOutput(events: Array<Json>): Array<unknown> {
  const output = record(event(events, "response.completed").response).output
  if (!Array.isArray(output))
    throw new Error("Missing synthetic terminal output")
  return output as Array<unknown>
}

function sse(events: Array<Json>): string {
  return events
    .map(
      (frame, index) =>
        `event: ${String(frame.type)}\ndata: ${JSON.stringify({ ...frame, sequence_number: 50 + index })}\n\n`,
    )
    .join("")
}

function view(raw: string) {
  return parseCanonicalView({
    path: "/responses",
    phase: "response",
    body: raw,
    contentType: SSE,
  })
}

function customInput(canonical: ReturnType<typeof view>): unknown {
  const item = canonical.items.find((entry) => entry.id === "out-2")
  if (!item) throw new Error("Missing synthetic custom call")
  return record(JSON.parse(item.toolArguments ?? item.content) as unknown).input
}

function customSnapshot(events: Array<Json>, type: string): Json {
  const found = events.find(
    (frame) => frame.type === type && frame.output_index === 2,
  )
  return record(found?.item)
}

function editLeadIn(raw: string): string {
  const canonical = view(raw)
  return serializeCanonicalItemsToBody({
    originalBody: raw,
    canonical,
    contentType: SSE,
    items: applyCanonicalDiffOps(canonical.items, [
      { op: "replace", id: "out-1-p-0", content: "Changed synthetic lead-in." },
    ]),
  })
}

function expectReadOnly(events: Array<Json>) {
  const raw = sse(events)
  const canonical = view(raw)
  expect(canonical.editable).toBe(false)
  expect(canonical.readOnlyReason).toBeString()
  expect(() =>
    serializeCanonicalItemsToBody({
      originalBody: raw,
      canonical,
      items: canonical.items,
      contentType: SSE,
    }),
  ).toThrow(CanonicalEditError)
}

test("a fully proven custom-input alias and string padding remain editable at a nonzero index", () => {
  const raw = sse(frames())
  const canonical = view(raw)
  expect(canonical.editable).toBe(true)
  expect(canonical.items.find((item) => item.id === "out-0")?.opaque).toBe(true)
  expect(customInput(canonical)).toBe("first second")
  expect(
    serializeCanonicalItemsToBody({
      originalBody: raw,
      canonical,
      items: canonical.items,
      contentType: SSE,
    }),
  ).toBe(raw)

  const edited = serializeCanonicalItemsToBody({
    originalBody: raw,
    canonical,
    contentType: SSE,
    items: applyCanonicalDiffOps(canonical.items, [
      {
        op: "replace",
        id: "out-2",
        toolArguments: JSON.stringify({ input: "edited input" }),
      },
    ]),
  })
  const output = parseSseEvents(edited).map((frame) =>
    record(JSON.parse(frame.data) as unknown),
  )
  const deltas = output.filter(
    (frame) => frame.type === "response.custom_tool_call_input.delta",
  )
  const done = event(output, "response.custom_tool_call_input.done")
  expect(deltas.map((frame) => frame.delta).join("")).toBe("edited input")
  expect(done.input).toBe("edited input")
  const inputIds = new Set([
    ...deltas.map((frame) => frame.item_id),
    done.item_id,
  ])
  expect(inputIds.size).toBe(1)
  expect(new Set<unknown>([ALIAS_ID, OPAQUE_ID]).has(done.item_id)).toBe(true)
  expect([...deltas, done].every((frame) => frame.output_index === 2)).toBe(
    true,
  )
  const added = output.find(
    (frame) =>
      frame.type === "response.output_item.added" && frame.output_index === 2,
  )
  const itemDone = output.find(
    (frame) =>
      frame.type === "response.output_item.done" && frame.output_index === 2,
  )
  expect(record(added?.item).id).toBe(OPAQUE_ID)
  expect(record(itemDone?.item)).toEqual({
    id: OPAQUE_ID,
    type: "custom_tool_call",
    call_id: "fixture_invocation",
    name: "fixture_action",
    status: "completed",
    input: "edited input",
  })
  const final = record(event(output, "response.completed").response)
  expect(final.output).toEqual([
    {
      id: "fixture_reasoning",
      type: "reasoning",
      summary: [],
      encrypted_content: "FIXTURE_CIPHERTEXT",
    },
    {
      id: "fixture_message",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [
        { type: "output_text", text: "Synthetic lead-in.", annotations: [] },
      ],
    },
    {
      id: OPAQUE_ID,
      type: "custom_tool_call",
      call_id: "fixture_invocation",
      name: "fixture_action",
      status: "completed",
      input: "edited input",
    },
  ])
  expect(final.usage).toEqual({
    input_tokens: 4,
    output_tokens: 8,
    total_tokens: 12,
  })
  expect(view(edited).editable).toBe(true)
  expect(customInput(view(edited))).toBe("edited input")
})

test("matching native IDs accept string obfuscation independently of alias support", () => {
  const raw = sse(frames({ alias: false }))
  const canonical = view(raw)
  expect(canonical.editable).toBe(true)
  expect(customInput(canonical)).toBe("first second")
  expect(
    serializeCanonicalItemsToBody({
      originalBody: raw,
      canonical,
      items: canonical.items,
      contentType: SSE,
    }),
  ).toBe(raw)
})

test.each(["delta", "done"])(
  "changing a custom input alias at %s is rejected",
  (stage) => {
    const events = frames({ padding: false })
    event(
      events,
      `response.custom_tool_call_input.${stage}`,
      stage === "delta" ? 1 : 0,
    ).item_id = "ctc_different_fixture_alias"
    expectReadOnly(events)
  },
)

test.each(["before", "after"])(
  "an alias cannot borrow another custom call identity declared %s its input events",
  (declaration) => {
    const events = frames({ padding: false })
    const other = {
      id: ALIAS_ID,
      type: "custom_tool_call",
      call_id: "fixture_other_invocation",
      name: "fixture_action",
      status: "completed",
      input: "other input",
    }
    const addedAt =
      declaration === "before" ?
        events.indexOf(event(events, "response.custom_tool_call_input.delta"))
      : events.indexOf(event(events, "response.custom_tool_call_input.done"))
        + 1
    events.splice(addedAt, 0, {
      type: "response.output_item.added",
      output_index: 3,
      item: { ...other, status: "in_progress", input: "" },
    })
    const terminal = events.indexOf(event(events, "response.completed"))
    events.splice(
      terminal,
      0,
      {
        type: "response.custom_tool_call_input.delta",
        output_index: 3,
        item_id: ALIAS_ID,
        delta: "other input",
      },
      {
        type: "response.custom_tool_call_input.done",
        output_index: 3,
        item_id: ALIAS_ID,
        input: "other input",
      },
      {
        type: "response.output_item.done",
        output_index: 3,
        item: { ...other },
      },
    )
    terminalOutput(events).push({ ...other })
    expectReadOnly(events)
  },
)

test("an input.done snapshot cannot mask conflicting aliased input deltas", () => {
  const events = frames({ padding: false })
  event(events, "response.custom_tool_call_input.delta", 1).delta =
    "conflicting delta"
  expectReadOnly(events)
})

test("complete custom snapshots must agree on their namespace", () => {
  const events = frames({ alias: false, padding: false })
  const added = events.find(
    (frame) =>
      frame.type === "response.output_item.added" && frame.output_index === 2,
  )
  const itemDone = events.find(
    (frame) =>
      frame.type === "response.output_item.done" && frame.output_index === 2,
  )
  record(added?.item).namespace = "fixture_namespace"
  record(itemDone?.item).namespace = "fixture_namespace"
  record(terminalOutput(events)[2]).namespace = "different_fixture_namespace"
  expectReadOnly(events)
})

test("done-only input remains editable when complete exact-ID snapshots agree", () => {
  const events = frames({ alias: false, padding: false }).filter(
    (frame) => frame.type !== "response.custom_tool_call_input.delta",
  )
  const raw = sse(events)
  const canonical = view(raw)
  expect(canonical.editable).toBe(true)
  expect(customInput(canonical)).toBe("first second")
  expect(
    serializeCanonicalItemsToBody({
      originalBody: raw,
      canonical,
      items: canonical.items,
      contentType: SSE,
    }),
  ).toBe(raw)
})

test.each(["input done", "output item done", "terminal"])(
  "conflicting %s payload rejects even with exact IDs and no padding",
  (snapshot) => {
    const events = frames({ alias: false, padding: false })
    if (snapshot === "input done")
      event(events, "response.custom_tool_call_input.done").input =
        "conflicting input"
    else if (snapshot === "output item done") {
      const itemDone = events.find(
        (frame) =>
          frame.type === "response.output_item.done"
          && frame.output_index === 2,
      )
      record(itemDone?.item).input = "conflicting input"
    } else record(terminalOutput(events)[2]).input = "conflicting input"
    expectReadOnly(events)
  },
)

test("a sparse stream cannot establish an alias from an index alone", () => {
  const events = frames({ padding: false }).filter(
    (frame) =>
      frame.type !== "response.output_item.done" || frame.output_index !== 2,
  )
  record(event(events, "response.completed").response).output = []
  expectReadOnly(events)
})

test("non-string obfuscation is not treated as discardable padding", () => {
  const events = frames({ alias: false })
  event(events, "response.custom_tool_call_input.delta").obfuscation = {
    unsupported: true,
  }
  expectReadOnly(events)
})

test.each(["signature", "future_metadata"])(
  "custom-input %s remains protected metadata",
  (key) => {
    const events = frames({ alias: false, padding: false })
    event(events, "response.custom_tool_call_input.delta")[key] =
      "synthetic-protected-value"
    expectReadOnly(events)
  },
)

test.each([
  { stage: "response.output_item.added", field: "signature" },
  { stage: "response.output_item.done", field: "signature" },
  { stage: "response.output_item.added", field: "encrypted_function_args" },
  { stage: "response.output_item.done", field: "encrypted_function_args" },
])(
  "protected native metadata in $stage/$field cannot disappear from the terminal snapshot",
  ({ stage, field }) => {
    const events = frames({ alias: false, padding: false })
    customSnapshot(events, stage)[field] =
      field === "signature" ?
        "SYNTHETIC_NATIVE_SIGNATURE"
      : ["SYNTHETIC_ENCRYPTED_ARGUMENTS"]
    expectReadOnly(events)
  },
)

test("consistent native signatures keep the call opaque while adjacent text can change", () => {
  const events = frames({ alias: false, padding: false })
  customSnapshot(events, "response.output_item.added").signature =
    "SYNTHETIC_NATIVE_SIGNATURE"
  customSnapshot(events, "response.output_item.done").signature =
    "SYNTHETIC_NATIVE_SIGNATURE"
  record(terminalOutput(events)[2]).signature = "SYNTHETIC_NATIVE_SIGNATURE"
  const raw = sse(events)
  const canonical = view(raw)
  expect(canonical.editable).toBe(true)
  expect(canonical.items.find((item) => item.id === "out-2")?.opaque).toBe(true)
  const edited = editLeadIn(raw)
  const rebuilt = parseSseEvents(edited).map((frame) =>
    record(JSON.parse(frame.data) as unknown),
  )
  expect(record(terminalOutput(rebuilt)[2])).toEqual({
    id: OPAQUE_ID,
    type: "custom_tool_call",
    call_id: "fixture_invocation",
    name: "fixture_action",
    status: "completed",
    input: "first second",
    signature: "SYNTHETIC_NATIVE_SIGNATURE",
  })
  expect(record(terminalOutput(rebuilt)[0]).encrypted_content).toBe(
    "FIXTURE_CIPHERTEXT",
  )
  expect(edited).toContain("Changed synthetic lead-in.")
  expect(view(edited).editable).toBe(true)
})

test.each([
  "done",
  "terminal",
  "different completed IDs",
  "same unproven completed ID",
])("a third custom native identity is rejected: %s", (which) => {
  const events = frames({ padding: false })
  if (
    which === "done"
    || which === "different completed IDs"
    || which === "same unproven completed ID"
  ) {
    customSnapshot(events, "response.output_item.done").id =
      "ctc_unproven_fixture_done"
  }
  if (which === "terminal" || which === "different completed IDs") {
    record(terminalOutput(events)[2]).id = "ctc_unproven_fixture_terminal"
  } else if (which === "same unproven completed ID") {
    record(terminalOutput(events)[2]).id = "ctc_unproven_fixture_done"
  }
  expectReadOnly(events)
})

test("a nonempty terminal output cannot silently omit the completed custom call", () => {
  const events = frames({ alias: false, padding: false })
  terminalOutput(events).splice(2, 1)
  expectReadOnly(events)
})

test("an empty terminal output can reconstruct its complete done-item snapshot", () => {
  const events = frames({ alias: false, padding: false })
  record(event(events, "response.completed").response).output = []
  const raw = sse(events)
  const canonical = view(raw)
  expect(canonical.editable).toBe(true)
  expect(customInput(canonical)).toBe("first second")
  expect(
    serializeCanonicalItemsToBody({
      originalBody: raw,
      canonical,
      items: canonical.items,
      contentType: SSE,
    }),
  ).toBe(raw)
  const edited = editLeadIn(raw)
  const rebuilt = parseSseEvents(edited).map((frame) =>
    record(JSON.parse(frame.data) as unknown),
  )
  expect(record(terminalOutput(rebuilt)[2])).toEqual({
    id: OPAQUE_ID,
    type: "custom_tool_call",
    call_id: "fixture_invocation",
    name: "fixture_action",
    status: "completed",
    input: "first second",
  })
  expect(customInput(view(edited))).toBe("first second")
  expect(edited).toContain("Changed synthetic lead-in.")
})

test("a repeated added item cannot retarget accumulated custom input to another call", () => {
  const events = frames({ padding: false })
  const second = {
    id: "opaque_fixture_retargeted_call",
    type: "custom_tool_call",
    call_id: "fixture_retargeted_invocation",
    name: "fixture_retargeted_action",
    status: "completed",
    input: "first second",
  }
  const firstDelta = events.indexOf(
    event(events, "response.custom_tool_call_input.delta"),
  )
  events.splice(firstDelta + 1, 0, {
    type: "response.output_item.added",
    output_index: 2,
    item: { ...second, status: "in_progress", input: "" },
  })
  event(events, "response.output_item.done", 2).item = { ...second }
  terminalOutput(events)[2] = { ...second }
  expectReadOnly(events)
})

test("a later item.done cannot erase an earlier conflicting signed snapshot", () => {
  const events = frames({ alias: false, padding: false })
  const done = events.find(
    (frame) =>
      frame.type === "response.output_item.done" && frame.output_index === 2,
  )
  if (!done) throw new Error("Missing synthetic item completion")
  events.splice(events.indexOf(done), 0, {
    ...done,
    item: { ...record(done.item), signature: "EARLIER_FIXTURE_SIGNATURE" },
  })
  expectReadOnly(events)
})

test("a later terminal output cannot erase an earlier protected custom snapshot", () => {
  const events = frames({ alias: false, padding: false })
  const terminal = event(events, "response.completed")
  const output = terminalOutput(events).map((item, index) =>
    index === 2 ?
      { ...record(item), signature: "EARLIER_TERMINAL_SIGNATURE" }
    : item,
  )
  events.splice(events.indexOf(terminal), 0, {
    ...terminal,
    response: { ...record(terminal.response), output },
  })
  expectReadOnly(events)
})
