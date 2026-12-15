import { describe, expect, test } from "bun:test"

import type { AssistantDiffOp, CanonicalView } from "~/lib/intercept/types"

import {
  applyCanonicalDiffOps,
  CanonicalEditError,
  parseCanonicalView,
  parseSseEvents,
  serializeCanonicalItemsToBody,
} from "~/lib/intercept/canonical"
import { adaptResponsesToMessagesCandidate } from "~/routes/responses/messages-bridge"
import { readManagedWebSearchReplay } from "~/services/web/web-search-replay"

type Json = Record<string, unknown>

const native = {
  id: "ws_1",
  type: "web_search_call",
  call_id: "native_1",
  status: "completed",
  action: {
    type: "search",
    query: "old query",
    sources: [{ type: "url", url: "https://old.test", title: "Old" }],
    policy_metadata: { keep: true },
  },
  results: [{ url: "https://old.test", snippet: "old evidence" }],
  encrypted_content: "provider-private-ciphertext",
  provider_metadata: { retain: "exactly" },
}
const resultDocument = {
  results: [{ url: "https://new.test", snippet: "new evidence" }],
  action: {
    sources: [{ type: "url", url: "https://new.test", title: "New" }],
  },
}
const replay = {
  tool_use: {
    type: "tool_use" as const,
    id: "toolu_1",
    name: "_copilot_web_search",
    input: { query: "old query", url: "https://old.test", limit: 3 },
    provider_tag: "call-keep",
  },
  tool_result: {
    type: "tool_result" as const,
    tool_use_id: "toolu_1",
    content: "old result",
    is_error: true,
    provider_tag: "result-keep",
  },
  index: 0,
  count: 1,
  provider_metadata: { keep: "envelope metadata" },
}
const replayPrefix = "capi_anthropic_web_search_v1:"
const managed = {
  id: "ws_toolu_1",
  type: "web_search_call",
  status: "completed",
  action: { type: "open_page", url: "https://old.test", extra: "keep" },
  encrypted_content:
    replayPrefix + Buffer.from(JSON.stringify(replay)).toString("base64url"),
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
  canonical: CanonicalView,
  operations: Array<AssistantDiffOp>,
) {
  return serializeCanonicalItemsToBody({
    originalBody: body,
    canonical,
    items: applyCanonicalDiffOps(canonical.items, operations),
    ...(canonical.stream ? { contentType: "text/event-stream" } : {}),
  })
}

function object(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected object fixture")
  }
  return value as Json
}

function firstNode(body: string, field: "input" | "output"): Json {
  const parsed = object(JSON.parse(body))
  const list = parsed[field]
  if (!Array.isArray(list)) throw new Error("Expected item array")
  return object(list[0])
}

// eslint-disable-next-line max-lines-per-function -- Groups independent wire-level regression cases.
describe("editable Responses hosted web records", () => {
  test.each(["request", "response"] as const)(
    "%s edits action and result fields on the original native node",
    (phase) => {
      const field = phase === "request" ? "input" : "output"
      const body = JSON.stringify({ model: "m", [field]: [native] })
      const view = parse(body, phase)
      const prefix = phase === "request" ? "in" : "out"
      expect(view.items.map((item) => item.kind)).toEqual([
        "tool_call",
        "tool_result",
      ])
      expect(view.items.every((item) => !item.opaque)).toBe(true)
      expect(view.items.map((item) => item.messageType)).toEqual([
        "web_search_call",
        "web_search_result",
      ])
      const call = object(JSON.parse(view.items[0].toolArguments ?? ""))
      expect(call).toEqual({
        type: "search",
        query: "old query",
        policy_metadata: { keep: true },
      })
      expect(JSON.parse(view.items[1].content) as unknown).toEqual({
        results: native.results,
        action: { sources: native.action.sources },
      })
      const next = firstNode(
        patch(body, view, [
          {
            op: "edit",
            id: `${prefix}-0`,
            find: "old query",
            replace: "new query",
          },
          {
            op: "replace",
            id: `${prefix}-0-result`,
            content: JSON.stringify(resultDocument),
          },
        ]),
        field,
      )
      expect(next).toEqual({
        ...native,
        action: {
          ...native.action,
          query: "new query",
          sources: resultDocument.action.sources,
        },
        results: resultDocument.results,
      })
    },
  )

  test("absent results are not invented and unknown ciphertext is untouched", () => {
    const node = {
      id: "ws_search",
      type: "web_search_call",
      status: "completed",
      action: { type: "search", query: "old query" },
      encrypted_content: `${replayPrefix}not-valid-json`,
    }
    const body = JSON.stringify({ input: [node] })
    const view = parse(body, "request")
    expect(view.items).toHaveLength(1)
    expect(view.items[0].kind).toBe("tool_call")
    const changed = patch(body, view, [
      { op: "edit", id: "in-0", find: "old query", replace: "new query" },
    ])
    expect(firstNode(changed, "input")).toEqual({
      ...node,
      action: { type: "search", query: "new query" },
    })
    expect(patch(body, view, [])).toBe(body)
  })

  test("editing managed evidence drops stale public source URLs", () => {
    const body = JSON.stringify({
      output: [
        {
          ...managed,
          action: {
            type: "search",
            query: "old query",
            sources: native.action.sources,
          },
        },
      ],
    })
    const changed = patch(body, parse(body, "response"), [
      { op: "replace", id: "out-0-result", content: "redacted" },
    ])
    const node = firstNode(changed, "output")
    expect(node.action).not.toHaveProperty("sources")
    expect(
      readManagedWebSearchReplay(node.encrypted_content)?.toolResult.content,
    ).toBe("redacted")
  })

  test("editing managed evidence leaves signed action sources intact", () => {
    const action = { ...native.action, signature: "ACTION_SIGNATURE" }
    const body = JSON.stringify({ output: [{ ...managed, action }] })
    const view = parse(body, "response")
    expect(view.items[0].opaque).toBe(true)
    const changed = patch(body, view, [
      { op: "replace", id: "out-0-result", content: "redacted" },
    ])
    const node = firstNode(changed, "output")
    expect(node.action).toEqual(action)
    expect(
      readManagedWebSearchReplay(node.encrypted_content)?.toolResult.content,
    ).toBe("redacted")
  })

  test("known managed calls replay edited arguments and actual result content", async () => {
    const body = JSON.stringify({ output: [managed] })
    const view = parse(body, "response")
    expect(view.items.map((item) => item.kind)).toEqual([
      "tool_call",
      "tool_result",
    ])
    expect(view.items[1].content).toBe("old result")
    const changed = patch(body, view, [
      {
        op: "replace",
        id: "out-0",
        toolArguments:
          '{"query":"new query","url":"https://new.test","limit":3}',
      },
      { op: "replace", id: "out-0-result", content: "new result" },
    ])
    const node = firstNode(changed, "output")
    expect(node.action).toEqual({
      type: "open_page",
      url: "https://new.test",
      extra: "keep",
    })
    expect(readManagedWebSearchReplay(node.encrypted_content)).toMatchObject({
      toolUse: {
        id: "toolu_1",
        input: { query: "new query", url: "https://new.test", limit: 3 },
      },
      toolResult: {
        tool_use_id: "toolu_1",
        content: "new result",
        is_error: true,
      },
      index: 0,
      count: 1,
    })
    const encoded = String(node.encrypted_content).slice(replayPrefix.length)
    const envelope = object(
      JSON.parse(Buffer.from(encoded, "base64url").toString()),
    )
    expect(envelope.provider_metadata).toEqual({ keep: "envelope metadata" })
    expect(object(envelope.tool_use).provider_tag).toBe("call-keep")
    expect(object(envelope.tool_result).provider_tag).toBe("result-keep")
    const candidate = await adaptResponsesToMessagesCandidate({
      source: {
        model: "claude-fixture",
        input: [{ type: "message", role: "user", content: "Search" }, node],
      },
    })
    const forwarded = JSON.stringify(candidate.payload.messages)
    expect(forwarded).toContain('"query":"new query"')
    expect(forwarded).toContain("new result")
    expect(forwarded).not.toContain("old result")
  })

  test("managed replay edits over the envelope limit fail without truncation", () => {
    const body = JSON.stringify({ input: [managed] })
    const view = parse(body, "request")
    expect(() =>
      patch(body, view, [
        {
          op: "replace",
          id: "in-0-result",
          content: "x".repeat(4 * 1024 * 1024),
        },
      ]),
    ).toThrow(/too large/i)
  })

  test("editing a managed call preserves a signed result through next-turn replay", async () => {
    const state = {
      ...replay,
      tool_result: {
        ...replay.tool_result,
        content: "ORIGINAL_SIGNED_RESULT",
        signature: "RESULT_SIGNATURE",
      },
    }
    const node = {
      ...managed,
      encrypted_content:
        replayPrefix + Buffer.from(JSON.stringify(state)).toString("base64url"),
    }
    const body = JSON.stringify({ output: [node] })
    const view = parse(body, "response")
    expect(view.items[1].opaque).toBe(true)
    const changed = patch(body, view, [
      { op: "edit", id: "out-0", find: "old query", replace: "new query" },
    ])
    const edited = firstNode(changed, "output")
    expect(
      readManagedWebSearchReplay(edited.encrypted_content)?.toolResult,
    ).toEqual(state.tool_result)
    const candidate = await adaptResponsesToMessagesCandidate({
      source: {
        model: "claude-fixture",
        input: [{ type: "message", role: "user", content: "Search" }, edited],
      },
    })
    expect(JSON.stringify(candidate.payload.messages)).toContain(
      "ORIGINAL_SIGNED_RESULT",
    )
    expect(JSON.stringify(candidate.payload.messages)).not.toContain(
      "[protected web search result]",
    )
  })

  test("native result deletion clears only available result fields", () => {
    const body = JSON.stringify({ input: [native] })
    const next = firstNode(
      patch(body, parse(body, "request"), [
        { op: "delete", id: "in-0-result" },
      ]),
      "input",
    )
    expect(next).toEqual({
      id: "ws_1",
      type: "web_search_call",
      call_id: "native_1",
      status: "completed",
      action: {
        type: "search",
        query: "old query",
        policy_metadata: { keep: true },
      },
      encrypted_content: "provider-private-ciphertext",
      provider_metadata: { retain: "exactly" },
    })
  })

  test("partial managed deletion and a result without its call are rejected", () => {
    for (const [node, id] of [
      [managed, "in-0-result"],
      [native, "in-0"],
    ] as const) {
      const body = JSON.stringify({ input: [node] })
      expect(() =>
        patch(body, parse(body, "request"), [{ op: "delete", id }]),
      ).toThrow(CanonicalEditError)
    }
    const body = JSON.stringify({ input: [managed] })
    expect(
      JSON.parse(
        patch(body, parse(body, "request"), [
          { op: "delete", id: "in-0-result" },
          { op: "delete", id: "in-0" },
        ]),
      ) as unknown,
    ).toEqual({ input: [] })
  })

  test("signed native envelopes reject partial projection deletion", () => {
    const body = JSON.stringify({
      input: [{ ...native, signature: "WHOLE_ENVELOPE_SIGNATURE" }],
    })
    const view = parse(body, "request")
    expect(() =>
      patch(body, view, [{ op: "delete", id: "in-0-result" }]),
    ).toThrow(CanonicalEditError)
    expect(
      JSON.parse(
        patch(body, view, [
          { op: "delete", id: "in-0-result" },
          { op: "delete", id: "in-0" },
        ]),
      ) as unknown,
    ).toEqual({ input: [] })
  })

  test("native projections cannot be renamed, relinked, reordered, or split", () => {
    const body = JSON.stringify({
      input: [native, { role: "assistant", content: "Keep" }],
    })
    const view = parse(body, "request")
    const call = view.items[0]
    const result = view.items[1]
    const text = view.items[2]
    for (const items of [
      [{ ...call, toolName: "different" }, result, text],
      [{ ...call, toolCallId: "different" }, result, text],
      [{ ...call, kind: "assistant" as const }, result, text],
      [result, call, text],
      [call, text, result],
    ]) {
      expect(() =>
        serializeCanonicalItemsToBody({
          originalBody: body,
          canonical: view,
          items,
        }),
      ).toThrow(CanonicalEditError)
    }
  })

  test.each([
    {
      name: "call-only",
      node: {
        id: "ws_rename",
        type: "web_search_call",
        status: "completed",
        action: { type: "search", query: "old query" },
      },
    },
    { name: "call and result", node: native },
    {
      name: "signed call and result",
      node: { ...native, signature: "NATIVE_SIGNATURE" },
    },
  ])(
    "$name cannot become generic function items through canonical-ID renaming",
    ({ node }) => {
      const body = JSON.stringify({ input: [node] })
      const view = parse(body, "request")
      const renamed = view.items.map((item) => ({
        ...item,
        id: `renamed-${item.id}`,
        opaque: false,
        content: item.kind === "tool_call" ? "{}" : "new result",
        ...(item.kind === "tool_call" ? { toolArguments: "{}" } : {}),
      }))
      expect(() =>
        serializeCanonicalItemsToBody({
          originalBody: body,
          canonical: view,
          items: renamed,
        }),
      ).toThrow(CanonicalEditError)
    },
  )

  test("invalid action/result JSON and attempts to overwrite native metadata fail", () => {
    const body = JSON.stringify({ input: [native] })
    const view = parse(body, "request")
    for (const op of [
      { op: "replace", id: "in-0", toolArguments: "{" },
      { op: "replace", id: "in-0", toolArguments: "[]" },
      { op: "replace", id: "in-0-result", content: "{" },
      { op: "replace", id: "in-0-result", content: '{"id":"replacement"}' },
    ] satisfies Array<AssistantDiffOp>) {
      expect(() => patch(body, view, [op])).toThrow(CanonicalEditError)
    }
  })

  test("nested protected native fields stay hidden and restore after plaintext edits", () => {
    const node = {
      ...native,
      action: {
        ...native.action,
        encrypted_payload: "ACTION_CIPHERTEXT",
        signed_context: { text: "SIGNED_TEXT", signature: "NESTED_SIGNATURE" },
      },
      results: [
        {
          text: "old evidence",
          encrypted_content: "RESULT_CIPHERTEXT",
          image: { type: "input_image", image_url: "PRIVATE_IMAGE" },
        },
      ],
    }
    const body = JSON.stringify({ input: [node] })
    const view = parse(body, "request")
    const editorText = JSON.stringify(view.items)
    for (const secret of [
      "ACTION_CIPHERTEXT",
      "SIGNED_TEXT",
      "NESTED_SIGNATURE",
      "RESULT_CIPHERTEXT",
      "PRIVATE_IMAGE",
    ]) {
      expect(editorText).not.toContain(secret)
    }
    const next = firstNode(
      patch(body, view, [
        { op: "edit", id: "in-0", find: "old query", replace: "new query" },
        {
          op: "edit",
          id: "in-0-result",
          find: "old evidence",
          replace: "new evidence",
        },
      ]),
      "input",
    )
    expect(next).toEqual({
      ...node,
      action: { ...node.action, query: "new query" },
      results: [{ ...node.results[0], text: "new evidence" }],
    })
    const projected = object(JSON.parse(view.items[0].toolArguments ?? ""))
    projected.encrypted_payload = "changed"
    expect(() =>
      patch(body, view, [
        { op: "replace", id: "in-0", toolArguments: JSON.stringify(projected) },
      ]),
    ).toThrow(CanonicalEditError)
    const document = object(JSON.parse(view.items[1].content))
    const results = document.results as Array<Json>
    results[0].encrypted_content = "changed"
    expect(() =>
      patch(body, view, [
        { op: "replace", id: "in-0-result", content: JSON.stringify(document) },
      ]),
    ).toThrow(CanonicalEditError)
  })

  test("native action discriminator, keys, and scalar value types cannot change", () => {
    const body = JSON.stringify({ input: [native] })
    const view = parse(body, "request")
    for (const args of [
      { type: "open_page", query: "new", policy_metadata: { keep: true } },
      { query: "new", policy_metadata: { keep: true } },
      { type: "search", query: "new", policy_metadata: { keep: "yes" } },
      {
        type: "search",
        query: "new",
        policy_metadata: { keep: true },
        extra: "added",
      },
    ]) {
      expect(() =>
        patch(body, view, [
          { op: "replace", id: "in-0", toolArguments: JSON.stringify(args) },
        ]),
      ).toThrow(CanonicalEditError)
    }
  })

  test("signed native web envelopes remain opaque while signed action sources stay intact", () => {
    const signed = { ...native, signature: "ENVELOPE_SIGNATURE" }
    const signedBody = JSON.stringify({ input: [signed] })
    const signedView = parse(signedBody, "request")
    expect(signedView.items.every((item) => item.opaque)).toBe(true)
    expect(signedView.items.map((item) => item.messageType)).toEqual([
      "web_search_call",
      "web_search_result",
    ])
    expect(JSON.stringify(signedView.items)).not.toContain("ENVELOPE_SIGNATURE")
    expect(() =>
      patch(signedBody, signedView, [
        { op: "replace", id: "in-0", content: "changed" },
      ]),
    ).toThrow(CanonicalEditError)

    const node = {
      ...native,
      action: { ...native.action, signature: "ACTION_SIGNATURE" },
    }
    const body = JSON.stringify({ input: [node] })
    const view = parse(body, "request")
    expect(view.items[0].opaque).toBe(true)
    const next = firstNode(
      patch(body, view, [
        {
          op: "edit",
          id: "in-0-result",
          find: "old evidence",
          replace: "new evidence",
        },
      ]),
      "input",
    )
    expect(next.action).toEqual(node.action)
    expect(next.results).toEqual([
      { url: "https://old.test", snippet: "new evidence" },
    ])
    expect(node.action.sources).toEqual(native.action.sources)
  })

  test.each([
    {
      name: "unknown typed action",
      action: {
        type: "future_native_payload",
        data: "ACTION_SECRET",
        sources: native.action.sources,
      },
    },
    {
      name: "base64 action",
      action: {
        type: "search",
        query: "old query",
        source: { type: "base64", data: "ACTION_SECRET" },
        sources: native.action.sources,
      },
    },
  ])(
    "$name does not expose child sources through the result projection",
    ({ action }) => {
      const node = { ...native, action, results: [{ text: "safe evidence" }] }
      const body = JSON.stringify({ input: [node] })
      const view = parse(body, "request")
      expect(view.items[0].opaque).toBe(true)
      expect(JSON.stringify(view.items)).not.toContain("ACTION_SECRET")
      const result = object(JSON.parse(view.items[1].content))
      expect(result).not.toHaveProperty("action")
      const changed = patch(body, view, [
        {
          op: "edit",
          id: "in-0-result",
          find: "safe evidence",
          replace: "new evidence",
        },
      ])
      expect(firstNode(changed, "input")).toEqual({
        ...node,
        results: [{ text: "new evidence" }],
      })
    },
  )

  test("managed input edits cannot replace an opaque native action", () => {
    const node = {
      ...managed,
      action: {
        type: "future_native_payload",
        data: "ACTION_SECRET",
        query: "private query",
        sources: native.action.sources,
      },
    }
    const body = JSON.stringify({ input: [node] })
    const view = parse(body, "request")
    expect(view.items[0].opaque).toBe(true)
    expect(() =>
      patch(body, view, [
        {
          op: "replace",
          id: "in-0",
          toolArguments:
            '{"query":"new query","url":"https://new.test","limit":3}',
        },
      ]),
    ).toThrow(CanonicalEditError)
    const changed = patch(body, view, [
      { op: "replace", id: "in-0-result", content: "new result" },
    ])
    const edited = firstNode(changed, "input")
    expect(edited.action).toEqual(node.action)
    expect(
      readManagedWebSearchReplay(edited.encrypted_content)?.toolResult.content,
    ).toBe("new result")
  })

  test("edited SSE snapshots and web lifecycle all describe the patched node", () => {
    const response = {
      id: "resp_web",
      object: "response",
      status: "completed",
      model: "m",
      output: [native],
      usage: { input_tokens: 8, output_tokens: 9 },
    }
    const source = [
      {
        type: "response.created",
        response: { ...response, status: "in_progress" },
      },
      {
        type: "response.in_progress",
        response: { ...response, status: "in_progress" },
      },
      { type: "response.output_item.done", output_index: 0, item: native },
      { type: "response.completed", response },
    ]
      .map(
        (event, index) =>
          `data: ${JSON.stringify({ ...event, sequence_number: 20 + index })}\n\n`,
      )
      .join("")
    const view = parse(source, "response", true)
    expect(patch(source, view, [])).toBe(source)
    const changed = patch(source, view, [
      { op: "edit", id: "out-0", find: "old query", replace: "new query" },
      {
        op: "replace",
        id: "out-0-result",
        content: JSON.stringify(resultDocument),
      },
    ])
    expect(changed).not.toContain("old query")
    expect(changed).not.toContain("old evidence")
    const frames = parseSseEvents(changed).map((event) =>
      object(JSON.parse(event.data)),
    )
    expect(frames[0].sequence_number).toBe(20)
    expect(frames.map((frame) => frame.type)).toContain(
      "response.web_search_call.completed",
    )
    for (const frame of frames) {
      const snapshot = frame.response ? object(frame.response) : undefined
      if (snapshot) {
        expect(snapshot.id).toBe("resp_web")
        expect(snapshot.usage).toEqual({ input_tokens: 8, output_tokens: 9 })
        expect(JSON.stringify(snapshot.output)).toContain("new evidence")
      }
      if (frame.item) expect(object(frame.item).id).toBe("ws_1")
    }
    expect(object(frames.at(-1)?.response).status).toBe("completed")
  })

  test("editing neighboring SSE text preserves a signed native envelope verbatim", () => {
    const signed = { ...native, signature: "SIGNED_ENVELOPE" }
    const response = {
      id: "resp_signed",
      output: [
        signed,
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "old answer" }],
        },
      ],
      status: "completed",
    }
    const source = [
      {
        type: "response.created",
        response: { ...response, output: [], status: "in_progress" },
      },
      { type: "response.completed", response },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join("")
    const changed = patch(source, parse(source, "response", true), [
      { op: "replace", id: "out-1-p-0", content: "new answer" },
    ])
    const frames = parseSseEvents(changed).map((event) =>
      object(JSON.parse(event.data)),
    )
    const signedSnapshots = frames.filter(
      (frame) => frame.item && object(frame.item).id === "ws_1",
    )
    expect(signedSnapshots).toHaveLength(2)
    for (const frame of signedSnapshots) expect(frame.item).toEqual(signed)
    expect(changed).toContain("new answer")
  })

  test("web_search action allows adding or removing entries in plaintext queries array while preserving structure", () => {
    const withQueries = {
      id: "ws_q",
      type: "web_search_call",
      call_id: "call_q",
      status: "completed",
      action: {
        type: "search",
        query: "old query",
        queries: ["old query"],
      },
    }
    const body = JSON.stringify({ model: "m", output: [withQueries] })
    const view = parse(body, "response")
    const updated = firstNode(
      patch(body, view, [
        {
          op: "replace",
          id: "out-0",
          toolName: "web_search",
          toolArguments: JSON.stringify({
            type: "search",
            query: "new query 1",
            queries: ["new query 1", "new query 2"],
          }),
        },
      ]),
      "output",
    )
    expect(updated.action).toEqual({
      type: "search",
      query: "new query 1",
      queries: ["new query 1", "new query 2"],
    })
    // Inventing a new object key, changing type, or changing the element
    // type of the resized array still fails.
    for (const action of [
      { type: "open_page", query: "new query 1", queries: ["new query 1"] },
      { type: "search", query: "new query 1", queries: [42] },
    ]) {
      expect(() =>
        patch(body, view, [
          {
            op: "replace",
            id: "out-0",
            toolName: "web_search",
            toolArguments: JSON.stringify(action),
          },
        ]),
      ).toThrow(CanonicalEditError)
    }
  })
})
